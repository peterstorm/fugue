// adaptBullMQJob — JobLike adapter for BullMQ Job, event log via Redis Streams
// Wraps BullMQ Job as JobLike with stream-backed event journal

import type { Job } from "bullmq";
import type Redis from "ioredis";
import type { JobLike, KernelCheckpoint, RecordedEvent } from "../state-machine/types.js";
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
 * Atomic dedup-then-XADD via a single Lua script.
 *
 * The previous two-step XREVRANGE + XADD relied on BullMQ holding the per-job
 * lock to be race-free. Long Redis latency or a lock-window exceedance could
 * admit duplicates. The script collapses both operations into one
 * round-trip evaluated atomically by Redis.
 *
 * Returns the new entry ID on success or the literal string "skipped" when
 * the dedup matched.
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
 * Options for `adaptBullMQJob` — the existing `EventLogOpts` is extended with a
 * data validator so the adapter remains a single-arg call (additive change).
 *
 * Without `validateData`, the adapter trusts that whoever wrote `bullJob.data`
 * produced a `{ state, context }` envelope; a corrupted or schema-drifted
 * payload surfaces only when the consumer misinterprets it. Supplying a
 * validator surfaces drift at the read boundary as `checkpoint-corrupt`.
 *
 * The kernel-owned `transitions` field is always parsed by the adapter itself,
 * with or without a validator (absent = genesis with a logged warning, present
 * but invalid = a thrown `corrupt job data` error). A validator decodes state
 * and context only: a `transitions` field in its result is ignored in favour
 * of the parsed one.
 */
export type AdaptBullMQJobOpts = EventLogOpts & {
  readonly validateData?: (
    raw: unknown,
  ) => Result<{ state: unknown; context: unknown }, FrameworkError>;
};

/**
 * What a deserialized BullMQ job envelope says about its transition ordinal.
 * Every job data this adapter writes records one (`enqueuedJobData`,
 * `updateData`), so `unrecorded` is data written before ordinals were
 * persisted, or data that lost its ordinal: the shell reads it as genesis and
 * reports it rather than defaulting silently.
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
  return ordinal.ok ? ok({ kind: "recorded", ordinal: ordinal.value }) : ordinal;
};

/**
 * The BullMQ job data an enqueue writes. An enqueue is a fresh run: the
 * caller's state and context at the genesis transition ordinal, whatever else
 * the caller's envelope carries. The ordinal is written explicitly, so every
 * job data this adapter writes records one (enqueue here, every checkpoint in
 * `updateData`): an absent ordinal on read means data written before ordinals
 * were persisted, or one that lost its ordinal, and the read surfaces it.
 * Map/Set in state or context are tagged for JSON; the `data` getter inverts
 * the tagging.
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
  // ADR 0014: dedup against the MOST RECENT entry only (last-seen-only).
  // The per-job lock serializes appends to this job's stream, so there is
  // no concurrent interleaving to scan deeper for. Keys carry the run's
  // durable transition ordinal, so distinct committed transitions never share
  // a key; a deterministic transition re-derived after a crash between
  // `appendEvent` and `updateData` repeats the newest entry, and is dropped
  // here exactly as the in-memory job's Set of every seen key
  // (queue/in-memory-job.ts) drops it. The two differ only for a
  // non-deterministic executor that re-derives a DIFFERENT event at the same
  // ordinal across two crashes (A, then B, then A again): the Set drops the
  // second A, while this check (newest entry B) appends it, so the stream
  // holds one more entry than the in-memory log. `job-like-conformance.test.ts`
  // pins the shared contract and each adapter's declared side of it.
  "1",
];

// Atomic dedup + XADD via single Lua script. Single round-trip and
// truly race-free regardless of BullMQ lock-window timing. Script is
// SCRIPT-LOADed lazily; NOSCRIPT recovers via inline EVAL on next call.
// Lua returns the literal string "skipped" when dedup matched — a no-op on
// the caller's behalf, matching the previous two-step contract.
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

/**
 * Returns the Redis Stream key for a given queue + job.
 * Default: `events:{queueName}:{jobId}` per AD-3.
 */
export const defaultStreamKey = (queueName: string, jobId: string): string =>
  `events:${queueName}:${jobId}`;

/**
 * Adapts a BullMQ `Job` to the `JobLike<S, unknown, C>` interface.
 *
 * - `updateData` calls `job.updateData` (BullMQ persists to Redis)
 * - `updateProgress` calls `job.updateProgress` (BullMQ persists to Redis)
 * - `appendEvent` writes to a Redis Stream keyed `events:{queueName}:{jobId}`
 *   using `XADD MAXLEN ~ <maxLen>` (FR-048, AD-3)
 *
 * FR-047, FR-048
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

  // Job data with no recorded ordinal reads as genesis: data enqueued or
  // checkpointed before ordinals were persisted. Every write this adapter makes
  // records one, so it can also be data that LOST its ordinal (a partial
  // write, a manual edit), whose resumed slice would re-derive keys earlier
  // slices logged. The read cannot tell the two apart, so it says so, once per
  // adapted job, rather than defaulting silently.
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
      // BullMQ stores the value enqueued/written via updateData. We tag Map/Set
      // on write (serializeValue), so reading must invert that tagging.
      let raw: unknown;
      try {
        raw = deserializeValue(bullJob.data);
      } catch (e) {
        throw new Error(
          `[adaptBullMQJob] deserializeValue failed for queue "${queueName}" job "${bullJob.id}": ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        );
      }
      // The transition ordinal is the kernel's own field: parsed for every
      // job, whether or not the caller supplied a state/context validator.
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
      // Validation only changes where state and context come from; the
      // ordinal is the one parsed above either way.
      const { state, context } = (validateData === undefined ? raw : validatedPayloadOf(validateData, raw)) as {
        state: S;
        context: C;
      };
      return { state, context, transitions };
    },

    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      // The ordinal is parsed at this write boundary, as the file adapter's
      // is: an absent or invalid one is refused before BullMQ is called, so an
      // untyped caller can never store a checkpoint that reads back at genesis.
      const commit = parseCheckpointCommit(d);
      if (!commit.ok) {
        throw new TypeError(
          `[BullMQ] updateData refused for queue "${queueName}" job "${bullJob.id}": ${commit.error}`,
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
      // XADD events:{queueName}:{jobId} MAXLEN ~ <maxLen> ${recordedAtMs}-*
      //   type <type> payload <json> [dedupKey <key>]
      const type = eventTypeOf(event);
      // Wrap the event in a RecordedEvent envelope so wall-clock time is
      // captured at the durable-write boundary, transport-independent.
      // Events may carry node outputs containing Map/Set; tag them for JSON.
      const recordedAtMs = now();
      const envelope: RecordedEvent<unknown> = { recordedAtMs, event };
      const payload = JSON.stringify(serializeValue(envelope));
      // Pin the entry ID's ms portion to recordedAtMs so XRANGE bounds (used
      // by readEventsBetween) align with the envelope timestamp. Redis
      // auto-increments the seq portion on collision (`${ms}-*`).
      // Monotonic constraint: each XADD must produce an ID strictly greater
      // than the previous; non-decreasing now() satisfies this. If a caller
      // injects a now() that goes backwards, Redis rejects with an error.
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
