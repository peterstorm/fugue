/**
 * A run parked awaiting re-authorization, and the runs routes that serve it:
 * the rig the INV-4 (custody-release), INV-5 (delegated-audience) and INV-7
 * (custody-reestablishment) matrices judge one HITL service with. A change to
 * how a run is parked, or to the routes a parked run is served by, is made
 * here once.
 *
 *   - parkRun: the run store's real LC-2 writes, in a worker's order: the
 *     record created queued (unless the service already started it), the
 *     lease taken, then running, then awaiting-reauthorization. Every write
 *     is required to succeed, so a refused one fails the row at the step
 *     that refused it.
 *   - unreachedPort: a collaborator a row's path must never reach. Any method
 *     call fails the row; a recorder hears it first.
 *   - hitlServiceOf: the one construction of the real HITL service the
 *     matrices share. Every collaborator a row does not drive is unreached;
 *     a row overrides only what its path reaches, so a dependency the service
 *     gains is threaded through here once.
 *   - runsAppOver: GET /runs/:runId, its approval and its re-authorization
 *     over the service, as the router mounts them, for one caller.
 */

import type { DagId, RunId } from "@fuguejs/framework";
import { Hono } from "hono";
import type { AuthIdentity, Team } from "../../domain/auth.js";
import type { RunAuthority } from "../../domain/run-authority-contract.js";
import type { RunLease, RunStorePort } from "../../hitl/ports.js";
import type { WorkerStatusUpdate } from "../../hitl/run-status.js";
import { createHitlRunService } from "../../hitl/service.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { HitlRunAuthority } from "../../hitl/run-service-contract.js";
import { tryRunTimestampMs } from "../../hitl/types.js";
import type { HostEnv } from "../../http/env.js";
import { createApproveRunHandler, createGetRunHandler, createReauthorizeRunHandler } from "../../http/handlers/runs.js";
import { required } from "./delegation-fixtures.js";

/** The status a parked run is written to: awaiting re-authorization at a node, for a capability, for a reason. */
export type AwaitingReauthorization = Extract<WorkerStatusUpdate, { readonly kind: "awaiting-reauthorization" }>;

/** A fresh run's record as parkRun creates it: queued, no input, an empty checkpoint, created and last updated at `atMs`. */
export type QueuedRun = {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly authority: RunAuthority;
  readonly atMs: number;
};

export type ParkedRunSpec = {
  readonly runStore: Pick<RunStorePort, "create" | "setStatus">;
  /** The record to create first; absent for a run the service already started. */
  readonly create?: QueuedRun;
  /** The parking worker's lease on the run, taken after any create. */
  readonly lease: () => RunLease | Promise<RunLease>;
  readonly parked: AwaitingReauthorization;
};

/** Parks a run through the store's real LC-2 writes: created queued (if asked), leased, running, then `parked`. */
export const parkRun = async ({ runStore, create, lease, parked }: ParkedRunSpec): Promise<void> => {
  if (create !== undefined) {
    const at = required(tryRunTimestampMs(create.atMs), "run timestamp");
    required(
      await runStore.create({
        runId: create.runId,
        dagId: create.dagId,
        ownerTeam: create.ownerTeam,
        input: null,
        authority: create.authority,
        status: { kind: "queued" },
        checkpoint: "{}",
        createdAtMs: at,
        updatedAtMs: at,
      }),
      "queued run record",
    );
  }
  const parking = await lease();
  required(await runStore.setStatus(parking, { kind: "running" }), "running status");
  required(await runStore.setStatus(parking, parked), "parked status");
};

/** A collaborator the row's path never reaches: any method call fails the row, after the recorder hears `<port>.<method>`. */
export const unreachedPort = <P extends object>(port: string, onReach: (call: string) => void = () => {}): P =>
  new Proxy({} as P, {
    get: (_target, method) => () => {
      const call = `${port}.${String(method)}`;
      onReach(call);
      throw new Error(`${call} reached`);
    },
  });

/** A single collaborator call the row's path never reaches: calling it fails the row, after the recorder hears `call`. */
export const unreachedCall =
  (call: string, onReach: (call: string) => void = () => {}) =>
  (): never => {
    onReach(call);
    throw new Error(`${call} reached`);
  };

/** Everything createHitlRunService takes. */
type HitlServiceDeps = Parameters<typeof createHitlRunService>[0];

/**
 * A row's HITL service: the store, clock, run TTL and tenant every service
 * needs, then only the collaborators (or run-authority members) its path
 * reaches. Every other one is unreached.
 */
export type HitlServiceRig = Pick<HitlServiceDeps, "runStore" | "clock" | "runTtl" | "tenant"> &
  Partial<Omit<HitlServiceDeps, "runAuthority">> & { readonly runAuthority?: Partial<HitlRunAuthority> };

/** The real HITL service over a row's rig: each collaborator the rig leaves out fails the row on its first call. */
export const hitlServiceOf = ({ runAuthority = {}, ...rig }: HitlServiceRig): HitlRunService =>
  createHitlRunService({
    runQueue: unreachedPort("runQueue"),
    decisions: unreachedPort("decisions"),
    notifier: unreachedPort("notifier"),
    executor: unreachedPort("executor"),
    audit: { info: () => {}, warn: () => {}, error: () => {} },
    ...rig,
    runAuthority: {
      lifecycle: unreachedPort("runAuthority.lifecycle"),
      verifyReauthorization: unreachedCall("runAuthority.verifyReauthorization"),
      delegatedAudience: unreachedCall("runAuthority.delegatedAudience"),
      ...runAuthority,
    },
  });

/** The runs routes over `service` as the router mounts them, every request authenticated as `identity`. */
export const runsAppOver = (service: HitlRunService, identity: AuthIdentity): Hono<HostEnv> => {
  const app = new Hono<HostEnv>();
  app.use("*", async (c, next) => {
    c.set("authIdentity", identity);
    await next();
  });
  app.get("/runs/:runId", createGetRunHandler({ hitl: service }));
  app.post("/runs/:runId/approve", createApproveRunHandler({ hitl: service }));
  app.post("/runs/:runId/delegation", createReauthorizeRunHandler({ hitl: service }));
  return app;
};
