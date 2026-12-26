/** JSON response builders for the host HTTP layer; errors follow the spec's ErrorResponse shape. */

import type { Context } from "hono";
import type { DagId, DescribedDag } from "@fuguejs/framework";
import type { HostState } from "../domain/host-state.js";
import { servingRegistry } from "../domain/host-state.js";
import type { Registry } from "../domain/registry.js";
import type { HostError } from "../domain/host-error.js";
import { formatHostError, httpStatusFor } from "../domain/host-error.js";
import type { RouteStep } from "./route-step.js";

interface ErrorResponse {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
  readonly details?: unknown;
  readonly dagId?: string;
  readonly runId?: string;
}

interface SuccessResponse<T = unknown> {
  readonly ok: true;
  readonly data: T;
  readonly runId?: string;
  readonly durationMs?: number;
}

export interface DagListItem {
  readonly id: string;
  readonly route: string;
  readonly description: string;
  readonly version: string;
  readonly healthy: boolean;
  readonly team: string;
  /** Owner from the DAG's fugue.yaml, when declared. */
  readonly owner?: string;
}

interface DagListResponse {
  readonly dags: readonly DagListItem[];
  readonly count: number;
}

/** GET /dags/:id/manifest: `fugue describe`'s `DescribedDag` plus host deployment metadata. */
export interface DagManifestResponse extends DescribedDag {
  readonly team: string;
  readonly healthy: boolean;
  readonly sha: string;
  readonly loadedAt: number;
}

interface HealthResponse {
  readonly status: "ok" | "degraded";
  readonly timestamp: string;
  readonly failedAuditWrites: number;
}

interface ReadinessResponse {
  readonly ready: boolean;
  readonly dagCount: number;
  readonly phase: string;
}

/** Hono's status-code type is narrower than the statuses the host answers with. */
const jsonWithStatus = <T>(c: Context, body: T, status: number): Response =>
  c.json(body, status as 200);

export const errorResponse = (
  c: Context,
  status: number,
  error: string,
  message: string,
  opts?: { details?: unknown; dagId?: string | undefined; runId?: string | undefined; headers?: Record<string, string> | undefined },
): Response => {
  const body: ErrorResponse = {
    ok: false,
    error,
    message,
    ...(opts?.details !== undefined && { details: opts.details }),
    ...(opts?.dagId && { dagId: opts.dagId }),
    ...(opts?.runId && { runId: opts.runId }),
  };

  if (opts?.headers) {
    for (const [key, value] of Object.entries(opts.headers)) {
      c.header(key, value);
    }
  }

  return jsonWithStatus(c, body, status);
};

/** The registry to serve from, or the 503 a host that cannot serve answers. */
export const requireServingRegistry = (c: Context, state: HostState): RouteStep<Registry> => {
  const registry = servingRegistry(state);
  return registry !== undefined
    ? { ok: true, value: registry }
    : {
        ok: false,
        response: errorResponse(c, 503, "host-unavailable", `Host is ${state.phase} — not accepting requests`, {
          details: { phase: state.phase },
        }),
      };
};

/** The one 404 body for a DAG id the serving registry does not hold. */
export const dagNotFoundResponse = (c: Context, registry: Registry, dagId: DagId): Response => {
  const available = Array.from(registry.dags.keys());
  const notFound: HostError = { kind: "dag-not-found", dagId, available };
  return errorResponse(c, httpStatusFor(notFound), notFound.kind, formatHostError(notFound), {
    dagId,
    details: { available },
  });
};

export const successResponse = <T>(
  c: Context,
  data: T,
  opts?: { runId?: string; durationMs?: number },
): Response => {
  const body: SuccessResponse<T> = {
    ok: true,
    data,
    ...(opts?.runId && { runId: opts.runId }),
    ...(opts?.durationMs !== undefined && { durationMs: opts.durationMs }),
  };
  return c.json(body, 200);
};

export const dagListResponse = (c: Context, dags: readonly DagListItem[]): Response => {
  const body: DagListResponse = { dags, count: dags.length };
  return c.json(body, 200);
};

export const healthResponse = (
  c: Context,
  hostDegraded: boolean,
  failedAuditWrites: number,
): Response => {
  const status = hostDegraded || failedAuditWrites > 0 ? "degraded" : "ok";
  const body: HealthResponse = { status, timestamp: new Date().toISOString(), failedAuditWrites };
  return c.json(body, 200);
};

export const readinessResponse = (
  c: Context,
  ready: boolean,
  dagCount: number,
  phase: string,
): Response => {
  const body: ReadinessResponse = { ready, dagCount, phase };
  const httpStatus = ready ? 200 : 503;
  return jsonWithStatus(c, body, httpStatus);
};
