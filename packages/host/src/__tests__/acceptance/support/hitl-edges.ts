/** Decorated edges of the HITL world: a queue that can be held, and a notifier that fans out. */

import type { QueueBackend } from "@fuguejs/framework";
import type { RunDagDeps } from "../../../http/handlers/run-dag.js";
import type { HumanReviewNotifierPort } from "../../../hitl/ports.js";
import type { RunNotification } from "../../../hitl/types.js";
import { createInProcessQueueBackend } from "./in-process-queue.js";
import type { GraphRequest, GraphResponse } from "../../../adapters/graph-capability.js";

/** One Graph request a handle made, as the Graph transport captured it: its method, URL and the bearer it presented. */
export type GraphCall = GraphRequest;

export type HeldQueue = {
  readonly backend: QueueBackend;
  readonly hold: () => void;
  readonly isHeld: () => boolean;
  readonly release: () => Promise<void>;
  /**
   * Quiescence: resolves once every job handed to the backend so far, delayed
   * ones included, has been processed, and every job those enqueued in turn.
   * Each queue is drained until a round enqueues nothing; held jobs stay held.
   * A negative assertion ("exactly one notice") made after it sees every
   * delivery the run could still make, never a fixed interval's worth.
   */
  readonly settle: () => Promise<void>;
};

/** Drain rounds settle allows before it reports a queue that never goes quiet. */
const SETTLE_ROUNDS = 50;

/** The in-process QueueBackend with a delivery gate: while held, enqueues wait and are delivered on release. */
export const createHeldQueue = (): HeldQueue => {
  const inner = createInProcessQueueBackend();
  let held: (() => Promise<void>)[] | undefined;
  const drains: (() => Promise<void>)[] = [];
  let delivered = 0;
  const backend: QueueBackend = {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      drains.push(() => handle.drain());
      return {
        ...handle,
        enqueue: async (id, data, enqueueOpts) => {
          if (held === undefined) {
            delivered += 1;
            return handle.enqueue(id, data, enqueueOpts);
          }
          held.push(async () => {
            delivered += 1;
            await handle.enqueue(id, data, enqueueOpts);
          });
        },
        drain: () => handle.drain(),
        close: () => handle.close(),
      };
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    close: () => inner.close(),
  };
  return {
    backend,
    hold: () => {
      held ??= [];
    },
    isHeld: () => held !== undefined,
    release: async () => {
      const pending = held ?? [];
      held = undefined;
      for (const deliver of pending) await deliver();
    },
    settle: async () => {
      for (let round = 0; round < SETTLE_ROUNDS; round++) {
        const before = delivered;
        for (const drain of drains) await drain();
        if (delivered === before) return;
      }
      throw new Error(`the HITL queue never went quiet: jobs were still being enqueued after ${SETTLE_ROUNDS} drain rounds`);
    },
  };
};

type NotifyAnswer = Awaited<ReturnType<HumanReviewNotifierPort["notify"]>>;

/**
 * Both production renderers behind the one notifier the composition takes:
 * each notification is recorded as handed over, then handed to every renderer
 * in order; the first renderer's failure, if any, is the answer. Every port
 * method is implemented here at its own type, so a method added to, removed
 * from or retyped on HumanReviewNotifierPort fails to compile.
 */
export const fanOutNotifier = (
  renderers: readonly [HumanReviewNotifierPort, ...HumanReviewNotifierPort[]],
  notifications: RunNotification[],
): Required<HumanReviewNotifierPort> => ({
  notify: async (notification) => {
    notifications.push(notification);
    const [first, ...rest] = renderers;
    const answers: [NotifyAnswer, ...NotifyAnswer[]] = [await first.notify(notification)];
    for (const renderer of rest) answers.push(await renderer.notify(notification));
    return answers.find((a) => !a.ok) ?? answers[0];
  },
  showDecision: async (decided) => {
    for (const renderer of renderers) await renderer.showDecision?.(decided);
  },
  showExpired: async (gate) => {
    for (const renderer of renderers) await renderer.showExpired?.(gate);
  },
  showCancelled: async (gate) => {
    for (const renderer of renderers) await renderer.showCancelled?.(gate);
  },
});

/** The sync path's two hops: a HITL DAG never takes them, so reaching either fails the testcase. */
export const syncPathUnreached = (): Pick<RunDagDeps, "createContext" | "executeDag"> => {
  const unreached = async (): Promise<never> => {
    throw new Error("a HITL DAG must fork to the HITL run service, never the sync path");
  };
  return { createContext: unreached, executeDag: unreached };
};

/** How Graph answers the CT-3 handles: a GET reads a site, a POST sends mail. */
export const siteAndMailAnswer = (req: GraphRequest): GraphResponse =>
  req.method === "GET" ? { status: 200, json: { displayName: "Acme site" } } : { status: 202, json: {} };
