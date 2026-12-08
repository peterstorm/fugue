/**
 * Capability Gate — the fail-closed policy decision before any egress, pure.
 *
 * `gateAdmitted` (the mint path's gate) reads the verdict from the admitted
 * capability's name and resource, the agent client's assigned scopes and the
 * configured Dynamics org host, with no I/O and no audit. It classifies
 * nothing: its AdmittedCapability already carries the name and the resource,
 * and the audience is derived from that resource, never passed in (gatedOf).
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
import type { GatedCapability, ResourceAudience } from "./capability-authority-contract.js";
import type { DynamicsOrgHost } from "./dynamics-org-host.js";

/** Why the gate refused a brokered capability; each is one audit refusal reason. */
export type GateRefusalReason = "scope-not-assigned" | "dynamics-org-host-unset";

/**
 * The downstream audience a resource's credential is narrowed to: Microsoft
 * Graph, or the configured per-org Dataverse host (FR-042). `undefined` for a
 * `dynamics` resource with no host configured, never a placeholder. The only
 * ResourceAudience builder.
 */
export const audienceOfResource = <R extends CapabilityResource>(
  resource: R,
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): ResourceAudience<R> | undefined => {
  const url = match<CapabilityResource>(resource)
    .returnType<string | undefined>()
    .with("graph", () => "https://graph.microsoft.com")
    .with("dynamics", () => (dynamicsOrgHost === undefined ? undefined : `https://${dynamicsOrgHost}`))
    .exhaustive();
  return url === undefined ? undefined : (url as ResourceAudience<R>);
};

/**
 * The one GatedCapability builder: the admitted capability with the audience
 * audienceOfResource derives from its own resource, or `undefined` when that
 * resource has none. It takes no audience, so none can be paired with a
 * capability by a caller; the type carries the pairing (GatedCapability<R>).
 */
const gatedOf = <R extends CapabilityResource>(
  capability: AdmittedCapability & { readonly resource: R },
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): GatedCapability<R> | undefined => {
  const audience = audienceOfResource(capability.resource, dynamicsOrgHost);
  return audience === undefined ? undefined : ({ capability, audience } as GatedCapability<R>);
};

/** The mint path's verdict for one admitted capability. */
export type AdmittedGateDecision =
  | { readonly kind: "refused"; readonly capability: AdmittedCapability; readonly reason: GateRefusalReason }
  | { readonly kind: "gated"; readonly gated: GatedCapability };

/**
 * Gate one admitted capability: refuse it with zero egress, or answer the
 * GatedCapability gatedOf builds, narrowed to the audience its resource
 * names. Pure and total.
 */
export const gateAdmitted = (
  capability: AdmittedCapability,
  assigned: ReadonlySet<string>,
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): AdmittedGateDecision => {
  if (!assigned.has(capability.name)) return { kind: "refused", capability, reason: "scope-not-assigned" };
  const gated = gatedOf(capability, dynamicsOrgHost);
  return gated === undefined ? { kind: "refused", capability, reason: "dynamics-org-host-unset" } : { kind: "gated", gated };
};
