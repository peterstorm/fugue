import { ok } from "@fuguejs/framework";
import type { WorkerLifecyclePort } from "../../supervisor/lifecycle/spawn-port.js";

/** Every operation succeeds and does nothing, except how a worker is found, which each test states. */
export const fakeWorkerLifecycle = (
  behaviour: Pick<WorkerLifecyclePort, "ensureWorker"> & Partial<WorkerLifecyclePort>,
): WorkerLifecyclePort => ({
  drain: async () => ok(undefined),
  evict: async () => ok(undefined),
  onCrash: async () => ok(undefined),
  reconcileReadopt: async () => ok({ adopted: [], pruned: [] }),
  liveWorkerCount: () => 0,
  idleEvictSweep: async () => [],
  livenessSweep: async () => [],
  stopSpawning: () => {},
  ...behaviour,
});
