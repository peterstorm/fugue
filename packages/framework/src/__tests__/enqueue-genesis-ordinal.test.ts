// An enqueue is a fresh run: both queue backends write only the enqueued
// state and context, so the job a worker receives starts at the genesis
// transition ordinal, whatever stray `transitions` a caller's envelope
// carries. A caller-supplied ordinal must never seed a new run's dedup keys.
//
// The BullMQ side is pinned twice: a pure unit test over the queue handle
// with a fake BullMQ queue (no Redis), and a Redis-gated end-to-end test
// through a real worker (`REDIS_URL`).

import { describe, it, expect, mock } from "bun:test";
import type { Job } from "bullmq";
import type Redis from "ioredis";
import { createInMemoryBackend } from "../queue/index.js";
import { __queueHandleFor, createBullMQBackend } from "../queue-bullmq/adapter.js";
import { adaptBullMQJob } from "../queue-bullmq/job.js";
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

describe("BullMQ queue handle — enqueue starts a fresh run at genesis (fake queue, no Redis)", () => {
  it("writes only state and context, so the worker's job reads the genesis ordinal", async () => {
    const add = mock(async (_name: string, _data: unknown, _opts: unknown) => undefined);
    const fakeQueue = { add } as unknown as Parameters<typeof __queueHandleFor>[0];

    await __queueHandleFor<S, C>(fakeQueue, "genesis-q").enqueue("j1", strayEnvelope());

    expect(add).toHaveBeenCalledTimes(1);
    const written: unknown = add.mock.calls[0]?.[1];
    expect(written).toEqual({ state: { kind: "pending" }, context: { n: 1 } });

    // The bytes BullMQ stores are what the worker's adapter reads back.
    const bullJob = { id: "j1", data: written } as unknown as Job<{ state: S; context: C }>;
    const job = adaptBullMQJob<S, C>(bullJob, {} as unknown as Redis, "genesis-q");
    expect(job.data).toEqual({ state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS });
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
