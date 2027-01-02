/**
 * The channel audit records are written to: the host's log, with every refused
 * write counted and announced (ADR-0129). A writer never fails its operation
 * over a lost record, so without the count nothing would show that one was lost.
 *
 * The announcement goes to stderr, not to the log that just failed, as one JSON
 * line in the log's own shape with `event: "audit-write-failed"` to alert on.
 * It carries the record's message but not its data fields: each writer has its
 * own fallback for the record itself. The refusal is thrown on, so those run.
 *
 * Only a log that throws can be counted. The console never does: it drops a line
 * that a full disk or a closed pipe refuses. `createJsonAuditLog` is the log the
 * binaries use instead.
 */

import { writeSync } from "node:fs";
import { safeErrorMessage } from "@fuguejs/framework";
import { jsonLogLine } from "./json-log-line.js";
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
    } catch { // unread-failure: the count remains, and /health shows it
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

/** Writes some of `bytes`, answers how many, and throws when it cannot. */
export type WriteBytes = (bytes: Uint8Array) => number;

const FULL_PIPE_WAIT_MS = 1;
/** At most 19 ms blocked in all: a wedged pipe must not stall the process for a second. */
const FULL_PIPE_ATTEMPTS = 20;

const isFullPipe = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "EAGAIN";

/** Write all of `line`, or throw. */
export const writeWholeLine = (write: WriteBytes, line: string, wait: (ms: number) => void = Bun.sleepSync): void => {
  let rest: Uint8Array = new TextEncoder().encode(`${line}\n`);
  let attemptsLeft = FULL_PIPE_ATTEMPTS;
  while (rest.length > 0) {
    try {
      rest = rest.subarray(write(rest));
    } catch (error) {
      attemptsLeft -= 1;
      if (!isFullPipe(error) || attemptsLeft === 0) throw error;
      wait(FULL_PIPE_WAIT_MS);
    }
  }
};

export interface AuditStreams {
  readonly stdout: WriteBytes;
  readonly stderr: WriteBytes;
}

const processStreams: AuditStreams = {
  stdout: (bytes) => writeSync(1, bytes),
  stderr: (bytes) => writeSync(2, bytes),
};

/**
 * The binaries' audit log: the same lines on the same streams as their ordinary
 * log, but a record that cannot be written, or not be put into JSON, throws.
 */
export const createJsonAuditLog = (streams: AuditStreams = processStreams, now: () => Date = () => new Date()): LogPort => {
  const lineTo = (level: keyof LogPort, write: WriteBytes): LogPort["info"] => (message, data) =>
    writeWholeLine(write, jsonLogLine(level, message, data, now));
  return { info: lineTo("info", streams.stdout), warn: lineTo("warn", streams.stderr), error: lineTo("error", streams.stderr) };
};
