/**
 * Broker Audit — the correlated mint/refusal record emitted over the EXISTING
 * tracer/log spine (`shared.tracer` / `shared.logger`, or the wiring's audit
 * channel). Every authority decision the capability authority makes — a successful mint, a cache
 * reuse AND a fail-closed refusal — produces exactly one record of the Entra
 * federation path it was made on: the run, the node, the `scope` (the gated
 * capability's name), the agent client, the agent's own Entra identity, the
 * capability's authority mode and, for a user-origin run, the initiator
 * `{realmSub, oid, tid}`.
 *
 * @satisfies US6 — every mint and every refusal emits a correlated record.
 * Contributes to FR-021: every record carries run, node, agent client, Entra
 * identity, scope, authority mode and, for a user-origin run, the initiator.
 *
 * Design: this module is a thin, PURE-INPUT emitter. It does not decide whether
 * to mint — the capability authority does — it only records the decision the
 * capability authority already made. The optional initiator is modelled ABSENT
 * (rather than an empty sentinel) so the "no user" state stays honest: it
 * comes from the run origin, which carries one exactly for a user-origin run.
 * The payload is
 * built field by field from the declared fields, never by spreading an input,
 * so no credential a caller's value structurally carries can reach a record
 * (FR-022). The record is emitted on BOTH the structured log (operator-
 * queryable) and inside a tracer span (trace-correlated) so the audit survives
 * whichever spine an operator queries.
 */

import { match } from "ts-pattern";
import { safeErrorMessage } from "@fuguejs/framework";
import type { Tracer, RunId, NodeId } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";
import type { AgentClientId } from "../domain/auth.js";
import type { AadstsCode, AcquisitionFault, EntraIdentityRef, GatedCapability } from "../domain/capability-authority-contract.js";
import type { GateRefusalReason } from "../domain/capability-gate.js";
import type { AuthorityMode, Initiator } from "../domain/run-authority-contract.js";

/** A failed acquisition as a refusal record names it: the fault's kind, never its fields. */
export type MintFailedReason = `mint-failed:${AcquisitionFault["kind"]}`;

/** A refusal the capability authority decided without an acquisition: the gate's, or a gated capability no narrowed handle serves. */
export type PolicyRefusalReason = GateRefusalReason | "capability-without-handle";

/**
 * Why the capability authority refused a requirement it has a federation
 * subject for: a policy refusal or a failed acquisition. Closed, so no free
 * string reaches a refusal record.
 */
export type BrokerRefusalReason = PolicyRefusalReason | MintFailedReason;

/** The one builder of a MintFailedReason. */
export const mintFailedReasonOf = (fault: AcquisitionFault): MintFailedReason => `mint-failed:${fault.kind}`;

const FEDERATION_REJECTED = "mint-failed:federation-rejected";

/**
 * A failed acquisition as its refusal record names it: the fault's kind and,
 * for an Entra rejection that named one, the AADSTS code the classifier
 * kept. The code is digits, never Entra's description (INV-3), and it is what
 * tells an operator an expired client secret (AADSTS7000215) from a refused
 * federated credential when the rejection's reason is `unknown`. Only an Entra
 * rejection can carry a code.
 */
export type MintFailedRefusal =
  | { readonly reason: Exclude<MintFailedReason, typeof FEDERATION_REJECTED> }
  | { readonly reason: typeof FEDERATION_REJECTED; readonly aadsts?: AadstsCode };

/** The one builder of a MintFailedRefusal: an absent code is no key at all. */
export const mintFailedRefusalOf = (fault: AcquisitionFault): MintFailedRefusal => {
  if (fault.kind !== "federation-rejected") return { reason: `mint-failed:${fault.kind}` };
  return fault.aadsts === undefined ? { reason: FEDERATION_REJECTED } : { reason: FEDERATION_REJECTED, aadsts: fault.aadsts };
};

/** Why one refusal record was written: a policy reason, or a failed acquisition with its AADSTS code. */
export type BrokerRefusal = { readonly reason: PolicyRefusalReason } | MintFailedRefusal;

/**
 * Who started the run a federation record belongs to. A user-origin run always
 * carries its initiator and an agent-origin run never can, so a record's
 * initiator is present exactly when its run is user-origin. The initiator is
 * attribution only, never authority.
 */
export type FederationRunOrigin =
  | { readonly kind: "agent"; readonly initiator?: never }
  | { readonly kind: "user"; readonly initiator: Initiator };

/**
 * One record's correlation and subject on the Entra federation path (the
 * capability authority): the agent's realm assertion federated into its own
 * Entra identity. The record's `scope` is the gated capability's catalog name,
 * so it names exactly the capability the credential was (or would have been)
 * narrowed to, never a free string. `M` is the authority mode of the path the
 * record was made on (#73): the capability authority's AcquisitionPath<M>
 * builds each attempt's FederationAuditFields<M> itself, so a delegated
 * path's record cannot name `app`. The emitter reads any mode.
 */
export type FederationAuditFields<M extends AuthorityMode = AuthorityMode> = {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly capability: GatedCapability;
  readonly agentClientId: AgentClientId;
  /** The agent's own Entra identity the credential is (or would have been) issued to. */
  readonly entraIdentity: EntraIdentityRef;
  /** The capability's authority mode: the acquisition path's own. */
  readonly authority: M;
  readonly origin: FederationRunOrigin;
};

/** The one path every mint goes by, named on each mint record as `via`. */
const FEDERATION_PATH = "entra-federation";

/** Whether a resolution performed the token egress or reused existing authority. */
type Acquisition = "minted" | "cache-reuse";

/**
 * The outcome an audit record describes. A discriminated union, not a boolean
 * plus optional fields: a `mint` carries its acquisition witness; a `refusal`
 * carries the reason it was denied and, for an Entra rejection, its AADSTS
 * code. A mint names the federation path it went by; a refusal record carries
 * no minted-via tag.
 */
export type BrokerAuditOutcome =
  | {
      readonly result: "mint";
      /**
       * Whether THIS resolution performed the token egress (`"minted"`) or
       * reused existing authority (`"cache-reuse"` — a cache hit or a shared
       * in-flight acquisition). Witnessed from the branch actually taken, so
       * the count of `acquisition: "minted"` records equals the count of real
       * token requests — making SC-008 (≤1 token request per triple per TTL)
       * verifiable from the production audit trail, not just from
       * call-recording fakes.
       */
      readonly acquisition: Acquisition;
    }
  | ({ readonly result: "refusal" } & BrokerRefusal);

/** A refusal's outcome fields: its reason, and an AADSTS code only when one rode the rejection (no key otherwise). */
const refusalRecord = (refusal: BrokerRefusal): Record<string, unknown> =>
  "aadsts" in refusal && refusal.aadsts !== undefined
    ? { reason: refusal.reason, aadsts: refusal.aadsts }
    : { reason: refusal.reason };

/** The Entra identity as a record names it: identifiers only, the blueprint exactly under the Agent ID model. */
const entraIdentityRecord = (ref: EntraIdentityRef): Record<string, string> =>
  match(ref)
    .with({ model: "agent-id" }, (r) => ({ model: r.model, tenant: r.tenant, blueprint: r.blueprint, identity: r.identity }))
    .with({ model: "app-registration" }, (r) => ({ model: r.model, tenant: r.tenant, identity: r.identity }))
    .exhaustive();

/** The initiator as a record names it, flat; an agent-origin run's record has no initiator key at all. */
const initiatorRecord = (origin: FederationRunOrigin): Record<string, unknown> =>
  match(origin)
    .with({ kind: "agent" }, () => ({}))
    .with({ kind: "user" }, ({ initiator }) => ({
      initiator: { realmSub: initiator.realmSub, oid: initiator.entra.oid, tid: initiator.entra.tid },
    }))
    .exhaustive();

/**
 * Build the structured data payload for a record. Pure — exported so the field
 * set (correlation + subject + outcome) is assertable without standing up a
 * tracer. An absent initiator has no key at all rather than a null or empty
 * one. A mint names the path it went by as `via`.
 */
export const brokerAuditPayload = (
  fields: FederationAuditFields,
  outcome: BrokerAuditOutcome,
): Record<string, unknown> => ({
  runId: fields.runId as string,
  nodeId: fields.nodeId as string,
  scope: fields.capability.capability.name,
  agentClientId: fields.agentClientId,
  entraIdentity: entraIdentityRecord(fields.entraIdentity),
  authority: fields.authority,
  ...initiatorRecord(fields.origin),
  result: outcome.result,
  ...(outcome.result === "mint" ? { via: FEDERATION_PATH, acquisition: outcome.acquisition } : refusalRecord(outcome)),
});

/**
 * A bound audit emitter over the shared tracer + logger spine. The capability
 * authority calls `mint(...)` on every successful authority resolution,
 * `refusal(...)` on every fail-closed policy denial and `failedAcquisition(...)`
 * with the fault of every failed acquisition, which this module alone projects
 * into its refusal record (mintFailedRefusalOf), so no caller can drop the
 * AADSTS code an Entra rejection carries. Each wraps the emission in a tracer span (so the
 * record is trace-correlated) and write one structured log line (so it is
 * operator-queryable). Returns nothing — auditing NEVER alters control flow:
 * a throwing/rejecting tracer or logger is caught and swallowed-to-fallback
 * INSIDE the emitter (A2), so `mintFor`'s `Promise<Result<…>>` contract holds
 * (a minted-then-cached token is never lost as a thrown audit failure).
 */
export interface BrokerAudit {
  readonly mint: (fields: FederationAuditFields, acquisition: Acquisition) => Promise<void>;
  readonly refusal: (fields: FederationAuditFields, reason: PolicyRefusalReason) => Promise<void>;
  readonly failedAcquisition: (fields: FederationAuditFields, fault: AcquisitionFault) => Promise<void>;
}

/** Last-resort audit breadcrumb that bypasses the structured logger. */
const writeAuditFallback = (message: string): void => {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // stderr itself is unavailable — nothing further is possible.
  }
};

/**
 * Construct a `BrokerAudit` over the host's existing tracer and logger (or the
 * wiring's audit channel). The span name discriminates mint vs refusal so a
 * trace query can count each; the log message mirrors it. Both carry the
 * identical payload.
 */
export const createBrokerAudit = (tracer: Tracer, logger: LogPort): BrokerAudit => {
  const emit = async (
    fields: FederationAuditFields,
    outcome: BrokerAuditOutcome,
  ): Promise<void> => {
    const payload = brokerAuditPayload(fields, outcome);
    const spanName =
      outcome.result === "mint" ? "capability.broker.mint" : "capability.broker.refusal";
    // Auditing NEVER alters control flow (A2): a throwing tracer or logger must
    // not propagate out of the capability authority's `mintFor` (whose contract is a typed
    // Result, not a rejected Promise) — on the success path the token is already
    // minted+cached, so a throw here would lose it as an exception. Catch and
    // swallow to a last-resort log; if even that throws, there is nothing left
    // to do but stay silent rather than reject.
    try {
      await tracer.withSpan(spanName, "capability-broker", async () => {
        if (outcome.result === "mint") {
          logger.info("capability broker minted authority", payload);
        } else {
          logger.warn("capability broker refused authority", payload);
        }
      });
    } catch (auditErr) {
      try {
        logger.error("capability broker audit emission failed — record may be lost", {
          ...payload,
          auditError: safeErrorMessage(auditErr),
        });
      } catch (loggerError) {
        // The breadcrumb is the only trace left of this record, so it carries
        // the whole payload: credential-free by construction, and the subject
        // FR-021 requires (agent client, Entra identity, authority mode,
        // initiator) survives with it.
        writeAuditFallback(
          `capability broker audit emission failed — record may be lost; ` +
            `record=${JSON.stringify(payload)}; audit failure=${safeErrorMessage(auditErr)}; ` +
            `logger failure=${safeErrorMessage(loggerError)}`,
        );
      }
    }
  };

  return {
    mint: (fields, acquisition) => emit(fields, { result: "mint", acquisition }),
    refusal: (fields, reason) => emit(fields, { result: "refusal", reason }),
    failedAcquisition: (fields, fault) => emit(fields, { result: "refusal", ...mintFailedRefusalOf(fault) }),
  };
};
