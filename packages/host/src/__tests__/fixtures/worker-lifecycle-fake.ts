import { ok } from "@fuguejs/framework";
import type { WorkerLifecyclePort } from "../../supervisor/lifecycle/spawn-port.js";

/** No tenant has a run with something to do. */
export const noRunWork = async () => ok(false);

/** A real lifecycle's surroundings when nothing is wrong: workers are ready at once, and no run is unfinished. */
export const quietWorkers = { probe: async () => true, hasRunWork: noRunWork };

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
  startNeededWorkers: async () => [],
  stopSpawning: () => {},
  ...behaviour,
});
