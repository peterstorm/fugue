/**
 * Capability Gate — the fail-closed policy decision before any egress, pure.
 *
 * Two gates share one verdict, read from the capability's name, the agent
 * client's assigned scopes and the configured Dynamics org host, with no I/O
 * and no audit:
 *
 *   - `decideGate` classifies a raw `requires` string, which only the Keycloak
 *     broker's per-node mint path does, against the capability catalog
 *     first: `pass-through` when no
 *     brokered namespace claims the name (a static client such as `http`, or an
 *     ADR-0051 custom `mycorp:widget`), `unknown` when a brokered namespace
 *     claims it without that exact catalog key (`msgraph:bogus`,
 *     `MSGRAPH:mail.send`), which fails closed rather than passing through
 *     (NFR-010). A catalog key then gets the verdict.
 *   - `gateAdmitted` (the mint path's gate) classifies nothing: its
 *     AdmittedCapability already carries the name and the resource, and the
 *     verdict builds the GatedCapability, so the audience is derived from the
 *     capability's own resource and no caller can pair it with another's.
 *
 * The verdict's order is load-bearing:
 *   1. `scope-not-assigned` — the agent client was never assigned the scope
 *      (SC-006 / FR-303 / FR-013). Checked before any cache read or egress.
 *   2. `dynamics-org-host-unset` — a `dynamics` resource with no configured
 *      `DYNAMICS_ORG_HOST` has no audience (FR-042). Checked AFTER the
 *      assignment, so an unassigned scope is always reported as such.
 *
 * @satisfies SC-006 FR-303 FR-042 FR-013
 */

import { match } from "ts-pattern";
import { err, ok, type Result } from "@fuguejs/framework";
import { classifyCapability, resourceOf, type CapabilityClass } from "./capability-catalog.js";
import type {
  AdmittedCapability,
  CapabilityCatalog,
  CapabilityResource,
  CapabilityScope,
} from "./run-authority-contract.js";
import type { GatedCapability, ResourceAudience } from "./capability-authority-contract.js";

/** Why a gate refused a brokered capability; each is one audit refusal reason. */
export type GateRefusalReason = "scope-not-assigned" | "dynamics-org-host-unset";

/**
 * The downstream audience a resource's credential is narrowed to: Microsoft
 * Graph, or the configured per-org Dataverse host (FR-042). `undefined` for a
 * `dynamics` resource with no host configured, never a placeholder audience.
 */
export const audienceOfResource = (
  resource: CapabilityResource,
  dynamicsOrgHost: string | undefined,
): string | undefined =>
  match(resource)
    .with("graph", () => "https://graph.microsoft.com")
    .with("dynamics", () => (dynamicsOrgHost !== undefined ? `https://${dynamicsOrgHost}` : undefined))
    .exhaustive();

/** The shared verdict: the audience, or the first refusal reason in the documented order. */
const verdictOf = (
  name: string,
  resource: CapabilityResource,
  assigned: ReadonlySet<string>,
  dynamicsOrgHost: string | undefined,
): Result<string, GateRefusalReason> => {
  if (!assigned.has(name)) return err("scope-not-assigned");
  const audience = audienceOfResource(resource, dynamicsOrgHost);
  return audience === undefined ? err("dynamics-org-host-unset") : ok(audience);
};

// ── The raw-requirement gate ─────────────────────────────────────────────────

/**
 * `decideGate`'s verdict for one raw `requires` string. A refused or gated
 * arm carries the catalog-minted scope; the audience of a gated one comes from
 * that scope's resource.
 */
export type GateDecision =
  | { readonly kind: "pass-through" }
  | { readonly kind: "unknown"; readonly capability: string }
  | { readonly kind: "refused"; readonly scope: CapabilityScope; readonly reason: GateRefusalReason }
  | { readonly kind: "gated"; readonly scope: CapabilityScope; readonly audience: string };

/**
 * Decide one declared capability against the catalog, the agent client's
 * assigned scope names and the configured Dynamics org host. Pure and total.
 */
export const decideGate = (
  catalog: CapabilityCatalog,
  capability: string,
  assigned: ReadonlySet<string>,
  dynamicsOrgHost: string | undefined,
): GateDecision =>
  match<CapabilityClass, GateDecision>(classifyCapability(catalog, capability))
    .with({ kind: "not-brokered" }, () => ({ kind: "pass-through" }))
    .with({ kind: "unknown" }, (cls) => ({ kind: "unknown", capability: cls.capability }))
    .with({ kind: "brokered" }, ({ scope }) => {
      const verdict = verdictOf(scope.name, resourceOf(scope), assigned, dynamicsOrgHost);
      return verdict.ok
        ? { kind: "gated", scope, audience: verdict.value }
        : { kind: "refused", scope, reason: verdict.error };
    })
    .exhaustive();

// ── The mint path's gate ─────────────────────────────────────────────────────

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
  const verdict = verdictOf(capability.name, capability.resource, assigned, dynamicsOrgHost);
  if (!verdict.ok) return { kind: "refused", capability, reason: verdict.error };
  const audience = verdict.value as ResourceAudience;
  return { kind: "gated", gated: { capability, audience } as GatedCapability };
};
