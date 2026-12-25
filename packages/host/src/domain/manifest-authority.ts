/**
 * A DAG manifest's authority block: admission's own description of the run
 * (`describeRunAuthority`), read from the same boot values run-start admission
 * reads, shaped as JSON: its refusal, or each brokered requirement's grant
 * (`grantOf`, INV-2), including a delegated capability's exact permissions
 * (ADR-0106), which is what an operator consents the agent for. When the run
 * delegates, also the leg's tenant, scope and audience (INV-5). The
 * delegated-token client allowlist is never published.
 */

import { match } from "ts-pattern";
import type { DagId, NodeId } from "@fuguejs/framework";
import type { AgentClientMap } from "./auth.js";
import { grantOf, type AuthorityGrant } from "./capability-catalog.js";
import {
  agentMappingOf,
  describeRunAuthority,
  type DelegationReadiness,
  type DescribedRefusal,
  type RunAuthorityDescription,
} from "./run-authority.js";
import { DELEGATED_AUTHORIZATION_HEADER } from "./run-authority-refusal.js";
import type {
  BrokeringNow,
  CapabilityRequirement,
  DelegatedAuthorizationHeaderName,
  DelegatedScope,
  DelegatingEntraLeg,
  EntraClientId,
  EntraTenantId,
  RawCapabilityRequirement,
  RequirementRef,
} from "./run-authority-contract.js";
import type { NonEmptyArray } from "./primitives.js";

/** The boot values the authority block reads: the very ones run-start admission reads (IN-21). */
export type ManifestPublication = {
  readonly brokering: BrokeringNow;
  /** AGENT_CLIENT_MAP: the agent a DAG runs as, whose audience the INV-5 owner answers. */
  readonly agentClientMap: AgentClientMap;
};

export type PublishedCapability = { readonly nodeId: NodeId; readonly capability: string } & AuthorityGrant;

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

/** The refusal admission decides before it reads the caller, as published (capability-unknown renames its list to `requirements`). */
export type PublishedRefusal =
  | (Omit<Extract<DescribedRefusal, { readonly kind: "capability-unknown" }>, "capabilities"> & {
      readonly requirements: NonEmptyArray<RequirementRef>;
    })
  | Extract<DescribedRefusal, { readonly kind: "agent-client-unmapped" }>;

/** A DAG's authority block, tagged by the boot brokering. A DAG admission refuses publishes that refusal, never a mode. */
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
  ...grantOf(scope),
});

/** The delegated-token header requirement, with the leg's tenant and scope; never its clients. */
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

export const publishedRefusalOf = (refusal: DescribedRefusal): PublishedRefusal =>
  refusal.kind === "capability-unknown" ? { kind: refusal.kind, requirements: refusal.capabilities } : refusal;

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
