/** A refused audit write is counted, announced on a channel of its own, and still reaches the writer's fallback (ADR-0129). */

import { describe, expect, it } from "bun:test";
import { createAuditChannel } from "../audit-channel.js";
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
