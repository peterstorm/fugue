/**
 * The two total projections of the acquisition-fault vocabulary (AD-8), each
 * applied in exactly one module.
 *
 *   frameworkErrorOf (capability-authority.ts): a mint-path fault becomes the
 *   node's framework error. `unreachable` is the only retriable projection
 *   (`infra-unreachable`); every other fault is a settled answer or a
 *   configuration state (`authority-unavailable`). The scope is read from the
 *   fault itself, so no caller can pair a fault with another requirement.
 *
 *   runAuthorityRefusalOf (run-authority-lifecycle.ts): an establishment fault
 *   becomes `delegation-not-established{reason}` by the contract's
 *   EstablishmentRefusalReasonOf rows. `window-closed` (IN-19) is its own
 *   reason, never `unreachable`.
 *
 * Nothing here carries free text: an infra-unreachable message is rendered
 * from the hop, the status digits and fixed words only (FR-022, INV-3). The
 * one identity-provider value either projection carries is a refusal's claims
 * challenge, already parsed (ADR-0111): onto the framework cause
 * `reauthorization-required{refused}` and onto `delegation-not-established{refused}`.
 */

import type { AuthorityUnavailableCause, ClaimsChallenge } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { AgentClientId } from "./auth.js";
import type {
  AcquisitionFault,
  EstablishmentFault,
  EstablishmentRefusalReasonOf,
  FederationGrant,
  FrameworkErrorOfFn,
  Hop,
  MintPathFrameworkError,
  RunAuthorityRefusalOfFn,
  UnreachableCause,
} from "./capability-authority-contract.js";
import type { EstablishmentRefusal, NonEmptyArray } from "./run-authority-contract.js";

type InfraUnreachable = Extract<MintPathFrameworkError, { readonly kind: "infra-unreachable" }>;
type Unreachable = Extract<AcquisitionFault, { readonly kind: "unreachable" }>;
type SettledFault = Exclude<AcquisitionFault, Unreachable>;
type ReauthorizationRequired = Extract<AcquisitionFault, { readonly kind: "reauthorization-required" }>;
type SettledCause = Exclude<AuthorityUnavailableCause, { readonly kind: "authority-changed" | "capability-not-admitted" }>;

/**
 * A refusal's claims challenge as an own `claims` key, or no key at all: the
 * framework compares an error's own data exactly, so an absent challenge is
 * never an own `claims: undefined`.
 */
const claimsOf = (claims: ClaimsChallenge | undefined): { readonly claims?: ClaimsChallenge } =>
  claims === undefined ? {} : { claims };

// ── frameworkErrorOf ─────────────────────────────────────────────────────────

/** A grant as its realm scope token. */
const scopeTokenOf = (grant: FederationGrant): string =>
  match(grant)
    .with({ kind: "entra-exchange" }, () => "entra-exchange")
    .with({ kind: "capability" }, ({ capability }) => capability.name)
    .exhaustive();

const scopeTokensOf = ([first, ...rest]: NonEmptyArray<FederationGrant>): NonEmptyArray<string> => [
  scopeTokenOf(first),
  ...rest.map(scopeTokenOf),
];

/** The framework's broker-hop role for each hop. The custody read is the first step of exchanging the held refresh credential. */
const OPERATION_OF: { readonly [H in Hop]: InfraUnreachable["operation"] } = {
  realm: "mint",
  entra: "federation",
  "custody-store": "exchange",
};

/** The hop, the status digits and fixed words: nothing else reaches the message. */
const unreachableMessageOf = (hop: Hop, cause: UnreachableCause): string =>
  match(cause)
    .with({ kind: "status" }, ({ status }) => `${hop} answered transient status ${status}`)
    .with({ kind: "timeout" }, () => `${hop} request timeout`)
    .with({ kind: "network" }, () => `${hop} network failure`)
    .exhaustive();

const infraUnreachableOf = ({ hop, cause }: Unreachable): InfraUnreachable => ({
  kind: "infra-unreachable",
  operation: OPERATION_OF[hop],
  hop,
  message: unreachableMessageOf(hop, cause),
});

/**
 * A re-authorization fault as the framework cause carries it: the reason, and a
 * refusal's claims challenge when Entra named one (ADR-0111). Built field by
 * field, so an absent challenge is no own `claims` key at all.
 */
const reauthorizationCauseOf = (fault: ReauthorizationRequired): SettledCause =>
  match(fault)
    .returnType<SettledCause>()
    .with({ reason: "refused" }, ({ claims }) => ({ kind: "reauthorization-required", reason: "refused", ...claimsOf(claims) }))
    .with({ reason: "custody-expired" }, { reason: "custody-absent" }, ({ reason }) => ({ kind: "reauthorization-required", reason }))
    .exhaustive();

const settledCauseOf = (fault: SettledFault): SettledCause =>
  match(fault)
    .with({ kind: "grant-missing" }, ({ grants }): SettledCause => ({ kind: "federation-grant-missing", grants: scopeTokensOf(grants) }))
    .with({ kind: "unconfigured" }, ({ keys }): SettledCause => ({ kind: "authority-unconfigured", missing: keys }))
    .with({ kind: "federation-rejected" }, ({ reason }): SettledCause => ({ kind: "federation-rejected", reason }))
    .with({ kind: "reauthorization-required" }, reauthorizationCauseOf)
    .exhaustive();

const authorityUnavailable = (
  scope: string,
  agent: AgentClientId,
  cause: Exclude<AuthorityUnavailableCause, { readonly kind: "authority-changed" }>,
): MintPathFrameworkError => ({ kind: "authority-unavailable", scope, agentClientId: agent, cause });

export const frameworkErrorOf: FrameworkErrorOfFn = (fault, agent) =>
  match(fault)
    .with({ kind: "not-admitted" }, ({ route }) =>
      authorityUnavailable(route.capability, agent, { kind: "capability-not-admitted" }),
    )
    .with({ kind: "acquisition-failed" }, ({ capability, fault: acquisition }) =>
      acquisition.kind === "unreachable"
        ? infraUnreachableOf(acquisition)
        : authorityUnavailable(capability.name, agent, settledCauseOf(acquisition)),
    )
    .exhaustive();

// ── runAuthorityRefusalOf ────────────────────────────────────────────────────

/**
 * The refusal reason per establishment fault kind. Typed by the contract's
 * exact-row table, so a missing, extra or changed row fails to compile: the
 * table is this projection's totality proof, and indexing it keeps each
 * fault kind's reason in the result type.
 */
const REFUSAL_REASON_OF: EstablishmentRefusalReasonOf = {
  "grant-missing": "grant-missing",
  unconfigured: "unconfigured",
  "federation-rejected": "federation-rejected",
  "reauthorization-required": "refused",
  unreachable: "unreachable",
  "window-closed": "window-closed",
  "custody-defect": "defect",
};

/**
 * Overloaded as the classifier is: the generic signature keeps each fault
 * kind's reason in the result type; the implementation is total over
 * EstablishmentFault. A re-authorization fault is the one row whose refusal
 * may carry a claims challenge (ADR-0111), its `refused` reason the table's.
 */
function refusalOf<F extends EstablishmentFault>(
  fault: F,
): EstablishmentRefusal & { readonly reason: EstablishmentRefusalReasonOf[F["kind"]] };
function refusalOf(fault: EstablishmentFault): EstablishmentRefusal {
  const kind = "delegation-not-established";
  return fault.kind === "reauthorization-required"
    ? { kind, reason: REFUSAL_REASON_OF[fault.kind], ...claimsOf(fault.claims) }
    : { kind, reason: REFUSAL_REASON_OF[fault.kind] };
}

export const runAuthorityRefusalOf: RunAuthorityRefusalOfFn = refusalOf;
