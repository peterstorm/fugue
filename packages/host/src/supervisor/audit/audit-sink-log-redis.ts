/**
 * Audit sinks behind `AuditPort` (multi-tenant spec FR-028, SC-008): a
 * structured-log sink, a Redis-stream sink (`XADD` to `fugue:supervisor:audit`)
 * and a compound sink fanning out to both.
 *
 * Never-throw contract: a sink runs on the request path, and failing a successful
 * tenant op over an audit outage is worse than a best-effort trail. SC-008 is met
 * by the handler always calling `record`. The stream lives in the supervisor's
 * keyspace, written over its own connection, so no worker can reach it.
 */

import { AUDIT_WRITE_FAILED, createAuditChannel } from "../../audit-channel.js";
import type { LogPort } from "../../ports.js";
import { safeErrorMessage } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { AuditPort, AuditRecord } from "./audit-port.js";

/** May throw; the sink catches it (never-throw contract). */
export interface AuditStreamPort {
  /** `XADD <streamKey> * <…fields>` → the server-assigned entry id. */
  readonly xAdd: (streamKey: string, fields: Readonly<Record<string, string>>) => Promise<string>;
}

export const AUDIT_STREAM_KEY = "fugue:supervisor:audit";

export const auditRecordToFields = (rec: AuditRecord): Record<string, string> => ({
  actor: rec.actor.kind,
  ...(rec.actor.label !== undefined ? { actorLabel: rec.actor.label } : {}),
  timestamp: String(rec.timestamp),
  tenant: rec.tenant,
  action: rec.action,
  outcome: rec.outcome,
  ...(rec.detail !== undefined ? { detail: rec.detail } : {}),
});

const summarize = (rec: AuditRecord): string =>
  match(rec.outcome)
    .with("succeeded", () => `[audit] ${rec.action} tenant='${rec.tenant}' by ${rec.actor.kind}`)
    .with("refused", () => `[audit] REFUSED ${rec.action} tenant='${rec.tenant}' by ${rec.actor.kind}${rec.detail ? ` (${rec.detail})` : ""}`)
    .with("partial", () => `[audit] PARTIAL ${rec.action} tenant='${rec.tenant}' by ${rec.actor.kind}${rec.detail ? ` (${rec.detail})` : ""}`)
    .exhaustive();

const writeAuditFallback = (message: string): void => {
  try {
    process.stderr.write(`${message}\n`);
  } catch { // unread-failure: stderr is the last-resort sink; nothing further exists to report to
    // stderr itself is unavailable — nothing further is possible.
  }
};

const logAuditFailureWithoutThrowing = (
  logger: LogPort | undefined,
  level: "warn" | "error",
  message: string,
  data: Record<string, unknown>,
  fallback: string,
): void => {
  if (logger === undefined) return;
  try {
    logger[level](message, data);
  } catch (loggerError) {
    writeAuditFallback(`${fallback}; logger failure: ${safeErrorMessage(loggerError)}`);
  }
};

/**
 * A throwing logger falls back to stderr: with both the log and the stream down,
 * that breadcrumb is the only trace the record existed.
 */
export const createLogAuditSink = (logger: LogPort): AuditPort => ({
  record: async (rec) => {
    try {
      logger.info(summarize(rec), {
        actor: rec.actor.kind,
        ...(rec.actor.label !== undefined ? { actorLabel: rec.actor.label } : {}),
        timestamp: rec.timestamp,
        tenant: rec.tenant,
        action: rec.action,
        outcome: rec.outcome,
        ...(rec.detail !== undefined ? { detail: rec.detail } : {}),
      });
    } catch (e) {
      writeAuditFallback(
        `[audit] LOG SINK FAILURE — record not logged: ${rec.action} tenant='${rec.tenant}': ${safeErrorMessage(e)}`,
      );
    }
  },
});

/** An `xAdd` failure is logged and dropped; the composed log sink still carries the trail. */
export const createRedisStreamAuditSink = (
  stream: AuditStreamPort,
  logger?: LogPort,
  streamKey: string = AUDIT_STREAM_KEY,
): AuditPort => ({
  record: async (rec) => {
    try {
      await stream.xAdd(streamKey, auditRecordToFields(rec));
    } catch (e) {
      const error = safeErrorMessage(e);
      logAuditFailureWithoutThrowing(
        logger,
        "warn",
        "[audit] Redis stream XADD failed — audit record not persisted to stream",
        { event: AUDIT_WRITE_FAILED, tenant: rec.tenant, action: rec.action, error },
        `[audit] REDIS STREAM FAILURE — ${rec.action} tenant='${rec.tenant}': ${error}`,
      );
    }
  },
});

/**
 * Each sink is isolated: one rejecting (a contract violation) never suppresses
 * another, and the rejection is logged rather than lost.
 */
export const createCompoundAuditSink = (
  sinks: readonly AuditPort[],
  logger?: LogPort,
): AuditPort => ({
  record: async (rec) => {
    const settled = await Promise.allSettled(
      sinks.map((sink) => Promise.resolve().then(() => sink.record(rec))),
    );
    settled.forEach((result, index) => {
      if (result.status === "rejected") {
        const reason = safeErrorMessage(result.reason);
        logAuditFailureWithoutThrowing(
          logger,
          "error",
          "[audit] compound sink: a sink violated the never-throw contract (rejected)",
          { event: AUDIT_WRITE_FAILED, sinkIndex: index, tenant: rec.tenant, action: rec.action, reason },
          `[audit] COMPOUND SINK FAILURE — sink=${index} ${rec.action} tenant='${rec.tenant}': ${reason}`,
        );
      }
    });
  },
});

/** The audit port plus the count of log writes it refused (ADR-0129), reported on `/health`. */
export interface TenantAudit extends AuditPort {
  readonly failedAuditWrites: () => number;
}

/**
 * The supervisor's tenant audit: each record on `auditLog` and on the stream. A
 * write `auditLog` refuses is announced on stderr, a stream failure on `logger`,
 * both with the event an operator alerts on (ADR-0129). The channel's refusal
 * count stays reachable so `/health` degrades when a record was lost.
 */
export const createTenantAudit = (auditLog: LogPort, stream: AuditStreamPort, logger: LogPort): TenantAudit => {
  const channel = createAuditChannel(auditLog);
  return {
    record: createCompoundAuditSink(
      [createLogAuditSink(channel.log), createRedisStreamAuditSink(stream, logger)],
      logger,
    ).record,
    failedAuditWrites: channel.failedWrites,
  };
};

/** In-memory sink capturing every record in order. */
export interface FakeAuditSink extends AuditPort {
  readonly records: readonly AuditRecord[];
}

export const createFakeAuditSink = (): FakeAuditSink => {
  const records: AuditRecord[] = [];
  return {
    get records() {
      return records as readonly AuditRecord[];
    },
    record: async (rec) => {
      records.push(rec);
    },
  };
};

/** In-memory stream that records every `xAdd` and can be flipped to throw. */
interface FakeAuditStream extends AuditStreamPort {
  readonly entries: readonly { streamKey: string; fields: Record<string, string> }[];
  setFail: (fail: boolean) => void;
}

export const createFakeAuditStream = (): FakeAuditStream => {
  const entries: { streamKey: string; fields: Record<string, string> }[] = [];
  let failing = false;
  let seq = 0;
  return {
    get entries() {
      return entries as readonly { streamKey: string; fields: Record<string, string> }[];
    },
    setFail: (fail) => {
      failing = fail;
    },
    xAdd: async (streamKey, fields) => {
      if (failing) throw new Error("fake-audit-stream: XADD failed");
      entries.push({ streamKey, fields: { ...fields } });
      seq += 1;
      // Mirrors the Redis `<ms>-<seq>` id shape.
      return `0-${seq}`;
    },
  };
};
