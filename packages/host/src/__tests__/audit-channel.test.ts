/** A refused audit write is counted, announced on a channel of its own, and still reaches the writer's fallback (ADR-0129). */

import { describe, expect, it } from "bun:test";
import { createAuditChannel, createJsonAuditLog, writeWholeLine } from "../audit-channel.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { testLogger } from "./fixtures/host-boot-fakes.js";

const refuse = (): never => { throw new Error("disk full"); };
const BROKEN: LogPort = { info: refuse, warn: refuse, error: refuse };

describe("createAuditChannel", () => {
  it("passes each record on as written, counting and announcing nothing", () => {
    const logger = testLogger();
    const alerts: string[] = [];
    const audit = createAuditChannel(logger, (line) => alerts.push(line));
    audit.log.info("hitl-decision", { runId: "run-1" });
    audit.log.warn("refused");
    audit.log.error("failed");
    expect(logger.logs).toEqual([
      { level: "info", msg: "hitl-decision", data: { runId: "run-1" } },
      { level: "warn", msg: "refused", data: undefined },
      { level: "error", msg: "failed", data: undefined },
    ]);
    expect(audit.failedWrites()).toBe(0);
    expect(alerts).toEqual([]);
  });

  it.each(["info", "warn", "error"] as const)("a refused %s is thrown on, counted, and announced as one JSON line without the record's data", (level) => {
    const alerts: string[] = [];
    const audit = createAuditChannel(BROKEN, (line) => alerts.push(line));
    expect(() => audit.log[level]("hitl-decision", { approver: "alice" })).toThrow("disk full");
    expect(() => audit.log[level]("hitl-decision", { approver: "alice" })).toThrow("disk full");
    expect(audit.failedWrites()).toBe(2);
    expect(alerts.every((line) => line.endsWith("\n") && !line.includes("alice"))).toBe(true);
    expect(alerts.map((line) => JSON.parse(line) as unknown)).toEqual([1, 2].map((failedWrites) => ({
      level: "error",
      msg: "An audit record could not be written",
      event: "audit-write-failed",
      record: "hitl-decision",
      failedWrites,
      error: "disk full",
      ts: expect.any(String),
    })));
  });

  it("still counts, and throws the log's own refusal, when the alert cannot be written either", () => {
    const audit = createAuditChannel(BROKEN, () => { throw new Error("stderr closed"); });
    expect(() => audit.log.info("hitl-decision")).toThrow("disk full");
    expect(audit.failedWrites()).toBe(1);
  });

  it("does not change what a writer that never throws answers", () => {
    const audit = createAuditChannel(BROKEN, () => {});
    expect(() => logWithoutThrowing(audit.log, "info", "hitl-decision", {})).not.toThrow();
    expect(audit.failedWrites()).toBe(1);
  });
});

const errorWithCode = (code: string): Error => Object.assign(new Error(code), { code });

describe("writeWholeLine", () => {
  it("goes on until every byte is written", () => {
    const written: number[] = [];
    writeWholeLine((bytes) => { const n = Math.min(3, bytes.length); written.push(...bytes.subarray(0, n)); return n; }, "blåbær");
    expect(new TextDecoder().decode(new Uint8Array(written))).toBe("blåbær\n");
  });

  it("waits for a slow reader and then writes on", () => {
    const waits: number[] = [];
    let calls = 0;
    writeWholeLine((bytes) => { calls += 1; if (calls < 3) throw errorWithCode("EAGAIN"); return bytes.length; }, "x", (ms) => waits.push(ms));
    expect(waits).toEqual([1, 1]);
  });

  it("gives up quickly on a reader that never reads, bounding the blocked process", () => {
    let waited = 0;
    expect(() => writeWholeLine(() => { throw errorWithCode("EAGAIN"); }, "x", (ms) => { waited += ms; })).toThrow("EAGAIN");
    expect(waited).toBe(19);
  });

  it("throws any other failure at once", () => {
    const waits: number[] = [];
    expect(() => writeWholeLine(() => { throw errorWithCode("ENOSPC"); }, "x", (ms) => waits.push(ms))).toThrow("ENOSPC");
    expect(waits).toEqual([]);
  });
});

describe("createJsonAuditLog", () => {
  const recording = () => {
    const lines: string[] = [];
    const to = (stream: string) => (bytes: Uint8Array): number => { lines.push(`${stream}:${new TextDecoder().decode(bytes)}`); return bytes.length; };
    return { lines, log: createJsonAuditLog({ stdout: to("stdout"), stderr: to("stderr") }, () => new Date("2026-08-20T05:00:00.000Z")) };
  };

  it("writes the ordinary log's line, on the stream the console uses for that level", () => {
    const { lines, log } = recording();
    log.info("hitl-decision", { runId: "run-1" });
    log.warn("refused");
    log.error("failed");
    expect(lines).toEqual([
      'stdout:{"level":"info","msg":"hitl-decision","runId":"run-1","ts":"2026-08-20T05:00:00.000Z"}\n',
      'stderr:{"level":"warn","msg":"refused","ts":"2026-08-20T05:00:00.000Z"}\n',
      'stderr:{"level":"error","msg":"failed","ts":"2026-08-20T05:00:00.000Z"}\n',
    ]);
  });

  it("throws, and writes nothing, when the record cannot be put into JSON", () => {
    const { lines, log } = recording();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => log.info("hitl-decision", cyclic)).toThrow();
    expect(lines).toEqual([]);
  });
});
