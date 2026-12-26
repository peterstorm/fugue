// bullmq-unrecorded-ordinal.test.ts — BullMQ job data with no recorded
// transition ordinal reads as genesis, and says so.
//
// Every job data the BullMQ adapter writes records an ordinal (the enqueue
// codec and every checkpoint), so data without one is either legacy (written
// before ordinals were persisted) or data that LOST its ordinal. A resumed
// slice of the latter re-derives dedup keys earlier slices logged, and the
// adapter would drop those events as duplicates. The read cannot tell the two
// apart, so it reports the unrecorded ordinal through the framework logger,
// once per adapted job, instead of defaulting silently. A present but invalid
// ordinal stays a refusal.

import { afterEach, describe, expect, it } from "bun:test";
import type { Job } from "bullmq";
import type Redis from "ioredis";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import { adaptBullMQJob, enqueuedJobData } from "../queue-bullmq/job.js";
import { GENESIS_TRANSITIONS } from "../state-machine/transition-ordinal.js";

type S = { readonly kind: string };
type C = { readonly n: number };

const noStreamRedis = {} as unknown as Redis;

const bullJobWith = (data: unknown): Job<{ state: S; context: C }> =>
  ({ id: "legacy-job", data }) as unknown as Job<{ state: S; context: C }>;

/** Install a logger that records every warning, and return the record. */
const recordWarnings = (): string[] => {
  const warnings: string[] = [];
  setFrameworkLogger({ debug() {}, info() {}, error() {}, warn: (msg) => warnings.push(msg) });
  return warnings;
};

afterEach(() => __resetFrameworkLogger());

describe("adaptBullMQJob — job data with no recorded transition ordinal", () => {
  it("reads as genesis and warns once per adapted job, naming the queue and job", () => {
    const warnings = recordWarnings();
    const job = adaptBullMQJob<S, C>(bullJobWith({ state: { kind: "running" }, context: { n: 4 } }), noStreamRedis, "legacy-q");

    expect(job.data).toEqual({ state: { kind: "running" }, context: { n: 4 }, transitions: GENESIS_TRANSITIONS });
    expect(job.data.transitions).toBe(GENESIS_TRANSITIONS);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('queue "legacy-q" job "legacy-job"');
    expect(warnings[0]).toContain("records no transition ordinal");
  });

  it("each adapted job reports its own unrecorded ordinal", () => {
    const warnings = recordWarnings();
    const legacy = { state: { kind: "running" }, context: { n: 4 } };
    void adaptBullMQJob<S, C>(bullJobWith(legacy), noStreamRedis, "legacy-q").data;
    void adaptBullMQJob<S, C>(bullJobWith(legacy), noStreamRedis, "legacy-q").data;
    expect(warnings).toHaveLength(2);
  });

  it("job data the adapter wrote records its ordinal, so reading it warns nothing", () => {
    const warnings = recordWarnings();
    const job = adaptBullMQJob<S, C>(bullJobWith(enqueuedJobData<S, C>({ state: { kind: "pending" }, context: { n: 0 } })), noStreamRedis, "fresh-q");
    expect(job.data.transitions).toBe(GENESIS_TRANSITIONS);
    expect(warnings).toEqual([]);
  });

  it("a present but invalid ordinal is refused, never read as genesis", () => {
    const warnings = recordWarnings();
    const job = adaptBullMQJob<S, C>(bullJobWith({ state: { kind: "running" }, context: { n: 4 }, transitions: -2 }), noStreamRedis, "corrupt-q");
    expect(() => job.data).toThrow(/corrupt job data for queue "corrupt-q" job "legacy-job": transitions must be a non-negative safe integer/);
    expect(warnings).toEqual([]);
  });

  it("a checkpoint without an ordinal is not written, and the refusal names the job and the reason", async () => {
    const written: unknown[] = [];
    const bullJob = Object.assign(bullJobWith({}), { updateData: async (data: unknown) => { written.push(data); } });
    const job = adaptBullMQJob<S, C>(bullJob as unknown as Job<{ state: S; context: C }>, noStreamRedis, "write-q");
    await expect(job.updateData({ state: { kind: "running" }, context: { n: 4 } } as never)).rejects.toThrow(
      'updateData refused for queue "write-q" job "legacy-job": transitions must be a non-negative safe integer, got undefined',
    );
    expect(written).toEqual([]);
  });
});
