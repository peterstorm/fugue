// An enqueue is a fresh run: both queue backends write the enqueued state and
// context at the genesis transition ordinal, so the job a worker receives
// starts there, whatever stray `transitions` a caller's envelope carries. A
// caller-supplied ordinal must never seed a new run's dedup keys.
//
// The BullMQ side is pinned twice: a pure unit test over the enqueue codec
// (`enqueuedJobData`, which the queue handle writes) read back through the
// worker's adapter (no Redis), and a Redis-gated end-to-end test through a
// real worker (`REDIS_URL`).

import { describe, it, expect } from "bun:test";
import type { Job } from "bullmq";
import type Redis from "ioredis";
import { createInMemoryBackend } from "../queue/index.js";
import { createBullMQBackend } from "../queue-bullmq/adapter.js";
import { adaptBullMQJob, enqueuedJobData } from "../queue-bullmq/job.js";
import type { JobLike } from "../state-machine/types.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";

type S = { readonly kind: string };
type C = { readonly n: number };

/** An envelope from an untyped caller that smuggles an ordinal into an enqueue. */
const strayEnvelope = (): { state: S; context: C } =>
  ({ state: { kind: "pending" }, context: { n: 1 }, transitions: 5 }) as unknown as { state: S; context: C };

const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("createInMemoryBackend — enqueue starts a fresh run at genesis", () => {
  it("drops a stray transitions field from the enqueued envelope", async () => {
    const backend = createInMemoryBackend();
    const seen: Array<JobLike<S, unknown, C>["data"]> = [];
    const queue = backend.createQueue<S, C>("genesis-q");
    backend.createWorker<S, C>("genesis-q", async (job) => {
      seen.push(job.data);
    });

    await queue.enqueue("j1", strayEnvelope());
    await queue.drain();

    expect(seen).toEqual([{ state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS }]);
  });
});

describe("BullMQ enqueue codec — enqueue starts a fresh run at genesis (no Redis)", () => {
  it("writes state and context at the genesis ordinal, dropping a stray one, and the worker's job reads it", () => {
    const written = enqueuedJobData<S, C>(strayEnvelope());
    expect(written).toEqual({ state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS });

    // The bytes BullMQ stores are what the worker's adapter reads back.
    const bullJob = { id: "j1", data: written } as unknown as Job<{ state: S; context: C }>;
    const job = adaptBullMQJob<S, C>(bullJob, {} as unknown as Redis, "genesis-q");
    expect(job.data).toEqual({ state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS });
  });

  it("tags Map context for JSON, and the worker's adapter restores it at genesis", () => {
    type MapCtx = { readonly outputs: Map<string, number> };
    const written = enqueuedJobData<S, MapCtx>({ state: { kind: "pending" }, context: { outputs: new Map([["a", 1]]) } });
    const stored: unknown = JSON.parse(JSON.stringify(written));
    const bullJob = { id: "j2", data: stored } as unknown as Job<{ state: S; context: MapCtx }>;
    const job = adaptBullMQJob<S, MapCtx>(bullJob, {} as unknown as Redis, "genesis-q");
    expect(job.data.context.outputs).toEqual(new Map([["a", 1]]));
    expect(job.data.transitions).toBe(GENESIS_TRANSITIONS);
  });
});

const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!REDIS_URL)("createBullMQBackend — enqueue starts a fresh run at genesis (Redis)", () => {
  it("a worker reads the genesis ordinal for an envelope enqueued with a stray one", async () => {
    const backend = createBullMQBackend(REDIS_URL ?? "");
    const queueName = `genesis-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const seen: Array<JobLike<S, unknown, C>["data"]> = [];
    const queue = backend.createQueue<S, C>(queueName);
    backend.createWorker<S, C>(queueName, async (job) => {
      seen.push(job.data);
    });
    try {
      await queue.enqueue("j1", strayEnvelope());
      await waitFor(() => seen.length > 0);
      expect(seen).toEqual([{ state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS }]);
    } finally {
      await queue.drain();
      await backend.close();
    }
  });
});
