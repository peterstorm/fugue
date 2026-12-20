/**
 * Delegation establishment (AD-6) and re-establishment (AD-13): the one
 * on-behalf-of exchange that turns an initiator's verified Entra user token
 * into run-bound, write-once custody of the delegated refresh credential.
 *
 * Both exchange by the agent's own Entra identity, never with app authority
 * (FR-010): resolve the identity and gate its delegated capabilities (zero
 * egress on refusal), then the federated grant for the first capability the
 * gate passes (ADR-0106). Then one clock read `t`, after the exchange, so a
 * slow exchange never shortens the run's window (IN-3).
 *
 *   - establishDelegation: the run deadline is set once by
 *     boundFromEstablishment (INV-8's openDelegationWindow); the LC-1
 *     establish guard runs before the one `put`. A window closed before
 *     custody could be written is window-closed (IN-19), nothing written. No
 *     compensation: every Err returns to the lifecycle, which releases.
 *   - reestablishDelegation: boundFromRenewal keeps the deadline with a fresh
 *     custody expiry; the LC-1 reestablish guard decides, and
 *     parseReestablished refuses a held sealed under any other binding.
 *     Nothing is written: the fenced commit persists it with the run record
 *     (INV-7).
 *
 * The user token and refresh credential stay RedactedSecrets; no returned
 * value carries either. The logger is taken first so the type rules out an
 * establishment that logs nothing; every cause the closed fault drops is
 * logged where it is dropped, naming the run.
 */

import { err, ok, type Result, type RunId } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type { EstablishmentFault, FederationGrant, GatedCapability } from "../domain/capability-authority-contract.js";
import { gateAdmitted } from "../domain/capability-gate.js";
import type { EstablishDelegationDeps, EstablishDelegationFn, ReestablishDelegationFn } from "../domain/delegated-custody-contract.js";
import {
  custodyBindingOf,
  establishFaultOf,
  parseReestablished,
  transitionCustody,
} from "../domain/delegated-custody.js";
import { boundFromEstablishment, boundFromRenewal } from "../domain/bound-authority.js";
import type { HostError } from "../domain/host-error.js";
import type {
  AdmittedCapability,
  DelegatedPermissions,
  DelegatingAccess,
  RedactedSecret,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { federatedGrant, NEVER_ABORTED } from "./federated-grant.js";

type ExchangeDeps = Omit<EstablishDelegationDeps, "custody" | "cipher" | "leg" | "now">;

/** The fault has no field for the store's own error (CT-2), so the store hop is reported as a network failure. */
const CUSTODY_STORE_UNREACHABLE: EstablishmentFault = { kind: "unreachable", hop: "custody-store", cause: { kind: "network" } };

/** Logs the HostError kind the fault drops, so neither reads as a network outage. */
const custodyStoreUnreachableOf = (logger: LogPort, path: "establish" | "reestablish", runId: RunId, error: HostError): EstablishmentFault => {
  if (path === "establish") logWithoutThrowing(logger, "error", "custody-establish-write-failed", { runId, error: error.kind });
  else logWithoutThrowing(logger, "warn", "custody-reestablish-read-failed", { runId, error: error.kind });
  return CUSTODY_STORE_UNREACHABLE;
};

const capabilityGrantOf = (capability: AdmittedCapability): FederationGrant => ({ kind: "capability", capability });

/**
 * Two defects a contract rules out (DelegatingAccess's brand;
 * CustodyCipher.seal), each failing closed with nothing written. CT-2's
 * custody-defect names neither, so both ride `undeclared` and the log line
 * tells them apart.
 */
type CustodyDefect = "delegates-nothing" | "sealed-under-another-binding";

const UNDECLARED_DEFECT: EstablishmentFault = { kind: "custody-defect", fault: "undeclared" };

const CUSTODY_DEFECT_DETECTED = "delegation-custody-defect";

const custodyDefectOf = (logger: LogPort, runId: RunId, defect: CustodyDefect): EstablishmentFault => {
  logWithoutThrowing(logger, "error", CUSTODY_DEFECT_DETECTED, { runId, defect });
  return UNDECLARED_DEFECT;
};

type GrantMissing = Extract<EstablishmentFault, { readonly kind: "grant-missing" }>;

type ExchangeCapability = { readonly gated: GatedCapability; readonly permissions: DelegatedPermissions };

/** The first delegated capability (admission order) the gate passes; none passing is grant-missing, before any egress. */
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

/** AD-6 */
export const establishDelegation =
  (logger: LogPort): EstablishDelegationFn =>
  async (deps, admitted, window) => {
    const { agentClientId, access, grant } = admitted.plan;
    const refresh = await exchangeOnBehalfOf(deps, logger, admitted.runId, agentClientId, access, grant);
    if (!refresh.ok) return refresh;
    const t = deps.now();
    const { maxSec } = deps.leg.delegation;
    const bound = boundFromEstablishment(admitted, t, window, maxSec);
    const sealed = await deps.cipher.seal(custodyBindingOf(bound), refresh.value);
    const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: t, cap: maxSec });
    if (!held.ok) return err(establishFaultOf(held.error));
    const put = await deps.custody.put(held.value, t);
    return put.ok ? ok(bound) : err(custodyStoreUnreachableOf(logger, "establish", bound.runId, put.error));
  };

/** AD-13 */
export const reestablishDelegation =
  (logger: LogPort): ReestablishDelegationFn =>
  async (deps, bound, grant) => {
    const { agentClientId, access } = bound.authority;
    const refresh = await exchangeOnBehalfOf(deps, logger, bound.runId, agentClientId, access, grant);
    if (!refresh.ok) return refresh;
    const t = deps.now();
    const { maxSec } = deps.leg.delegation;
    const renewed = boundFromRenewal(bound, t, maxSec);
    const sealed = await deps.cipher.seal(custodyBindingOf(renewed), refresh.value);
    const state = await deps.custody.get(sealed.binding);
    if (!state.ok) return err(custodyStoreUnreachableOf(logger, "reestablish", bound.runId, state.error));
    const held = transitionCustody(state.value, { kind: "reestablish", sealed, nowMs: t, cap: maxSec });
    if (!held.ok) return err(establishFaultOf(held.error));
    const reestablished = parseReestablished(renewed, held.value);
    return reestablished.ok ? reestablished : err(custodyDefectOf(logger, bound.runId, "sealed-under-another-binding"));
  };
