/**
 * A DAG manifest's authority block: what a run-starting caller must know about
 * the run's authority, read from the same boot values run-start admission
 * reads (the `BrokeringNow` the run-authority wiring built over the boot
 * catalog, and `AGENT_CLIENT_MAP`). The block is admission's own description
 * of the run (`describeRunAuthority`, pass 1's decision order up to the
 * caller), shaped as JSON: its refusal, or each brokered requirement's mode
 * from the catalog owner (`authorityOf`, INV-2) and, when the run delegates,
 * the leg's tenant and scope and the audience from `delegatedAudienceFor`
 * (INV-5). The delegated-token client allowlist is never published.
 *
 * Pure: the manifest handler (http/handlers/manifest.ts) owns the HTTP wiring
 * and calls in here.
 */

import { match } from "ts-pattern";
import type { DagId, NodeId } from "@fuguejs/framework";
import type { AgentClientMap } from "./auth.js";
import { authorityOf } from "./capability-catalog.js";
import {
  agentMappingOf,
  describeRunAuthority,
  type DelegationReadiness,
  type DescribedRefusal,
  type RunAuthorityDescription,
} from "./run-authority.js";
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
} from "./run-authority-contract.js";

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

/**
 * The header a delegated token travels in. The type admits exactly this
 * literal, so it cannot drift from the parser's (http/delegated-token-header.ts),
 * which a domain module may not value-import.
 */
const DELEGATED_AUTHORIZATION_HEADER: DelegatedAuthorizationHeaderName = "X-Fugue-Delegated-Authorization";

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
