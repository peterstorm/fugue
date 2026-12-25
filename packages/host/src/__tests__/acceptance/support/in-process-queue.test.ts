/**
 * Self-test of the in-process queue backend: when a job is delivered, one drain at
 * a time, and its delivery failures kept and reported at close.
 */

import { describe, expect, test } from "bun:test";
import { createInMemoryBackend } from "@fuguejs/framework";
import type { QueueBackend } from "@fuguejs/framework";
import { createInProcessQueueBackend } from "./in-process-queue.js";

describe("createInProcessQueueBackend", () => {
  type Job = { readonly id: string };
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  test("an enqueued job reaches the started worker after the producer's call returns, not during it", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    let deliver: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
      deliver();
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("job-1", { state: { id: "job-1" }, context: { id: "ctx" } });
    expect(delivered).toEqual([]);
    await reached;
    expect(delivered).toEqual(["job-1"]);
    await backend.close();
  });

  test("a delayed enqueue is not delivered before its delay", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("late", { state: { id: "late" }, context: { id: "ctx" } }, { delayMs: 80 });
    await wait(20);
    expect(delivered).toEqual([]);
    await wait(120);
    expect(delivered).toEqual(["late"]);
    await backend.close();
  });

  test("closing the backend cancels every pending drain", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("cancelled", { state: { id: "cancelled" }, context: { id: "ctx" } }, { delayMs: 20 });
    await backend.close();
    await wait(60);
    expect(delivered).toEqual([]);
  });

  test("one queue's drains run one after another, so the worker's concurrency is never multiplied", async () => {
    const backend = createInProcessQueueBackend();
    let inFlight = 0;
    let maxInFlight = 0;
    const done: string[] = [];
    backend.createWorker<Job, Job>(
      "q",
      async (job) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await wait(15);
        inFlight -= 1;
        done.push(job.data.state.id);
      },
      { concurrency: 1 },
    );
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("a", { state: { id: "a" }, context: { id: "ctx" } });
    await wait(5);
    await queue.enqueue("b", { state: { id: "b" }, context: { id: "ctx" } });
    await queue.enqueue("c", { state: { id: "c" }, context: { id: "ctx" } });
    await wait(120);
    expect(done).toEqual(["a", "b", "c"]);
    expect(maxInFlight).toBe(1);
    await backend.close();
  });

  /** An inner backend whose every drain rejects with `failure`; its workers are the framework's in-memory ones. */
  const failingDrains = (failure: Error): QueueBackend => {
    const workers = createInMemoryBackend();
    return {
      createQueue: () => ({ enqueue: async () => undefined, drain: () => Promise.reject(failure), close: async () => undefined }),
      createWorker: (name, process, opts) => workers.createWorker(name, process, opts),
      close: () => workers.close(),
    };
  };

  test("a timer-fired delivery whose drain fails is kept in deliveryErrors, and the first close rejects with it", async () => {
    const lost = new Error("drain failed");
    const backend = createInProcessQueueBackend(failingDrains(lost));
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("lost", { state: { id: "lost" }, context: { id: "ctx" } });
    await wait(20);
    expect(backend.deliveryErrors).toEqual([lost]);

    const closed = await backend.close().then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(closed instanceof AggregateError)) throw new Error(`expected close to reject with an AggregateError, got ${String(closed)}`);
    expect(closed.errors).toEqual([lost]);
    // Reported once: a repeated close resolves.
    expect(await backend.close()).toBeUndefined();
  });

  test("a drain its caller started rejects to that caller and is no delivery failure", async () => {
    const lost = new Error("drain failed");
    const backend = createInProcessQueueBackend(failingDrains(lost));
    const queue = backend.createQueue<Job, Job>("q");
    await expect(queue.drain()).rejects.toBe(lost);
    expect(backend.deliveryErrors).toEqual([]);
    expect(await backend.close()).toBeUndefined();
  });
});
