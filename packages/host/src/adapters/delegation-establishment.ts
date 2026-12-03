/**
 * Delegation establishment (AD-6) and re-establishment (AD-13): the one
 * on-behalf-of exchange that turns an initiator's verified Entra user token
 * into run-bound, write-once custody of the delegated refresh credential.
 *
 * Both run the same exchange, by the agent's own Entra identity and never with
 * app authority (FR-010): resolve the agent's identity and gate its delegated
 * capabilities (zero egress on either refusal), mint the realm assertion for
 * the first capability the gate passes, then on-behalf-of with offline_access
 * at that capability's audience. Then ONE clock read `t`, after the exchange,
 * so a slow exchange never shortens the run's window (IN-3):
 *
 *   - establishDelegation: the run deadline is set here, once, by the INV-8
 *     owner's openDelegationWindow(t, window, max); the refresh credential is
 *     sealed under custodyBindingOf(bound) and the LC-1 establish guard runs
 *     before the one `put`. A window closed before custody could be written is
 *     window-closed (IN-19), with nothing written. No compensation: every Err,
 *     a failed or ambiguous put included, returns to the lifecycle, which
 *     releases.
 *   - reestablishDelegation: the re-established authority is built only by
 *     renewedAuthority (the deadline kept, a fresh custody expiry); custody is
 *     sealed under its binding, the current state is read and the LC-1
 *     reestablish guard decides, then parseReestablished pairs the two, refusing
 *     a held sealed under any other binding. Nothing is written: the fenced
 *     commit persists the Reestablished with the run record (INV-7).
 *
 * The user token and the refresh credential stay RedactedSecrets and are
 * dropped when these return; no returned value carries either.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type { EstablishmentFault, FederationGrant, GatedCapability } from "../domain/capability-authority-contract.js";
import { gateAdmitted } from "../domain/capability-gate.js";
import type {
  DelegatedCustodyStore,
  EstablishDelegationDeps,
  EstablishDelegationFn,
  ReestablishDelegationFn,
} from "../domain/delegated-custody-contract.js";
import {
  custodyBindingOf,
  establishFaultOf,
  openDelegationWindow,
  parseReestablished,
  renewedAuthority,
  transitionCustody,
} from "../domain/delegated-custody.js";
import { boundAuthorityOf } from "../domain/bound-authority.js";
import type {
  AdmittedCapability,
  DelegatingAccess,
  RedactedSecret,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { LogPort } from "../ports.js";

/** What the exchange needs of either path's deps: no custody, cipher, leg or clock. */
type ExchangeDeps = Omit<EstablishDelegationDeps, "custody" | "cipher" | "leg" | "now">;

/**
 * Establishment has no caller signal: each transport bounds its own request
 * and the lifecycle bounds the bracket, so the exchange is never aborted here.
 */
const NOT_ABORTED: AbortSignal = new AbortController().signal;

/**
 * The custody store did not take the write or answer the read. The fault has
 * no field for the store's own error (CT-2), so the store hop is reported as a
 * network failure, and custodyFailuresLogged has already logged the HostError
 * kind and the run; the lifecycle releases whatever was or was not written.
 */
const CUSTODY_STORE_UNREACHABLE: EstablishmentFault = { kind: "unreachable", hop: "custody-store", cause: { kind: "network" } };

/** The custody store as both establishments use it: establishDelegation writes, reestablishDelegation reads. */
type EstablishmentCustody = Pick<DelegatedCustodyStore, "put" | "get">;

/**
 * The custody store, every failed put or get logged with its run id and the
 * store's HostError kind before CUSTODY_STORE_UNREACHABLE drops them, so an
 * operator sees a duplicate-custody defect or the Redis failure, not a
 * network outage. Every answer is handed on unchanged; the wiring, which holds
 * the logger, builds both establishments over it.
 */
export const custodyFailuresLogged = (custody: EstablishmentCustody, logger: LogPort): EstablishmentCustody => ({
  put: async (held, nowMs) => {
    const put = await custody.put(held, nowMs);
    if (!put.ok) {
      logWithoutThrowing(logger, "error", "custody-establish-write-failed", { runId: held.sealed.binding.runId, error: put.error.kind });
    }
    return put;
  },
  get: async (binding) => {
    const got = await custody.get(binding);
    if (!got.ok) logWithoutThrowing(logger, "warn", "custody-reestablish-read-failed", { runId: binding.runId, error: got.error.kind });
    return got;
  },
});

const capabilityGrantOf = (capability: AdmittedCapability): FederationGrant => ({ kind: "capability", capability });

/**
 * A delegating access with no delegated capability, which its brand rules out:
 * nothing to exchange for, so it fails closed as a defect with zero egress.
 */
const DELEGATES_NOTHING: EstablishmentFault = { kind: "custody-defect", fault: "undeclared" };

/**
 * The cipher sealed the refresh credential under another binding than the
 * re-established authority's (parseReestablished's custody-binding-mismatch),
 * which CustodyCipher.seal's contract rules out: the custody could never be
 * opened, so it fails closed as a defect with nothing written. CT-2's
 * custody-defect names no binding fault, so it rides `undeclared`, as
 * DELEGATES_NOTHING does.
 */
const SEALED_UNDER_ANOTHER_BINDING: EstablishmentFault = { kind: "custody-defect", fault: "undeclared" };

/**
 * The capability the exchange is for: the first delegated one (in admission
 * order) the gate passes, whose audience the on-behalf-of credential is
 * requested at. When the gate refuses every one (an unassigned scope, a
 * Dynamics resource with no org host), the agent can be granted none of them:
 * grant-missing naming each, before any egress.
 */
const exchangeCapabilityOf = (
  deps: ExchangeDeps,
  agent: AgentClientId,
  access: DelegatingAccess,
): Result<GatedCapability, EstablishmentFault> => {
  const assigned = deps.assignedScopes(agent);
  const refused: FederationGrant[] = [];
  for (const { capability } of access.delegated.values()) {
    const decision = gateAdmitted(capability, assigned, deps.dynamicsOrgHost);
    if (decision.kind === "gated") return ok(decision.gated);
    refused.push(capabilityGrantOf(capability));
  }
  const [first, ...rest] = refused;
  return first === undefined ? err(DELEGATES_NOTHING) : err({ kind: "grant-missing", grants: [first, ...rest] });
};

/** The one on-behalf-of exchange both paths make: the refresh credential custody seals, or why there is none. */
const exchangeOnBehalfOf = async (
  deps: ExchangeDeps,
  agent: AgentClientId,
  access: DelegatingAccess,
  grant: VerifiedDelegationGrant,
): Promise<Result<RedactedSecret, EstablishmentFault>> => {
  const identity = deps.identityOf(agent);
  if (!identity.ok) return identity;
  const gated = exchangeCapabilityOf(deps, agent, access);
  if (!gated.ok) return gated;
  const assertion = await deps.mint.mintFederationAssertion(agent, gated.value.capability, NOT_ABORTED);
  if (!assertion.ok) return assertion;
  const established = await deps.entra.establishDelegation(identity.value, assertion.value, grant, gated.value.audience, NOT_ABORTED);
  return established.ok ? ok(established.value.refresh) : established;
};

export const establishDelegation: EstablishDelegationFn = async (deps, admitted, window) => {
  const { agentClientId, initiator, access, grant } = admitted.plan;
  const refresh = await exchangeOnBehalfOf(deps, agentClientId, access, grant);
  if (!refresh.ok) return refresh;
  const t = deps.now();
  const { maxSec } = deps.leg.delegation;
  const bound = boundAuthorityOf<UserDelegatedAuthority>({
    runId: admitted.runId,
    authority: { kind: "user-delegated", agentClientId, initiator, access, delegation: openDelegationWindow(t, window, maxSec) },
  });
  const sealed = await deps.cipher.seal(custodyBindingOf(bound), refresh.value);
  const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: t, cap: maxSec });
  if (!held.ok) return err(establishFaultOf(held.error));
  const put = await deps.custody.put(held.value, t);
  return put.ok ? ok(bound) : err(CUSTODY_STORE_UNREACHABLE);
};

export const reestablishDelegation: ReestablishDelegationFn = async (deps, bound, grant) => {
  const { agentClientId, access } = bound.authority;
  const refresh = await exchangeOnBehalfOf(deps, agentClientId, access, grant);
  if (!refresh.ok) return refresh;
  const t = deps.now();
  const { maxSec } = deps.leg.delegation;
  const renewed = renewedAuthority(bound, t, maxSec);
  const sealed = await deps.cipher.seal(custodyBindingOf(renewed), refresh.value);
  const state = await deps.custody.get(sealed.binding);
  if (!state.ok) return err(CUSTODY_STORE_UNREACHABLE);
  const held = transitionCustody(state.value, { kind: "reestablish", sealed, nowMs: t, cap: maxSec });
  if (!held.ok) return err(establishFaultOf(held.error));
  const reestablished = parseReestablished(renewed, held.value);
  return reestablished.ok ? reestablished : err(SEALED_UNDER_ANOTHER_BINDING);
};
