// adaptBullMQJob — JobLike over a BullMQ Job, with a Redis Streams event log

import type { Job } from "bullmq";
import type Redis from "ioredis";
import type { JobLike, KernelCheckpoint } from "../state-machine/types.js";
import { recordedEvent } from "../state-machine/recorded-event.js";
import { match } from "ts-pattern";
import {
  GENESIS_TRANSITIONS,
  parseCheckpointCommit,
  parseTransitionOrdinal,
  TRANSITIONS_FIELD,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";
import type { EventLogOpts } from "../queue/types.js";
import { err, ok, type Result } from "../types/result.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import type { FrameworkError } from "../types/errors.js";
import { serializeValue, deserializeValue } from "../state-machine/serialize.js";

const DEFAULT_MAX_LEN = 10000;

/**
 * Atomic dedup-then-XADD in one Lua script, race-free regardless of BullMQ's
 * lock window. Returns the new entry ID, or "skipped" when the dedup matched.
 *
 * KEYS[1] = stream key
 * ARGV[1] = maxLen
 * ARGV[2] = "1" for MAXLEN ~ (approximate), "0" for MAXLEN (exact)
 * ARGV[3] = entry ID hint (e.g. "1715200000000-*")
 * ARGV[4] = dedupKey ("" when no dedup)
 * ARGV[5] = type
 * ARGV[6] = payload
 * ARGV[7] = dedup scan depth (number of recent entries to check)
 */
const APPEND_EVENT_SCRIPT = `
local stream = KEYS[1]
local maxlen = ARGV[1]
local approximate = ARGV[2]
local entryId = ARGV[3]
local dedupKey = ARGV[4]
local entryType = ARGV[5]
local payload = ARGV[6]
local dedupDepth = tonumber(ARGV[7]) or 8

if dedupKey ~= "" then
  local entries = redis.call("XREVRANGE", stream, "+", "-", "COUNT", dedupDepth)
  for i = 1, #entries do
    local fields = entries[i][2]
    for j = 1, #fields, 2 do
      if fields[j] == "dedupKey" and fields[j+1] == dedupKey then
        return "skipped"
      end
    end
  end
end

local result
if dedupKey ~= "" then
  if approximate == "1" then
    result = redis.call("XADD", stream, "MAXLEN", "~", maxlen, entryId,
      "type", entryType, "payload", payload, "dedupKey", dedupKey)
  else
    result = redis.call("XADD", stream, "MAXLEN", maxlen, entryId,
      "type", entryType, "payload", payload, "dedupKey", dedupKey)
  end
else
  if approximate == "1" then
    result = redis.call("XADD", stream, "MAXLEN", "~", maxlen, entryId,
      "type", entryType, "payload", payload)
  else
    result = redis.call("XADD", stream, "MAXLEN", maxlen, entryId,
      "type", entryType, "payload", payload)
  end
end
return result
`.trim();

// Per-client EVALSHA hash cache, lazy SCRIPT LOAD.
const appendEventShaByClient = new WeakMap<object, string>();

/**
 * Options for `adaptBullMQJob`. Without `validateData` the adapter trusts
 * `bullJob.data` to be `{ state, context }`; a validator surfaces drift at the
 * read boundary. It decodes state and context only: the adapter always parses
 * `transitions` itself (absent = genesis with a warning, invalid = a throw).
 */
export type AdaptBullMQJobOpts = EventLogOpts & {
  readonly validateData?: (
    raw: unknown,
  ) => Result<{ state: unknown; context: unknown }, FrameworkError>;
};

/**
 * A job envelope's transition ordinal. This adapter always writes one, so
 * `unrecorded` is pre-ordinal or damaged data, read as genesis and reported.
 */
type JobOrdinal =
  | { readonly kind: "recorded"; readonly ordinal: TransitionOrdinal }
  | { readonly kind: "unrecorded" };

/** Parse the ordinal of a deserialized job envelope; a present but invalid one is refused, never defaulted. */
const parseJobOrdinal = (raw: unknown): Result<JobOrdinal, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err("job data must be a { state, context, transitions } object");
  }
  if (!Object.hasOwn(raw, TRANSITIONS_FIELD)) return ok({ kind: "unrecorded" });
  const ordinal = parseTransitionOrdinal(Reflect.get(raw, TRANSITIONS_FIELD));
  return ordinal.ok ? ok({ kind: "recorded", ordinal: ordinal.value }) : err(ordinal.error.message);
};

/**
 * The job data an enqueue writes: a fresh run at the genesis ordinal, whatever
 * else the caller's envelope carries, serialized (the `data` getter inverts it).
 */
export const enqueuedJobData = <S, C>(data: { readonly state: S; readonly context: C }): unknown =>
  serializeValue({ state: data.state, context: data.context, transitions: GENESIS_TRANSITIONS });

/** The Redis Stream entry `type` field: the event's own string `type`, else "event". */
const eventTypeOf = (event: unknown): string => {
  const eventObj = event as Record<string, unknown>;
  return typeof eventObj?.type === "string" ? eventObj.type : "event";
};

interface AppendScriptInput {
  readonly maxLen: number;
  readonly approximate: boolean;
  /** Entry ID hint: `${recordedAtMs}-*`. */
  readonly id: string;
  readonly dedupKey: string | undefined;
  readonly type: string;
  readonly payload: string;
}

// ARGV[1..7] of `APPEND_EVENT_SCRIPT`, in script order.
const appendScriptArgv = (input: AppendScriptInput): string[] => [
  String(input.maxLen),
  input.approximate ? "1" : "0",
  input.id,
  input.dedupKey ?? "",
  input.type,
  input.payload,
  // ADR 0014: dedup against the newest entry only; the per-job lock serializes
  // appends, and a crash re-derivation repeats the newest entry. Differs from
  // the in-memory job's seen-key Set only for a non-deterministic A, B, A at one
  // ordinal (pinned by `job-like-conformance.test.ts`).
  "1",
];

// SCRIPT LOADed lazily; NOSCRIPT falls back to an inline EVAL.
const runAppendScript = async (
  redis: Redis,
  streamKey: string,
  argv: readonly string[],
): Promise<unknown> => {
  let sha = appendEventShaByClient.get(redis);
  if (!sha) {
    sha = (await redis.script("LOAD", APPEND_EVENT_SCRIPT)) as string;
    appendEventShaByClient.set(redis, sha);
  }
  try {
    return await redis.evalsha(sha, 1, streamKey, ...argv);
  } catch (e) {
    if (e instanceof Error && e.message.includes("NOSCRIPT")) {
      appendEventShaByClient.delete(redis);
      return await redis.eval(APPEND_EVENT_SCRIPT, 1, streamKey, ...argv);
    }
    throw e;
  }
};

/** The default Redis Stream key for a queue + job (AD-3). */
export const defaultStreamKey = (queueName: string, jobId: string): string =>
  `events:${queueName}:${jobId}`;

/**
 * Adapt a BullMQ `Job` to `JobLike`: checkpoints and progress go through
 * BullMQ, events to a capped Redis Stream (FR-047, FR-048, AD-3).
 */
export function adaptBullMQJob<S, C>(
  bullJob: Job<{ state: S; context: C }>,
  redis: Redis,
  queueName: string,
  opts?: AdaptBullMQJobOpts,
): JobLike<S, unknown, C> {
  if (!bullJob.id) {
    throw new Error(
      `[adaptBullMQJob] BullMQ job has no id for queue "${queueName}"`,
    );
  }

  const maxLen = opts?.maxLen ?? DEFAULT_MAX_LEN;
  const approximate = opts?.approximate ?? true;
  const streamKeyFn = opts?.streamKey ?? defaultStreamKey;
  const streamKey = streamKeyFn(queueName, bullJob.id);
  const now = opts?.now ?? Date.now;
  const validateData = opts?.validateData;

  /** The validator's decoded `{ state, context }`; a refusal throws, naming the job. */
  const validatedPayloadOf = (
    validate: NonNullable<AdaptBullMQJobOpts["validateData"]>,
    raw: unknown,
  ): { state: unknown; context: unknown } => {
    const result = validate(raw);
    if (!result.ok) {
      throw new Error(
        `[adaptBullMQJob] data validation failed for queue "${queueName}" job "${bullJob.id}": ${result.error.kind === "checkpoint-corrupt" ? result.error.message : String(result.error)}`,
        { cause: result.error },
      );
    }
    return result.value;
  };

  // Legacy or lost-ordinal data reads as genesis; warn once per adapted job.
  let unrecordedOrdinalReported = false;
  const warnUnrecordedOrdinalOnce = (): void => {
    if (unrecordedOrdinalReported) return;
    unrecordedOrdinalReported = true;
    logFrameworkWithoutThrowing(
      "warn",
      `[adaptBullMQJob] job data for queue "${queueName}" job "${bullJob.id}" records no transition ordinal; ` +
        "reading it as genesis. Expected only for a job written before ordinals were persisted; otherwise its " +
        "ordinal was lost and a resumed slice may re-derive dedup keys earlier slices already logged.",
    );
  };

  return {
    get data(): KernelCheckpoint<S, C> {
      let raw: unknown;
      try {
        raw = deserializeValue(bullJob.data);
      } catch (e) {
        throw new Error(
          `[adaptBullMQJob] deserializeValue failed for queue "${queueName}" job "${bullJob.id}": ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        );
      }
      const parsedOrdinal = parseJobOrdinal(raw);
      if (!parsedOrdinal.ok) {
        throw new Error(
          `[adaptBullMQJob] corrupt job data for queue "${queueName}" job "${bullJob.id}": ${parsedOrdinal.error}`,
        );
      }
      const transitions = match(parsedOrdinal.value)
        .returnType<TransitionOrdinal>()
        .with({ kind: "recorded" }, ({ ordinal }) => ordinal)
        .with({ kind: "unrecorded" }, () => {
          warnUnrecordedOrdinalOnce();
          return GENESIS_TRANSITIONS;
        })
        .exhaustive();
      const { state, context } = (validateData === undefined ? raw : validatedPayloadOf(validateData, raw)) as {
        state: S;
        context: C;
      };
      return { state, context, transitions };
    },

    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      // An absent or invalid ordinal is refused before BullMQ is called.
      const commit = parseCheckpointCommit(d);
      if (!commit.ok) {
        throw new TypeError(
          `[BullMQ] updateData refused for queue "${queueName}" job "${bullJob.id}": ${commit.error.message}`,
        );
      }
      try {
        await bullJob.updateData(serializeValue(commit.value) as { state: S; context: C });
      } catch (err) {
        throw new Error(
          `[BullMQ] updateData failed for queue "${queueName}" job "${bullJob.id}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    },

    async updateProgress(pct: number): Promise<void> {
      try {
        await bullJob.updateProgress(pct);
      } catch (err) {
        throw new Error(
          `[BullMQ] updateProgress failed for queue "${queueName}" job "${bullJob.id}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    },

    async appendEvent(event: unknown, dedupKey?: string): Promise<void> {
      const type = eventTypeOf(event);
      const recordedAtMs = now();
      const envelope = recordedEvent(recordedAtMs, event);
      const payload = JSON.stringify(serializeValue(envelope));
      // The ID's ms part is pinned to recordedAtMs so readEventsBetween's XRANGE
      // bounds align. IDs must increase: a now() that goes backwards makes Redis
      // reject the XADD.
      const id = `${recordedAtMs}-*`;
      const argv = appendScriptArgv({ maxLen, approximate, id, dedupKey, type, payload });

      try {
        await runAppendScript(redis, streamKey, argv);
      } catch (err) {
        throw new Error(
          `[BullMQ] appendEvent failed for queue "${queueName}" job "${bullJob.id}" stream "${streamKey}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    },
  };
}
