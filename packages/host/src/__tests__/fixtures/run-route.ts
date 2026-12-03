/**
 * The run route (`POST /dags/:id/run`, http/handlers/run-dag.ts) mounted on
 * its own, as the router mounts it: a ready host state and an authenticated
 * identity in the context, then the real handler over the row's deps. Rows
 * state only what they vary: the deps, the registered DAGs, the identity, any
 * routes or middleware of their own, and the request. Every suite that crosses
 * the run route's context contract mounts it here, so a change to that
 * contract is made once.
 */

import { Hono } from "hono";
import type { AuthIdentity } from "../../domain/auth.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze, type RegisteredDag } from "../../domain/registry.js";
import type { HostEnv } from "../../http/env.js";
import { createRunDagHandler, type RunDagDeps } from "../../http/handlers/run-dag.js";

/** A host that has synced `dags` at `at`, under the first DAG's commit. */
export const readyHostState = (dags: readonly [RegisteredDag, ...RegisteredDag[]], at: number = Date.now()): HostState => ({
  phase: "ready",
  registry: freeze(dags, dags[0].sha, at),
  lastSyncAt: at,
  lastSyncSha: dags[0].sha,
});

/** A row's additions to the mount: its own middleware or the routes beside the run route (the runs handlers). */
export type RouteMountExtension = (app: Hono<HostEnv>) => void;

/**
 * The run route over `deps`, serving `state` to `identity` (the admin by
 * default; `null`: no authenticated identity reached the handler). `extend`
 * runs after the context is set and before the run route is mounted, so a
 * middleware it adds sees the request first.
 */
export const runRouteApp = (
  deps: RunDagDeps,
  state: HostState,
  identity: AuthIdentity | null = { kind: "admin" },
  extend: RouteMountExtension = () => {},
): Hono<HostEnv> => {
  const app = new Hono<HostEnv>();
  app.use("*", async (c, next) => {
    c.set("hostState", state);
    if (identity !== null) c.set("authIdentity", identity);
    await next();
  });
  extend(app);
  app.post("/dags/:id/run", createRunDagHandler(deps));
  return app;
};

/** The run request for DAG `dagId`: a JSON `body` (a string is sent as is) under `headers`. */
export const requestRun = async (
  app: Hono<HostEnv>,
  dagId: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> =>
  app.request(`/dags/${dagId}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
