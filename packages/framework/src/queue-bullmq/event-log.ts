// createRedisStreamReader — XRANGE-backed EventLogReader for replay.
// One of the files check-imports.ts allows to import ioredis.

import type Redis from "ioredis";
import type { EventLogOpts, EventLogReader } from "../queue/types.js";
import type { RecordedEvent } from "../state-machine/types.js";
import { parseRecordedEvent, recordedEvent } from "../state-machine/recorded-event.js";
import { defaultStreamKey } from "./job.js";
import { deserializeValue } from "../state-machine/serialize.js";
import { fwLogger } from "../logger.js";

/**
 * An `EventLogReader` over Redis Streams (XRANGE) at `events:{queueName}:{jobId}`
 * (or `opts.streamKey`). Legacy bare payloads get a `recordedAtMs` from the
 * entry ID. FR-048, AD-3
 */
export function createRedisStreamReader(
  redis: Redis,
  opts?: Pick<EventLogOpts, "streamKey">,
): EventLogReader {
  const streamKeyFn = opts?.streamKey ?? defaultStreamKey;

  return {
    async readEvents(
      queueName: string,
      jobId: string,
    ): Promise<readonly RecordedEvent<unknown>[]> {
      const key = streamKeyFn(queueName, jobId);
      const entries = await redis.xrange(key, "-", "+");
      return entries.map(([entryId, fields]) => parseEnvelope(key, entryId, fields));
    },

    async readEventsBetween(
      queueName: string,
      jobId: string,
      fromMs: number,
      toMs: number,
    ): Promise<readonly RecordedEvent<unknown>[]> {
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
        throw new RangeError(
          `[readEventsBetween] fromMs and toMs must be finite numbers; got fromMs=${fromMs}, toMs=${toMs}`,
        );
      }
      if (toMs < fromMs) {
        throw new RangeError(
          `[readEventsBetween] toMs (${toMs}) must be >= fromMs (${fromMs})`,
        );
      }
      const key = streamKeyFn(queueName, jobId);
      if (toMs === fromMs) return [];
      // XRANGE bounds are inclusive and entry IDs (`${ms}-${seq}`) compare as
      // numeric uint64 pairs, so max-u64 seq at `toMs - 1` ends `[fromMs, toMs)`.
      const start = `${fromMs}-0`;
      const end = `${toMs - 1}-18446744073709551615`;
      const entries = await redis.xrange(key, start, end);
      return entries.map(([entryId, fields]) => parseEnvelope(key, entryId, fields));
    },
  };
}

/** Wrap a legacy bare event in an envelope timed by its stream entry ID. */
const envelopeFromEntryId = (entryId: string, event: unknown): RecordedEvent<unknown> => {
  const { recordedAtMs, synthetic } = parseEntryIdTimestamp(entryId);
  return recordedEvent(recordedAtMs, event, synthetic ? { synthetic: true } : undefined);
};

/**
 * Parse one stream entry: a JSON `{ recordedAtMs, event }` envelope, or a
 * legacy bare payload (any value failing `parseRecordedEvent`, including a
 * non-boolean `synthetic`) re-enveloped from the entry ID.
 */
function parseEnvelope(
  streamKey: string,
  entryId: string,
  fields: string[],
): RecordedEvent<unknown> {
  const payloadIndex = fields.indexOf("payload");
  if (payloadIndex === -1) {
    // The legacy encoding (no payload field), not corruption: rebuild from the field pairs.
    const obj: Record<string, string | undefined> = {};
    for (const [i, field] of fields.entries()) if (i % 2 === 0) obj[field] = fields[i + 1];
    return envelopeFromEntryId(entryId, obj);
  }
  const raw = fields[payloadIndex + 1];
  if (raw === undefined) {
    // A truncated entry: fail closed rather than fabricate history.
    fwLogger().warn(
      `[readEvents] stream "${streamKey}" entry "${entryId}" has a payload key with no value — refusing to fabricate an event`,
    );
    throw new Error(
      `[readEvents] Corrupt event in stream "${streamKey}" entry "${entryId}": payload field is present but has no value`,
    );
  }

  let parsed: unknown;
  try {
    parsed = deserializeValue(JSON.parse(raw));
  } catch (parseErr) {
    fwLogger().warn(
      `[readEvents] JSON.parse failed for stream "${streamKey}" entry "${entryId}":`,
      parseErr,
      "raw value:",
      raw,
    );
    throw new Error(
      `[readEvents] Corrupt event in stream "${streamKey}" entry "${entryId}": ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      { cause: parseErr },
    );
  }

  return parseRecordedEvent(parsed) ?? envelopeFromEntryId(entryId, parsed);
}

/** Malformed entry IDs seen this process: the first 10 log, then every 100th. */
let malformedIdCount = 0;
const MALFORMED_LOG_FIRST_N = 10;
const MALFORMED_LOG_INTERVAL = 100;

/** Test-only: isolates the malformed-ID counter between test files. */
export function __resetEventLogState(): void {
  malformedIdCount = 0;
}

// Test-only: the truncated-payload branch is unreachable through ioredis XADD
// but reachable from RDB restores or other writers, so it is pinned unit-level.
export { parseEntryIdTimestamp as __parseEntryIdTimestamp, parseEnvelope as __parseEnvelope };

/**
 * Parse the millisecond prefix of a stream entry ID. A malformed ID falls back
 * to `0` flagged `synthetic: true`, so one corrupt entry cannot crash the
 * reader and forensic queries can skip it.
 */
function parseEntryIdTimestamp(
  entryId: string,
): { recordedAtMs: number; synthetic: boolean } {
  const dashIdx = entryId.indexOf("-");
  const msStr = dashIdx === -1 ? entryId : entryId.slice(0, dashIdx);
  const ms = Number(msStr);
  if (Number.isFinite(ms)) return { recordedAtMs: ms, synthetic: false };
  malformedIdCount += 1;
  const shouldLog =
    malformedIdCount <= MALFORMED_LOG_FIRST_N ||
    malformedIdCount % MALFORMED_LOG_INTERVAL === 0;
  if (shouldLog) {
    fwLogger().warn(
      `[event-log] malformed Redis Stream entry ID "${entryId}" — falling back to recordedAtMs=0 (total malformed seen: ${malformedIdCount}). Forensic time-range queries against this entry will be inaccurate.`,
    );
  }
  return { recordedAtMs: 0, synthetic: true };
}
