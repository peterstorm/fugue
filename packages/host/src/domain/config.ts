/**
 * Configuration schemas for the Fugue host.
 *
 * - HostConfigSchema: validates environment variables for host startup
 * - FugueYamlSchema: validates per-DAG fugue.yaml configuration
 *
 * Satisfies:
 * - FR-006: Redis URL required (host refuses to start if missing/unreachable)
 * - FR-013: Sensible defaults for all optional config fields
 * - FR-040 (host-TTL): Global TTL defaults for cache and checkpoint entries
 * - FR-041 (host-TTL): Per-DAG TTL overrides in fugue.yaml
 * - FR-100: fugue.yaml declares team, owner, env, limit overrides
 * - FR-030/FR-031/FR-032/FR-035 (fan-scheduling): host-wide
 *   FAN_CHILD_CONCURRENCY_MAX (default 8, 1 = sequential fans, invalid fails
 *   startup naming the setting), distinct from run-level concurrency limits
 *
 * NOTE: FR-040/FR-041 collide across two specs. The host-TTL spec owns the
 * cache/checkpoint TTL fields above; the keycloak-entra-wiring spec owns the
 * agent-client and HITL-approver fields below, which cite `FR-040
 * (keycloak-entra-wiring)` / `FR-041 (keycloak-entra-wiring)` explicitly to
 * disambiguate (mirroring the SC-008 disambiguation in node-context-factory.ts).
 */

import { z } from "zod";
import { match } from "ts-pattern";
import { ok, err, mapErr, fanConcurrencyCap } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "./host-error.js";
import type { TenantId } from "./tenant.js";
import { LlmBudgetDeclarationSchema } from "./llm-budget.js";
import { FOUNDRY_AUTH_MODES, TRACE_CONTENT_MODES, observabilityPlanOf, type ObservabilityPlan } from "./observability-plan.js";
import { parseEntraClientId, parseEntraTenantId } from "./entra-guid.js";
import { parseCapabilityName, type AssignedScopes, type AuthorityOverridesSource, type CapabilityName } from "./capability-catalog.js";
import { parseCustodyKeyring } from "./custody-keyring.js";
import { parseTokenStoreKeyring } from "./token-store-keyring.js";
import { UNKEYED_POSTURE, type TokenDigestPosture } from "./token-digest.js";
import {
  parseCustodyMaxSeconds,
  parseRecordTtlSeconds,
  type CustodyMaxSeconds,
  type RecordTtlSeconds,
} from "./delegated-custody.js";
import { parseAgentClientId, type AgentClientId } from "./auth.js";
import { parseDelegatedScope } from "./delegated-scope.js";
import { parseDynamicsOrgHost, type DynamicsOrgHost } from "./dynamics-org-host.js";
import type {
  DelegatedScope,
  EntraClientId,
  EntraTenantId,
  NonEmptyArray,
} from "./run-authority-contract.js";

// ---------------------------------------------------------------------------
// Sensitive config sub-shapes
// ---------------------------------------------------------------------------

/**
 * The shape a single Keycloak agent-client credential takes inside the
 * `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` JSON map. SENSITIVE — `clientSecret` MUST
 * NEVER be logged (NFR-014). This is the plain config-parse shape; the
 * domain-level `KeycloakClientCredential` port type lives in
 * `adapters/agent-client-credentials.ts`.
 */
export interface KeycloakClientCredentialConfig {
  readonly clientId: string;
  readonly clientSecret: string;
}

type CredentialEndpointIssue = "not-https" | "embedded-credentials" | null;

/** Classify a secret-bearing endpoint once at the environment trust boundary. */
const credentialEndpointIssue = (raw: string): CredentialEndpointIssue => {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return "not-https";
    if (url.username.length > 0 || url.password.length > 0) return "embedded-credentials";
    return null;
  } catch {
    // `z.string().url()` owns malformed-URL diagnostics for these fields.
    return null;
  }
};

/** JSON text as an untyped value, or `invalid` when it is not JSON. */
const readJson = (raw: string): { readonly kind: "json"; readonly value: unknown } | { readonly kind: "invalid" } => {
  try {
    const value: unknown = JSON.parse(raw);
    return { kind: "json", value };
  } catch {
    return { kind: "invalid" };
  }
};

/** `json`'s value when it is JSON of `schema`'s shape, else the diagnostic naming which of the two it is not. */
const jsonOfShape = <S>(
  json: ReturnType<typeof readJson>,
  schema: z.ZodType<S>,
  invalidJsonMessage: string,
  invalidShapeMessage: string,
): Result<S, string> => {
  if (json.kind === "invalid") return err(invalidJsonMessage);
  const shape = schema.safeParse(json.value);
  return shape.success ? ok(shape.data) : err(invalidShapeMessage);
};

/** A field's parsed value, or its diagnostic added to the field and the parse refused. */
const valueOrIssue = <T>(parsed: Result<T, string>, ctx: z.RefinementCtx): T => {
  if (parsed.ok) return parsed.value;
  ctx.addIssue({ code: "custom", message: parsed.error });
  return z.NEVER;
};

/** Parse an optional JSON-object env value once, with field-owned diagnostics; unset or blank is `{}`. */
const jsonObjectEnv = <T>(
  schema: z.ZodType<T>,
  invalidJsonMessage: string,
  invalidShapeMessage: string,
) => z.string().optional().transform((raw, ctx): T => {
  const json = raw === undefined || raw.trim() === "" ? { kind: "json" as const, value: {} } : readJson(raw);
  return valueOrIssue(jsonOfShape(json, schema, invalidJsonMessage, invalidShapeMessage), ctx);
});

/**
 * Parse an optional JSON env value whose PRESENCE matters (an identity-leg
 * key): unset stays `undefined`; a set value, blank included, must be JSON of
 * `schema`'s shape and then pass `refine`, which mints the domain value or
 * answers the diagnostic. No diagnostic echoes the value: these keys carry
 * key material.
 */
const presentJsonEnv = <S, T>(
  schema: z.ZodType<S>,
  invalidJsonMessage: string,
  invalidShapeMessage: string,
  refine: (shape: S) => Result<T, string>,
) => z.string().optional().transform((raw, ctx): T | undefined => {
  if (raw === undefined) return undefined;
  const shape = jsonOfShape(readJson(raw), schema, invalidJsonMessage, invalidShapeMessage);
  return valueOrIssue(shape.ok ? refine(shape.value) : shape, ctx);
});

/** An optional Entra GUID key, minted by the one Entra GUID owner (lowercased). */
const optionalEntraId = <B>(
  parse: (raw: unknown) => Result<B, string>,
) => z.string().optional().transform((raw, ctx): B | undefined => {
  if (raw === undefined) return undefined;
  return valueOrIssue(mapErr(parse(raw), () => "must be an Entra GUID (8-4-4-4-12 hex)"), ctx);
});

// ---------------------------------------------------------------------------
// Identity topology keys (AD-3, D4): parsed here, gated by planAuthorityLegs
// ---------------------------------------------------------------------------

/** The env maps keyed by agent client id. */
type AgentClientKeyedField = "AGENT_CLIENT_SCOPES" | EntraIdMapField;

/** The env maps of agent client id → Entra application id. */
type EntraIdMapField = "ENTRA_AGENT_IDENTITIES" | "ENTRA_AGENT_BLUEPRINTS";

/**
 * Why an agent-client-keyed map did not parse: every key `parseAgentClientId`
 * refused, and every key whose value was refused with why, each in entry order.
 * At least one of the two is non-empty.
 */
type AgentClientKeyedRefusal<E> = Readonly<{
  keys: readonly string[];
  values: readonly (readonly [key: string, error: E])[];
}>;

/**
 * Parse an agent-client-keyed map: each key through the brand's one parser
 * (`parseAgentClientId`), each value through `parseValue`. Every entry parsed,
 * in entry order, or every refusal, so a refused key is named and never dropped.
 */
const parseAgentClientKeyed = <V, T, E>(
  record: Readonly<Record<string, V>>,
  parseValue: (value: V) => Result<T, E>,
): Result<readonly (readonly [AgentClientId, T])[], AgentClientKeyedRefusal<E>> => {
  const parsed: (readonly [AgentClientId, T])[] = [];
  const keys: string[] = [];
  const values: (readonly [string, E])[] = [];
  for (const [key, raw] of Object.entries(record)) {
    const agent = parseAgentClientId(key);
    const value = parseValue(raw);
    if (!agent.ok) keys.push(key);
    if (!value.ok) values.push([key, value.error]);
    if (agent.ok && value.ok) parsed.push([agent.value, value.value]);
  }
  return keys.length === 0 && values.length === 0 ? ok(parsed) : err({ keys, values });
};

/** The diagnostic naming every key `parseAgentClientId` refused, quoted (an empty key reads `""`); none when every key parsed. */
const refusedAgentClientKeys = (field: AgentClientKeyedField, keys: readonly string[]): readonly string[] =>
  keys.length === 0 ? [] : [`${field} must key each entry by an agent client id (not: ${keys.map((key) => JSON.stringify(key)).join(", ")})`];

/** Agent client id → an Entra application id (its identity, or its blueprint), every id a GUID, frozen. */
const parseAgentEntraIds = (field: EntraIdMapField) => (
  ids: Readonly<Record<string, string>>,
): Result<Readonly<Record<AgentClientId, EntraClientId>>, string> => {
  const parsed = parseAgentClientKeyed(ids, parseEntraClientId);
  if (parsed.ok) return ok(Object.freeze(Object.fromEntries(parsed.value)));
  const { keys, values } = parsed.error;
  const notGuids = values.length === 0
    ? []
    : [`${field} must map each agent client to an Entra GUID (not one for: ${values.map(([key]) => key).join(", ")})`];
  return err([...refusedAgentClientKeys(field, keys), ...notGuids].join("; "));
};

/** An agent-client-keyed map of Entra application ids whose presence matters: unset stays `undefined`. */
const agentEntraIdsEnv = (field: EntraIdMapField, meaning: string) =>
  presentJsonEnv(
    z.record(z.string(), z.string()),
    `${field} must be valid JSON`,
    `${field} must be a JSON object of agentClientId → ${meaning}`,
    parseAgentEntraIds(field),
  );

/** One client's assigned scope names, each through the catalog's one name parser: its distinct names in first-listed order, or every malformed one as given. */
const parseAssignedNames = (scopes: readonly string[]): Result<readonly CapabilityName[], NonEmptyArray<string>> => {
  const names = scopes.map(parseCapabilityName);
  const [first, ...rest] = names.flatMap((name) => (name.ok ? [] : [name.error.raw]));
  // A name the policy repeats is held once, in first-listed order.
  return first === undefined ? ok([...new Set(names.flatMap((name) => (name.ok ? [name.value] : [])))]) : err([first, ...rest]);
};

/**
 * DELEGATED_CLIENT_APPS: comma-separated Entra GUIDs, at least one, no empty
 * entry. Each client is held once, in first-listed order (GUIDs compared
 * lowercased): a client listed twice, in any letter case, is one client, so
 * onboarding never pre-authorizes it twice.
 */
const delegatedClientApps = () =>
  z.string().optional().transform((raw, ctx): NonEmptyArray<EntraClientId> | undefined => {
    if (raw === undefined) return undefined;
    const entries = raw.split(",").map((entry) => parseEntraClientId(entry.trim()));
    const parsed = entries.flatMap((entry) => (entry.ok ? [entry.value] : []));
    const [first, ...rest] = [...new Set(parsed)];
    if (first !== undefined && parsed.length === entries.length) return [first, ...rest];
    ctx.addIssue({ code: "custom", message: "must be comma-separated Entra GUIDs (at least one, no empty entry)" });
    return z.NEVER;
  });

/** DELEGATED_SCOPE: unset stays `undefined` (no default, D4); set, it is parseDelegatedScope's scope (delegated-scope.ts) or an issue at the key. */
const delegatedScope = () =>
  z.string().optional().transform((raw, ctx): DelegatedScope | undefined => {
    if (raw === undefined) return undefined;
    return valueOrIssue(mapErr(parseDelegatedScope(raw), () => "must be one OAuth scope token (no whitespace)"), ctx);
  });

// ---------------------------------------------------------------------------
// Host Config — parsed from environment variables
// ---------------------------------------------------------------------------

/**
 * A boolean env flag. Env vars arrive as strings, so the accepted spellings are
 * fixed here once — an enum, not a loose truthy coercion, so a typo fails the
 * parse loudly instead of silently reading as `false`.
 */
const booleanEnvFlag = (whenUnset = false) =>
  z
    .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
    .transform((v) => v === true || v === "true" || v === "1")
    .default(whenUnset);

/**
 * The host config's fields, each parsed on its own. The cross-field rules over
 * them are the pure checks below; `HostConfigSchema` composes the two.
 */
const HostConfigFieldsSchema = z.object({
  /** Git URL for the DAGs repository */
  DAGS_REPO_URL: z.string(),
  /** Branch to track in the DAGs repo */
  DAGS_REPO_BRANCH: z.string().default("main"),
  /** Polling interval for git sync (ms) */
  DAGS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Interval for the Redis liveness probe (ms) — drives degraded/recovered transitions */
  REDIS_PROBE_INTERVAL_MS: z.coerce.number().int().min(1000).default(10_000),
  /** Optional local path override (skips git clone, useful for dev) */
  DAGS_LOCAL_PATH: z.string().optional(),
  /** Redis connection URL — required for host to start (FR-006) */
  REDIS_URL: z.string(),
  /** HTTP port to listen on */
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /**
   * Maximum concurrent DAG runs across all DAGs — a RUN-LEVEL limit (FR-035).
   * It bounds how many DAGs execute host-wide and says nothing about
   * parallelism inside one run: bounded-concurrency map fans are capped by
   * the separate FAN_CHILD_CONCURRENCY_MAX below.
   */
  MAX_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).default(50),
  /**
   * Default per-DAG concurrency limit when not overridden in fugue.yaml —
   * also a RUN-LEVEL limit (FR-035): it bounds concurrent RUNS of one DAG
   * (overridable per DAG via fugue.yaml's `maxConcurrent`), never the children
   * of a fan inside a run. That is FAN_CHILD_CONCURRENCY_MAX's job, and that
   * cap is host-wide with no per-DAG or per-run override (FR-030, FR-034).
   */
  DEFAULT_DAG_CONCURRENCY: z.coerce.number().int().min(1).default(10),
  /**
   * Host-wide ceiling on concurrently running CHILDREN WITHIN ONE map fan
   * (FR-030, AD-8). Distinct from the run-level limits above:
   * `MAX_GLOBAL_CONCURRENCY` bounds concurrent DAG runs across the host and
   * `DEFAULT_DAG_CONCURRENCY` bounds concurrent runs of one DAG; this bounds the
   * fan-out inside a single run's map node (FR-035). A fan's effective child
   * concurrency is its authored `childConcurrency` capped by this value.
   *
   * Contract (exact): accepted iff the env string's `Number()` coercion is a
   * positive SAFE integer — 1..Number.MAX_SAFE_INTEGER. The coercion is
   * `Number()`, not a decimal-integer grammar: radix (`0x8`) and exponent
   * (`1e1`) spellings coerce to their integer; NaN spellings ("NaN", the JS
   * numeric-separator typo "1_000"), negative zero, whitespace-only and
   * fractional values fail boot; and a coercion beyond 2^53−1 ("1e30",
   * "9007199254740993") fails boot "Too big" instead of silently rounding,
   * because `.int()` is `Number.isSafeInteger`. An invalid value fails host
   * startup with an error naming this setting (FR-032, AS-030). Default 8
   * when unset (AS-025).
   *
   * Operator-only: one value for the whole host — not per-tenant, and no
   * per-run override (FR-030, FR-034). `1` is valid and forces every map fan to
   * run its children sequentially (FR-031).
   *
   * Boundary (parse, don't validate): the parsed value IS the framework's
   * branded `FanConcurrencyCap`, minted here and nowhere else in the host. Both
   * run paths — `syncRunOptions` for sync HTTP runs and `createRunExecutor`
   * for resumable slices — take the brand, so no plain or unchecked cap
   * exists past this parse. `fanConcurrencyCap` throws on anything but a
   * positive safe integer; it runs only after `.int()` (zod v4:
   * `Number.isSafeInteger`) and `.min(1)` have accepted exactly that set, so
   * the throw is unreachable and every rejection stays a `config-invalid`
   * naming this setting. The framework's own no-cap fallback
   * (`DEFAULT_FAN_CONCURRENCY_CAP`) is spec-locked to the same default 8 —
   * the equality is pinned by `config.test.ts`.
   */
  FAN_CHILD_CONCURRENCY_MAX: z.coerce.number().int().min(1).default(8).transform(fanConcurrencyCap),
  /** Default per-DAG timeout (ms) when not overridden in fugue.yaml */
  DEFAULT_DAG_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
  /** Maximum allowed DAG timeout regardless of per-DAG config */
  MAX_DAG_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  /** Grace period for in-flight requests during graceful shutdown */
  DRAIN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  /** LLM provider to use */
  LLM_PROVIDER: z.enum(["anthropic", "openai", "azure"]).default("anthropic"),
  /** Anthropic API key */
  ANTHROPIC_API_KEY: z.string().optional(),
  /** OpenAI API key */
  OPENAI_API_KEY: z.string().optional(),
  /** Azure OpenAI endpoint URL */
  AZURE_OPENAI_ENDPOINT: z.string().optional(),
  /** Azure OpenAI API key */
  AZURE_OPENAI_API_KEY: z.string().optional(),
  /** Azure OpenAI deployment name used only for provider routing. */
  AZURE_OPENAI_DEPLOYMENT: z.string().optional(),
  /** Underlying Azure OpenAI model SKU used for pricing and request authority. */
  AZURE_OPENAI_MODEL: z.string().optional(),
  /** Azure OpenAI API version (defaults to 2025-03-01-preview) */
  AZURE_OPENAI_API_VERSION: z.string().default("2025-03-01-preview"),
  /** Admin bearer token for provisioning teams and full access (required) */
  ADMIN_TOKEN: z.string().min(16),
  /**
   * Issuer URL of the fugue-platform realm whose OIDC JWTs the host accepts as a
   * first-class inbound mode (FR-306). When unset, the JWT (`user`) path stays
   * disabled and only admin/`fug_` tokens are accepted (fail closed).
   *
   * Setting it wires the inbound user JWT verification path LIVE (verifier +
   * iss/aud/run-auth policy, see `host.ts`) AND makes the host brokered: the
   * run-authority wiring (`brokeringOf`, `authority-legs.ts`) mints per-node
   * downstream capabilities. Leaving it unset brokers no capability and
   * disables the user JWT path (a JWT-shaped token 401s): runs use the
   * boot-scoped static capability set unchanged and only admin/`fug_` tokens
   * are accepted (the zero-regression, fail-closed path).
   */
  // `.url()`: the issuer is fed to `new URL(...)` to derive the JWKS certs URL
  // (`realmJwksUri`) and, with agent creds, the Keycloak token URL — a malformed
  // value must fail at boot, not at first verify (parse-don't-validate, matching
  // the parallel REALM_JWKS_URL). The https-only gate for the secret-bearing
  // token-URL derivation is applied additionally by `realmIssuerIssues` below.
  REALM_JWT_ISSUER: z.string().url().optional(),
  /**
   * Audience the host must appear in within an accepted realm JWT (FR-306).
   * Non-empty: an explicit `REALM_JWT_AUDIENCE=""` would neuter the audience
   * check (every token's `aud` trivially "contains" the empty expectation), so
   * it is rejected at boot rather than silently weakening verification.
   */
  REALM_JWT_AUDIENCE: z.string().min(1).default("fugue-host"),
  /**
   * Override the URL the realm JWKS (signing keys) is fetched from, decoupling the
   * KEY-FETCH endpoint from the `iss` IDENTITY (`REALM_JWT_ISSUER`). The realm's
   * keys are realm-wide, not route-specific, so a token whose `iss` is the public
   * route can be signature-verified against keys fetched over the IN-CLUSTER route
   * (split-horizon, mirrors `KEYCLOAK_TOKEN_URL` for the mint and lead-desk's
   * EXTERNAL/INTERNAL issuer split). Prefer this over opening external egress.
   * Optional; when unset the verifier derives `<REALM_JWT_ISSUER>/protocol/
   * openid-connect/certs`. No secret is sent to this endpoint (public keys only).
   */
  REALM_JWKS_URL: z.string().url().optional(),
  /**
   * Keycloak realm policy: the scopes assigned to each agent client, as a JSON
   * object mapping `agentClientId → ["<provider>:<operation>", …]`. This is the
   * fail-closed gate the capability authority consults (`gateAdmitted`,
   * `capability-gate.ts`) BEFORE any Entra call (FR-303): a scope absent from a
   * client's list is refused with zero egress. A client with no entry has NO
   * scopes (fail closed). Unset means an empty policy — every minting request
   * fails closed — so brokering grants nothing until configured.
   *
   * Parsed here so a malformed policy fails at boot, never at runtime: each
   * key goes through the brand's one parser (`parseAgentClientId`, which
   * refuses an empty client id, as `AGENT_CLIENT_MAP` does) and each name
   * through the catalog's one name parser (`parseCapabilityName`); a refused
   * key and a malformed name are each an issue naming it. The value is
   * `AssignedScopes` (`Record<AgentClientId, CapabilityName[]>`), each client's
   * distinct names as that parser minted them (a repeated name held once, in
   * first-listed order); absent → `{}`.
   *
   * KEYS ARE REAL KEYCLOAK CLIENT IDS (FR-040 (keycloak-entra-wiring)): a DAG id is first resolved to its
   * agent-type client id through `AGENT_CLIENT_MAP` (`agentClientIdForDag`), and
   * the resulting REAL client id (`fugue-agent-mail`, …) is what the
   * fail-closed gate looks up here. They are NOT DAG ids — the dagId→client
   * placeholder identity is gone.
   */
  AGENT_CLIENT_SCOPES: jsonObjectEnv(
    z.record(z.string(), z.array(z.string())),
    "AGENT_CLIENT_SCOPES must be valid JSON",
    "AGENT_CLIENT_SCOPES must be a JSON object of agent client id → string[]",
  ).transform((scopesByClient, ctx): AssignedScopes => {
    // Config owns each scope NAME's shape only: a malformed name refuses boot
    // here. Whether a well-formed name is DEFINED is the boot catalog's answer
    // (the data catalog may define scopes the code catalog lacks), so the
    // run-authority wiring names every assignment the loaded catalog lacks
    // (`uncataloguedAssignmentsOf`, `capability-catalog.ts`) in one boot warning.
    const parsed = parseAgentClientKeyed(scopesByClient, parseAssignedNames);
    // Frozen, record and lists, as ENTRA_AGENT_IDENTITIES is: the policy that gates minting cannot change after boot.
    if (parsed.ok) return Object.freeze(Object.fromEntries(parsed.value.map(([agent, names]) => [agent, Object.freeze([...names])])));
    const { keys, values } = parsed.error;
    const malformed = values.flatMap(([clientId, names]) => names.map((name) => `${clientId} → ${JSON.stringify(name)}`));
    const issues = [
      ...refusedAgentClientKeys("AGENT_CLIENT_SCOPES", keys),
      ...(malformed.length === 0
        ? []
        : [`AGENT_CLIENT_SCOPES contains malformed scope name(s): ${malformed.join(", ")} (expected "<provider>:<operation>", e.g. "msgraph:mail.send")`]),
    ];
    for (const message of issues) ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  }),
  /**
   * The DAG-id → REAL Keycloak agent-type client-id map (FR-040 (keycloak-entra-wiring), ADR-0056
   * Variant A: one service-account client per agent TYPE). A JSON object mapping
   * `dagId → "<real-keycloak-client-id>"` (e.g. `{ "lead-desk": "fugue-agent-mail" }`).
   *
   * This is the SINGLE migration point that replaces the dagId-identity
   * placeholder: `agentClientIdForDag(map, dagId)` resolves a run's DAG id to the
   * real client id on which `AGENT_CLIENT_SCOPES` and
   * `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` are keyed. A DAG id ABSENT from this map
   * has NO agent client — its origin resolution FAILS CLOSED (the run is refused
   * rather than minting as the wrong/absent client; FR-040 (keycloak-entra-wiring)). Absent/empty → `{}`,
   * so every DAG fails closed until mapped (the safe default).
   *
   * Parsed/validated here (Zod) so a malformed map fails at BOOT, never at
   * runtime. The value is `Readonly<Record<string, string>>`.
   */
  AGENT_CLIENT_MAP: jsonObjectEnv(
    z.record(z.string(), z.string().min(1)),
    "AGENT_CLIENT_MAP must be valid JSON",
    "AGENT_CLIENT_MAP must be a JSON object of dagId → non-empty Keycloak client id",
  ),
  // ── Identity topology (AD-3, D4): parsed here, gated by planAuthorityLegs ──
  //
  // Every key below is optional and has NO default. A malformed value fails
  // loadConfig naming its key, whatever the leg state. Whether a leg is wired,
  // dark or refused is decided from these parsed values by the pure
  // `planAuthorityLegs` (`authority-legs.ts`): the Entra leg is configured iff
  // ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES are both set (NFR-020), and the
  // delegation leg iff the three DELEGATED_* presence keys are.
  /** The Entra tenant (a GUID) every agent identity lives in; an Entra leg presence key. */
  ENTRA_TENANT_ID: optionalEntraId<EntraTenantId>(parseEntraTenantId),
  /**
   * The deployment's per-agent identity model: `agent-id` (Entra Agent ID, one
   * blueprint and one agent identity per agent client) or `app-registration`
   * (one app per agent client). Kept raw: an unset or unknown model on a
   * configured leg is the leg plan's `identity-model-missing` /
   * `identity-model-unknown` refusal (AS-033).
   */
  ENTRA_IDENTITY_MODEL: z.string().optional(),
  /**
   * Agent client id → its Entra identity (application) id, as a JSON object of
   * GUIDs; an Entra leg presence key. Unset stays `undefined` (presence
   * matters); set, it must be a JSON object of agent client ids (each through
   * `parseAgentClientId`) to GUIDs, every refused key or id named.
   */
  ENTRA_AGENT_IDENTITIES: agentEntraIdsEnv("ENTRA_AGENT_IDENTITIES", "Entra application id"),
  /**
   * Agent ID only: agent client id → the client id of its OWN agent identity
   * blueprint, as a JSON object of GUIDs, parsed like ENTRA_AGENT_IDENTITIES.
   * Required under agent-id (every mapped agent client, each blueprint distinct:
   * a blueprint issues T1 for any agent identity under it, so a shared one would
   * let one agent's realm credential reach another's identity), forbidden under
   * app-registration; the leg plan refuses both.
   */
  ENTRA_AGENT_BLUEPRINTS: agentEntraIdsEnv("ENTRA_AGENT_BLUEPRINTS", "the client id of that agent's blueprint"),
  /**
   * REMOVED (the single shared `fugue-agents` app, ADR-0055). Parsed only so
   * `planAuthorityLegs` refuses it by name with a migration hint in every leg
   * state (`removed-key`): a leftover key would otherwise go silently dark.
   */
  ENTRA_CLIENT_ID: z.string().optional(),
  /**
   * The custody keyring, JSON `{ "active": "<kid>", "keys": { "<kid>": "<base64 32 bytes>" } }`;
   * a delegation leg presence key. SENSITIVE: key material, never logged and
   * never echoed by a diagnostic. Rotation adds a kid and switches `active`.
   */
  DELEGATED_CUSTODY_KEYS: presentJsonEnv(
    z.object({ active: z.string().min(1), keys: z.record(z.string().min(1), z.string()) }).strict(),
    "DELEGATED_CUSTODY_KEYS must be valid JSON",
    "DELEGATED_CUSTODY_KEYS must be a JSON object { active, keys: { kid: base64 key } }",
    parseCustodyKeyring,
  ),
  /**
   * The client applications (comma-separated Entra GUIDs) whose delegated user
   * tokens the host accepts (`azp`, D4); a delegation leg presence key.
   */
  DELEGATED_CLIENT_APPS: delegatedClientApps(),
  /** The one scope a delegated user token must carry (`scp`, D4); a delegation leg presence key. */
  DELEGATED_SCOPE: delegatedScope(),
  /**
   * How this deployment authorizes the catalog's capabilities (ADR-0108): a
   * JSON object of capability name → `{ "authority": "app" }` or
   * `{ "authority": "delegated", "permissions": [...] }`, applied over the
   * capability catalog at boot. Unset, the catalog's own modes stand (no
   * default, FR-005). Config reads the JSON object only; its entries are parsed
   * at boot by the catalog module, against the catalog, so an override naming
   * a capability the catalog lacks, setting a resource or any other field, or
   * breaking the mode and permissions grammar refuses the boot
   * (capability-catalog-invalid). Marking one delegated on a brokered host
   * without a wired delegation leg refuses it too (identity-config-invalid).
   * No diagnostic echoes the value.
   */
  CAPABILITY_AUTHORITY: presentJsonEnv(
    z.record(z.string(), z.unknown()),
    "CAPABILITY_AUTHORITY must be valid JSON",
    "CAPABILITY_AUTHORITY must be a JSON object of capability name → { authority, permissions? }",
    (shape): Result<AuthorityOverridesSource, string> => ok(Object.freeze({ ...shape })),
  ),
  /**
   * How long one delegated custody may last, in whole seconds (FR-017),
   * parsed once here by the custody max's one parser (parseCustodyMaxSeconds:
   * whole seconds > 0), so the leg plan holds a max it cannot find invalid.
   * Unset → the leg plan's min(604800, HITL_RUN_TTL_SEC); above
   * HITL_RUN_TTL_SEC → its `custody-max-exceeds-run-ttl` refusal.
   */
  DELEGATED_CUSTODY_MAX_SEC: z.coerce
    .number()
    .optional()
    .transform((raw, ctx): CustodyMaxSeconds | undefined =>
      raw === undefined
        ? undefined
        : valueOrIssue(mapErr(parseCustodyMaxSeconds(raw), () => "must be a whole number of seconds > 0"), ctx),
    ),
  /**
   * Override the Keycloak token endpoint URL the agent-client legs POST to
   * (the realm assertion mint, client_credentials). Optional; must be https — an
   * agent client secret is sent to this endpoint, so cleartext http is refused at
   * boot (NFR-014). When unset the live endpoint adapter derives its URL from the
   * realm issuer.
   */
  KEYCLOAK_TOKEN_URL: z.string().url().optional(),
  /**
   * Per-agent-client Keycloak credentials, as a JSON object mapping
   * `agentClientId → { "clientId": "...", "clientSecret": "..." }`. KEYS ARE REAL
   * KEYCLOAK CLIENT IDS (FR-040 (keycloak-entra-wiring) — the same ids `AGENT_CLIENT_MAP` resolves a DAG
   * id to), not DAG ids. Parsed and
   * validated here. Under AD-3 config-presence gating, a non-empty map wires the
   * live Keycloak token endpoint NOW (`composeRunAuthorityWiring`, its legs from
   * `planAuthorityLegs`); an empty/absent map keeps the fail-closed unwired
   * endpoint, preserving SC-001.
   *
   * SENSITIVE (NFR-014): the values are client secrets and MUST NEVER be logged.
   * Parsed/validated here (Zod) so a malformed map fails at boot, never at
   * runtime. The value is `Readonly<Record<string, KeycloakClientCredentialConfig>>`;
   * absent → `{}` (empty map → every credential lookup misses → fail-closed).
   *
   * The env-map adapter (`adapters/agent-client-credentials.ts`) consumes this
   * map; a lookup miss returns `undefined` (fail-closed, FR-004) so an unknown
   * agent client never triggers egress.
   */
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: jsonObjectEnv(
    z.record(
      z.string(),
      z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) }).strict(),
    ),
    "KEYCLOAK_AGENT_CLIENT_CREDENTIALS must be valid JSON",
    "KEYCLOAK_AGENT_CLIENT_CREDENTIALS must be a JSON object of agentClientId → { clientId, clientSecret } (non-empty strings)",
  ),
  /**
   * The Dynamics 365 organization host the host's `dynamics:*` capabilities read
   * from (e.g. org.crm4.dynamics.com), used to build the per-org Graph/Dataverse
   * audience + handle (FR-042). Optional — DAGs requiring `dynamics` fail the
   * boot-time capability check when unset, exactly as today (SC-001). Set, it
   * is parsed by the host's one parser (`parseDynamicsOrgHost`,
   * dynamics-org-host.ts) into a DynamicsOrgHost: a blank, padded, schemed or
   * pathed value would make the audience something other than
   * `https://<host>`, so it fails boot instead.
   */
  DYNAMICS_ORG_HOST: z
    .string()
    .optional()
    .transform((raw, ctx): DynamicsOrgHost | undefined =>
      raw === undefined
        ? undefined
        : valueOrIssue(mapErr(parseDynamicsOrgHost(raw), () => "must be the bare Dynamics org host name (e.g. org.crm4.dynamics.com)"), ctx),
    ),
  // ── Human-in-the-loop (ADR-0060) ───────────────────────────────────────
  /**
   * Microsoft Teams Incoming Webhook (Workflows) URL for human-review
   * notifications. This is ONE of two HITL notifier transports: setting it (or
   * the Bot Framework pair `BOT_APP_ID`/`BOT_APP_PASSWORD`) SELECTS a transport,
   * so DAGs declaring a `humanReview` gate run on the durable queue (202 + runId)
   * and post a review card here. A transport is necessary but NOT sufficient:
   * `wireHitlRunEngine` (host.ts) also requires a wired `queueBackend`, so HITL
   * is off (and a `humanReview` DAG is refused with 501) when EITHER no transport
   * is configured OR a transport is configured with no queue backend — the
   * latter logs "A HITL notifier is configured but no queue backend was wired".
   */
  TEAMS_WEBHOOK_URL: z.string().url().optional(),
  /**
   * Public base URL of this host, used to build the approval deep-link in the
   * Teams card (`<base>/runs/<runId>`). Required in practice when
   * TEAMS_WEBHOOK_URL is set; falls back to `http://localhost:<PORT>`.
   */
  HITL_APPROVAL_BASE_URL: z.string().url().optional(),
  /**
   * TTL (seconds) for persisted HITL runs + decisions. Default 7 days. The
   * record TTL every run-record write sets, so it is minted here as one
   * (parseRecordTtlSeconds, after `.int().min(60)` admitted it, so the parse
   * cannot refuse): the custody max is bounded by it without re-parsing.
   */
  HITL_RUN_TTL_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .default(604_800)
    .transform((ttlSec, ctx): RecordTtlSeconds =>
      valueOrIssue(mapErr(parseRecordTtlSeconds(ttlSec), () => "must be a whole number of seconds > 0"), ctx),
    ),
  /** Single-flight lock TTL (seconds) per run execution slice. Default 5 min. */
  HITL_LOCK_TTL_SEC: z.coerce.number().int().min(1).default(300),
  /** Max concurrent HITL run slices the worker processes. Default 4. */
  HITL_WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(4),
  /**
   * Server-owned active-run wakeup reconciliation cadence. Runs once after the
   * worker starts and then at this bounded interval; shutdown stops the timer
   * (`clearInterval`), which is all there is to release — the cadence keeps no
   * owner record of its own.
   */
  HITL_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  /**
   * Microsoft Bot Framework app id. Setting this (with BOT_APP_PASSWORD)
   * selects the IN-Teams transport: reviews post interactive Approve/Reject
   * cards and the bot endpoint (`POST /teams/messages`) records decisions
   * in-place — no link-out. Takes precedence over TEAMS_WEBHOOK_URL when both
   * are set. Requires an Azure Bot resource + Teams app manifest (see
   * ../../../../docs/runbooks/azure-bot-hitl-provisioning.md).
   */
  BOT_APP_ID: z.string().optional(),
  /** Bot Framework app password (client secret). Required when BOT_APP_ID is set. */
  BOT_APP_PASSWORD: z.string().optional(),
  /**
   * Override the Bot Framework token endpoint (single-tenant bots). Optional.
   * Must be https — the app password (client secret) is POSTed here.
   */
  BOT_TOKEN_URL: z.string().url().optional(),
  /**
   * HITL approver team membership for the in-Teams (Bot Framework) button path
   * (FR-041 (keycloak-entra-wiring), US5, SC-006), as a JSON object mapping a Teams user's
   * `aadObjectId → ["<team>", …]`. The Bot-card click carries only the clicker's
   * `aadObjectId`, so — unlike the HTTP approve path which reads the approver's
   * team off a verified token — the membership must be resolved from this config.
   * Before recording a decision the bot path authorizes the resolved approver
   * against the run's DAG-owning team (parity with `authorizeApproval`).
   *
   * FAIL CLOSED (SC-006): an `aadObjectId` ABSENT from this map is an unknown
   * approver whose click authorizes nothing; absent/empty map → `{}`, so EVERY
   * Teams click is refused until approvers are mapped. Parsed/validated here so a
   * malformed map fails at boot, never at runtime.
   */
  HITL_APPROVER_TEAMS: jsonObjectEnv(
    z.record(z.string(), z.array(z.string())),
    "HITL_APPROVER_TEAMS must be valid JSON",
    "HITL_APPROVER_TEAMS must be a JSON object of aadObjectId → string[] (team ids)",
  ),
  /**
   * Per-team CHANNEL routing for the in-Teams (Bot Framework) transport
   * (FR-041 (keycloak-entra-wiring), US5), as a JSON object mapping a Teams team's
   * `aadGroupId → "<fugue-team>"`. A SINGLE bot account serves multiple teams; the
   * channel→team key is the Teams `aadGroupId` carried on the inbound
   * `conversationUpdate` activity (`channelData.team.aadGroupId`).
   *
   * This is a CONFIDENTIALITY measure, NOT the security control: it routes a
   * team's review cards to that team's own channel (and reads inbound references
   * back per team), so a team's outputs-under-review are not posted into another
   * team's channel. The ACTION-prevention control is the authz gate
   * `canAccessDag` on the button-click path (see HITL_APPROVER_TEAMS) — routing
   * does NOT gate who may approve.
   *
   * An `aadGroupId` ABSENT from this map is an UNMAPPED team: its inbound
   * reference is stored only as the default, and its cards fall back to the
   * default channel. Absent/empty → `{}`. Parsed/validated here so a malformed
   * map fails at boot, never at runtime.
   */
  HITL_TEAM_CHANNELS: jsonObjectEnv(
    z.record(z.string(), z.string().min(1)),
    "HITL_TEAM_CHANNELS must be valid JSON",
    "HITL_TEAM_CHANNELS must be a JSON object of aadGroupId → non-empty fugue team id",
  ),
  /**
   * Where traces and domain events go: a comma-separated list of `mlflow`
   * and/or `foundry`. Unset → tracing off. Both → every span goes to each
   * backend. Decided, with the settings below, by `observabilityPlanOf`
   * (domain/observability-plan.ts); an incomplete selection refuses the boot.
   */
  OBSERVABILITY_TRACE_BACKENDS: z.string().optional(),
  /** MLflow tracking server URI (http/https); required when `mlflow` is selected. */
  MLFLOW_TRACKING_URI: z.string().optional(),
  /** MLflow experiment ID; defaults to `0`, MLflow's default experiment. */
  MLFLOW_EXPERIMENT_ID: z.string().optional(),
  /**
   * Application Insights connection string of the resource Azure AI Foundry's
   * Tracing tab reads. Required when `foundry` is selected, under both
   * AZURE_AUTH_MODE values. SECRET — never logged.
   */
  APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),
  /**
   * How the host authenticates to Application Insights: `connection-string`
   * (the default) or `entra-id` (DefaultAzureCredential; the identity needs
   * Monitoring Metrics Publisher on the resource).
   */
  AZURE_AUTH_MODE: z.enum(FOUNDRY_AUTH_MODES).default("connection-string"),
  /**
   * Share of successful, retry-free traces kept, 0–1. Traces with an error or a
   * retry are always kept. Defaults to 1: every trace. A blank value (say,
   * `TRACE_SAMPLE_RATIO=` from an unset template variable) is unset, not 0:
   * coercing it would silently drop every successful trace.
   */
  TRACE_SAMPLE_RATIO: z.preprocess(
    (raw) => (typeof raw === "string" && raw.trim() === "" ? undefined : raw),
    z.coerce.number().min(0).max(1).default(1),
  ),
  /**
   * NOT a host setting (removed by ADR-0115): the OpenTelemetry SDK ignores it
   * when span processors are given, as the host's are. Read only so a leftover
   * value is reported as ignored instead of promising an OTLP export nothing does.
   */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  /**
   * What spans may carry of prompts, outputs and node data: `redacted` (the
   * default — nothing), `pii-scrubbed` (the built-in scrubber) or `full`.
   */
  TRACE_CONTENT: z.enum(TRACE_CONTENT_MODES).default("redacted"),
  /** Number of failures before circuit breaker opens */
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().min(1).default(5),
  /** Time window for circuit breaker failure counting (ms) */
  CIRCUIT_BREAKER_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  /** Cooldown before circuit breaker transitions from open to half-open (ms) */
  CIRCUIT_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Default cache TTL for DAG cache entries (FR-040) */
  DEFAULT_CACHE_TTL_MS: z.coerce.number().int().min(1000).default(300_000),
  /** Default checkpoint TTL for DAG checkpoint entries (FR-040) */
  DEFAULT_CHECKPOINT_TTL_MS: z.coerce.number().int().min(1000).default(86_400_000),
  /**
   * Optional `documents` capability adapter (ADR-0052). When unset, DAGs
   * declaring `requires: ["documents"]` fail the boot-time capability check.
   * `fs` wires @fuguejs/fs rooted at DOCUMENTS_FS_ROOT (mounted volume /
   * initContainer-staged files). `ms-graph` wires @fuguejs/ms-graph with
   * app-only client credentials from the MSGRAPH_* fields below
   * (wiring: adapters/documents-capability.ts).
   */
  DOCUMENTS_ADAPTER: z.enum(["fs", "ms-graph"]).optional(),
  /** Root directory for the fs documents adapter — required when DOCUMENTS_ADAPTER=fs */
  DOCUMENTS_FS_ROOT: z.string().optional(),
  // ── ms-graph documents adapter (DOCUMENTS_ADAPTER=ms-graph) ──
  /** Azure app-registration tenant (directory) id — required when DOCUMENTS_ADAPTER=ms-graph */
  MSGRAPH_TENANT_ID: z.string().min(1).optional(),
  /** Azure app (client) id for the app-only client-credentials flow — required when DOCUMENTS_ADAPTER=ms-graph */
  MSGRAPH_CLIENT_ID: z.string().min(1).optional(),
  /**
   * Azure app client secret — required when DOCUMENTS_ADAPTER=ms-graph.
   * SENSITIVE: never logged — the token provider's errors carry the endpoint
   * host + HTTP status only (NFR-014, mirroring the Keycloak credentials).
   */
  MSGRAPH_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Graph API base URL including `/v1.0` (default
   * `https://graph.microsoft.com/v1.0`). Override for sovereign clouds
   * (e.g. `https://graph.microsoft.us/v1.0`); the token scope derives from
   * this URL's origin when MSGRAPH_SCOPE is unset.
   */
  MSGRAPH_BASE_URL: z.string().url().optional(),
  /**
   * OIDC v2.0 token endpoint override (sovereign clouds / tests). Default:
   * `https://login.microsoftonline.com/{MSGRAPH_TENANT_ID}/oauth2/v2.0/token`.
   */
  MSGRAPH_TOKEN_URL: z.string().url().optional(),
  /** Graph resource scope override. Default: `<Graph origin>/.default`. */
  MSGRAPH_SCOPE: z.string().min(1).optional(),
  /** Per-request timeout (ms) for Graph + token calls. Defaults: adapter 30 s, token 15 s. */
  MSGRAPH_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  /**
   * Resolve `sharePointPath` refs to driveItem ids by id-based folder-walk
   * BEFORE delegating to the stock adapter (peterstorm/fugue#36): required for
   * tenants whose Graph backend rejects the documented item-path URL forms
   * tenant-wide. Default `false` — standard tenants keep the stock URL shape.
   */
  MSGRAPH_RESOLVE_PATHS: booleanEnvFlag(),
  // ── CDRator / Oister authenticated-REST capability (`authedHttp`, FR-060/NFR-010) ──
  /**
   * Base URL of the CDRator/Oister core REST API the `authedHttp` capability
   * targets (e.g. `https://rator1.ibt.oister.dk/rest-api-core`). Setting this
   * (together with the other required CDRATOR_* fields below) wires the generic
   * `@fuguejs/http-auth` capability under the key `authedHttp` at boot, so DAGs
   * declaring `requires: ["authedHttp"]` resolve. UNSET → the capability is NOT
   * registered and such DAGs fail the boot-time capability check (zero
   * regression, mirroring the optional `documents` adapter gating).
   *
   * FR-060/NFR-010: the URL + operator credentials arrive ONLY from env config
   * here; nothing is hardcoded in the capability and the credentials are never
   * logged.
   */
  CDRATOR_URL: z.string().url().optional(),
  /**
   * Absolute URL of the CDRator token endpoint the operator-password grant POSTs
   * to (e.g. `https://rator1.ibt.oister.dk/rest-api-auth`). Required when
   * CDRATOR_URL is set. Must be https — the operator password (and the optional
   * client-id/secret HTTP Basic header) are POSTed here, so cleartext http is
   * refused at boot (NFR-010).
   */
  CDRATOR_AUTH_URL: z.string().url().optional(),
  /**
   * CDRator brand key. Sent both as the static `X-RATOR-brand-key` request
   * header on the core API AND as a static `brand_key` form field on the token
   * grant. Required when CDRATOR_URL is set.
   */
  CDRATOR_BRAND_KEY: z.string().min(1).optional(),
  /** CDRator operator username (token-grant form field). Required when CDRATOR_URL is set. */
  CDRATOR_USERNAME: z.string().min(1).optional(),
  /**
   * CDRator operator password (token-grant form field). SENSITIVE (NFR-010): the
   * password is POSTed to the token endpoint and MUST NEVER be logged. Required
   * when CDRATOR_URL is set.
   */
  CDRATOR_PASSWORD: z.string().min(1).optional(),
  /**
   * Optional CDRator OAuth client id, used as the username of the HTTP Basic
   * header on the token request. Set together with CDRATOR_CLIENT_SECRET (one
   * without the other is rejected at boot). UNSET → no Basic auth on the token
   * request (operator-password grant only).
   */
  CDRATOR_CLIENT_ID: z.string().min(1).optional(),
  /**
   * Optional CDRator OAuth client secret, used as the password of the HTTP Basic
   * header on the token request. SENSITIVE (NFR-010): POSTed to the token
   * endpoint, never logged. Set together with CDRATOR_CLIENT_ID.
   */
  CDRATOR_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Token-grant flavour for the CDRator token endpoint.
   *
   * - `operator_password` (default, legacy): resource-owner grant — POSTs
   *   `grant_type=operator_password` with form `username`/`password`
   *   (CDRATOR_USERNAME/PASSWORD), optionally under an HTTP Basic client header.
   * - `client_credentials`: two-legged grant — the client authenticates via the
   *   HTTP Basic `client_id:client_secret` header (CDRATOR_CLIENT_ID/SECRET) and
   *   NO resource-owner username/password is sent. This is how the real Rator
   *   token endpoint (and flexii's own integration) actually authenticates: the
   *   body is `grant_type=client_credentials&brand_key=…&operator=…`. The
   *   operator identity (when the deployment needs one) rides in CDRATOR_OPERATOR.
   *
   * The cross-field validation below enforces the fields each flavour requires.
   */
  CDRATOR_GRANT_TYPE: z.enum(["operator_password", "client_credentials"]).default("operator_password"),
  /**
   * Optional CDRator operator identity, sent as the static `operator` form field
   * on the token grant. Used by the `client_credentials` flavour to scope the
   * minted token to an operator (Rator authorizes account access by operator
   * ownership). Ignored by the `operator_password` flavour (which identifies the
   * operator via CDRATOR_USERNAME). Never logged.
   */
  CDRATOR_OPERATOR: z.string().min(1).optional(),
  // ── Oracle discount-pricing capability (`oracle`, FR-033/FR-040/FR-041) ────
  /**
   * Oracle Easy Connect / TNS connect string the `oracle` capability dials (e.g.
   * `dbhost:1521/PRICING`). Setting this (together with the required ORACLE_USER +
   * ORACLE_PASSWORD below) wires the @fuguejs/oracle capability under the key
   * `oracle` at boot, so DAGs declaring `requires: ["oracle"]` resolve. UNSET → the
   * capability is NOT registered and such DAGs fail the boot-time capability check
   * (zero regression, FR-033 — mirrors the optional `documents`/CDRator gating).
   *
   * FR-040/FR-041: the connect string + DB credentials arrive ONLY from env config
   * here; nothing is hardcoded in the capability and the credentials are never
   * logged.
   */
  ORACLE_CONNECT_STRING: z.string().min(1).optional(),
  /** Oracle DB username. Required when ORACLE_CONNECT_STRING is set (FR-040). */
  ORACLE_USER: z.string().min(1).optional(),
  /**
   * Oracle DB password. SENSITIVE (FR-041): handed to the oracledb pool and MUST
   * NEVER be logged nor appear in any error/telemetry. Required when
   * ORACLE_CONNECT_STRING is set.
   */
  ORACLE_PASSWORD: z.string().min(1).optional(),
  /**
   * Minimum oracledb connection-pool size. Optional — the adapter defaults to 0
   * when unset. Coerced to a non-negative integer.
   */
  ORACLE_POOL_MIN: z.coerce.number().int().min(0).optional(),
  /**
   * Maximum oracledb connection-pool size. Optional — the adapter defaults to 4
   * when unset. Coerced to a positive integer.
   */
  ORACLE_POOL_MAX: z.coerce.number().int().min(1).optional(),
  // ── Multi-tenant single-host: worker + supervisor wiring (AD-1, AD-3) ──────
  /**
   * WORKER MODE selector (T6, FR-007): the tenant id this worker process is
   * bound to. A worker runs EXACTLY ONE tenant's DAGs and holds exactly one
   * tenant's config/secrets/fs/state. Set together with FUGUE_SECRETS_REF (the
   * `workerModeIssues` check below rejects one without the other). UNSET = the legacy
   * single-tenant / supervisor process (FR-035 extend-not-replace): nothing here
   * changes the existing `createHost` port-bind path.
   *
   * Shape is validated structurally here (a string) AND re-parsed through the
   * `tenantId` smart constructor in `worker-main.ts` — the brand + Redis-key/ACL
   * safety (no `:`/glob) is owned by `domain/tenant.ts`, not duplicated here.
   */
  TENANT_ID: z.string().optional(),
  /**
   * WORKER MODE (T6, FR-031): the OPAQUE secrets reference this worker resolves
   * inside its own process (env-file path today, Vault key later). Held only by
   * the worker — never dereferenced supervisor-side (FR-005/FR-006, SC-002). A
   * string here; branded via `markSecretsRef` in `worker-main.ts`. Required iff
   * TENANT_ID is set (worker mode).
   */
  FUGUE_SECRETS_REF: z.string().optional(),
  /**
   * WORKER MODE (ADR-0067): the per-tenant Redis ACL username + password the
   * supervisor mints and injects into this worker's spawn env (when
   * SUPERVISOR_REDIS_ACL_ENABLED is on) so the worker authenticates to Redis as
   * its OWN `~fugue:<tenant>:*`-scoped user. ABSENT → the worker uses the
   * `REDIS_URL` credential (ACL disabled; today's behaviour). The password is a
   * secret handed only via the spawn env — NEVER logged.
   */
  FUGUE_REDIS_ACL_USERNAME: z.string().optional(),
  FUGUE_REDIS_ACL_PASSWORD: z.string().optional(),
  /**
   * WORKER MODE (ADR-0074): the per-tenant ceiling on outstanding (non-terminal)
   * HITL runs, injected by the supervisor into this worker's spawn env from the
   * tenant registry's `admission.maxQueuedRuns`. The worker's `HitlRunService`
   * refuses `startRun` with `tenant-over-quota` (429) when the active-run count is
   * already at this limit — the durable-path counterpart to the supervisor's
   * request-scoped `maxConcurrentRuns` gate. ABSENT → unlimited (single-tenant
   * `main.ts` path, or a worker spawned before the field is configured).
   */
  FUGUE_MAX_QUEUED_RUNS: z.coerce.number().int().min(0).optional(),
  /**
   * Directory under which per-tenant worker Unix-domain sockets live (T6/T7).
   * The supervisor reverse-proxies inbound HTTP to `<dir>/<tenant>.sock` (0600).
   * This is NOT an inbound public listener (FR-001): the single public HTTP
   * listener is the supervisor's; the UDS is the internal transport behind it.
   */
  WORKER_UDS_DIR: z.string().default("/run/fugue"),
  /**
   * Per-worker V8 heap cap (MB), applied by the supervisor (T8) at worker spawn
   * (`--max-old-space-size`). Optional — unset means no explicit cap. Bounds a
   * single tenant's memory blast radius on the shared host.
   */
  WORKER_HEAP_CAP_MB: z.coerce.number().int().min(1).optional(),
  /**
   * Internal HMAC signing key the SUPERVISOR uses to stamp the `X-Fugue-Tenant`
   * header on requests it reverse-proxies to a worker, and which a worker MAY
   * verify defensively (T7). This is NOT a tenant secret and NOT the Redis ACL
   * credential — it is a platform-internal integrity key. Optional: when unset,
   * the worker relies solely on 0600 socket isolation and skips header
   * verification (the socket is only reachable by the supervisor + worker).
   *
   * CONTRACT (T7 signer must match EXACTLY): header value =
   *   `<tenantId>.<hmac>` where
   *   `hmac = hex( HMAC-SHA256(key=FUGUE_SUPERVISOR_HMAC_KEY, message=tenantId) )`.
   */
  FUGUE_SUPERVISOR_HMAC_KEY: z.string().min(1).optional(),
  /**
   * The team-token store's keyring (ADR-0113), JSON
   * `{ "active": "<kid>", "keys": { "<kid>": "<base64 of 32 bytes>" } }`.
   * SENSITIVE: key material, never logged and never echoed by a diagnostic.
   * Set, every store writes HMAC-SHA256 digests under the active kid's key
   * (derived per tenant) and still reads every other kid's; a rotation adds a
   * kid and switches `active`. Unset, the store stays unkeyed SHA-256 and every
   * boot says so. A malformed keyring refuses the boot.
   */
  FUGUE_TOKEN_STORE_KEYS: presentJsonEnv(
    z.object({ active: z.string().min(1), keys: z.record(z.string(), z.string()) }).strict(),
    "FUGUE_TOKEN_STORE_KEYS must be valid JSON",
    "FUGUE_TOKEN_STORE_KEYS must be a JSON object { active, keys: { kid: base64 key } }",
    parseTokenStoreKeyring,
  ),
  /**
   * Whether a keyed token store still reads legacy SHA-256 records, moving each
   * to the active digest when its token is next used (ADR-0113). Default true.
   * Set false once the boot census reports no record awaiting migration: an
   * unknown token then costs one Redis read fewer. Needs FUGUE_TOKEN_STORE_KEYS.
   */
  FUGUE_TOKEN_STORE_LEGACY_READ: booleanEnvFlag(true),
  /**
   * SUPERVISOR upper bound on simultaneously-live workers (T8/T9). When the
   * bound is reached the supervisor REFUSES a new tenant's worker with
   * `worker-unavailable` (503) rather than evicting to make room
   * (`worker-lifecycle-manager.ts` `lazySpawn`); idle workers are reclaimed
   * separately by the TTL-based idle-evict sweep, not on-demand at the cap.
   * Optional — unset means no explicit cap (bounded only by host resources).
   */
  SUPERVISOR_MAX_LIVE_WORKERS: z.coerce.number().int().min(1).optional(),
  /**
   * Enable per-tenant Redis ACL isolation (ADR-0067). When `true`, the supervisor
   * provisions a per-tenant `~fugue:<tenant>:*`-scoped ACL user at worker spawn and
   * hands the minted credential into the owning worker, so a compromised worker's
   * cross-tenant read is refused by Redis with NOPERM (data-plane enforcement, not
   * just application-layer key prefixing). REQUIRES a Redis/Valkey server with ACL
   * support AND that the supervisor's `REDIS_URL` credential has ACL admin rights
   * (`+@admin` or `+acl`). Default `false`: enabling it is a deliberate operational
   * step (see docs/migrations/tenant-key-namespacing.md) — with it off the worker
   * uses the shared `REDIS_URL` credential and isolation rests on key prefixing.
   */
  // Accept only an explicit boolean or a recognised string token. An
  // unrecognised string (a typo'd `yes`/`on`/`enabled`) is REJECTED at boot
  // rather than silently coerced to `false` — silently disabling a data-plane
  // security control on a typo is the wrong fail direction (fail-closed-loud).
  SUPERVISOR_REDIS_ACL_ENABLED: booleanEnvFlag(),
  /**
   * Idle duration (ms) after which the supervisor may evict a worker with no
   * in-flight work (T8). Default 15 min. Eviction is graceful (drain then stop).
   */
  WORKER_IDLE_EVICT_MS: z.coerce.number().int().min(1000).default(900_000),
  /**
   * Interval (ms) at which the supervisor probes the liveness of RE-ADOPTED
   * workers (SC-006). A worker re-adopted across a supervisor restart has no
   * `handle.exited` crash watcher (its process was re-parented), so this poll is
   * its ONLY crash signal — a dead re-adopted worker is detected and restarted
   * rather than wedging the tenant at 503. Workers spawned by the live supervisor
   * are watcher-covered and skipped. Default 5s (liveness is not latency-critical).
   */
  WORKER_LIVENESS_SWEEP_MS: z.coerce.number().int().min(1000).default(5_000),
  /**
   * Per-tenant crash-loop budget (T8 resilience): the max number of AUTOMATIC
   * worker restarts the supervisor will perform for one tenant within
   * `SUPERVISOR_WORKER_RESTART_WINDOW_MS` before giving up the auto-restart (the
   * tenant then stays unavailable until a fresh request or the window slides).
   * Mirrors the supervisor-process crash-loop budget (`thin-init`). A worker that
   * boots-then-crashes-fast can otherwise pin a core. Default 5.
   */
  SUPERVISOR_MAX_WORKER_RESTARTS: z.coerce.number().int().min(1).default(5),
  /** Sliding window (ms) for `SUPERVISOR_MAX_WORKER_RESTARTS`. Default 60s. */
  SUPERVISOR_WORKER_RESTART_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  /**
   * Grace window (ms) a DEREGISTERED tenant's footprint (fs mount, secrets,
   * keyspace, ACL user, worker-registry record) is RETAINED before the auto-purge
   * sweep reclaims it (FR-030). Default 7 days. Deregister is an IMMEDIATE revoke
   * (FR-029) — this only delays the destructive footprint reclamation.
   */
  SUPERVISOR_GRACE_WINDOW_MS: z.coerce.number().int().min(1000).default(7 * 24 * 60 * 60 * 1000),
  /**
   * Cadence (ms) of the grace-window auto-purge sweep (FR-030). Each tick selects
   * deregistered tenants whose grace window has elapsed and purges their
   * footprint. Default hourly. The sweep is idempotent, so a coarse cadence only
   * delays reclamation; it never risks a double-purge.
   */
  SUPERVISOR_GRACE_PURGE_INTERVAL_MS: z.coerce.number().int().min(1000).default(60 * 60 * 1000),
  // ── Declarative bootstrap (ADR-0064 single-host; GitOps, no admin API) ─────
  /**
   * Path to a mounted TENANTS bootstrap file: a JSON ARRAY of tenant config
   * objects (each an `/admin/tenants` register body plus a top-level `id`). At
   * supervisor startup every entry is registered IDEMPOTENTLY into the tenant
   * registry, so a multi-tenant host seeds its tenants from a ConfigMap with no
   * `POST /admin/tenants` call (the Route-less, exec-less deployment blocker).
   * NON-SECRET (team, dagsRoot, secretsRef PATH, fsRoot, keycloak mapping,
   * admission, eagerPin) → ships as a ConfigMap; per-tenant secrets stay in the
   * sealed env-file at each entry's `secretsRef`. A FILE (not inline env) so it is
   * not size-bound and lives in Git. Unset → no tenant bootstrap.
   */
  TENANTS_BOOTSTRAP_PATH: z.string().optional(),
  /**
   * Inline tenants-bootstrap JSON (same array shape as `TENANTS_BOOTSTRAP_PATH`),
   * a dev/test convenience. The PATH wins when both are set. Unset → no inline
   * tenant bootstrap.
   */
  TENANTS_BOOTSTRAP: z.string().optional(),
  /**
   * Path to a mounted TEAM-TOKENS bootstrap file: a JSON OBJECT mapping
   * `team → token`, where each token is a PRE-PROVIDED `fug_` team token (sealed
   * once, mounted to BOTH this host AND the consuming team's pod). At startup each
   * token is hashed and registered into the platform team-token store IDEMPOTENTLY
   * — accepting a pre-provided token replaces the one-time `POST /admin/teams`
   * capture step. SECRET → ships as a SealedSecret. Unset → no token bootstrap.
   */
  TEAM_TOKENS_BOOTSTRAP_PATH: z.string().optional(),
  /**
   * Inline team-tokens-bootstrap JSON (same object shape as
   * `TEAM_TOKENS_BOOTSTRAP_PATH`), a dev/test convenience. The PATH wins when both
   * are set. SECRET — never commit a real token inline. Unset → no inline token
   * bootstrap.
   */
  TEAM_TOKENS_BOOTSTRAP: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Cross-field checks — each a pure function of the parsed fields
// ---------------------------------------------------------------------------

type HostConfigFields = z.infer<typeof HostConfigFieldsSchema>;

/** A field of the host config, so an issue can only be reported at a real one. */
type ConfigField = keyof HostConfigFields & string;

/** One cross-field finding: the field it is reported at, and why. */
export type ConfigIssue = Readonly<{ field: ConfigField; message: string }>;

/** The one issue `field` gets when `refused`, else none. */
const issueWhen = (refused: boolean, field: ConfigField, message: string): readonly ConfigIssue[] =>
  refused ? [{ field, message }] : [];

/**
 * "These fields are required now that some gate is set." Table-driven so no
 * issue can name a field other than the one whose value was missing; the caller
 * keeps the gate, the table keeps the fields. A blank value is missing.
 */
const missingFields = (
  required: readonly (readonly [field: ConfigField, value: unknown, message: string])[],
): readonly ConfigIssue[] => required.flatMap(([field, value, message]) => issueWhen(!value, field, message));

/**
 * "These two fields are only meaningful together: both set, or both unset."
 * The issue names the missing one. Both-unset stays valid, the zero-regression
 * baseline every one of these pairs depends on.
 */
const unpairedField = (
  [aField, aValue]: readonly [field: ConfigField, value: unknown],
  [bField, bValue]: readonly [field: ConfigField, value: unknown],
  message: string,
): readonly ConfigIssue[] =>
  issueWhen((aValue !== undefined) !== (bValue !== undefined), aValue === undefined ? aField : bField, message);

/** The selected LLM provider's credentials are all present. */
export const llmProviderIssues = (
  c: Pick<
    HostConfigFields,
    | "LLM_PROVIDER" | "ANTHROPIC_API_KEY" | "OPENAI_API_KEY"
    | "AZURE_OPENAI_ENDPOINT" | "AZURE_OPENAI_API_KEY" | "AZURE_OPENAI_DEPLOYMENT" | "AZURE_OPENAI_MODEL"
  >,
): readonly ConfigIssue[] =>
  match(c.LLM_PROVIDER)
    .with("anthropic", () =>
      missingFields([["ANTHROPIC_API_KEY", c.ANTHROPIC_API_KEY, "Required when LLM_PROVIDER is 'anthropic'"]]))
    .with("openai", () => missingFields([["OPENAI_API_KEY", c.OPENAI_API_KEY, "Required when LLM_PROVIDER is 'openai'"]]))
    .with("azure", () =>
      missingFields([[
        "AZURE_OPENAI_ENDPOINT",
        c.AZURE_OPENAI_ENDPOINT && c.AZURE_OPENAI_API_KEY && c.AZURE_OPENAI_DEPLOYMENT && c.AZURE_OPENAI_MODEL,
        "AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_OPENAI_DEPLOYMENT, and AZURE_OPENAI_MODEL required when LLM_PROVIDER is 'azure'",
      ]]))
    .exhaustive();

/** The selected documents adapter has what it needs to open. */
export const documentsAdapterIssues = (
  c: Pick<
    HostConfigFields,
    "DOCUMENTS_ADAPTER" | "DOCUMENTS_FS_ROOT" | "MSGRAPH_TENANT_ID" | "MSGRAPH_CLIENT_ID" | "MSGRAPH_CLIENT_SECRET"
  >,
): readonly ConfigIssue[] => {
  if (c.DOCUMENTS_ADAPTER === "fs") {
    return missingFields([["DOCUMENTS_FS_ROOT", c.DOCUMENTS_FS_ROOT, "Required when DOCUMENTS_ADAPTER is 'fs'"]]);
  }
  if (c.DOCUMENTS_ADAPTER === "ms-graph") {
    return missingFields([[
      "MSGRAPH_TENANT_ID",
      c.MSGRAPH_TENANT_ID && c.MSGRAPH_CLIENT_ID && c.MSGRAPH_CLIENT_SECRET,
      "MSGRAPH_TENANT_ID, MSGRAPH_CLIENT_ID, and MSGRAPH_CLIENT_SECRET required when DOCUMENTS_ADAPTER is 'ms-graph'",
    ]]);
  }
  return [];
};

/**
 * EVERY secret-bearing endpoint, each with its own not-https diagnostic (what
 * secret it receives). They are classified by the SINGLE canonical
 * `credentialEndpointIssue`, so the two checks it encodes — non-HTTPS and
 * embedded URL credentials — can never drift apart per field. Splitting this
 * table would reintroduce the gap where a field was guarded by a hand-rolled
 * `startsWith("https://")` that silently accepted `https://user:secret@host` —
 * all of these parse as `z.string().url()`, so such a value reaches the
 * endpoint (and its logs) intact.
 */
const SECRET_BEARING_ENDPOINTS = [
  ["MSGRAPH_BASE_URL", "must be an https:// URL (the bearer access token is sent to this endpoint)"],
  ["MSGRAPH_TOKEN_URL", "must be an https:// URL (the MS Graph client secret is sent to this endpoint)"],
  // The operator password and the optional client-id/secret HTTP Basic header
  // are POSTed here; an http:// token URL would leak them in cleartext.
  ["CDRATOR_AUTH_URL", "must be an https:// URL (the operator password is POSTed to this endpoint)"],
  // The minted bearer token is sent as `Authorization: Bearer` to this core
  // API base URL on EVERY request.
  ["CDRATOR_URL", "must be an https:// URL (the minted bearer token is sent here on every request)"],
  // The review card embeds the output-under-review and an approval deep-link.
  ["TEAMS_WEBHOOK_URL", "must be an https:// URL (HITL review content must not be sent over cleartext http)"],
  // The bot app password is POSTed to the token endpoint.
  ["BOT_TOKEN_URL", "must be an https:// URL (the bot app password is sent to this endpoint)"],
  // The agent client secret is POSTed to the Keycloak token endpoint
  // (the realm assertion mint, client_credentials).
  ["KEYCLOAK_TOKEN_URL", "must be an https:// URL (the agent client secret is sent to this endpoint)"],
] as const satisfies readonly (readonly [ConfigField, string])[];

type SecretBearingEndpoint = (typeof SECRET_BEARING_ENDPOINTS)[number][0];

/** Every secret-bearing endpoint set is https and carries no embedded credentials, in table order. */
export const secretBearingEndpointIssues = (c: Pick<HostConfigFields, SecretBearingEndpoint>): readonly ConfigIssue[] =>
  SECRET_BEARING_ENDPOINTS.flatMap(([field, notHttpsMessage]): readonly ConfigIssue[] => {
    const value = c[field];
    const issue = value === undefined ? null : credentialEndpointIssue(value);
    return [
      ...issueWhen(issue === "not-https", field, notHttpsMessage),
      ...issueWhen(issue === "embedded-credentials", field, "must not contain embedded URL credentials"),
    ];
  });

/**
 * CDRator `authedHttp` capability (FR-060/NFR-010), gated on CDRATOR_URL: once
 * it is set the token endpoint, brand key and the grant's credentials are ALL
 * mandatory — a half-wired capability would fail-close every request or (worse)
 * mint with missing fields. Unset is the valid zero-regression baseline (the
 * capability is simply not registered). operator_password (default) needs the
 * resource-owner username/password; client_credentials needs the OAuth client
 * id/secret (the HTTP Basic client) and NO username/password.
 */
export const cdratorCapabilityIssues = (
  c: Pick<
    HostConfigFields,
    | "CDRATOR_URL" | "CDRATOR_AUTH_URL" | "CDRATOR_BRAND_KEY" | "CDRATOR_GRANT_TYPE"
    | "CDRATOR_CLIENT_ID" | "CDRATOR_CLIENT_SECRET" | "CDRATOR_USERNAME" | "CDRATOR_PASSWORD"
  >,
): readonly ConfigIssue[] => {
  if (c.CDRATOR_URL === undefined) return [];
  const grant: readonly (readonly [ConfigField, unknown, string])[] = c.CDRATOR_GRANT_TYPE === "client_credentials"
    ? [
        ["CDRATOR_CLIENT_ID", c.CDRATOR_CLIENT_ID, "Required when CDRATOR_GRANT_TYPE is 'client_credentials'"],
        ["CDRATOR_CLIENT_SECRET", c.CDRATOR_CLIENT_SECRET, "Required when CDRATOR_GRANT_TYPE is 'client_credentials'"],
      ]
    : [
        ["CDRATOR_USERNAME", c.CDRATOR_USERNAME, "Required when CDRATOR_URL is set (operator_password grant)"],
        ["CDRATOR_PASSWORD", c.CDRATOR_PASSWORD, "Required when CDRATOR_URL is set (operator_password grant)"],
      ];
  return missingFields([
    ["CDRATOR_AUTH_URL", c.CDRATOR_AUTH_URL, "Required when CDRATOR_URL is set"],
    ["CDRATOR_BRAND_KEY", c.CDRATOR_BRAND_KEY, "Required when CDRATOR_URL is set"],
    ...grant,
  ]);
};

/**
 * Oracle `oracle` capability (FR-033/FR-040/FR-041), gated on
 * ORACLE_CONNECT_STRING: once set, the DB credentials are BOTH mandatory (a
 * half-wired capability would fail to open a pool). The pool bounds are each
 * checked by their field, but nothing else rejects min > max, which would hand
 * oracledb an invalid pool and fail at pool-open instead of boot.
 */
export const oracleCapabilityIssues = (
  c: Pick<HostConfigFields, "ORACLE_CONNECT_STRING" | "ORACLE_USER" | "ORACLE_PASSWORD" | "ORACLE_POOL_MIN" | "ORACLE_POOL_MAX">,
): readonly ConfigIssue[] => [
  ...(c.ORACLE_CONNECT_STRING === undefined ? [] : missingFields([
    ["ORACLE_USER", c.ORACLE_USER, "Required when ORACLE_CONNECT_STRING is set"],
    ["ORACLE_PASSWORD", c.ORACLE_PASSWORD, "Required when ORACLE_CONNECT_STRING is set"],
  ])),
  ...issueWhen(
    c.ORACLE_POOL_MIN !== undefined && c.ORACLE_POOL_MAX !== undefined && c.ORACLE_POOL_MIN > c.ORACLE_POOL_MAX,
    "ORACLE_POOL_MIN",
    "ORACLE_POOL_MIN must not exceed ORACLE_POOL_MAX",
  ),
];

/** HTTP Basic on the CDRator token request needs BOTH the client id and secret: one alone would half-build the header. */
export const cdratorBasicClientIssues = (
  c: Pick<HostConfigFields, "CDRATOR_CLIENT_ID" | "CDRATOR_CLIENT_SECRET">,
): readonly ConfigIssue[] =>
  unpairedField(
    ["CDRATOR_CLIENT_ID", c.CDRATOR_CLIENT_ID],
    ["CDRATOR_CLIENT_SECRET", c.CDRATOR_CLIENT_SECRET],
    "CDRATOR_CLIENT_ID and CDRATOR_CLIENT_SECRET must be set together (HTTP Basic on the token request needs both)",
  );

/** The in-Teams (Bot Framework) transport mints its connector token with the app id AND the app password. */
export const botTransportIssues = (c: Pick<HostConfigFields, "BOT_APP_ID" | "BOT_APP_PASSWORD">): readonly ConfigIssue[] =>
  issueWhen(c.BOT_APP_ID !== undefined && !c.BOT_APP_PASSWORD, "BOT_APP_PASSWORD", "Required when BOT_APP_ID is set");

/**
 * The realm issuer's two cross-field rules.
 *
 * NFR-014 (derived token URL): with KEYCLOAK_TOKEN_URL unset, the Keycloak
 * endpoint derives `<issuer>/protocol/openid-connect/token`, so an http://
 * issuer would POST the agent client secret in cleartext. Refused only when a
 * secret would actually be sent: agent creds present and no explicit (already
 * https-guarded) token URL. An http:// issuer with no agent creds (JWKS-only,
 * local/test) stays allowed.
 *
 * REALM_JWKS_URL only overrides the key fetch of the realm JWT path, which the
 * issuer enables: set alone it would be a silent no-op, so it is refused
 * (FR-001). Issuer-only is valid (the verifier derives the /certs endpoint).
 */
export const realmIssuerIssues = (
  c: Pick<HostConfigFields, "KEYCLOAK_AGENT_CLIENT_CREDENTIALS" | "KEYCLOAK_TOKEN_URL" | "REALM_JWT_ISSUER" | "REALM_JWKS_URL">,
): readonly ConfigIssue[] => [
  ...issueWhen(
    Object.keys(c.KEYCLOAK_AGENT_CLIENT_CREDENTIALS).length > 0 &&
      c.KEYCLOAK_TOKEN_URL === undefined &&
      c.REALM_JWT_ISSUER !== undefined &&
      !c.REALM_JWT_ISSUER.startsWith("https://"),
    "REALM_JWT_ISSUER",
    "must be an https:// URL when KEYCLOAK_AGENT_CLIENT_CREDENTIALS is set and KEYCLOAK_TOKEN_URL is unset (the agent client secret is POSTed to the token URL derived from this issuer)",
  ),
  ...issueWhen(
    c.REALM_JWKS_URL !== undefined && c.REALM_JWT_ISSUER === undefined,
    "REALM_JWKS_URL",
    "REALM_JWKS_URL requires REALM_JWT_ISSUER (the JWKS override only takes effect when the realm JWT path is enabled by the issuer)",
  ),
];

/**
 * WORKER MODE (FR-007): a worker is bound to exactly one tenant AND must know
 * where to resolve that tenant's secrets. TENANT_ID alone could boot with no
 * secrets (fail-open); the reverse has no tenant to scope keys/ACL under.
 * Both-unset is the legacy single-tenant / supervisor process (FR-035).
 */
export const workerModeIssues = (c: Pick<HostConfigFields, "TENANT_ID" | "FUGUE_SECRETS_REF">): readonly ConfigIssue[] =>
  unpairedField(
    ["TENANT_ID", c.TENANT_ID],
    ["FUGUE_SECRETS_REF", c.FUGUE_SECRETS_REF],
    "TENANT_ID and FUGUE_SECRETS_REF must be set together (worker mode requires both: the bound tenant and where to resolve its secrets)",
  );

/**
 * Switching legacy SHA-256 reads off needs a keyring: an unkeyed store reads
 * nothing but SHA-256 records, so it would authenticate no token at all.
 */
export const tokenStoreIssues = (
  c: Pick<HostConfigFields, "FUGUE_TOKEN_STORE_KEYS" | "FUGUE_TOKEN_STORE_LEGACY_READ">,
): readonly ConfigIssue[] =>
  c.FUGUE_TOKEN_STORE_KEYS === undefined && !c.FUGUE_TOKEN_STORE_LEGACY_READ
    ? [{
        field: "FUGUE_TOKEN_STORE_LEGACY_READ",
        message: "FUGUE_TOKEN_STORE_LEGACY_READ=false needs FUGUE_TOKEN_STORE_KEYS: an unkeyed token store reads only SHA-256 records",
      }]
    : [];

/**
 * The host's team-token digest posture (ADR-0113): keyed under
 * FUGUE_TOKEN_STORE_KEYS when it is set, unkeyed SHA-256 otherwise.
 * `tokenStoreIssues` has already refused legacy read off without a keyring.
 */
export const tokenDigestPostureOf = (
  c: Pick<HostConfigFields, "FUGUE_TOKEN_STORE_KEYS" | "FUGUE_TOKEN_STORE_LEGACY_READ">,
): TokenDigestPosture =>
  c.FUGUE_TOKEN_STORE_KEYS === undefined
    ? UNKEYED_POSTURE
    : { kind: "keyed", keyring: c.FUGUE_TOKEN_STORE_KEYS, legacyRead: c.FUGUE_TOKEN_STORE_LEGACY_READ };

/** Every reason the observability settings cannot be planned (domain/observability-plan.ts). */
export const observabilityIssues = (c: HostConfigFields): readonly ConfigIssue[] => {
  const plan = observabilityPlanOf(c);
  return plan.ok ? [] : plan.error;
};

/**
 * Every cross-field check, in the order their issues are reported. The Entra
 * identity keys have none here: a partial Entra leg is dark with a warning, not
 * refused (AS-013, NFR-020); presence gating and the configured leg's
 * consistency belong to `planAuthorityLegs`.
 */
const HOST_CONFIG_CHECKS: readonly ((c: HostConfigFields) => readonly ConfigIssue[])[] = [
  llmProviderIssues,
  observabilityIssues,
  documentsAdapterIssues,
  secretBearingEndpointIssues,
  cdratorCapabilityIssues,
  oracleCapabilityIssues,
  cdratorBasicClientIssues,
  botTransportIssues,
  realmIssuerIssues,
  workerModeIssues,
  tokenStoreIssues,
];

export const HostConfigSchema = HostConfigFieldsSchema.refine(
  (c) => c.DEFAULT_DAG_TIMEOUT_MS <= c.MAX_DAG_TIMEOUT_MS,
  { message: "DEFAULT_DAG_TIMEOUT_MS must not exceed MAX_DAG_TIMEOUT_MS" },
).superRefine((c, ctx) => {
  for (const { field, message } of HOST_CONFIG_CHECKS.flatMap((check) => check(c))) {
    ctx.addIssue({ code: "custom", path: [field], message });
  }
});

// ---------------------------------------------------------------------------
// Worker UDS path — pure helper (SHARED CONTRACT, T7 imports this)
// ---------------------------------------------------------------------------

/**
 * The per-tenant worker Unix-domain socket path: `<udsDir>/<tenant>.sock`.
 *
 * SHARED CONTRACT (do not change the shape — the T7 supervisor derives the same
 * path to reverse-proxy inbound HTTP to the worker): `udsDir` defaults to
 * `WORKER_UDS_DIR` (`/run/fugue`). The socket is bound by the worker and
 * chmod'd 0600 so only the supervisor + worker (same uid) can reach it — that
 * 0600 socket isolation is the primary per-tenant boundary (FR-007); the
 * `X-Fugue-Tenant` HMAC header is a defensive secondary check.
 *
 * Pure: no I/O, deterministic — trivially testable. `tenant` is a branded
 * `TenantId`, so it is already known to be `:`/glob-free (`TENANT_ID_REGEX`),
 * meaning the interpolation can never escape `udsDir`.
 */
export const workerSocketPath = (udsDir: string, tenant: TenantId): string =>
  `${udsDir.replace(/\/+$/, "")}/${tenant}.sock`;

type ParsedHostConfig = z.infer<typeof HostConfigSchema>;

type HostLlmConfig =
  | { readonly LLM_PROVIDER: "anthropic"; readonly ANTHROPIC_API_KEY: string }
  | { readonly LLM_PROVIDER: "openai"; readonly OPENAI_API_KEY: string }
  | {
      readonly LLM_PROVIDER: "azure";
      readonly AZURE_OPENAI_ENDPOINT: string;
      readonly AZURE_OPENAI_API_KEY: string;
      readonly AZURE_OPENAI_DEPLOYMENT: string;
      readonly AZURE_OPENAI_MODEL: string;
    };

/**
 * Parsed host configuration with provider-specific LLM requirements encoded,
 * carrying its Observability Plan: decided once, at the parse, so the shell
 * that starts observability takes the plan and has no refusal of its own.
 */
export type HostConfig = ParsedHostConfig & HostLlmConfig & Readonly<{ observability: ObservabilityPlan }>;

/** A provider credential that is actually present: declared, and not blank. */
const isSupplied = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0;

const withLlmPostcondition = (config: ParsedHostConfig): (ParsedHostConfig & HostLlmConfig) | undefined => {
  if (config.LLM_PROVIDER === "anthropic") {
    return isSupplied(config.ANTHROPIC_API_KEY)
      ? { ...config, LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: config.ANTHROPIC_API_KEY }
      : undefined;
  }
  if (config.LLM_PROVIDER === "openai") {
    return isSupplied(config.OPENAI_API_KEY)
      ? { ...config, LLM_PROVIDER: "openai", OPENAI_API_KEY: config.OPENAI_API_KEY }
      : undefined;
  }

  const endpoint = config.AZURE_OPENAI_ENDPOINT;
  const apiKey = config.AZURE_OPENAI_API_KEY;
  const deployment = config.AZURE_OPENAI_DEPLOYMENT;
  const model = config.AZURE_OPENAI_MODEL;
  return isSupplied(endpoint) && isSupplied(apiKey) &&
      isSupplied(deployment) && isSupplied(model)
    ? {
        ...config,
        LLM_PROVIDER: "azure",
        AZURE_OPENAI_ENDPOINT: endpoint,
        AZURE_OPENAI_API_KEY: apiKey,
        AZURE_OPENAI_DEPLOYMENT: deployment,
        AZURE_OPENAI_MODEL: model,
      }
    : undefined;
};

// ---------------------------------------------------------------------------
// Per-DAG config — parsed from fugue.yaml (FR-100, FR-041)
// ---------------------------------------------------------------------------

export const FugueYamlSchema = LlmBudgetDeclarationSchema.extend({
  /** Team owning this DAG (required, non-empty — drives authorization isolation) */
  team: z.string().min(1),
  /** Individual owner within the team */
  owner: z.string().optional(),
  /** Environment variable names this DAG requires at runtime */
  env: z.array(z.string()).default([]),
  // applyFugueYaml merges these straight into the resolved DagRegistration,
  // bypassing the dag.ts schema, so whatever passes here reaches runtime —
  // a zero/negative would wedge the DAG (maxConcurrent: 0 → 429 forever) or
  // produce a bad Redis expiry (negative TTL).
  //
  // The invariant that MUST hold against DagRegistrationSchema.config is
  // `.positive()` on all four, plus `.int()` on maxConcurrent (a fractional
  // slot count is meaningless). The `.int()` on the three ms fields below is
  // STRICTER than DagRegistrationSchema.config, which leaves them
  // `.positive()` only — deliberate here, not required parity, so do not
  // "restore" symmetry by loosening them.
  /** Per-DAG concurrency limit override */
  maxConcurrent: z.number().int().positive().optional(),
  /** Per-DAG timeout override (ms) */
  timeoutMs: z.number().int().positive().optional(),
  /** Custom route path override (defaults to DAG ID) */
  route: z.string().optional(),
  /** Per-DAG cache TTL override (FR-041) */
  cacheTtlMs: z.number().int().positive().optional(),
  /** Per-DAG checkpoint TTL override (FR-041) */
  checkpointTtlMs: z.number().int().positive().optional(),
});

export type FugueYaml = z.infer<typeof FugueYamlSchema>;

// ---------------------------------------------------------------------------
// Parse functions — return Result, never throw (functional core)
// ---------------------------------------------------------------------------

/**
 * Parse and validate host configuration from environment variables.
 * Returns Result with config-invalid HostError on failure.
 */
export const parseHostConfig = (env: Record<string, string | undefined>): Result<HostConfig, HostError> => {
  const result = HostConfigSchema.safeParse(env);
  if (!result.success) return err({ kind: "config-invalid", message: issuesMessage(result.error) });
  const config = withLlmPostcondition(result.data);
  if (config === undefined) {
    return err({
      kind: "config-invalid",
      message: "LLM provider configuration did not satisfy its parsed postcondition",
    });
  }
  // `observabilityIssues` has already refused an unplannable selection; this
  // refusal only keeps the parse total.
  const plan = observabilityPlanOf(config);
  return plan.ok
    ? ok({ ...config, observability: plan.value })
    : err({ kind: "config-invalid", message: keyedMessage(plan.error.map((i) => ({ key: i.field, message: i.message }))) });
};

/** Issues as one line, each at its key — the one rendering every config refusal uses. No issue echoes a value. */
const keyedMessage = (issues: readonly { readonly key: string; readonly message: string }[]): string =>
  issues.map((i) => `${i.key}: ${i.message}`).join("; ");

/** Every issue of a refused config parse, each at its key, in one line. */
const issuesMessage = (error: z.ZodError): string =>
  keyedMessage(error.issues.map((i) => ({ key: i.path.join("."), message: i.message })));

// ---------------------------------------------------------------------------
// Agent onboarding config (ADR-0109)
// ---------------------------------------------------------------------------

/**
 * The host keys agent onboarding reads, each through the host's own field
 * parser, so onboarding and the host it onboards for read one grammar: the
 * directory (ENTRA_*, AGENT_CLIENT_MAP), each agent's assigned capabilities
 * (AGENT_CLIENT_SCOPES), the delegated audience's scope and its allowed
 * clients (DELEGATED_SCOPE, DELEGATED_CLIENT_APPS) and the modes
 * (CAPABILITY_AUTHORITY). No secret is among them: the custody keys and the
 * agents' realm credentials are never read.
 */
const OnboardingConfigSchema = HostConfigFieldsSchema.pick({
  AGENT_CLIENT_MAP: true,
  AGENT_CLIENT_SCOPES: true,
  ENTRA_TENANT_ID: true,
  ENTRA_IDENTITY_MODEL: true,
  ENTRA_AGENT_IDENTITIES: true,
  ENTRA_AGENT_BLUEPRINTS: true,
  DELEGATED_CLIENT_APPS: true,
  DELEGATED_SCOPE: true,
  CAPABILITY_AUTHORITY: true,
});

/** The host keys agent onboarding reads, parsed. */
export type OnboardingConfig = z.infer<typeof OnboardingConfigSchema>;

/** Parse the onboarding keys from the host's environment; refused config-invalid naming every malformed key, never its value. */
export const parseOnboardingConfig = (env: Record<string, string | undefined>): Result<OnboardingConfig, HostError> => {
  const result = OnboardingConfigSchema.safeParse(env);
  return result.success ? ok(result.data) : err({ kind: "config-invalid", message: issuesMessage(result.error) });
};

/**
 * Parse and validate a fugue.yaml file content.
 * Returns Result with validation-failed HostError on failure.
 */
export const parseFugueYaml = (
  data: unknown,
  path: string,
): Result<FugueYaml, HostError> => {
  const result = FugueYamlSchema.safeParse(data);
  if (result.success) {
    return ok(result.data);
  }
  return err({ kind: "validation-failed", path, issues: result.error.issues });
};
