/**
 * Unit tests for queue-bullmq/job.ts — adaptBullMQJob with mocked BullMQ Job.
 * Verifies error wrapping, updateData/updateProgress/appendEvent behavior.
 * No live Redis required.
 */

import { describe, test, expect, mock } from "bun:test";
import type { Job } from "bullmq";
import type Redis from "ioredis";
import { adaptBullMQJob } from "../queue-bullmq/job.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";
import { T } from "./_transition-helpers.js";

/** Adapt a mocked BullMQ job carrying arbitrary (possibly corrupt) wire data. */
const adaptMock = (data: unknown, opts?: Parameters<typeof adaptBullMQJob>[3]) =>
  adaptBullMQJob(
    createMockJob(data) as unknown as Job<{ state: unknown; context: unknown }>,
    createMockRedis() as unknown as Redis,
    "q",
    opts,
  );

// ---------------------------------------------------------------------------
// Mock BullMQ Job
// ---------------------------------------------------------------------------

function createMockJob(data: unknown) {
  return {
    id: "job-123",
    data,
    updateData: mock(async (_data: unknown) => {}),
    updateProgress: mock(async (_pct: number) => {}),
  };
}

// ---------------------------------------------------------------------------
// Mock Redis
// ---------------------------------------------------------------------------

function createMockRedis(opts?: { scriptLoadThrows?: boolean; evalshaThrows?: boolean }) {
  const scriptResult = "abc123sha";
  return {
    script: mock(async (..._args: unknown[]) => {
      if (opts?.scriptLoadThrows) throw new Error("ECONNREFUSED");
      return scriptResult;
    }),
    evalsha: mock(async (..._args: unknown[]) => {
      if (opts?.evalshaThrows) throw new Error("NOSCRIPT No matching script");
      return "1715200000000-0";
    }),
    eval: mock(async (..._args: unknown[]) => "1715200000000-0"),
  };
}

describe("adaptBullMQJob — unit tests (mocked BullMQ)", () => {
  test("updateData delegates to bullJob.update with serialized state+context", async () => {
    const mockJob = createMockJob({ state: "initial", context: {} });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await job.updateData({ state: "running", context: { foo: "bar" }, transitions: T(7) });

    expect(mockJob.updateData).toHaveBeenCalledTimes(1);
    const callArg = (mockJob.updateData as any).mock.calls[0][0];
    expect(callArg.state).toBe("running");
    expect(callArg.context.foo).toBe("bar");
    expect(callArg.transitions).toBe(7);
  });

  test("updateData wraps BullMQ errors with context", async () => {
    const mockJob = createMockJob({ state: "initial", context: {} });
    mockJob.updateData = mock(async () => { throw new Error("Redis timeout"); });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await expect(job.updateData({ state: "x", context: {}, transitions: GENESIS_TRANSITIONS })).rejects.toThrow(
      /updateData failed.*Redis timeout/,
    );
  });

  test("updateProgress delegates to bullJob.updateProgress", async () => {
    const mockJob = createMockJob({ state: "s", context: {} });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await job.updateProgress(75);

    expect(mockJob.updateProgress).toHaveBeenCalledWith(75);
  });

  test("updateProgress wraps errors with context", async () => {
    const mockJob = createMockJob({ state: "s", context: {} });
    mockJob.updateProgress = mock(async () => { throw new Error("ECONNRESET"); });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await expect(job.updateProgress(50)).rejects.toThrow(
      /updateProgress failed.*ECONNRESET/,
    );
  });

  test("appendEvent performs SCRIPT LOAD + EVALSHA on first call", async () => {
    const mockJob = createMockJob({ state: "s", context: {} });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await job.appendEvent({ type: "wave-done" }, "dedup-key-1");

    expect(mockRedis.script).toHaveBeenCalledTimes(1);
    expect(mockRedis.evalsha).toHaveBeenCalledTimes(1);
    // stream key should be events:test-queue:job-123
    const evalshaArgs = (mockRedis.evalsha as any).mock.calls[0];
    expect(evalshaArgs[0]).toBe("abc123sha"); // sha
    expect(evalshaArgs[2]).toContain("events:test-queue:job-123"); // stream key
  });

  test("appendEvent NOSCRIPT fallback uses inline EVAL", async () => {
    const mockJob = createMockJob({ state: "s", context: {} });
    const mockRedis = createMockRedis({ evalshaThrows: true });
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "test-queue");

    await job.appendEvent({ type: "node-failed" });

    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });

  test("appendEvent wraps Redis errors with stream key context", async () => {
    const mockJob = createMockJob({ state: "s", context: {} });
    const mockRedis = createMockRedis();
    mockRedis.evalsha = mock(async () => { throw new Error("OOM"); });
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "q");

    await expect(job.appendEvent({ type: "start" })).rejects.toThrow(
      /appendEvent failed.*stream.*OOM/,
    );
  });

  test("data property returns deserialized state+context from BullMQ job", () => {
    const mockJob = createMockJob({ state: { kind: "pending" }, context: { outputs: {} } });
    const mockRedis = createMockRedis();
    const job = adaptBullMQJob(mockJob as any, mockRedis as any, "q");

    expect(job.data.state).toEqual({ kind: "pending" });
    expect(job.data.context).toEqual({ outputs: {} });
  });

  test("data restores the persisted transition ordinal", () => {
    expect<number>(adaptMock({ state: "s", context: {}, transitions: 12 }).data.transitions).toBe(12);
  });

  test("data reads a job without a transition ordinal (fresh enqueue or legacy checkpoint) as genesis", () => {
    expect(adaptMock({ state: "s", context: {} }).data.transitions).toBe(GENESIS_TRANSITIONS);
  });

  test("data refuses a present but invalid transition ordinal, with or without a validator", () => {
    const validateData = (raw: unknown) => ({ ok: true as const, value: raw as { state: unknown; context: unknown } });
    const invalid: readonly unknown[] = [-1, 1.5, "3", Number.NaN, null, undefined, Number.MAX_SAFE_INTEGER + 1];
    for (const transitions of invalid) {
      const data = { state: "s", context: {}, transitions };
      expect(() => adaptMock(data).data, `accepted ${String(transitions)}`).toThrow(
        "transitions must be a non-negative safe integer",
      );
      expect(() => adaptMock(data, { validateData }).data, `accepted ${String(transitions)}`).toThrow(
        "corrupt job data",
      );
    }
  });
});
