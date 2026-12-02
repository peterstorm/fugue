/**
 * Broker Audit — the correlated mint/refusal record emitted over the EXISTING
 * tracer/log spine (`shared.tracer` / `shared.logger`, or the wiring's audit
 * channel). Every authority decision the capability authority makes — a successful mint, a cache
 * reuse AND a fail-closed refusal — produces exactly one record carrying the
 * run, the node and the `scope`, plus the subject of the path the decision was
 * made on:
 *
 *   - the Entra federation path (the capability authority): the scope is the
 *     gated capability's name; the subject is the agent client, the agent's own
 *     Entra identity, the capability's authority mode and, for a user-origin
 *     run, the initiator `{realmSub, oid, tid}` (FR-021);
 *   - the client-credentials record shape: the scope is the hop's requested
 *     string; the subject is `azp` and, for a user hop, `sub` (FR-504). No
 *     production path emits it: the capability authority, this module's only
 *     caller, records federation decisions alone.
 *
 * @satisfies US6 — every mint and every refusal emits a correlated record.
 * @satisfies FR-504 — on the client-credentials path, mint AND refusal each
 *   emit a record with sub/azp/runId/nodeId/scope; 100% coverage.
 * @satisfies SC-009 — on the client-credentials path, 100% of mints and 100%
 *   of refusals produce a correlated record with those five fields.
 * Contributes to FR-021: a federation-path record carries run, node, agent
 * client, Entra identity, scope, authority mode and, for a user-origin run,
 * the initiator.
 *
 * Design: this module is a thin, PURE-INPUT emitter. It does not decide whether
 * to mint — the capability authority does — it only records the decision the
 * capability authority already made. Optional subjects (`sub`, `initiator`) are modelled ABSENT (rather than
 * an empty-string sentinel) so the "no user" state stays honest; a federation
 * record's initiator comes from its run origin, which carries one exactly for
 * a user-origin run. The payload is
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
import type { EntraIdentityRef, GatedCapability } from "../domain/capability-authority-contract.js";
import type { AuthorityMode, Initiator } from "../domain/run-authority-contract.js";

/** What every record correlates: the run and the node. Each path supplies the record's `scope` its own way. */
type AuditCorrelation = {
  readonly runId: RunId;
  readonly nodeId: NodeId;
};

/**
 * A client-credentials hop's record subject: `sub` is absent for an
 * agent-initiated hop and the user's subject for a user-initiated one; `azp`
 * is always the agent client. The capability authority never emits one.
 */
export type ClientCredentialsAuditFields = AuditCorrelation & {
  readonly path: "client_credentials";
  /** The requested downstream scope string (e.g. `"msgraph:mail.send"`). */
  readonly scope: string;
  /** End-user subject — present only for user-initiated hops. */
  readonly sub?: string;
  /** Authorized agent client id — always present. */
  readonly azp: string;
};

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
 * The Entra federation path (the capability authority): the agent's realm
 * assertion federated into its own Entra identity. The record's `scope` is the
 * gated capability's catalog name, so it names exactly the capability the
 * credential was (or would have been) narrowed to, never a free string.
 */
export type FederationAuditFields = AuditCorrelation & {
  readonly path: "entra-federation";
  readonly capability: GatedCapability;
  readonly agentClientId: AgentClientId;
  /** The agent's own Entra identity the credential is (or would have been) issued to. */
  readonly entraIdentity: EntraIdentityRef;
  /** The capability's authority mode. */
  readonly authority: AuthorityMode;
  readonly origin: FederationRunOrigin;
};

/** One record's subject, discriminated by the path the authority decision was made on. */
export type BrokerAuditFields = ClientCredentialsAuditFields | FederationAuditFields;

/** Whether a resolution performed the token egress or reused existing authority. */
type Acquisition = "minted" | "cache-reuse";

/**
 * The outcome an audit record describes. A discriminated union, not a boolean
 * plus optional fields: a `mint` carries its acquisition witness; a `refusal`
 * carries the reason it was denied. The path a mint went by is the fields'
 * `path`, so a record cannot name a path other than the one its subject
 * belongs to, and a refusal record carries no minted-via tag.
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
  | { readonly result: "refusal"; readonly reason: string };

/** The Entra identity as a record names it: identifiers only, the blueprint exactly under the Agent ID model. */
const entraIdentityRecord = (ref: EntraIdentityRef): Record<string, string> =>
  match(ref)
    .with({ model: "agent-id" }, (r) => ({ model: r.model, tenant: r.tenant, blueprint: r.blueprint, identity: r.identity }))
    .with({ model: "app-registration" }, (r) => ({ model: r.model, tenant: r.tenant, identity: r.identity }))
    .exhaustive();

/** The record's scope: the hop's requested string on the legacy path, the gated capability's name on the federation path. */
const scopeOf = (fields: BrokerAuditFields): string =>
  match(fields)
    .with({ path: "client_credentials" }, (f) => f.scope)
    .with({ path: "entra-federation" }, (f) => f.capability.capability.name)
    .exhaustive();

/** The initiator as a record names it, flat; an agent-origin run's record has no initiator key at all. */
const initiatorRecord = (origin: FederationRunOrigin): Record<string, unknown> =>
  match(origin)
    .with({ kind: "agent" }, () => ({}))
    .with({ kind: "user" }, ({ initiator }) => ({
      initiator: { realmSub: initiator.realmSub, oid: initiator.entra.oid, tid: initiator.entra.tid },
    }))
    .exhaustive();

/** The subject fields of a record, per path. */
const subjectRecord = (fields: BrokerAuditFields): Record<string, unknown> =>
  match(fields)
    .with({ path: "client_credentials" }, (f) => ({
      ...(f.sub !== undefined ? { sub: f.sub } : {}),
      azp: f.azp,
    }))
    .with({ path: "entra-federation" }, (f) => ({
      agentClientId: f.agentClientId,
      entraIdentity: entraIdentityRecord(f.entraIdentity),
      authority: f.authority,
      ...initiatorRecord(f.origin),
    }))
    .exhaustive();

/**
 * Build the structured data payload for a record. Pure — exported so the field
 * set (correlation + subject + outcome) is assertable without standing up a
 * tracer. An absent optional subject has no key at all rather than a null or
 * empty one. A mint names the path it went by as `via`.
 */
export const brokerAuditPayload = (
  fields: BrokerAuditFields,
  outcome: BrokerAuditOutcome,
): Record<string, unknown> => ({
  runId: fields.runId as string,
  nodeId: fields.nodeId as string,
  scope: scopeOf(fields),
  ...subjectRecord(fields),
  result: outcome.result,
  ...(outcome.result === "mint"
    ? { via: fields.path, acquisition: outcome.acquisition }
    : { reason: outcome.reason }),
});

/**
 * A bound audit emitter over the shared tracer + logger spine. The capability
 * authority calls `mint(...)` on every successful authority resolution and `refusal(...)` on
 * every fail-closed denial. Both wrap the emission in a tracer span (so the
 * record is trace-correlated) and write one structured log line (so it is
 * operator-queryable). Returns nothing — auditing NEVER alters control flow:
 * a throwing/rejecting tracer or logger is caught and swallowed-to-fallback
 * INSIDE the emitter (A2), so `mintFor`'s `Promise<Result<…>>` contract holds
 * (a minted-then-cached token is never lost as a thrown audit failure).
 */
export interface BrokerAudit {
  readonly mint: (fields: BrokerAuditFields, acquisition: Acquisition) => Promise<void>;
  readonly refusal: (fields: BrokerAuditFields, reason: string) => Promise<void>;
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
    fields: BrokerAuditFields,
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
        // the whole payload: credential-free by construction, and on the
        // federation path the subject FR-021 requires (agent client, Entra
        // identity, authority mode, initiator) survives with it.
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
  };
};
