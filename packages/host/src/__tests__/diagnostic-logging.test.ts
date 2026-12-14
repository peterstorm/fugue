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
