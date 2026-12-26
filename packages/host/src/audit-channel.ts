/**
 * The channel audit records are written to: the host's log, with every refused
 * write counted and announced (ADR-0129). A writer never fails its operation
 * over a lost record, so without the count nothing would show that one was lost.
 *
 * The announcement goes to stderr, not to the log that just failed, as one JSON
 * line in the log's own shape with `event: "audit-write-failed"` to alert on.
 * It names the record's message but not its data: each writer has its own
 * fallback for the record itself. The refusal is thrown on, so those run.
 */

import { safeErrorMessage } from "@fuguejs/framework";
import type { LogPort } from "./ports.js";

/** The `event` field of every log line that reports a refused audit write. */
export const AUDIT_WRITE_FAILED = "audit-write-failed";

export interface AuditChannel {
  readonly log: LogPort;
  /** Writes refused since the process started. One record can count twice, when its writer tries again. */
  readonly failedWrites: () => number;
}

const writeToStderr = (line: string): unknown => process.stderr.write(line);

export const createAuditChannel = (logger: LogPort, writeAlert: (line: string) => unknown = writeToStderr): AuditChannel => {
  let failedWrites = 0;
  const announce = (record: string, refusal: unknown): void => {
    try {
      writeAlert(`${JSON.stringify({
        level: "error",
        msg: "An audit record could not be written",
        event: AUDIT_WRITE_FAILED,
        record,
        failedWrites,
        error: safeErrorMessage(refusal),
        ts: new Date().toISOString(),
      })}\n`);
    } catch {
      // The count remains, and /health shows it.
    }
  };
  const counted = (level: keyof LogPort): LogPort["info"] => (message, data) => {
    try {
      logger[level](message, data);
    } catch (refusal) {
      failedWrites += 1;
      announce(message, refusal);
      throw refusal;
    }
  };
  return {
    log: { info: counted("info"), warn: counted("warn"), error: counted("error") },
    failedWrites: () => failedWrites,
  };
};
