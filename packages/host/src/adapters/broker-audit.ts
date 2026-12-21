/**
 * The correlated record of every capability-authority decision (mint, cache
 * reuse, fail-closed refusal) on the Entra federation path, emitted on both the
 * structured log and inside a tracer span so it survives whichever spine an
 * operator queries. It records decisions; it never makes them.
 *
 * The payload is built field by field, never by spreading an input, so no
 * credential a caller's value carries can reach a record (FR-022).
 *
 * @satisfies US6 — every mint and every refusal emits a correlated record.
 * Contributes to FR-021: run, node, agent client, Entra identity, scope,
 * authority mode and, for a user-origin run, the initiator `{realmSub, oid, tid}`.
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

/** Closed, so no free string reaches a refusal record. */
export type BrokerRefusalReason = PolicyRefusalReason | MintFailedReason;

export const mintFailedReasonOf = (fault: AcquisitionFault): MintFailedReason => `mint-failed:${fault.kind}`;

const FEDERATION_REJECTED = "mint-failed:federation-rejected";

/**
 * Only an Entra rejection can carry an AADSTS code: digits, never Entra's
 * description (INV-3). It tells an expired client secret (AADSTS7000215) from a
 * refused federated credential when the rejection's reason is `unknown`.
 */
export type MintFailedRefusal =
  | { readonly reason: Exclude<MintFailedReason, typeof FEDERATION_REJECTED> }
  | { readonly reason: typeof FEDERATION_REJECTED; readonly aadsts?: AadstsCode };

/** An absent code is no key at all. */
export const mintFailedRefusalOf = (fault: AcquisitionFault): MintFailedRefusal => {
  if (fault.kind !== "federation-rejected") return { reason: `mint-failed:${fault.kind}` };
  return fault.aadsts === undefined ? { reason: FEDERATION_REJECTED } : { reason: FEDERATION_REJECTED, aadsts: fault.aadsts };
};

export type BrokerRefusal = { readonly reason: PolicyRefusalReason } | MintFailedRefusal;

/** The initiator is present exactly for a user-origin run; attribution only, never authority. */
export type FederationRunOrigin =
  | { readonly kind: "agent"; readonly initiator?: never }
  | { readonly kind: "user"; readonly initiator: Initiator };

/**
 * `M` is the authority mode of the acquisition path that builds these fields,
 * so a delegated path's record cannot name `app` (#73).
 */
export type FederationAuditFields<M extends AuthorityMode = AuthorityMode> = {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly capability: GatedCapability;
  readonly agentClientId: AgentClientId;
  readonly entraIdentity: EntraIdentityRef;
  readonly authority: M;
  readonly origin: FederationRunOrigin;
};

/** The one path every mint goes by, named on each mint record as `via`. */
const FEDERATION_PATH = "entra-federation";

type Acquisition = "minted" | "cache-reuse";

export type BrokerAuditOutcome =
  | {
      readonly result: "mint";
      /**
       * Witnessed from the branch actually taken (`cache-reuse` includes a
       * shared in-flight acquisition), so `minted` records count real token
       * requests and SC-008 is verifiable from the production audit trail.
       */
      readonly acquisition: Acquisition;
    }
  | ({ readonly result: "refusal" } & BrokerRefusal);

const refusalRecord = (refusal: BrokerRefusal): Record<string, unknown> =>
  "aadsts" in refusal && refusal.aadsts !== undefined
    ? { reason: refusal.reason, aadsts: refusal.aadsts }
    : { reason: refusal.reason };

const entraIdentityRecord = (ref: EntraIdentityRef): Record<string, string> =>
  match(ref)
    .with({ model: "agent-id" }, (r) => ({ model: r.model, tenant: r.tenant, blueprint: r.blueprint, identity: r.identity }))
    .with({ model: "app-registration" }, (r) => ({ model: r.model, tenant: r.tenant, identity: r.identity }))
    .exhaustive();

const initiatorRecord = (origin: FederationRunOrigin): Record<string, unknown> =>
  match(origin)
    .with({ kind: "agent" }, () => ({}))
    .with({ kind: "user" }, ({ initiator }) => ({
      initiator: { realmSub: initiator.realmSub, oid: initiator.entra.oid, tid: initiator.entra.tid },
    }))
    .exhaustive();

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
 * `failedAcquisition` projects the fault itself, so no caller can drop the
 * AADSTS code. Auditing never alters control flow (A2): a throwing tracer or
 * logger is swallowed to a fallback inside the emitter, so a minted-then-cached
 * token is never lost as a thrown audit failure.
 */
export interface BrokerAudit {
  readonly mint: (fields: FederationAuditFields, acquisition: Acquisition) => Promise<void>;
  readonly refusal: (fields: FederationAuditFields, reason: PolicyRefusalReason) => Promise<void>;
  readonly failedAcquisition: (fields: FederationAuditFields, fault: AcquisitionFault) => Promise<void>;
}

const writeAuditFallback = (message: string): void => {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // stderr itself is unavailable.
  }
};

export const createBrokerAudit = (tracer: Tracer, logger: LogPort): BrokerAudit => {
  const emit = async (
    fields: FederationAuditFields,
    outcome: BrokerAuditOutcome,
  ): Promise<void> => {
    const payload = brokerAuditPayload(fields, outcome);
    const spanName =
      outcome.result === "mint" ? "capability.broker.mint" : "capability.broker.refusal";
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
        // The only trace left of this record, so it carries the whole
        // (credential-free) payload FR-021 requires.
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
