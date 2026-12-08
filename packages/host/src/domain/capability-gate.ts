/**
 * Capability Gate — the fail-closed policy decision before any egress, pure.
 *
 * `gateAdmitted` (the mint path's gate) reads the verdict from the admitted
 * capability's name and resource, the agent client's assigned scopes and the
 * configured Dynamics org host, with no I/O and no audit. It classifies
 * nothing: its AdmittedCapability already carries the name and the resource.
 * It matches that resource and builds that resource's own GatedPairing, so the
 * compiler checks that a capability travels only with its own resource's
 * audience; no caller passes an audience in.
 *
 * The verdict's order is load-bearing:
 *   1. `scope-not-assigned` — the agent client was never assigned the scope
 *      (SC-006 / FR-303 / FR-013). Checked before any cache read or egress.
 *   2. `dynamics-org-host-unset` — a `dynamics` resource with no configured
 *      `DYNAMICS_ORG_HOST` has no audience (FR-042). Checked AFTER the
 *      assignment, so an unassigned scope is always reported as such.
 *
 * The host arrives as the DynamicsOrgHost config parsed at boot (#73): the
 * contracts carry the parsed value, so the gate builds `https://<host>` from
 * it and re-reads nothing.
 *
 * The module mints both of CT-2's gate brands, each once: ResourceAudience in
 * audienceOfResource and GatedCapability in the module-private gatedOf. The
 * contract-brand-single-minter-capability-gate lint rule refuses a cast to
 * either anywhere else.
 *
 * @satisfies SC-006 FR-303 FR-042 FR-013
 */

import { match } from "ts-pattern";
import type { AdmittedCapability, CapabilityResource } from "./run-authority-contract.js";
import type { GatedCapability, GatedPairing, ResourceAudience } from "./capability-authority-contract.js";
import type { DynamicsOrgHost } from "./dynamics-org-host.js";

/** Why the gate refused a brokered capability; each is one audit refusal reason. */
export type GateRefusalReason = "scope-not-assigned" | "dynamics-org-host-unset";

/** A resource's audience: always there for `graph`, absent for `dynamics` with no host configured. */
type AudienceOf<R extends CapabilityResource> = ResourceAudience<R> | (R extends "dynamics" ? undefined : never);

/**
 * The downstream audience a resource's credential is narrowed to: Microsoft
 * Graph, or the configured per-org Dataverse host (FR-042). `undefined` for a
 * `dynamics` resource with no host configured, never a placeholder. The only
 * ResourceAudience builder.
 */
export const audienceOfResource = <R extends CapabilityResource>(resource: R, dynamicsOrgHost: DynamicsOrgHost | undefined): AudienceOf<R> =>
  match<CapabilityResource, string | undefined>(resource)
    .with("graph", () => "https://graph.microsoft.com")
    .with("dynamics", () => (dynamicsOrgHost === undefined ? undefined : `https://${dynamicsOrgHost}`))
    .exhaustive() as AudienceOf<R>;

/**
 * The one GatedCapability minter. It brands a pairing its caller built for one
 * named resource `R`, so the compiler has already checked that the audience is
 * that resource's; the cast adds only that the gate passed.
 */
const gatedOf = <R extends CapabilityResource>(pairing: GatedPairing<R>): GatedCapability<R> => pairing as GatedCapability<R>;

/** The mint path's verdict for one admitted capability. */
export type AdmittedGateDecision =
  | { readonly kind: "refused"; readonly capability: AdmittedCapability; readonly reason: GateRefusalReason }
  | { readonly kind: "gated"; readonly gated: GatedCapability };

/**
 * Gate one admitted capability: refuse it with zero egress, or answer it
 * gated at its own resource's audience. Pure and total.
 */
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
