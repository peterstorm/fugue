/**
 * Manifest handler — GET /dags/:id/manifest
 *
 * Returns a stable, machine-readable summary of a registered DAG. Designed
 * for LLM authoring tools that compose against existing DAGs without reading
 * their source: it exposes input/output JSON Schemas, the resolved wave plan,
 * declared capabilities, and referenced prompts.
 *
 * Beside that describe payload it publishes the DAG's authority block: what a
 * run-starting caller must know about the run's authority, read from the same
 * boot values run-start admission reads (the `BrokeringNow` the run-authority
 * wiring built over the boot catalog, and `AGENT_CLIENT_MAP`). The block is
 * admission's own description of the run (`describeRunAuthority`, pass 1's
 * decision order up to the caller), shaped as JSON here: its refusal, or each
 * brokered requirement's mode from the catalog owner (`authorityOf`, INV-2)
 * and, when the run delegates, the leg's tenant and scope and the audience
 * from `delegatedAudienceFor` (INV-5). The delegated-token client allowlist is
 * never published.
 *
 * Auth: same team-isolation rules as `POST /dags/:id/run` — a team token can
 * only manifest its own DAGs. Schemas can be sensitive (PII field names,
 * internal model identifiers); admin tokens see everything.
 */

import type { Context } from "hono";
import { match } from "ts-pattern";
import {
  tryDagId,
  buildDescribedDag,
  formatFrameworkError,
  err,
  ok,
  type DagId,
  type FrameworkError,
  type NodeId,
  type Result,
} from "@fuguejs/framework";
import type { HostEnv } from "../env.js";
import type { LogPort } from "../../ports.js";
import { authorizeDagAccess } from "./dag-access.js";
import { errorResponse, hostUnavailableResponse } from "../response.js";
import type { DagManifestResponse } from "../response.js";
import { DELEGATED_AUTHORIZATION_HEADER } from "../delegated-token-header.js";
import { getRegistry } from "../../domain/host-state.js";
import { lookupDag } from "../../domain/registry.js";
import type { RegisteredDag } from "../../domain/registry.js";
import type { AgentClientMap } from "../../domain/auth.js";
import { authorityOf } from "../../domain/capability-catalog.js";
import {
  agentMappingOf,
  describeRunAuthority,
  requirementsOf,
  type DelegationReadiness,
  type DescribedRefusal,
  type RunAuthorityDescription,
} from "../../domain/run-authority.js";
import type {
  AuthorityMode,
  BrokeringNow,
  CapabilityRequirement,
  DelegatedAuthorizationHeaderName,
  DelegatedScope,
  DelegatingEntraLeg,
  EntraClientId,
  EntraTenantId,
  NonEmptyArray,
  RawCapabilityRequirement,
  RequirementRef,
} from "../../domain/run-authority-contract.js";

// ---------------------------------------------------------------------------
// The authority block — pure over the boot publication and the DAG's inventory
// ---------------------------------------------------------------------------

/** The boot values the authority block reads: the very ones run-start admission reads (IN-21). */
export type ManifestPublication = {
  /** The boot BrokeringNow (brokeringOf): the parsed catalog and the planned Entra leg. */
  readonly brokering: BrokeringNow;
  /** AGENT_CLIENT_MAP: the agent a DAG runs as, whose audience the INV-5 owner answers. */
  readonly agentClientMap: AgentClientMap;
};

/** One brokered requirement, under the mode the catalog owner answers for its scope (INV-2). */
export type PublishedCapability = {
  readonly nodeId: NodeId;
  readonly capability: string;
  readonly mode: AuthorityMode;
};

/** The audience a delegated token must carry (INV-5), or the gap the owner named in its place. */
export type PublishedAudience =
  | { readonly kind: "audience"; readonly audience: EntraClientId }
  /** The DAG's agent is absent from the Entra directory: admission refuses a user's run agent-client-unmapped. */
  | { readonly kind: "agent-unmapped" };

/** What a run-starting caller does with `X-Fugue-Delegated-Authorization`. */
export type DelegatedHeaderRequirement =
  /** No capability is delegated: a run presenting the header is refused (400). */
  | { readonly kind: "refused" }
  /** A delegated capability: a user run presents an Entra user token from this tenant, audienced and scoped as stated. */
  | {
      readonly kind: "required";
      readonly header: DelegatedAuthorizationHeaderName;
      readonly tenant: EntraTenantId;
      readonly audience: PublishedAudience;
      readonly scope: DelegatedScope;
    }
  /** A delegated capability on a host whose delegation leg is dark: admission refuses delegation-unconfigured. */
  | { readonly kind: "delegation-unconfigured" };

/**
 * The refusal admission decides before it reads the caller (`DescribedRefusal`),
 * as published: capability-unknown with its refused requirements under
 * `requirements`; agent-client-unmapped (the DAG is absent from
 * AGENT_CLIENT_MAP, so every run of it is refused, app-only or delegating) as
 * admission returns it.
 */
export type PublishedRefusal =
  | (Omit<Extract<DescribedRefusal, { readonly kind: "capability-unknown" }>, "capabilities"> & {
      readonly requirements: NonEmptyArray<RequirementRef>;
    })
  | Extract<DescribedRefusal, { readonly kind: "agent-client-unmapped" }>;

/**
 * A DAG's authority block, tagged by the boot brokering it was read under. A
 * DAG admission refuses before it reads the caller publishes that refusal,
 * never a mode.
 */
export type ManifestAuthority =
  /** The host brokers no capability authority: every requirement passes through. */
  | (Pick<Extract<BrokeringNow, { readonly kind: "unbrokered" }>, "kind"> & {
      readonly delegatedHeader: Extract<DelegatedHeaderRequirement, { readonly kind: "refused" }>;
    })
  | PublishedRefusal
  | (Pick<Extract<BrokeringNow, { readonly kind: "brokered" }>, "kind"> & {
      readonly capabilities: readonly PublishedCapability[];
      readonly delegatedHeader: DelegatedHeaderRequirement;
    });

const REFUSED = { kind: "refused" } as const;

const publishedCapabilityOf = ({ nodeId, scope }: CapabilityRequirement): PublishedCapability => ({
  nodeId,
  capability: scope.name,
  mode: authorityOf(scope),
});

/** The header a delegated token travels in, with the leg's tenant and scope (never its clients). */
const requiredOver = (leg: DelegatingEntraLeg, audience: PublishedAudience): DelegatedHeaderRequirement => ({
  kind: "required",
  header: DELEGATED_AUTHORIZATION_HEADER,
  tenant: leg.directory.tenant,
  audience,
  scope: leg.delegation.scope,
});

const requiredHeaderOf = (delegation: DelegationReadiness): DelegatedHeaderRequirement =>
  match<DelegationReadiness, DelegatedHeaderRequirement>(delegation)
    .with({ kind: "unconfigured" }, () => ({ kind: "delegation-unconfigured" }))
    .with({ kind: "agent-unmapped" }, ({ leg }) => requiredOver(leg, { kind: "agent-unmapped" }))
    .with({ kind: "ready" }, ({ leg, expect }) => requiredOver(leg, { kind: "audience", audience: expect.audience }))
    .exhaustive();

const brokeredBlockOf = (run: RunAuthorityDescription): ManifestAuthority => ({
  kind: "brokered",
  capabilities: run.brokered.map(publishedCapabilityOf),
  delegatedHeader: run.kind === "app" ? REFUSED : requiredHeaderOf(run.delegation),
});

/** Admission's pre-caller refusal as the manifest publishes it. Pure. */
export const publishedRefusalOf = (refusal: DescribedRefusal): PublishedRefusal =>
  refusal.kind === "capability-unknown" ? { kind: refusal.kind, requirements: refusal.capabilities } : refusal;

/**
 * The authority block of a DAG's requirements under the boot publication:
 * admission's description of the run (`describeRunAuthority`), shaped as
 * JSON. The DAG's agent is agentMappingOf's read of AGENT_CLIENT_MAP.
 * Pure.
 */
export const manifestAuthorityOf = (
  publication: ManifestPublication,
  dagId: DagId,
  requirements: readonly RawCapabilityRequirement[],
): ManifestAuthority => {
  const { brokering, agentClientMap } = publication;
  if (brokering.kind === "unbrokered") return { kind: "unbrokered", delegatedHeader: REFUSED };
  const described = describeRunAuthority({ dagId, agent: agentMappingOf(agentClientMap, dagId), requirements }, brokering);
  return described.ok ? brokeredBlockOf(described.value) : publishedRefusalOf(described.error);
};

// ---------------------------------------------------------------------------
// Pure assembly — delegates the per-DAG describe payload to the framework's
// shared builder so this surface stays in lockstep with `fugue describe`.
// ---------------------------------------------------------------------------

/** The manifest body: the describe payload, the host's deployment metadata and the authority block. */
export type DagManifest = DagManifestResponse & { readonly authority: ManifestAuthority };

/**
 * Build a manifest payload from a `RegisteredDag` snapshot and the boot
 * publication. Returns `Err` only when the framework's describe assembly fails
 * (a registry/validator invariant violation — see `buildDescribedDag`).
 * Exposed so tests can exercise the shape without spinning up a Hono context.
 *
 * `onSchemaWarning`, when provided, is invoked for each NON-FATAL schema
 * serialization failure. The payload still ships with `null` in place of the
 * unrenderable schema (the documented LLM-tooling contract), but the caller can
 * log/observe the degradation instead of it vanishing silently — matching the
 * `fugue describe` CLI surface, which writes the same warnings to stderr. The
 * sink itself is always provided (describe requires the diagnostic channel);
 * when `onSchemaWarning` is absent the delivery is inert at this boundary.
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

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export type ManifestHandlerDeps = ManifestPublication & {
  /** Logger — records non-fatal schema-serialization degradations server-side. Required so a degraded schema is always observable by default. */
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

  // `canServeRequests` only returns true in phases that carry a registry, so
  // `getRegistry` must be defined here. Treat the absence as the framework
  // invariant violation it would be — 500, not a misleading 404.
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

  // Team isolation: same model as POST /dags/:id/run. Manifests can leak
  // sensitive schema details (PII field names, internal model identifiers).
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

/**
 * Creates the manifest handler over the boot publication. The logger is
 * required (not optional with an empty default) so a degraded schema is always
 * observable server-side by default — the same degradations `fugue describe`
 * writes to stderr — instead of recreating the absent-vs-degraded
 * indistinguishability the framework's required warning sink designed away.
 */
export const createManifestHandler = ({ logger, ...publication }: ManifestHandlerDeps) =>
  (c: Context<HostEnv>): Response =>
    assembleManifest(c, (registered) =>
      buildManifest(registered, publication, (message) =>
        logger.warn(`[manifest] schema serialization degraded to null`, { detail: message }),
      ),
    );
