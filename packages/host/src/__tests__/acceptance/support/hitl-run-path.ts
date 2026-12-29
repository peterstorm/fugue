/**
 * The HITL run path of one host, as host.ts composes it over its identity
 * wiring: composeHitlRunService on shared infrastructure, its queue worker
 * running service.processRun over an in-process queue that can be held. The
 * brokered and the unbrokered world (hitl-world.ts, unbrokered-world.ts) both
 * stand on it.
 */

import { composeHitlRunService } from "../../../adapters/run-composition.js";
import type { RunContinuityWiring } from "../../../domain/delegated-custody-contract.js";
import type { HostState } from "../../../domain/host-state.js";
import type { HumanReviewNotifierPort } from "../../../hitl/ports.js";
import type { HitlRunService } from "../../../hitl/service.js";
import type { LogPort, SharedInfra } from "../../../ports.js";
import { TENANT_ID } from "./acceptance-world.js";
import type { IdentityWiring } from "./acceptance-world.js";
import { createHeldQueue } from "./hitl-edges.js";
import type { HeldQueue } from "./hitl-edges.js";
import { createSharedInfra } from "./shared-infra.js";

type HitlRunPathOptions = {
  readonly identity: Pick<IdentityWiring<RunContinuityWiring>, "wiring" | "config" | "redis" | "logger" | "tracer">;
  readonly getHostState: () => HostState;
  readonly notifier: HumanReviewNotifierPort;
  readonly audit: LogPort;
};

type HitlRunPath = {
  readonly sharedInfra: SharedInfra;
  readonly queue: HeldQueue;
  readonly service: HitlRunService;
  /** Deliver what is held, then stop the worker and the queue. Idempotent. */
  readonly close: () => Promise<void>;
};

export const composeHitlRunPath = ({ identity, getHostState, notifier, audit }: HitlRunPathOptions): HitlRunPath => {
  const { config, redis, logger, tracer, wiring } = identity;
  const sharedInfra = createSharedInfra({ redis, logger, tracer });
  const queue = createHeldQueue();
  const { service, runQueue } = composeHitlRunService(
    { config, sharedInfra, routedTenant: TENANT_ID, runAuthority: wiring, getHostState, audit },
    queue.backend,
    notifier,
  );
  const worker = runQueue.startWorker(service.processRun, { concurrency: 2 });
  let closed = false;
  return {
    sharedInfra,
    queue,
    service,
    close: async () => {
      if (closed) return;
      closed = true;
      await queue.release();
      await worker.close(0);
      await queue.backend.close();
    },
  };
};
