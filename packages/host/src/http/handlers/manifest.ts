/**
 * Manifest handler — GET /dags/:id/manifest
 *
 * A stable, machine-readable summary of a registered DAG for LLM authoring
 * tools: the `fugue describe` payload plus the DAG's authority block
 * (domain/manifest-authority.ts, over the same boot values run admission reads).
 *
 * Auth: same team isolation as `POST /dags/:id/run`; schemas can leak PII field
 * names and internal model identifiers.
 */

import type { Context } from "hono";
import {
  tryDagId,
  buildDescribedDag,
  formatFrameworkError,
  err,
  ok,
  type FrameworkError,
  type Result,
} from "@fuguejs/framework";
import type { HostEnv } from "../env.js";
import type { LogPort } from "../../ports.js";
import { authorizeDagAccess } from "./dag-access.js";
import { errorResponse, hostUnavailableResponse } from "../response.js";
import type { DagManifestResponse } from "../response.js";
import { getRegistry } from "../../domain/host-state.js";
import { lookupDag } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { requirementsOf } from "../../domain/run-authority.js";
import { manifestAuthorityOf, type ManifestAuthority, type ManifestPublication } from "../../domain/manifest-authority.js";

export type DagManifest = DagManifestResponse & { readonly authority: ManifestAuthority };

/**
 * Err only when the framework's describe assembly fails (an invariant
 * violation). `onSchemaWarning` receives each non-fatal schema serialization
 * failure; the payload still ships `null` for that schema.
 */
export const buildManifest = (
  registered: RegisteredDag,
  publication: ManifestPublication,
  onSchemaWarning?: (message: string) => void,
): Result<DagManifest, FrameworkError> => {
  const built = buildDescribedDag({
    dag: registered.dag,
    inputSchema: registered.inputSchema,
    route: registered.route,
    description: registered.meta.description,
    version: registered.meta.version,
    loadedPrompts: registered.prompts,
    warningSink: {
      onSchemaSerializationError: (where, e) => {
        const target =
          where.field === "outputSchema"
            ? `outputSchema (node '${where.nodeId}')`
            : "inputSchema";
        const msg = e instanceof Error ? e.message : String(e);
        onSchemaWarning?.(`${target}: ${msg}`);
      },
    },
  });

  if (!built.ok) return err(built.error);

  return ok({
    ...built.value,
    team: registered.team,
    healthy: registered.status.kind === "healthy",
    sha: registered.sha,
    loadedAt: registered.loadedAt,
    authority: manifestAuthorityOf(publication, registered.id, requirementsOf(registered.dag)),
  });
};

export type ManifestHandlerDeps = ManifestPublication & {
  /** Required, so a schema degraded to null is always observable server-side. */
  readonly logger: LogPort;
};

const assembleManifest = (
  c: Context<HostEnv>,
  build: (registered: RegisteredDag) => Result<DagManifest, FrameworkError>,
): Response => {
  const rawId = c.req.param("id") ?? "";
  const dagIdResult = tryDagId(rawId);
  if (!dagIdResult.ok) {
    return errorResponse(c, 400, "invalid-dag-id", `Invalid DAG ID '${rawId}': ${dagIdResult.error}`, {
      details: { raw: rawId },
    });
  }
  const dagId = dagIdResult.value;

  const hostState = c.get("hostState");
  const unavailable = hostUnavailableResponse(c, hostState);
  if (unavailable) return unavailable;

  // Serving phases always carry a registry; its absence is an invariant
  // violation (500), not a 404.
  const registry = getRegistry(hostState);
  if (!registry) {
    return errorResponse(c, 500, "registry-missing", "Host state has no registry despite serving requests", {
      details: { phase: hostState.phase },
    });
  }

  const registered = lookupDag(registry, dagId);
  if (!registered) {
    const available = Array.from(registry.dags.keys());
    return errorResponse(c, 404, "dag-not-found", `DAG '${dagId}' is not registered`, {
      dagId,
      details: { available },
    });
  }

  const access = authorizeDagAccess(c, dagId, registered);
  if (!access.ok) return access.response;

  const built = build(registered);
  if (!built.ok) {
    return errorResponse(c, 500, "manifest-build-failed",
      `Failed to assemble manifest for DAG '${dagId}': ${formatFrameworkError(built.error)}`,
      { dagId },
    );
  }
  return c.json(built.value, 200);
};

export const createManifestHandler = ({ logger, ...publication }: ManifestHandlerDeps) =>
  (c: Context<HostEnv>): Response =>
    assembleManifest(c, (registered) =>
      buildManifest(registered, publication, (message) =>
        logger.warn(`[manifest] schema serialization degraded to null`, { detail: message }),
      ),
    );
