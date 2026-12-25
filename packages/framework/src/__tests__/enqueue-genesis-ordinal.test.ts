// An enqueue is a fresh run: both queue backends write the enqueued state and
// context at the genesis transition ordinal, so the job a worker receives
// starts there, whatever stray `transitions` a caller's envelope carries. A
// caller-supplied ordinal must never seed a new run's dedup keys.
//
// The BullMQ side is pinned three times, two of them without Redis: the
// enqueue codec (`enqueuedJobData`) read back through the worker's adapter;
// the queue handle (`queueHandleOver`) over a plain fake queue, proving an
// enqueue writes through that codec; and a Redis-gated end-to-end test
// through a real worker (`REDIS_URL`).

import { describe, it, expect } from "bun:test";
import type { Job, JobsOptions } from "bullmq";
import type Redis from "ioredis";
import { createInMemoryBackend } from "../queue/index.js";
import { createBullMQBackend } from "../queue-bullmq/adapter.js";
import { adaptBullMQJob, enqueuedJobData } from "../queue-bullmq/job.js";
import { queueHandleOver, type BullQueuePort } from "../queue-bullmq/queue-handle.js";
import type { JobLike } from "../state-machine/types.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";

type S = { readonly kind: string };
type C = { readonly n: number };

/** An envelope from an untyped caller that smuggles an ordinal into an enqueue. */
const strayEnvelope = (): { state: S; context: C } =>
  ({ state: { kind: "pending" }, context: { n: 1 }, transitions: 5 }) as unknown as { state: S; context: C };

type AddedJob = { readonly id: string; readonly data: unknown; readonly opts: JobsOptions };

/** A plain fake BullMQ queue: records every add, or refuses each with `refusal`. */
const recordingQueue = (refusal?: Error): BullQueuePort & { readonly added: readonly AddedJob[] } => {
  const added: AddedJob[] = [];
  return {
    added,
    add: async (id, data, opts) => {
      if (refusal !== undefined) throw refusal;
      added.push({ id, data, opts });
    },
    drain: async () => {},
    close: async () => {},
  };
};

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

  it("the queue handle writes what an enqueue hands it through the codec: genesis ordinal, stray one dropped, options mapped", async () => {
    const queue = recordingQueue();
    await queueHandleOver<S, C>(queue, "genesis-q").enqueue("j1", strayEnvelope(), {
      priority: 2,
      delayMs: 50,
      attempts: 3,
      jobId: "dedup-j1",
    });

    expect(queue.added).toEqual([
      {
        id: "j1",
        data: { state: { kind: "pending" }, context: { n: 1 }, transitions: GENESIS_TRANSITIONS },
        opts: { priority: 2, delay: 50, attempts: 3, jobId: "dedup-j1" },
      },
    ]);
  });

  // BullMQ copies these options over the queue's defaults, so a present `attempts: undefined` erases `defaultAttempts`.
  it("the queue handle hands BullMQ only the options the caller set", async () => {
    const queue = recordingQueue();
    const handle = queueHandleOver<S, C>(queue, "genesis-q");
    await handle.enqueue("j1", strayEnvelope());
    await handle.enqueue("j2", strayEnvelope(), { delayMs: 50 });

    expect(queue.added.map(({ opts }) => Object.entries(opts))).toEqual([[], [["delay", 50]]]);
  });

  it("the queue handle names the queue and job of a refused enqueue, keeping BullMQ's error as the cause", async () => {
    const refusal = new Error("connection refused");
    const queue = recordingQueue(refusal);

    const enqueued = queueHandleOver<S, C>(queue, "genesis-q").enqueue("j1", strayEnvelope());

    await expect(enqueued).rejects.toThrow('[BullMQ] enqueue failed for queue "genesis-q" job "j1": connection refused');
    await enqueued.catch((error: unknown) => expect(error instanceof Error ? error.cause : undefined).toBe(refusal));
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
