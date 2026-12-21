/**
 * Capability Gate — the fail-closed policy decision before any egress, pure. `gateAdmitted`
 * matches the admitted capability's resource and builds that resource's own GatedPairing, so
 * the compiler checks a capability travels only with its own resource's audience.
 *
 * The verdict's order is load-bearing:
 *   1. `scope-not-assigned` (SC-006 / FR-303 / FR-013), before any cache read or egress.
 *   2. `dynamics-org-host-unset` (FR-042), after the assignment, so an unassigned scope is
 *      always reported as such.
 *
 * Mints both of CT-2's gate brands (ResourceAudience in audienceAs, GatedCapability in
 * gatedOf); the contract-brand-single-minter-capability-gate lint rule refuses either cast
 * elsewhere.
 *
 * @satisfies SC-006 FR-303 FR-042 FR-013
 */

import { match } from "ts-pattern";
import type { AdmittedCapability, CapabilityResource } from "./run-authority-contract.js";
import type { GatedCapability, GatedPairing, ResourceAudience } from "./capability-authority-contract.js";
import type { DynamicsOrgHost } from "./dynamics-org-host.js";

/** Why the gate refused a brokered capability; each is one audit refusal reason. */
export type GateRefusalReason = "scope-not-assigned" | "dynamics-org-host-unset";

/** `dynamics` has no audience without a configured host. */
type AudienceOf = {
  readonly graph: ResourceAudience<"graph">;
  readonly dynamics: ResourceAudience<"dynamics"> | undefined;
};

/** The one ResourceAudience cast; only the rows below call it, each type-checked by its resource. */
const audienceAs = <R extends CapabilityResource>(url: string): ResourceAudience<R> => url as ResourceAudience<R>;

const AUDIENCE_ROWS: { readonly [R in CapabilityResource]: (dynamicsOrgHost: DynamicsOrgHost | undefined) => AudienceOf[R] } = {
  graph: () => audienceAs<"graph">("https://graph.microsoft.com"),
  dynamics: (dynamicsOrgHost) => (dynamicsOrgHost === undefined ? undefined : audienceAs<"dynamics">(`https://${dynamicsOrgHost}`)),
};

/**
 * The audience a resource's credential is narrowed to: Graph, or the configured Dataverse host
 * (FR-042); `undefined` for `dynamics` with no host, never a placeholder.
 */
export const audienceOfResource = <R extends CapabilityResource>(resource: R, dynamicsOrgHost: DynamicsOrgHost | undefined): AudienceOf[R] =>
  AUDIENCE_ROWS[resource](dynamicsOrgHost);

/** The one GatedCapability minter; the cast adds only that the gate passed. */
const gatedOf = <R extends CapabilityResource>(pairing: GatedPairing<R>): GatedCapability<R> => pairing as GatedCapability<R>;

export type AdmittedGateDecision =
  | { readonly kind: "refused"; readonly capability: AdmittedCapability; readonly reason: GateRefusalReason }
  | { readonly kind: "gated"; readonly gated: GatedCapability };

/** Refuse with zero egress, or gate at the capability's own resource's audience. Pure and total. */
export const gateAdmitted = (
  capability: AdmittedCapability,
  assigned: ReadonlySet<string>,
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): AdmittedGateDecision => {
  if (!assigned.has(capability.name)) return { kind: "refused", capability, reason: "scope-not-assigned" };
  return match<AdmittedCapability, AdmittedGateDecision>(capability)
    .with({ resource: "graph" }, (graph) => ({
      kind: "gated",
      gated: gatedOf<"graph">({ capability: graph, audience: audienceOfResource(graph.resource, dynamicsOrgHost) }),
    }))
    .with({ resource: "dynamics" }, (dynamics) => {
      const audience = audienceOfResource(dynamics.resource, dynamicsOrgHost);
      return audience === undefined
        ? { kind: "refused", capability, reason: "dynamics-org-host-unset" }
        : { kind: "gated", gated: gatedOf<"dynamics">({ capability: dynamics, audience }) };
    })
    .exhaustive();
};
