/**
 * The presentation of CT-1's refusal vocabulary as a HostError carries it:
 * the run-authority refusal (`run-authority-refused`) and the identity
 * configuration fault (`identity-config-invalid`). One module owns, for each:
 *
 *   - parse: the snapshot parser the HostError seam rebuilds it with, exact
 *     keys per kind, every branded id through its own parser and a refused
 *     delegation's claims challenge through `parseClaimsChallenge`, frozen;
 *   - status: a refusal's HTTP status, typed by the contract's
 *     RunAuthorityRefusalHttpStatus (an identity fault is always a 500 host
 *     configuration fault, which host-error.ts decides with its kind);
 *   - describe: the one line a caller or an operator reads, naming only
 *     checks, keys, fields, nodes, capabilities, agent clients and the
 *     audience, never a claim value, a claims challenge or a secret (a
 *     client reads a challenge from the refusal's `details`, ADR-0111).
 *
 * host-error.ts delegates to these through one entry per HostError kind, so
 * adding a refusal kind or an identity fault touches the contract and this
 * module only. Every table here is total over its union at compile time.
 */

import { parseClaimsChallenge, tryDagId, tryNodeId } from "@fuguejs/framework";
import { match, P } from "ts-pattern";
import { parseAgentClientId, type AgentClientId } from "./auth.js";
import { parseEntraClientId } from "./entra-guid.js";
import type {
  DelegatedAuthorizationHeaderName,
  DelegatedTokenInvalidReason,
  DelegationNotEstablishedReason,
  DelegationUnavailableKey,
  IdentityConfigFault,
  NonEmptyArray,
  RequirementRef,
  RunAuthorityRefusal,
  RunAuthorityRefusalHttpStatus,
  RunAuthorityRefusalStatus,
} from "./run-authority-contract.js";
import { hasExactOwnStringKeys, isRecord, isString, memberOf, parseBranded, parseNonEmpty } from "./snapshot-parse.js";

type Snapshot = Readonly<Record<string, unknown>>;

const parseDagId = parseBranded(tryDagId);
const parseNodeId = parseBranded(tryNodeId);

/** A refusal's audience: an Entra application (client) id, parsed by the one Entra GUID owner. */
const parseAudience = parseBranded(parseEntraClientId);

// ── Identity configuration faults: parse ─────────────────────────────────────

/** At least one agent client id, each through the brand's one parser; a fresh frozen array. */
const parseAgentClientIds = (value: unknown): NonEmptyArray<AgentClientId> | undefined =>
  parseNonEmpty(value, parseBranded(parseAgentClientId));

const isWholeSeconds = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** One identity fault, exact keys per kind; frozen. */
export const parseIdentityConfigFault = (value: unknown): IdentityConfigFault | undefined => {
  if (!isRecord(value)) return undefined;
  const exact = (...keys: readonly string[]): boolean => hasExactOwnStringKeys(value, ["kind", ...keys]);
  const fault: IdentityConfigFault | undefined = match(value.kind)
    .with("identity-model-missing", (kind) => (exact() ? { kind } : undefined))
    .with("identity-model-unknown", (kind) =>
      exact("value") && isString(value.value) ? { kind, value: value.value } : undefined)
    .with("blueprint-forbidden", (kind) =>
      exact("model") && value.model === "app-registration" ? { kind, model: "app-registration" as const } : undefined)
    // ENTRA_AGENT_IDENTITIES and ENTRA_AGENT_BLUEPRINTS are refused alike: a
    // mapped agent without an entry, an entry no DAG maps, one id for two agents.
    .with(P.union("agent-identity-missing", "blueprint-missing"), (kind) => {
      const agentClientIds = exact("agentClientIds") ? parseAgentClientIds(value.agentClientIds) : undefined;
      return agentClientIds === undefined ? undefined : { kind, agentClientIds };
    })
    .with(P.union("agent-identity-orphan", "blueprint-orphan"), (kind) => {
      const agentClientIds = exact("agentClientIds") ? parseNonEmpty(value.agentClientIds, (id) => (isString(id) ? id : undefined)) : undefined;
      return agentClientIds === undefined ? undefined : { kind, agentClientIds };
    })
    .with(P.union("agent-identity-shared", "blueprint-shared"), (kind) => {
      const agentClientIds = exact("entraClientId", "agentClientIds") ? parseAgentClientIds(value.agentClientIds) : undefined;
      return agentClientIds === undefined || !isString(value.entraClientId)
        ? undefined
        : { kind, entraClientId: value.entraClientId, agentClientIds };
    })
    .with("removed-key", (kind) =>
      exact("key", "replacement") && value.key === "ENTRA_CLIENT_ID" && isString(value.replacement)
        ? { kind, key: "ENTRA_CLIENT_ID" as const, replacement: value.replacement }
        : undefined)
    .with("custody-max-exceeds-run-ttl", (kind) =>
      exact("maxSec", "runTtlSec") && isWholeSeconds(value.maxSec) && isWholeSeconds(value.runTtlSec)
        ? { kind, maxSec: value.maxSec, runTtlSec: value.runTtlSec }
        : undefined)
    .with("delegation-required-by-override", (kind) => {
      if (!exact("capabilities", "missing")) return undefined;
      const capabilities = parseNonEmpty(value.capabilities, (name) => (isString(name) ? name : undefined));
      const missing = parseNonEmpty(value.missing, unavailableKeyOf);
      return capabilities === undefined || missing === undefined ? undefined : { kind, capabilities, missing };
    })
    .otherwise(() => undefined);
  return fault === undefined ? undefined : Object.freeze(fault);
};

// ── Run-authority refusals: parse ────────────────────────────────────────────

const parseRequirementRef = (value: unknown): RequirementRef | undefined => {
  if (!isRecord(value) || !hasExactOwnStringKeys(value, ["nodeId", "capability"])) return undefined;
  const nodeId = parseNodeId(value.nodeId);
  return nodeId === undefined || !isString(value.capability)
    ? undefined
    : Object.freeze({ nodeId, capability: value.capability });
};

const tokenInvalidReasonOf = memberOf<DelegatedTokenInvalidReason>({
  malformed: "malformed",
  signature: "signature",
  issuer: "issuer",
  tenant: "tenant",
  audience: "audience",
  client: "client",
  expired: "expired",
  "not-yet-valid": "not-yet-valid",
  "not-delegated": "not-delegated",
  scope: "scope",
  version: "version",
});

const notEstablishedReasonOf = memberOf<DelegationNotEstablishedReason>({
  refused: "refused",
  "federation-rejected": "federation-rejected",
  "grant-missing": "grant-missing",
  unreachable: "unreachable",
  unconfigured: "unconfigured",
  defect: "defect",
  "window-closed": "window-closed",
});

const unavailableKeyOf = memberOf<DelegationUnavailableKey>({
  ENTRA_TENANT_ID: "ENTRA_TENANT_ID",
  ENTRA_AGENT_IDENTITIES: "ENTRA_AGENT_IDENTITIES",
  DELEGATED_CUSTODY_KEYS: "DELEGATED_CUSTODY_KEYS",
  DELEGATED_CLIENT_APPS: "DELEGATED_CLIENT_APPS",
  DELEGATED_SCOPE: "DELEGATED_SCOPE",
});

const bindingFieldOf = memberOf<"oid" | "tid">({ oid: "oid", tid: "tid" });
const initiatorFieldOf = memberOf<"identity" | "oid" | "tid">({ identity: "identity", oid: "oid", tid: "tid" });

type RefusalKind = RunAuthorityRefusal["kind"];
type RefusalOf<K extends RefusalKind> = Extract<RunAuthorityRefusal, { readonly kind: K }>;
type RefusalParser<K extends RefusalKind> = (snapshot: Snapshot) => RefusalOf<K> | undefined;

const frozenRefusal = <R extends RunAuthorityRefusal>(refusal: R): R => Object.freeze(refusal);

/** A refusal whose only field is its kind: one frozen value answers every parse. */
const kindOnlyRefusal = <K extends RefusalKind>(refusal: RefusalOf<K>): RefusalParser<K> => {
  const frozen = frozenRefusal(refusal);
  return (snapshot) => (hasExactOwnStringKeys(snapshot, ["kind"]) ? frozen : undefined);
};

/** A refusal with one field drawn from a closed union. */
const oneFieldRefusal = <K extends RefusalKind, F extends string, V>(
  field: F,
  parseValue: (value: unknown) => V | undefined,
  build: (value: V) => RefusalOf<K>,
): RefusalParser<K> => (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", field])) return undefined;
  const value = parseValue(snapshot[field]);
  return value === undefined ? undefined : frozenRefusal(build(value));
};

const parseDelegatedCapabilityRequiresUser: RefusalParser<"delegated-capability-requires-user"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "nodeId", "capability"])) return undefined;
  const nodeId = parseNodeId(snapshot.nodeId);
  return nodeId === undefined || !isString(snapshot.capability)
    ? undefined
    : Object.freeze({ kind: "delegated-capability-requires-user", nodeId, capability: snapshot.capability });
};

/**
 * A not-established refusal: its reason, and for `refused` an optional claims
 * challenge re-parsed by `parseClaimsChallenge` (ADR-0111). A challenge that
 * no longer parses, or one on any other reason, makes the snapshot unreadable,
 * as the framework's persisted cause refuses it.
 */
const parseDelegationNotEstablished: RefusalParser<"delegation-not-established"> = (snapshot) => {
  const reason = notEstablishedReasonOf(snapshot.reason);
  if (reason === undefined) return undefined;
  if (hasExactOwnStringKeys(snapshot, ["kind", "reason"])) {
    return frozenRefusal({ kind: "delegation-not-established", reason });
  }
  if (reason !== "refused" || !hasExactOwnStringKeys(snapshot, ["kind", "reason", "claims"]) || !isString(snapshot.claims)) {
    return undefined;
  }
  const claims = parseClaimsChallenge(snapshot.claims);
  return claims === undefined ? undefined : frozenRefusal({ kind: "delegation-not-established", reason, claims });
};

const parseDelegatedTokenRequired: RefusalParser<"delegated-token-required"> = (snapshot) => {
  if (!hasExactOwnStringKeys(snapshot, ["kind", "requirements", "audience"])) return undefined;
  const requirements = parseNonEmpty(snapshot.requirements, parseRequirementRef);
  const audience = parseAudience(snapshot.audience);
  return requirements === undefined || audience === undefined
    ? undefined
    : Object.freeze({ kind: "delegated-token-required", requirements, audience });
};

/** One parser per RunAuthorityRefusal kind; the mapped type makes the table total at compile time. */
const REFUSAL_PARSERS = Object.freeze({
  "capability-unknown": oneFieldRefusal(
    "capabilities",
    (value) => parseNonEmpty(value, parseRequirementRef),
    (capabilities) => ({ kind: "capability-unknown", capabilities }),
  ),
  "delegated-capability-requires-user": parseDelegatedCapabilityRequiresUser,
  "delegated-token-required": parseDelegatedTokenRequired,
  "delegated-token-invalid": oneFieldRefusal("reason", tokenInvalidReasonOf, (reason) => ({
    kind: "delegated-token-invalid",
    reason,
  })),
  "identity-binding-mismatch": oneFieldRefusal("field", bindingFieldOf, (field) => ({
    kind: "identity-binding-mismatch",
    field,
  })),
  "reauthorization-initiator-mismatch": oneFieldRefusal("field", initiatorFieldOf, (field) => ({
    kind: "reauthorization-initiator-mismatch",
    field,
  })),
  "reauthorization-window-closed": kindOnlyRefusal({ kind: "reauthorization-window-closed" }),
  "reauthorization-agent-unmapped": kindOnlyRefusal({ kind: "reauthorization-agent-unmapped" }),
  "reauthorization-token-required": oneFieldRefusal("audience", parseAudience, (audience) => ({
    kind: "reauthorization-token-required",
    audience,
  })),
  "delegated-token-unexpected": kindOnlyRefusal({ kind: "delegated-token-unexpected" }),
  "delegation-unconfigured": oneFieldRefusal(
    "missing",
    (value) => parseNonEmpty(value, unavailableKeyOf),
    (missing) => ({ kind: "delegation-unconfigured", missing }),
  ),
  "agent-client-unmapped": oneFieldRefusal("dagId", parseDagId, (dagId) => ({ kind: "agent-client-unmapped", dagId })),
  "delegation-not-established": parseDelegationNotEstablished,
} satisfies { readonly [K in RefusalKind]: RefusalParser<K> });

/** A refusal kind is exactly a key of the parser table: the table that parses each kind is the one list that names them. */
const isRefusalKind = (value: unknown): value is RefusalKind => isString(value) && Object.hasOwn(REFUSAL_PARSERS, value);

/** A refusal snapshot: its kind, then that kind's exact keys; frozen. */
export const parseRunAuthorityRefusal = (value: unknown): RunAuthorityRefusal | undefined => {
  if (!isRecord(value)) return undefined;
  const { kind } = value;
  return isRefusalKind(kind) ? REFUSAL_PARSERS[kind](value) : undefined;
};

// ── Run-authority refusals: status ───────────────────────────────────────────

/**
 * Each run-authority refusal's HTTP status (CT-1), typed against the
 * contract's RunAuthorityRefusalHttpStatus: a wrong, missing or stale row
 * fails to compile. Rows are grouped by status.
 */
const RUN_AUTHORITY_REFUSAL_STATUS: RunAuthorityRefusalHttpStatus = Object.freeze({
  "delegated-token-unexpected": 400,
  "delegated-token-required": 401,
  "delegated-token-invalid": 401,
  "reauthorization-token-required": 401,
  "delegated-capability-requires-user": 403,
  "identity-binding-mismatch": 403,
  "reauthorization-initiator-mismatch": 403,
  "reauthorization-window-closed": 410,
  "capability-unknown": 503,
  "reauthorization-agent-unmapped": 503,
  "delegation-unconfigured": 503,
  "agent-client-unmapped": 503,
  "delegation-not-established": Object.freeze({
    refused: 403,
    "grant-missing": 403,
    defect: 500,
    "federation-rejected": 502,
    unreachable: 503,
    unconfigured: 503,
    "window-closed": 503,
  }),
});

/** A refusal's HTTP status: one per kind, and per reason for `delegation-not-established`. */
export const runAuthorityRefusalStatus = (refusal: RunAuthorityRefusal): RunAuthorityRefusalStatus =>
  refusal.kind === "delegation-not-established"
    ? RUN_AUTHORITY_REFUSAL_STATUS[refusal.kind][refusal.reason]
    : RUN_AUTHORITY_REFUSAL_STATUS[refusal.kind];

// ── Describe ─────────────────────────────────────────────────────────────────

/**
 * The header a delegated token travels in (AD-7, FR-036): the one declaration.
 * The refusals here and the manifest name it; the inbound parser's module
 * (http/delegated-token-header.ts) exposes this same value to the handlers
 * that read it. The contract's type admits exactly this literal.
 */
export const DELEGATED_AUTHORIZATION_HEADER: DelegatedAuthorizationHeaderName = "X-Fugue-Delegated-Authorization";

const quotedList = (ids: readonly string[]): string => ids.map((id) => `'${id}'`).join(", ");

/** One identity fault, naming the key an operator sets and every offender, never a secret. */
export const describeIdentityFault = (fault: IdentityConfigFault): string =>
  match(fault)
    .with({ kind: "removed-key" }, (f) => `${f.key} was removed: ${f.replacement}`)
    .with({ kind: "identity-model-missing" }, () =>
      "ENTRA_IDENTITY_MODEL is not set: declare agent-id or app-registration (there is no default)")
    .with({ kind: "identity-model-unknown" }, (f) =>
      `ENTRA_IDENTITY_MODEL '${f.value}' is unknown: declare agent-id or app-registration`)
    .with({ kind: "blueprint-missing" }, (f) =>
      `the agent-id model needs each mapped agent client's own blueprint in ENTRA_AGENT_BLUEPRINTS: none for ${quotedList(f.agentClientIds)}`)
    .with({ kind: "blueprint-forbidden" }, (f) => `the ${f.model} model takes no ENTRA_AGENT_BLUEPRINTS: unset it`)
    .with({ kind: "blueprint-orphan" }, (f) =>
      `ENTRA_AGENT_BLUEPRINTS names agent client(s) ${quotedList(f.agentClientIds)} that no DAG maps in AGENT_CLIENT_MAP`)
    .with({ kind: "blueprint-shared" }, (f) =>
      `blueprint '${f.entraClientId}' is shared by agent clients ${quotedList(f.agentClientIds)}: each needs its own, ` +
      "or one agent's realm credential reaches the other's agent identity")
    .with({ kind: "agent-identity-missing" }, (f) =>
      `mapped agent client(s) ${quotedList(f.agentClientIds)} have no Entra identity in ENTRA_AGENT_IDENTITIES`)
    .with({ kind: "agent-identity-orphan" }, (f) =>
      `ENTRA_AGENT_IDENTITIES names agent client(s) ${quotedList(f.agentClientIds)} that no DAG maps in AGENT_CLIENT_MAP`)
    .with({ kind: "agent-identity-shared" }, (f) =>
      `Entra identity '${f.entraClientId}' is shared by agent clients ${quotedList(f.agentClientIds)}: each needs its own`)
    .with({ kind: "custody-max-exceeds-run-ttl" }, (f) =>
      `DELEGATED_CUSTODY_MAX_SEC ${f.maxSec} exceeds HITL_RUN_TTL_SEC ${f.runTtlSec}`)
    .with({ kind: "delegation-required-by-override" }, (f) =>
      `CAPABILITY_AUTHORITY marks ${quotedList(f.capabilities)} delegated, but this host does not delegate: ` +
      `set ${f.missing.join(", ")}, or mark ${f.capabilities.length === 1 ? "it" : "them"} app`)
    .exhaustive();

const describeRequirements = (requirements: NonEmptyArray<RequirementRef>): string =>
  requirements.map((r) => `node '${r.nodeId}' requires '${r.capability}'`).join(", ");

/** One refusal, naming only checks, keys, fields, nodes, capabilities and the audience: never a claim value. */
export const describeRunAuthorityRefusal = (refusal: RunAuthorityRefusal): string =>
  match(refusal)
    .with({ kind: "capability-unknown" }, (r) =>
      `the DAG requires capabilities this host's catalog does not declare: ${describeRequirements(r.capabilities)}`)
    .with({ kind: "delegated-capability-requires-user" }, (r) =>
      `node '${r.nodeId}' requires the delegated capability '${r.capability}', which only a user-initiated run holds`)
    .with({ kind: "delegated-token-required" }, (r) =>
      `a delegated user token for audience '${r.audience}' is required in the ${DELEGATED_AUTHORIZATION_HEADER} header (${describeRequirements(r.requirements)})`)
    .with({ kind: "delegated-token-invalid" }, (r) => `the delegated user token failed the '${r.reason}' check`)
    .with({ kind: "identity-binding-mismatch" }, (r) =>
      `the delegated user token's '${r.field}' does not match the authenticated user`)
    .with({ kind: "reauthorization-initiator-mismatch" }, (r) =>
      `only the run's initiator may re-authorize it: the presenter's '${r.field}' differs`)
    .with({ kind: "reauthorization-window-closed" }, () => "the run's re-authorization window has closed")
    .with({ kind: "reauthorization-agent-unmapped" }, () => "the run's agent no longer has an Entra identity")
    .with({ kind: "reauthorization-token-required" }, (r) =>
      `re-authorization requires a delegated user token for audience '${r.audience}' in the ${DELEGATED_AUTHORIZATION_HEADER} header`)
    .with({ kind: "delegated-token-unexpected" }, () =>
      `this run requires no delegation: send no ${DELEGATED_AUTHORIZATION_HEADER} header`)
    .with({ kind: "delegation-unconfigured" }, (r) => `delegation is not configured on this host: ${r.missing.join(", ")} unset`)
    .with({ kind: "agent-client-unmapped" }, (r) => `DAG '${r.dagId}' has no agent client mapping`)
    .with({ kind: "delegation-not-established" }, (r) => `delegated authority could not be established: '${r.reason}'`)
    .exhaustive();
