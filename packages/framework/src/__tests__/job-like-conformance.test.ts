// job-like-conformance.test.ts — ONE test surface for the JobLike seam.
//
// Three shipped adapters implement `JobLike`: the in-memory job
// (`createInMemoryJob`), the file job (`createFileJob`) and the BullMQ job
// (`adaptBullMQJob`). The kernel relies on two contracts from every one of
// them, and this suite runs both over all three:
//
// 1. The checkpoint contract. A fresh job reads the genesis transition
//    ordinal; `updateData` commits `{ state, context, transitions }` and `data`
//    reads the committed ordinal back; `updateData` REFUSES a checkpoint whose
//    ordinal is absent or invalid, and the refusal leaves the committed
//    checkpoint as it was, so an untyped caller can never reset a run's
//    ordinal to genesis.
//
// 2. The appendEvent dedup contract (ADR 0014, last-seen-only). Keyless
//    appends never dedup, distinct keys are all appended, and an append whose
//    key repeats the NEWEST entry's key is dropped: that is the crash-window
//    re-derivation (a crash between `appendEvent` and `updateData` restarts at
//    the same ordinal and re-derives the same key). This is the canonical
//    contract the kernel relies on.
//
//    Dropping an OLDER repeated key is adapter-defined, not part of the
//    contract: ordinal keys of distinct committed transitions never collide,
//    so only a non-deterministic executor re-deriving a different event at the
//    same ordinal across two crashes (A, then B, then A again) can produce one.
//    The in-memory and file jobs drop it (they remember every key); the BullMQ
//    job appends it (it compares the newest entry only). Each adapter declares
//    which, and the suite pins the declaration, so the divergence cannot grow
//    silently.
//
// The BullMQ job's checkpoint contract runs over a stub BullMQ job; its event
// log needs a real Redis Stream, so its dedup block runs only with REDIS_URL.

import { describe, it, expect, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "bullmq";
import Redis from "ioredis";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { createFileJob, readFileEvents } from "../file.js";
import { adaptBullMQJob, enqueuedJobData } from "../queue-bullmq/job.js";
import { createRedisStreamReader } from "../queue-bullmq/event-log.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";
import type { JobLike, KernelCheckpoint } from "../state-machine/types.js";
import { T } from "./_transition-helpers.js";

type S = { readonly kind: string };
type C = { readonly n: number };

const SEED = { state: { kind: "pending" }, context: { n: 0 } } as const;

/** What happens when a key repeats an entry OLDER than the newest one (A, B, A). */
type OlderKeyRepeated = "dropped" | "appended";

interface OpenedJob {
  readonly job: JobLike<S, unknown, C>;
  /** The events the adapter durably recorded, in append order. */
  readonly recordedEvents: () => Promise<readonly unknown[]>;
}

interface AdapterUnderTest {
  readonly name: string;
  readonly open: () => OpenedJob;
  readonly olderKeyRepeated: OlderKeyRepeated;
}

const runDirectories: string[] = [];
afterEach(() => {
  for (const directory of runDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const inMemoryAdapter: AdapterUnderTest = {
  name: "createInMemoryJob",
  olderKeyRepeated: "dropped",
  open: () => {
    const job = createInMemoryJob<S, C>(SEED);
    return { job, recordedEvents: async () => job.events.map(({ event }) => event) };
  },
};

const fileAdapter: AdapterUnderTest = {
  name: "createFileJob",
  olderKeyRepeated: "dropped",
  open: () => {
    const directory = mkdtempSync(join(tmpdir(), "job-like-conformance-"));
    runDirectories.push(directory);
    const job = createFileJob<S, C>({ directory, initial: SEED });
    return {
      job,
      recordedEvents: async () => {
        const recorded = readFileEvents(directory);
        if (!recorded.ok) throw new Error(`the run's event log is unreadable: ${recorded.error.kind}`);
        return recorded.value.map(({ event }) => event);
      },
    };
  },
};

/**
 * A stand-in BullMQ job: it holds the data BullMQ would store, seeded by the
 * real enqueue codec, and `updateData` replaces it as BullMQ does.
 */
const stubBullJob = (id: string): Job<{ state: S; context: C }> => {
  const stub = {
    id,
    data: enqueuedJobData<S, C>(SEED),
    async updateData(data: unknown): Promise<void> {
      stub.data = data;
    },
    async updateProgress(): Promise<void> {},
  };
  return stub as unknown as Job<{ state: S; context: C }>;
};

/** The BullMQ job over a stub BullMQ job and the given Redis (a stub when no stream is touched). */
const bullMQAdapter = (redis: Redis, queueName: string): AdapterUnderTest => ({
  name: "adaptBullMQJob",
  olderKeyRepeated: "appended",
  open: () => {
    const jobId = `job-${Math.random().toString(36).slice(2, 10)}`;
    const job = adaptBullMQJob<S, C>(stubBullJob(jobId), redis, queueName);
    const reader = createRedisStreamReader(redis);
    return {
      job,
      recordedEvents: async () => (await reader.readEvents(queueName, jobId)).map(({ event }) => event),
    };
  },
});

/** A Redis no stream operation reaches: the checkpoint contract never touches the event log. */
const noStreamRedis = {} as unknown as Redis;

// ---------------------------------------------------------------------------
// 1. The checkpoint contract — every adapter
// ---------------------------------------------------------------------------

/** Checkpoints an untyped caller can hand `updateData`, each without a valid ordinal. */
const invalidCommits: ReadonlyArray<readonly [string, unknown]> = [
  ["absent", { state: { kind: "later" }, context: { n: 9 } }],
  ["undefined", { state: { kind: "later" }, context: { n: 9 }, transitions: undefined }],
  ["negative", { state: { kind: "later" }, context: { n: 9 }, transitions: -1 }],
  ["fractional", { state: { kind: "later" }, context: { n: 9 }, transitions: 1.5 }],
  ["string", { state: { kind: "later" }, context: { n: 9 }, transitions: "3" }],
  ["NaN", { state: { kind: "later" }, context: { n: 9 }, transitions: Number.NaN }],
  ["null", { state: { kind: "later" }, context: { n: 9 }, transitions: null }],
  ["unsafe", { state: { kind: "later" }, context: { n: 9 }, transitions: Number.MAX_SAFE_INTEGER + 1 }],
];

for (const adapter of [inMemoryAdapter, fileAdapter, bullMQAdapter(noStreamRedis, "conformance-checkpoint")]) {
  describe(`JobLike conformance — checkpoint contract (${adapter.name})`, () => {
    it("a fresh job reads its seed at the genesis ordinal", () => {
      const { job } = adapter.open();
      expect(job.data).toEqual({ ...SEED, transitions: GENESIS_TRANSITIONS });
    });

    it("updateData commits the checkpoint and data reads its ordinal back", async () => {
      const { job } = adapter.open();
      const committed: KernelCheckpoint<S, C> = { state: { kind: "running" }, context: { n: 3 }, transitions: T(3) };
      await job.updateData(committed);
      expect(job.data).toEqual(committed);
    });

    it.each(invalidCommits)("refuses a checkpoint whose ordinal is %s, leaving the committed one in place", async (_label, untyped) => {
      const { job } = adapter.open();
      const committed: KernelCheckpoint<S, C> = { state: { kind: "running" }, context: { n: 3 }, transitions: T(3) };
      await job.updateData(committed);

      await expect(job.updateData(untyped as KernelCheckpoint<S, C>)).rejects.toThrow("transitions");
      // The run's ordinal was never reset to genesis, nor its state replaced.
      expect(job.data).toEqual(committed);
    });
  });
}

// ---------------------------------------------------------------------------
// 2. The appendEvent dedup contract — every adapter with an event log
// ---------------------------------------------------------------------------

const describeDedupContract = (adapter: AdapterUnderTest): void => {
  describe(`JobLike conformance — appendEvent dedup contract (${adapter.name})`, () => {
    it("keyless appends never dedup", async () => {
      const { job, recordedEvents } = adapter.open();
      await job.appendEvent({ type: "A" });
      await job.appendEvent({ type: "A" });
      expect(await recordedEvents()).toEqual([{ type: "A" }, { type: "A" }]);
    });

    it("distinct keys are all appended", async () => {
      const { job, recordedEvents } = adapter.open();
      await job.appendEvent({ type: "A" }, "k1");
      await job.appendEvent({ type: "B" }, "k2");
      await job.appendEvent({ type: "C" }, "k3");
      expect(await recordedEvents()).toEqual([{ type: "A" }, { type: "B" }, { type: "C" }]);
    });

    it("an append whose key repeats the newest entry's is dropped (the crash-window re-derivation)", async () => {
      const { job, recordedEvents } = adapter.open();
      await job.appendEvent({ type: "A" }, "k1");
      await job.appendEvent({ type: "A" }, "k1");
      expect(await recordedEvents()).toEqual([{ type: "A" }]);
    });

    it(`an append whose key repeats an OLDER entry's is ${adapter.olderKeyRepeated} (adapter-defined, declared)`, async () => {
      const { job, recordedEvents } = adapter.open();
      await job.appendEvent({ type: "A" }, "k1");
      await job.appendEvent({ type: "B" }, "k2");
      await job.appendEvent({ type: "A" }, "k1");
      const expected = adapter.olderKeyRepeated === "dropped"
        ? [{ type: "A" }, { type: "B" }]
        : [{ type: "A" }, { type: "B" }, { type: "A" }];
      expect(await recordedEvents()).toEqual(expected);
    });
  });
};

describeDedupContract(inMemoryAdapter);
describeDedupContract(fileAdapter);

const REDIS_URL = process.env.REDIS_URL;
const liveRedis = REDIS_URL === undefined ? undefined : new Redis(REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: true });
const liveQueueName = `conformance-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

afterAll(async () => {
  if (liveRedis === undefined) return;
  const keys = await liveRedis.keys(`events:${liveQueueName}:*`);
  if (keys.length > 0) await liveRedis.del(...keys);
  await liveRedis.quit();
});

if (liveRedis !== undefined) {
  describeDedupContract(bullMQAdapter(liveRedis, liveQueueName));
} else {
  describe.skip("JobLike conformance — appendEvent dedup contract (adaptBullMQJob, needs REDIS_URL)", () => {
    it("runs only against a live Redis Stream", () => {});
  });
}
