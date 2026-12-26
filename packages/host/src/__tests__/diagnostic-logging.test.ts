/**
 * The host diagnostic binding (`packages/host/src/diagnostic-logging.ts`): the
 * one shell module that binds the domain rule's fallback channel, so a logger
 * that throws still leaves one guarded line on stderr without replacing the
 * modeled outcome.
 */

import { describe, it, expect, spyOn } from "bun:test";
import type { RunId } from "@fuguejs/framework";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { withStderrCaptured } from "./fixtures/stderr-capture.js";

const RUN = "run-1" as RunId;

describe("logWithoutThrowing", () => {
  it("uses the binding's stderr fallback when the configured logger throws", async () => {
    const { writes } = await withStderrCaptured(() =>
      logWithoutThrowing(
        { info() {}, warn() {}, error() { throw new Error("logger transport failed"); } },
        "error",
        "checkpoint failed",
        { runId: RUN },
      ),
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("[host diagnostic fallback] error checkpoint failed");
    expect(writes[0]).toContain("runId=run-1");
    expect(writes[0]).toContain("loggerError=logger transport failed");
  });

  it("writes nested data as JSON, so a lost record still says who approved, and names what JSON cannot hold", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const { writes } = await withStderrCaptured(() =>
      logWithoutThrowing(
        { info() { throw new Error("disk full"); } },
        "info",
        "hitl-decision",
        { approver: { kind: "team", team: "eng" }, teams: ["a", "b"], cause: new Error("why"), none: null, cyclic },
      ),
    );
    expect(writes).toEqual([
      '[host diagnostic fallback] info hitl-decision; approver={"kind":"team","team":"eng"} teams=["a","b"] cause=why none=null cyclic=[object Object]; loggerError=disk full',
    ]);
  });

  it("still writes the fallback line when the diagnostic data itself is hostile", async () => {
    // Enumerating this data throws, so the fallback renders the whole value
    // instead of key=value pairs; the line must still reach stderr.
    const hostile = { get runId(): string { throw new Error("hostile getter"); } };
    const { result, writes } = await withStderrCaptured(() => {
      logWithoutThrowing(
        { info() {}, warn() {}, error() { throw new Error("logger transport failed"); } },
        "error",
        "checkpoint failed",
        hostile,
      );
      return "modeled outcome";
    });

    expect(result).toBe("modeled outcome");
    expect(writes).toEqual([
      "[host diagnostic fallback] error checkpoint failed; [object Object]; loggerError=logger transport failed",
    ]);
  });

  it("never replaces the modeled outcome when the fallback also throws", () => {
    const write = spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr failed"); });
    try {
      expect(() => logWithoutThrowing(
        { info() {}, warn() { throw new Error("logger failed"); }, error() {} },
        "warn",
        "cleanup failed",
        {},
      )).not.toThrow();
    } finally {
      write.mockRestore();
    }
  });
});
