/**
 * Delegation establishment (AD-6) and re-establishment (AD-13): the one
 * on-behalf-of exchange that turns an initiator's verified Entra user token
 * into run-bound, write-once custody of the delegated refresh credential.
 *
 * Both run the same exchange, by the agent's own Entra identity and never with
 * app authority (FR-010): resolve the agent's identity and gate its delegated
 * capabilities (zero egress on either refusal), then the federated grant
 * (federated-grant.ts): the realm assertion for the first capability the gate
 * passes, then on-behalf-of with offline_access for that capability's
 * permissions at its audience (ADR-0106). Then ONE clock read `t`, after the exchange,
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
 *
 * Both are built over a required logger, `establishDelegation(logger)` and
 * `reestablishDelegation(logger)`, each the CT-3 signature: the contract's deps
 * carry no logger, so taking it first is what lets the type, not the wiring's
 * discipline, rule out an establishment that logs nothing. Every failure whose
 * cause the closed fault drops is logged where it is dropped, naming the run:
 *
 *   - both custody defects, a delegating access that delegates nothing and
 *     custody sealed under another binding, are the one CT-2 fault
 *     custody-defect{undeclared}; the line names which defect it is;
 *   - a failed custody put or get is unreachable{custody-store, network}; the
 *     line names the store's HostError kind (a duplicate-custody invariant
 *     violation, a Redis failure), so neither reads as a network outage.
 */

import { err, ok, type Result, type RunId } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type { EstablishmentFault, FederationGrant, GatedCapability } from "../domain/capability-authority-contract.js";
import { gateAdmitted } from "../domain/capability-gate.js";
import type { EstablishDelegationDeps, EstablishDelegationFn, ReestablishDelegationFn } from "../domain/delegated-custody-contract.js";
import {
  custodyBindingOf,
  establishFaultOf,
  openDelegationWindow,
  parseReestablished,
  renewedAuthority,
  transitionCustody,
} from "../domain/delegated-custody.js";
import { boundAuthorityOf } from "../domain/bound-authority.js";
import type { HostError } from "../domain/host-error.js";
import type {
  AdmittedCapability,
  DelegatedPermissions,
  DelegatingAccess,
  RedactedSecret,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { federatedGrant, NEVER_ABORTED } from "./federated-grant.js";

/** What the exchange needs of either path's deps: no custody, cipher, leg or clock. */
type ExchangeDeps = Omit<EstablishDelegationDeps, "custody" | "cipher" | "leg" | "now">;

/**
 * The custody store did not take the write or answer the read. The fault has
 * no field for the store's own error (CT-2), so the store hop is reported as a
 * network failure; the lifecycle releases whatever was or was not written.
 */
const CUSTODY_STORE_UNREACHABLE: EstablishmentFault = { kind: "unreachable", hop: "custody-store", cause: { kind: "network" } };

/**
 * The store's failure as the closed fault, after one line naming the run and
 * the store's HostError kind, the cause the fault drops: a failed write
 * (establishment) is an error, a failed read (re-establishment) a warning.
 */
const custodyStoreUnreachableOf = (logger: LogPort, path: "establish" | "reestablish", runId: RunId, error: HostError): EstablishmentFault => {
  if (path === "establish") logWithoutThrowing(logger, "error", "custody-establish-write-failed", { runId, error: error.kind });
  else logWithoutThrowing(logger, "warn", "custody-reestablish-read-failed", { runId, error: error.kind });
  return CUSTODY_STORE_UNREACHABLE;
};

const capabilityGrantOf = (capability: AdmittedCapability): FederationGrant => ({ kind: "capability", capability });

/**
 * The two custody defects, each ruled out by a contract, so each fails closed
 * with nothing written:
 *
 *   - delegates-nothing: a delegating access with no delegated capability,
 *     which its brand rules out; nothing to exchange for, zero egress.
 *   - sealed-under-another-binding: the cipher sealed the refresh credential
 *     under another binding than the re-established authority's
 *     (parseReestablished's custody-binding-mismatch), which
 *     CustodyCipher.seal's contract rules out; the custody could never be opened.
 *
 * They need different fixes but CT-2's custody-defect names neither, so both
 * ride `undeclared` and the log line, written where each is detected, tells
 * them apart.
 */
type CustodyDefect = "delegates-nothing" | "sealed-under-another-binding";

const UNDECLARED_DEFECT: EstablishmentFault = { kind: "custody-defect", fault: "undeclared" };

const CUSTODY_DEFECT_DETECTED = "delegation-custody-defect";

/** The defect's fault, after one error line naming the run and which defect it is. */
const custodyDefectOf = (logger: LogPort, runId: RunId, defect: CustodyDefect): EstablishmentFault => {
  logWithoutThrowing(logger, "error", CUSTODY_DEFECT_DETECTED, { runId, defect });
  return UNDECLARED_DEFECT;
};

type GrantMissing = Extract<EstablishmentFault, { readonly kind: "grant-missing" }>;

/** The capability the exchange is made for, and the permissions it was admitted with. */
type ExchangeCapability = { readonly gated: GatedCapability; readonly permissions: DelegatedPermissions };

/**
 * The capability the exchange is for: the first delegated one (in admission
 * order) the gate passes, whose permissions the on-behalf-of credential is
 * requested for at its audience. When the gate refuses every one (an unassigned scope, a
 * Dynamics resource with no org host), the agent can be granted none of them:
 * grant-missing naming each, before any egress.
 */
const exchangeCapabilityOf = (
  deps: ExchangeDeps,
  agent: AgentClientId,
  access: DelegatingAccess,
): Result<ExchangeCapability, GrantMissing | "delegates-nothing"> => {
  const assigned = deps.assignedScopes(agent);
  const refused: FederationGrant[] = [];
  for (const { capability, permissions } of access.delegated.values()) {
    const decision = gateAdmitted(capability, assigned, deps.dynamicsOrgHost);
    if (decision.kind === "gated") return ok({ gated: decision.gated, permissions });
    refused.push(capabilityGrantOf(capability));
  }
  const [first, ...rest] = refused;
  return first === undefined ? err("delegates-nothing") : err({ kind: "grant-missing", grants: [first, ...rest] });
};

/**
 * The one on-behalf-of exchange both paths make, as the federated grant
 * (federated-grant.ts): the refresh credential custody seals, or why there is none.
 */
const exchangeOnBehalfOf = async (
  deps: ExchangeDeps,
  logger: LogPort,
  runId: RunId,
  agent: AgentClientId,
  access: DelegatingAccess,
  grant: VerifiedDelegationGrant,
): Promise<Result<RedactedSecret, EstablishmentFault>> => {
  const identity = deps.identityOf(agent);
  if (!identity.ok) return identity;
  const exchange = exchangeCapabilityOf(deps, agent, access);
  if (!exchange.ok) return err(exchange.error === "delegates-nothing" ? custodyDefectOf(logger, runId, exchange.error) : exchange.error);
  const { gated, permissions } = exchange.value;
  const established = await federatedGrant(deps.mint, agent, gated, NEVER_ABORTED, (assertion, audience, signal) =>
    deps.entra.establishDelegation(identity.value, assertion, grant, { audience, permissions }, signal),
  );
  return established.ok ? ok(established.value.refresh) : established;
};

/** AD-6: establishment over `logger`, which every dropped cause is named on. */
export const establishDelegation =
  (logger: LogPort): EstablishDelegationFn =>
  async (deps, admitted, window) => {
    const { agentClientId, initiator, access, grant } = admitted.plan;
    const refresh = await exchangeOnBehalfOf(deps, logger, admitted.runId, agentClientId, access, grant);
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
    return put.ok ? ok(bound) : err(custodyStoreUnreachableOf(logger, "establish", bound.runId, put.error));
  };

/** AD-13: re-establishment over `logger`, which every dropped cause is named on. */
export const reestablishDelegation =
  (logger: LogPort): ReestablishDelegationFn =>
  async (deps, bound, grant) => {
    const { agentClientId, access } = bound.authority;
    const refresh = await exchangeOnBehalfOf(deps, logger, bound.runId, agentClientId, access, grant);
    if (!refresh.ok) return refresh;
    const t = deps.now();
    const { maxSec } = deps.leg.delegation;
    const renewed = renewedAuthority(bound, t, maxSec);
    const sealed = await deps.cipher.seal(custodyBindingOf(renewed), refresh.value);
    const state = await deps.custody.get(sealed.binding);
    if (!state.ok) return err(custodyStoreUnreachableOf(logger, "reestablish", bound.runId, state.error));
    const held = transitionCustody(state.value, { kind: "reestablish", sealed, nowMs: t, cap: maxSec });
    if (!held.ok) return err(establishFaultOf(held.error));
    const reestablished = parseReestablished(renewed, held.value);
    return reestablished.ok ? reestablished : err(custodyDefectOf(logger, bound.runId, "sealed-under-another-binding"));
  };
