/**
 * Capability Gate — the fail-closed policy decision before any egress, pure.
 *
 * `gateAdmitted` (the mint path's gate) reads the verdict from the admitted
 * capability's name and resource, the agent client's assigned scopes and the
 * configured Dynamics org host, with no I/O and no audit. It classifies
 * nothing: its AdmittedCapability already carries the name and the resource,
 * and the verdict builds the GatedCapability, so the audience is derived from
 * the capability's own resource and no caller can pair it with another's.
 *
 * The verdict's order is load-bearing:
 *   1. `scope-not-assigned` — the agent client was never assigned the scope
 *      (SC-006 / FR-303 / FR-013). Checked before any cache read or egress.
 *   2. `dynamics-org-host-unset` — a `dynamics` resource with no configured
 *      `DYNAMICS_ORG_HOST` (unset or blank) has no audience (FR-042). Checked AFTER the
 *      assignment, so an unassigned scope is always reported as such.
 *
 * @satisfies SC-006 FR-303 FR-042 FR-013
 */

import { match } from "ts-pattern";
import type { AdmittedCapability, CapabilityResource } from "./run-authority-contract.js";
import type { GatedCapability, ResourceAudience } from "./capability-authority-contract.js";

/** Why the gate refused a brokered capability; each is one audit refusal reason. */
export type GateRefusalReason = "scope-not-assigned" | "dynamics-org-host-unset";

/**
 * Whether a Dynamics org host names a host: set and not blank. The one rule
 * config's DYNAMICS_ORG_HOST parse and the gate share, so a blank host is
 * refused at boot and, from any other caller, read as unset: never the bare
 * `https://` audience.
 */
export const isDynamicsOrgHost = (host: string | undefined): host is string => host !== undefined && host.trim() !== "";

/**
 * The downstream audience a resource's credential is narrowed to: Microsoft
 * Graph, or the configured per-org Dataverse host (FR-042). `undefined` for a
 * `dynamics` resource with no host configured (unset or blank), never a
 * placeholder audience.
 */
export const audienceOfResource = (
  resource: CapabilityResource,
  dynamicsOrgHost: string | undefined,
): string | undefined =>
  match(resource)
    .with("graph", () => "https://graph.microsoft.com")
    .with("dynamics", () => (isDynamicsOrgHost(dynamicsOrgHost) ? `https://${dynamicsOrgHost}` : undefined))
    .exhaustive();

/** The mint path's verdict for one admitted capability. */
export type AdmittedGateDecision =
  | { readonly kind: "refused"; readonly capability: AdmittedCapability; readonly reason: GateRefusalReason }
  | { readonly kind: "gated"; readonly gated: GatedCapability };

/**
 * Gate one admitted capability: refuse it with zero egress, or build the
 * GatedCapability narrowed to the audience its resource names. The only
 * builder of GatedCapability and ResourceAudience. Pure and total.
 */
export const gateAdmitted = (
  capability: AdmittedCapability,
  assigned: ReadonlySet<string>,
  dynamicsOrgHost: string | undefined,
): AdmittedGateDecision => {
  if (!assigned.has(capability.name)) return { kind: "refused", capability, reason: "scope-not-assigned" };
  const audience = audienceOfResource(capability.resource, dynamicsOrgHost);
  if (audience === undefined) return { kind: "refused", capability, reason: "dynamics-org-host-unset" };
  return { kind: "gated", gated: { capability, audience: audience as ResourceAudience } as GatedCapability };
};
