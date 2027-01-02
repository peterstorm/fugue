/**
 * Configuration schemas for the Fugue host: `HostConfigSchema` (environment
 * variables) and `FugueYamlSchema` (per-DAG fugue.yaml).
 *
 * FR-040/FR-041 collide across two specs: the host-TTL spec owns the
 * cache/checkpoint TTL fields; the keycloak-entra-wiring spec owns the
 * agent-client and HITL-approver fields, which cite `FR-040
 * (keycloak-entra-wiring)` / `FR-041 (keycloak-entra-wiring)` explicitly.
 */

import { z } from "zod";
import { match } from "ts-pattern";
import { ok, err, mapErr, fanConcurrencyCap } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { parseApproverGroups } from "./approver-groups.js";
import { approverSourceOf } from "./approver-source.js";
import { TELEGRAM_NEEDS_ONE_TENANT, parseTelegramApprovers, parseTelegramBotToken, parseTelegramChats, telegramSettingsOf } from "./telegram-settings.js";
import type { TelegramBotToken, TelegramSettings } from "./telegram-settings.js";
import {
  CLI_LLM_NEEDS_ONE_TENANT,
  DEFAULT_CLI_LLM_TIMEOUT_MS,
  MAX_CLI_LLM_TIMEOUT_MS,
  MIN_CLI_LLM_TIMEOUT_MS,
  cliLlmIssues,
} from "./cli-llm-config.js";
import {
  CLI_LLM_BACKENDS,
  parseCliLlmFallbackList,
  type CliLlmBackend,
  type CliLlmTarget,
} from "./cli-llm-target.js";
import type { ApproverSource } from "./approver-source.js";
import { botCredentialOf } from "./bot-credential.js";
import type { HostError } from "./host-error.js";
import type { TenantId } from "./tenant.js";
import { DEFAULT_DRAIN_TIMEOUT_MS, MAX_DRAIN_TIMEOUT_MS, MIN_DRAIN_TIMEOUT_MS } from "./drain-budget.js";
import { LlmBudgetDeclarationSchema } from "./llm-budget.js";
import { FOUNDRY_AUTH_MODES, TRACE_CONTENT_MODES, observabilityPlanOf, type ObservabilityPlan } from "./observability-plan.js";
import { parseEntraClientId, parseEntraTenantId } from "./entra-guid.js";
import { parseCapabilityName, type AssignedScopes, type AuthorityOverridesSource, type CapabilityName } from "./capability-catalog.js";
import { parseCustodyKeyring } from "./custody-keyring.js";
import { parseTokenStoreKeyring, TOKEN_STORE_KEYRING_SCOPES, type TokenStoreKeyring } from "./token-store-keyring.js";
import { UNKEYED_POSTURE, type TokenDigestPosture } from "./token-digest.js";
import {
  parseCustodyMaxSeconds,
  parseRecordTtlSeconds,
  type CustodyMaxSeconds,
  type RecordTtlSeconds,
} from "./delegated-custody.js";
import { canonicalTeam, parseAgentClientId, type AgentClientId } from "./auth.js";
import { parseDelegatedScope } from "./delegated-scope.js";
import { parseDynamicsOrgHost, type DynamicsOrgHost } from "./dynamics-org-host.js";
import { parsePostgresUrl, type PostgresUrl } from "./postgres-url.js";
import type { DelegatedScope, EntraClientId, EntraTenantId } from "./run-authority-contract.js";
import type { NonEmptyArray } from "./primitives.js";

// ---------------------------------------------------------------------------
// Sensitive config sub-shapes
// ---------------------------------------------------------------------------

/**
 * One entry of the `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` map. Sensitive:
 * `clientSecret` must never be logged (NFR-014).
 */
export interface KeycloakClientCredentialConfig {
  readonly clientId: string;
  readonly clientSecret: string;
}

type CredentialEndpointIssue = "not-https" | "embedded-credentials" | null;

const credentialEndpointIssue = (raw: string): CredentialEndpointIssue => {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return "not-https";
    if (url.username.length > 0 || url.password.length > 0) return "embedded-credentials";
    return null;
  } catch { // unread-failure: the field schema reports a malformed URL
    // `z.string().url()` owns malformed-URL diagnostics for these fields.
    return null;
  }
};

const readJson = (raw: string): { readonly kind: "json"; readonly value: unknown } | { readonly kind: "invalid" } => {
  try {
    const value: unknown = JSON.parse(raw);
    return { kind: "json", value };
  } catch { // unread-failure: the caller words what must be JSON
    return { kind: "invalid" };
  }
};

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

const valueOrIssue = <T>(parsed: Result<T, string>, ctx: z.RefinementCtx): T => {
  if (parsed.ok) return parsed.value;
  ctx.addIssue({ code: "custom", message: parsed.error });
  return z.NEVER;
};

/** An optional JSON-object env value; unset or blank is `{}`. */
const jsonObjectEnv = <T>(
  schema: z.ZodType<T>,
  invalidJsonMessage: string,
  invalidShapeMessage: string,
) => z.string().optional().transform((raw, ctx): T => {
  const json = raw === undefined || raw.trim() === "" ? { kind: "json" as const, value: {} } : readJson(raw);
  return valueOrIssue(jsonOfShape(json, schema, invalidJsonMessage, invalidShapeMessage), ctx);
});

/**
 * An optional JSON env value whose presence matters: unset stays `undefined`; a
 * set value, blank included, must be JSON of `schema`'s shape and pass `refine`.
 * No diagnostic echoes the value: these keys carry key material.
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

const optionalEntraId = <B>(
  parse: (raw: unknown) => Result<B, string>,
) => z.string().optional().transform((raw, ctx): B | undefined => {
  if (raw === undefined) return undefined;
  return valueOrIssue(mapErr(parse(raw), () => "must be an Entra GUID (8-4-4-4-12 hex)"), ctx);
});

/** FUGUE_TOKEN_STORE_KEYS as written: the keyring grammar before its keys are decoded. */
const TokenStoreKeysShapeSchema = z
  .object({ active: z.string().min(1), scope: z.enum(TOKEN_STORE_KEYRING_SCOPES).optional(), keys: z.record(z.string(), z.string()) })
  .strict();
const TOKEN_STORE_KEYS_NOT_JSON = "FUGUE_TOKEN_STORE_KEYS must be valid JSON";
const TOKEN_STORE_KEYS_NOT_SHAPE = "FUGUE_TOKEN_STORE_KEYS must be a JSON object { active, scope?, keys: { kid: base64 key } }";

/**
 * A FUGUE_TOKEN_STORE_KEYS value, parsed as the config parses it: for the
 * supervisor, which derives each worker's keyring from its own (#229). No
 * diagnostic echoes a key.
 */
export const parseTokenStoreKeysEnv = (raw: string): Result<TokenStoreKeyring, string> => {
  const shape = jsonOfShape(readJson(raw), TokenStoreKeysShapeSchema, TOKEN_STORE_KEYS_NOT_JSON, TOKEN_STORE_KEYS_NOT_SHAPE);
  return shape.ok ? parseTokenStoreKeyring(shape.value) : shape;
};

// ---------------------------------------------------------------------------
// Identity topology keys (AD-3, D4)
// ---------------------------------------------------------------------------

type AgentClientKeyedField = "AGENT_CLIENT_SCOPES" | EntraIdMapField;

type EntraIdMapField = "ENTRA_AGENT_IDENTITIES" | "ENTRA_AGENT_BLUEPRINTS";

/** Every refused key and every refused value, in entry order; at least one is non-empty. */
type AgentClientKeyedRefusal<E> = Readonly<{
  keys: readonly string[];
  values: readonly (readonly [key: string, error: E])[];
}>;

/**
 * Parse an agent-client-keyed map: keys through `parseAgentClientId`, values
 * through `parseValue`. All entries, or every refusal, so no refused key is dropped.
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
    if (!agent.ok) keys.push(key); // unread-failure: the refusal names the key instead
    if (!value.ok) values.push([key, value.error]);
    if (agent.ok && value.ok) parsed.push([agent.value, value.value]);
  }
  return keys.length === 0 && values.length === 0 ? ok(parsed) : err({ keys, values });
};

const refusedAgentClientKeys = (field: AgentClientKeyedField, keys: readonly string[]): readonly string[] =>
  keys.length === 0 ? [] : [`${field} must key each entry by an agent client id (not: ${keys.map((key) => JSON.stringify(key)).join(", ")})`];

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

const agentEntraIdsEnv = (field: EntraIdMapField, meaning: string) =>
  presentJsonEnv(
    z.record(z.string(), z.string()),
    `${field} must be valid JSON`,
    `${field} must be a JSON object of agentClientId → ${meaning}`,
    parseAgentEntraIds(field),
  );

/** Distinct scope names in first-listed order, or every malformed one as given. */
const parseAssignedNames = (scopes: readonly string[]): Result<readonly CapabilityName[], NonEmptyArray<string>> => {
  const names = scopes.map(parseCapabilityName);
  const [first, ...rest] = names.flatMap((name) => (name.ok ? [] : [name.error.raw]));
  return first === undefined ? ok([...new Set(names.flatMap((name) => (name.ok ? [name.value] : [])))]) : err([first, ...rest]);
};

/**
 * DELEGATED_CLIENT_APPS: comma-separated Entra GUIDs, at least one, no empty
 * entry. Duplicates (in any letter case) collapse, so onboarding never
 * pre-authorizes a client twice.
 */
const delegatedClientApps = () =>
  z.string().optional().transform((raw, ctx): NonEmptyArray<EntraClientId> | undefined => {
    if (raw === undefined) return undefined;
    const entries = raw.split(",").map((entry) => parseEntraClientId(entry.trim()));
    const parsed = entries.flatMap((entry) => (entry.ok ? [entry.value] : [])); // unread-failure: a shorter list raises the issue below
    const [first, ...rest] = [...new Set(parsed)];
    if (first !== undefined && parsed.length === entries.length) return [first, ...rest];
    ctx.addIssue({ code: "custom", message: "must be comma-separated Entra GUIDs (at least one, no empty entry)" });
    return z.NEVER;
  });

/** DELEGATED_SCOPE: no default (D4). */
const delegatedScope = () =>
  z.string().optional().transform((raw, ctx): DelegatedScope | undefined => {
    if (raw === undefined) return undefined;
    return valueOrIssue(mapErr(parseDelegatedScope(raw), () => "must be one OAuth scope token (no whitespace)"), ctx);
  });

// ---------------------------------------------------------------------------
// Host Config — parsed from environment variables
// ---------------------------------------------------------------------------

/** A fixed set of spellings, so a typo fails the parse instead of silently reading `false`. */
const booleanEnvFlag = (whenUnset = false) =>
  z
    .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
    .transform((v) => v === true || v === "true" || v === "1")
    .default(whenUnset);

const HostConfigFieldsSchema = z.object({
  /** Git URL of the DAGs repository; required unless `DAGS_LOCAL_PATH` serves the DAGs from disk. */
  DAGS_REPO_URL: z.string().optional(),
  DAGS_REPO_BRANCH: z.string().default("main"),
  DAGS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Drives degraded/recovered transitions. */
  REDIS_PROBE_INTERVAL_MS: z.coerce.number().int().min(1000).default(10_000),
  /** Skips git clone (dev). */
  DAGS_LOCAL_PATH: z.string().optional(),
  /** Required (FR-006). */
  REDIS_URL: z.string(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** The one address the HTTP port is opened on. Unset: every interface. A worker listens on a socket and ignores it. */
  BIND_ADDRESS: z
    .union([z.ipv4(), z.ipv6()], { error: "Must be an IP address of this machine, such as 127.0.0.1" })
    .optional(),
  /** Concurrent DAG runs host-wide — a run-level limit (FR-035), not fan parallelism. */
  MAX_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).default(50),
  /** Concurrent runs of one DAG, overridable by fugue.yaml `maxConcurrent` (FR-035). */
  DEFAULT_DAG_CONCURRENCY: z.coerce.number().int().min(1).default(10),
  /**
   * Host-wide ceiling on concurrently running children within one map fan
   * (FR-030, AD-8); a fan's effective concurrency is its `childConcurrency`
   * capped by this. One value for the whole host, no per-run override (FR-034);
   * `1` makes every fan sequential (FR-031). Default 8 (AS-025).
   *
   * Accepted iff `Number()` of the env string is a positive safe integer, so
   * `0x8`/`1e1` coerce, while NaN spellings, fractions and values beyond 2^53−1
   * fail boot naming this setting (FR-032, AS-030). The parse mints the
   * framework's `FanConcurrencyCap` brand; `fanConcurrencyCap`'s throw is
   * unreachable after `.int().min(1)`. The framework's own fallback default is
   * spec-locked to the same 8 (pinned by `config.test.ts`).
   */
  FAN_CHILD_CONCURRENCY_MAX: z.coerce.number().int().min(1).default(8).transform(fanConcurrencyCap),
  DEFAULT_DAG_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
  MAX_DAG_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  DRAIN_TIMEOUT_MS: z.coerce.number().int().min(MIN_DRAIN_TIMEOUT_MS).max(MAX_DRAIN_TIMEOUT_MS).default(DEFAULT_DRAIN_TIMEOUT_MS),
  /** `none`: no LLM is configured; `stub`: a deterministic, offline stand-in that synthesizes schema-valid answers; `cli`: local CLI subprocess provider (single-tenant only). */
  LLM_PROVIDER: z.enum(["anthropic", "openai", "azure", "cli", "none", "stub"]).default("anthropic"),
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  AZURE_OPENAI_ENDPOINT: z.string().optional(),
  AZURE_OPENAI_API_KEY: z.string().optional(),
  /** Used only for provider routing. */
  AZURE_OPENAI_DEPLOYMENT: z.string().optional(),
  /** The underlying model SKU, used for pricing and request authority. */
  AZURE_OPENAI_MODEL: z.string().optional(),
  AZURE_OPENAI_API_VERSION: z.string().default("2025-03-01-preview"),
  /** Required when `LLM_PROVIDER=cli`: default CLI backend for unprefixed node model strings. */
  CLI_LLM_DEFAULT_BACKEND: z.enum(CLI_LLM_BACKENDS).optional(),
  /** Comma-separated explicit fallback CLI targets (e.g. `agy:gemini-2.5-pro,pi:openai/gpt-4o`). */
  CLI_LLM_FALLBACK: z
    .string()
    .optional()
    .transform((raw, ctx): readonly CliLlmTarget[] =>
      valueOrIssue(parseCliLlmFallbackList(raw), ctx),
    ),
  /** Per-attempt subprocess timeout for `LLM_PROVIDER=cli` (ms). */
  CLI_LLM_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(MIN_CLI_LLM_TIMEOUT_MS)
    .max(MAX_CLI_LLM_TIMEOUT_MS)
    .default(DEFAULT_CLI_LLM_TIMEOUT_MS),
  /** Required on every host but a worker (`adminTokenIssues`): the supervisor gives a worker none (#229). */
  ADMIN_TOKEN: z.string().min(16).optional(),
  /**
   * Issuer of the realm whose OIDC JWTs the host accepts (FR-306). Set, it enables
   * the user JWT path and makes the host brokered (per-node capabilities minted
   * via `authority-legs.ts`). Unset, a JWT-shaped token 401s and runs use the
   * static capability set (fail closed).
   */
  // `.url()`: the issuer derives the JWKS and Keycloak token URLs, so a malformed
  // value fails at boot. The https gate is `realmIssuerIssues`.
  REALM_JWT_ISSUER: z.string().url().optional(),
  /** Non-empty: an empty expectation would neuter the audience check. */
  REALM_JWT_AUDIENCE: z.string().min(1).default("fugue-host"),
  /**
   * Overrides where the realm JWKS is fetched, decoupling key fetch from the `iss`
   * identity (split-horizon: verify a public-`iss` token with keys fetched in
   * cluster). Unset → `<REALM_JWT_ISSUER>/protocol/openid-connect/certs`.
   */
  REALM_JWKS_URL: z.string().url().optional(),
  /**
   * Keycloak realm policy: JSON `agentClientId → ["<provider>:<operation>", …]`,
   * the fail-closed gate the capability authority consults before any Entra call
   * (FR-303). A client with no entry has no scopes; unset is an empty policy.
   * Keys are real Keycloak client ids (FR-040 (keycloak-entra-wiring)), not DAG
   * ids. Malformed keys and names refuse the boot; repeated names collapse.
   */
  AGENT_CLIENT_SCOPES: jsonObjectEnv(
    z.record(z.string(), z.array(z.string())),
    "AGENT_CLIENT_SCOPES must be valid JSON",
    "AGENT_CLIENT_SCOPES must be a JSON object of agent client id → string[]",
  ).transform((scopesByClient, ctx): AssignedScopes => {
    // Config owns each name's shape only; whether it is defined is the boot
    // catalog's answer (`uncataloguedAssignmentsOf` warns).
    const parsed = parseAgentClientKeyed(scopesByClient, parseAssignedNames);
    // Frozen: the policy that gates minting cannot change after boot.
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
   * DAG id → real Keycloak agent client id (FR-040 (keycloak-entra-wiring),
   * ADR-0056), e.g. `{ "lead-desk": "fugue-agent-mail" }`. An unmapped DAG fails
   * closed; unset → `{}`.
   */
  AGENT_CLIENT_MAP: jsonObjectEnv(
    z.record(z.string(), z.string().min(1)),
    "AGENT_CLIENT_MAP must be valid JSON",
    "AGENT_CLIENT_MAP must be a JSON object of dagId → non-empty Keycloak client id",
  ),
  // ── Identity topology (AD-3, D4) ──
  // No defaults. A malformed value fails loadConfig naming its key; whether a leg
  // is wired, dark or refused is `planAuthorityLegs`'s decision: the Entra leg is
  // configured iff ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES are set (NFR-020),
  // the delegation leg iff the three DELEGATED_* presence keys are.
  ENTRA_TENANT_ID: optionalEntraId<EntraTenantId>(parseEntraTenantId),
  /**
   * `agent-id` (Entra Agent ID) or `app-registration`. Kept raw: unset or unknown
   * on a configured leg is the leg plan's refusal (AS-033).
   */
  ENTRA_IDENTITY_MODEL: z.string().optional(),
  /** Agent client id → its Entra application id (GUID); an Entra leg presence key. */
  ENTRA_AGENT_IDENTITIES: agentEntraIdsEnv("ENTRA_AGENT_IDENTITIES", "Entra application id"),
  /**
   * Agent ID only: agent client id → its own blueprint's client id. Required and
   * distinct under agent-id (a blueprint issues T1 for any agent identity under
   * it, so a shared one would let one agent reach another's identity), forbidden
   * under app-registration.
   */
  ENTRA_AGENT_BLUEPRINTS: agentEntraIdsEnv("ENTRA_AGENT_BLUEPRINTS", "the client id of that agent's blueprint"),
  /** Removed (ADR-0055). Parsed only so `planAuthorityLegs` refuses it by name with a migration hint. */
  ENTRA_CLIENT_ID: z.string().optional(),
  /**
   * `{ "active": "<kid>", "keys": { "<kid>": "<base64 32 bytes>" } }`; a delegation
   * leg presence key. Sensitive: never logged or echoed. Rotation adds a kid and
   * switches `active`.
   */
  DELEGATED_CUSTODY_KEYS: presentJsonEnv(
    z.object({ active: z.string().min(1), keys: z.record(z.string().min(1), z.string()) }).strict(),
    "DELEGATED_CUSTODY_KEYS must be valid JSON",
    "DELEGATED_CUSTODY_KEYS must be a JSON object { active, keys: { kid: base64 key } }",
    parseCustodyKeyring,
  ),
  /** Client apps whose delegated user tokens are accepted (`azp`, D4); a delegation leg presence key. */
  DELEGATED_CLIENT_APPS: delegatedClientApps(),
  /** The one scope a delegated user token must carry (`scp`, D4); a delegation leg presence key. */
  DELEGATED_SCOPE: delegatedScope(),
  /**
   * Per-capability authority overrides (ADR-0108): capability name →
   * `{ "authority": "app" }` or `{ "authority": "delegated", "permissions": [...] }`.
   * Unset, the catalog's modes stand (FR-005). Config reads the JSON object only;
   * the catalog parses the entries at boot (capability-catalog-invalid). No
   * diagnostic echoes the value.
   */
  CAPABILITY_AUTHORITY: presentJsonEnv(
    z.record(z.string(), z.unknown()),
    "CAPABILITY_AUTHORITY must be valid JSON",
    "CAPABILITY_AUTHORITY must be a JSON object of capability name → { authority, permissions? }",
    (shape): Result<AuthorityOverridesSource, string> => ok(Object.freeze({ ...shape })),
  ),
  /**
   * Max lifetime of one delegated custody, whole seconds (FR-017). Unset → the leg
   * plan's min(604800, HITL_RUN_TTL_SEC); above HITL_RUN_TTL_SEC → its refusal.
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
   * Overrides the Keycloak token endpoint (realm assertion mint). Unset → derived
   * from the realm issuer. Must be https: the agent client secret is sent here.
   */
  KEYCLOAK_TOKEN_URL: z.string().url().optional(),
  /**
   * `agentClientId → { clientId, clientSecret }`, keyed by real Keycloak client ids
   * (FR-040 (keycloak-entra-wiring)). A non-empty map wires the live Keycloak token
   * endpoint (AD-3); empty keeps it fail-closed (SC-001, FR-004). Sensitive
   * (NFR-014): never logged.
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
   * The Dynamics 365 org host `dynamics:*` capabilities use (FR-042). Unset → DAGs
   * requiring `dynamics` fail the boot capability check (SC-001).
   */
  DYNAMICS_ORG_HOST: z
    .string()
    .optional()
    .transform((raw, ctx): DynamicsOrgHost | undefined =>
      raw === undefined
        ? undefined
        : valueOrIssue(mapErr(parseDynamicsOrgHost(raw), () => "must be the bare Dynamics org host name (e.g. org.crm4.dynamics.com)"), ctx),
    ),
  // ── Human-in-the-loop (ADR-0060) ──
  /**
   * Teams Incoming Webhook URL; one of two HITL notifier transports (the other is
   * BOT_APP_ID with its credential). HITL also needs a wired queue backend
   * (`wireHitlRunEngine`); without both, a `humanReview` DAG is refused with 501.
   */
  TEAMS_WEBHOOK_URL: z.string().url().optional(),
  /**
   * The one owning team `TEAMS_WEBHOOK_URL` posts for (#232). Required with the
   * URL: an Incoming Webhook reaches one channel, so another team's cards are
   * refused rather than leaked into it. Canonicalized.
   */
  TEAMS_WEBHOOK_TEAM: z.string().min(1).transform(canonicalTeam).optional(),
  /** Base of the card's link (a review's is `<base>/review?run=<runId>` with the review page, else `<base>/runs/<runId>/review`); falls back to `http://localhost:<PORT>`, or to BIND_ADDRESS when that is one address. */
  HITL_APPROVAL_BASE_URL: z.string().url().optional(),
  /**
   * The realm's public client for the review page (ADR-0124). Set, the host serves
   * `GET /review`, where a reviewer signs in, reads the whole output and decides,
   * and cards link to it. Needs REALM_JWT_ISSUER and HITL_APPROVAL_BASE_URL. On a
   * multi-tenant supervisor it is one static page for every tenant, served before
   * authentication.
   */
  REVIEW_PAGE_CLIENT_ID: z.string().min(1).optional(),
  /** How long a review stays open; its run is kept one day more (ADR-0137). Also bounds the custody max. Default 7 days. */
  HITL_RUN_TTL_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .default(604_800)
    .transform((ttlSec, ctx): RecordTtlSeconds =>
      valueOrIssue(mapErr(parseRecordTtlSeconds(ttlSec), () => "must be a whole number of seconds > 0"), ctx),
    ),
  HITL_LOCK_TTL_SEC: z.coerce.number().int().min(1).default(300),
  HITL_WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(4),
  /**
   * Active-run wakeup reconciliation cadence; runs once at worker start, then on
   * this interval. The supervisor looks for tenants that need a worker as often.
   */
  HITL_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  /**
   * Bot Framework app id. With BOT_APP_CERTIFICATE_PATH or BOT_APP_PASSWORD, selects
   * the in-Teams transport (interactive cards, `POST /teams/messages`); wins over
   * TEAMS_WEBHOOK_URL. See ../../../../docs/runbooks/azure-bot-hitl-provisioning.md.
   */
  BOT_APP_ID: optionalEntraId<EntraClientId>(parseEntraClientId),
  /**
   * A PEM file with the bot's certificate and private key, in place of
   * BOT_APP_PASSWORD (ADR-0127). Read again at every sign-in.
   */
  BOT_APP_CERTIFICATE_PATH: z.string().optional(),
  /** Sensitive: never logged. */
  BOT_APP_PASSWORD: z.string().optional(),
  /** Bot Framework token endpoint override (single-tenant bots). Must be https. */
  BOT_TOKEN_URL: z.string().url().optional(),
  /**
   * `aadObjectId → ["<team>", …]` for the Bot Framework button path (FR-041
   * (keycloak-entra-wiring), US5, SC-006): a card click carries only the clicker's
   * `aadObjectId`. The hand-kept alternative to HITL_APPROVER_GROUPS: an unmapped
   * approver authorizes nothing, and with neither set every click is refused.
   */
  HITL_APPROVER_TEAMS: jsonObjectEnv(
    z.record(z.string(), z.array(z.string())),
    "HITL_APPROVER_TEAMS must be valid JSON",
    "HITL_APPROVER_TEAMS must be a JSON object of aadObjectId → string[] (team ids)",
  ),
  /**
   * `<Entra group id> → ["<team>", …]`, in place of HITL_APPROVER_TEAMS (ADR-0128):
   * a group's members approve for its teams, asked of Microsoft Graph at each
   * click. Needs the bot's tenant token endpoint (`approverSourceOf`).
   */
  HITL_APPROVER_GROUPS: presentJsonEnv(
    z.record(z.string(), z.array(z.string())),
    "HITL_APPROVER_GROUPS must be valid JSON",
    "HITL_APPROVER_GROUPS must be a JSON object of Entra group id → string[] (team ids)",
    parseApproverGroups,
  ),
  /**
   * `aadGroupId → "<fugue-team>"` channel routing for the Bot Framework transport
   * (FR-041 (keycloak-entra-wiring), US5). A confidentiality measure, not the
   * security control: who may approve is gated by `canAccessDag`. Unmapped teams
   * fall back to the default channel.
   */
  HITL_TEAM_CHANNELS: jsonObjectEnv(
    z.record(z.string(), z.string().min(1)),
    "HITL_TEAM_CHANNELS must be valid JSON",
    "HITL_TEAM_CHANNELS must be a JSON object of aadGroupId → non-empty fugue team id",
  ),
  /**
   * Another app shows the reviews (ADR-0142): the host sends none, and answers the
   * open ones at `GET /reviews`. In place of the Teams and Telegram transports.
   */
  HITL_REVIEWS_VIA_API: booleanEnvFlag(),
  /**
   * The bot that asks for reviews in Telegram and takes Approve and Reject there
   * (ADR-0138), in place of the Teams transports. Set together with the two maps
   * below; a multi-tenant host refuses it. Sensitive: never logged. See ../../docs/hitl-telegram.md.
   */
  HITL_TELEGRAM_BOT_TOKEN: z
    .string()
    .optional()
    .transform((raw, ctx): TelegramBotToken | undefined => (raw === undefined ? undefined : valueOrIssue(parseTelegramBotToken(raw), ctx))),
  /** `{ "<team>": <chat id> }`: where each team's reviews go. A team without one gets none, never another team's chat. */
  HITL_TELEGRAM_CHATS: presentJsonEnv(
    z.record(z.string(), z.number()),
    "HITL_TELEGRAM_CHATS must be valid JSON",
    "HITL_TELEGRAM_CHATS must be a JSON object of team id → numeric chat id",
    parseTelegramChats,
  ),
  /** `{ "<Telegram user id>": ["<team>", …] }`: who may decide which teams' reviews, whatever chat they press in. */
  HITL_TELEGRAM_APPROVERS: presentJsonEnv(
    z.record(z.string(), z.array(z.string())),
    "HITL_TELEGRAM_APPROVERS must be valid JSON",
    "HITL_TELEGRAM_APPROVERS must be a JSON object of Telegram user id → string[] (team ids)",
    parseTelegramApprovers,
  ),
  /**
   * Comma-separated `mlflow` and/or `foundry`; unset → tracing off. Decided with
   * the settings below by `observabilityPlanOf`.
   */
  OBSERVABILITY_TRACE_BACKENDS: z.string().optional(),
  /** Required when `mlflow` is selected. */
  MLFLOW_TRACKING_URI: z.string().optional(),
  /** Defaults to `0`, MLflow's default experiment. */
  MLFLOW_EXPERIMENT_ID: z.string().optional(),
  /** The Application Insights resource Foundry's Tracing tab reads; required for `foundry`. Secret. */
  APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),
  /** `entra-id` uses DefaultAzureCredential (needs Monitoring Metrics Publisher on the resource). */
  AZURE_AUTH_MODE: z.enum(FOUNDRY_AUTH_MODES).default("connection-string"),
  /**
   * Share of successful, retry-free traces kept (0–1, default 1); errored and
   * retried traces are always kept. Blank is unset, not 0, which would silently
   * drop every successful trace.
   */
  TRACE_SAMPLE_RATIO: z.preprocess(
    (raw) => (typeof raw === "string" && raw.trim() === "" ? undefined : raw),
    z.coerce.number().min(0).max(1).default(1),
  ),
  /** Not a host setting (ADR-0115). Read only so a leftover value is reported as ignored. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  /** What spans may carry of prompts, outputs and node data. */
  TRACE_CONTENT: z.enum(TRACE_CONTENT_MODES).default("redacted"),
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().min(1).default(5),
  CIRCUIT_BREAKER_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  CIRCUIT_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
  /** FR-040 (host-TTL). */
  DEFAULT_CACHE_TTL_MS: z.coerce.number().int().min(1000).default(300_000),
  /** FR-040 (host-TTL). */
  DEFAULT_CHECKPOINT_TTL_MS: z.coerce.number().int().min(1000).default(86_400_000),
  /**
   * Optional `documents` capability adapter (ADR-0052); unset → DAGs requiring
   * `documents` fail the boot capability check. Wiring: adapters/documents-capability.ts.
   */
  DOCUMENTS_ADAPTER: z.enum(["fs", "ms-graph"]).optional(),
  DOCUMENTS_FS_ROOT: z.string().optional(),
  // ── ms-graph documents adapter (DOCUMENTS_ADAPTER=ms-graph) ──
  MSGRAPH_TENANT_ID: z.string().min(1).optional(),
  MSGRAPH_CLIENT_ID: z.string().min(1).optional(),
  /** Sensitive: never logged (NFR-014). */
  MSGRAPH_CLIENT_SECRET: z.string().min(1).optional(),
  /** Including `/v1.0`; override for sovereign clouds. The token scope derives from its origin when MSGRAPH_SCOPE is unset. */
  MSGRAPH_BASE_URL: z.string().url().optional(),
  /** Default `https://login.microsoftonline.com/{MSGRAPH_TENANT_ID}/oauth2/v2.0/token`. */
  MSGRAPH_TOKEN_URL: z.string().url().optional(),
  MSGRAPH_SCOPE: z.string().min(1).optional(),
  /** Defaults: adapter 30 s, token 15 s. */
  MSGRAPH_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  /**
   * Resolve `sharePointPath` refs by id-based folder-walk (peterstorm/fugue#36),
   * for tenants whose Graph backend rejects the item-path URL forms.
   */
  MSGRAPH_RESOLVE_PATHS: booleanEnvFlag(),
  // ── CDRator authenticated-REST capability (`authedHttp`, FR-060/NFR-010) ──
  /**
   * Base URL of the CDRator core REST API. Set (with the other required CDRATOR_*
   * fields), it wires `@fuguejs/http-auth` as `authedHttp`; unset, DAGs requiring
   * it fail the boot capability check. Credentials come only from env and are
   * never logged.
   */
  CDRATOR_URL: z.string().url().optional(),
  /** The token endpoint. Must be https: the operator password and Basic client header are POSTed here. */
  CDRATOR_AUTH_URL: z.string().url().optional(),
  /** Sent as the `X-RATOR-brand-key` header and the `brand_key` token-grant field. */
  CDRATOR_BRAND_KEY: z.string().min(1).optional(),
  CDRATOR_USERNAME: z.string().min(1).optional(),
  /** Sensitive (NFR-010): never logged. */
  CDRATOR_PASSWORD: z.string().min(1).optional(),
  /** HTTP Basic username on the token request; set together with CDRATOR_CLIENT_SECRET. */
  CDRATOR_CLIENT_ID: z.string().min(1).optional(),
  /** Sensitive (NFR-010): never logged. */
  CDRATOR_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * - `operator_password` (default): resource-owner grant with
   *   CDRATOR_USERNAME/PASSWORD, optionally under a Basic client header.
   * - `client_credentials`: Basic `client_id:client_secret`, no username/password;
   *   how the real Rator endpoint authenticates. The operator rides in CDRATOR_OPERATOR.
   */
  CDRATOR_GRANT_TYPE: z.enum(["operator_password", "client_credentials"]).default("operator_password"),
  /** The `operator` token-grant field scoping a `client_credentials` token; ignored by `operator_password`. */
  CDRATOR_OPERATOR: z.string().min(1).optional(),
  // ── Oracle discount-pricing capability (`oracle`, FR-033/FR-040/FR-041) ──
  /**
   * Easy Connect / TNS string. Set (with ORACLE_USER and ORACLE_PASSWORD), it
   * wires `@fuguejs/oracle` as `oracle`; unset, DAGs requiring it fail the boot
   * capability check. Credentials come only from env and are never logged.
   */
  ORACLE_CONNECT_STRING: z.string().min(1).optional(),
  ORACLE_USER: z.string().min(1).optional(),
  /** Sensitive (FR-041): never logged nor in any error/telemetry. */
  ORACLE_PASSWORD: z.string().min(1).optional(),
  /** Adapter default 0. */
  ORACLE_POOL_MIN: z.coerce.number().int().min(0).optional(),
  /** Adapter default 4. */
  ORACLE_POOL_MAX: z.coerce.number().int().min(1).optional(),
  // ── Postgres capability (`db`, ADR-0122) ──
  /**
   * Wires `@fuguejs/pg` as `db`; unset, DAGs requiring it fail the boot
   * capability check. Sensitive: only its `target` may be logged.
   */
  POSTGRES_URL: z
    .string()
    .optional()
    .transform((raw, ctx): PostgresUrl | undefined =>
      raw === undefined
        ? undefined
        : valueOrIssue(
            mapErr(parsePostgresUrl(raw), () => "must be postgres://user:password@host[:port]/database, with special characters in the password percent-encoded and no host, port, user or password parameter"),
            ctx,
          ),
    ),
  /** Adapter default 10. */
  POSTGRES_POOL_MAX: z.coerce.number().int().min(1).optional(),
  // ── Multi-tenant single-host: worker + supervisor wiring (AD-1, AD-3) ──
  /**
   * Worker mode (FR-007): the one tenant this worker is bound to; set with
   * FUGUE_SECRETS_REF. Unset = the single-tenant / supervisor process. Re-parsed
   * through `tenantId` in `worker-main.ts`.
   */
  TENANT_ID: z.string().optional(),
  /**
   * Worker mode (FR-031): the opaque secrets reference, dereferenced only inside
   * the worker (FR-005/FR-006, SC-002); branded in `worker-main.ts`.
   */
  FUGUE_SECRETS_REF: z.string().optional(),
  /**
   * Worker mode (ADR-0067): the per-tenant Redis ACL user the supervisor injects
   * into the spawn env. Absent → the `REDIS_URL` credential. Never logged.
   */
  FUGUE_REDIS_ACL_USERNAME: z.string().optional(),
  FUGUE_REDIS_ACL_PASSWORD: z.string().optional(),
  /**
   * Worker mode (ADR-0074): ceiling on outstanding HITL runs, injected from the
   * tenant's `admission.maxQueuedRuns`; over it `startRun` is refused with
   * `tenant-over-quota` (429). Absent → unlimited.
   */
  FUGUE_MAX_QUEUED_RUNS: z.coerce.number().int().min(0).optional(),
  /** Worker mode (ADR-0132): the tenant's `teamsBotAppId`, injected so the worker can tell that its own bot is another. */
  FUGUE_TEAMS_BOT_APP_ID: optionalEntraId<EntraClientId>(parseEntraClientId),
  /** Where per-tenant worker sockets (`<dir>/<tenant>.sock`, 0600) live; internal transport, not a public listener (FR-001). */
  WORKER_UDS_DIR: z.string().default("/run/fugue"),
  /** Per-worker `--max-old-space-size`; bounds one tenant's memory blast radius. */
  WORKER_HEAP_CAP_MB: z.coerce.number().int().min(1).optional(),
  /**
   * The platform-internal key signing the `X-Fugue-Tenant` header
   * (`domain/tenant-header.ts`). Not a tenant secret. Unset → workers rely on
   * socket isolation alone.
   */
  FUGUE_SUPERVISOR_HMAC_KEY: z.string().min(1).optional(),
  /**
   * The team-token store keyring (ADR-0113),
   * `{ "active": "<kid>", "keys": { "<kid>": "<base64 of 32 bytes>" } }`. Sensitive.
   * Set, digests are HMAC-SHA256 under the active kid (derived per tenant) and
   * every kid is read; unset, the store stays unkeyed SHA-256. `"scope": "tenant"`
   * marks keys already derived for one tenant: what the supervisor gives a worker
   * (#229), refused anywhere else.
   */
  FUGUE_TOKEN_STORE_KEYS: presentJsonEnv(
    TokenStoreKeysShapeSchema,
    TOKEN_STORE_KEYS_NOT_JSON,
    TOKEN_STORE_KEYS_NOT_SHAPE,
    parseTokenStoreKeyring,
  ),
  /**
   * Whether a keyed store still reads legacy SHA-256 records, migrating each on
   * next use (ADR-0113). Set false once the boot census reports none left.
   */
  FUGUE_TOKEN_STORE_LEGACY_READ: booleanEnvFlag(true),
  /** At the cap a new tenant's worker is refused `worker-unavailable` (503), never evicted for room. */
  SUPERVISOR_MAX_LIVE_WORKERS: z.coerce.number().int().min(1).optional(),
  /**
   * Per-tenant Redis ACL isolation (ADR-0067): a `~fugue:<tenant>:*` ACL user per
   * worker, so cross-tenant reads get NOPERM. Requires ACL support and admin
   * rights on the supervisor's `REDIS_URL` credential; see
   * docs/migrations/tenant-key-namespacing.md.
   */
  SUPERVISOR_REDIS_ACL_ENABLED: booleanEnvFlag(),
  /** Time without a request before a worker whose tenant has no run with work is drained (ADR-0135). */
  WORKER_IDLE_EVICT_MS: z.coerce.number().int().min(1000).default(900_000),
  /**
   * Liveness poll for re-adopted workers (SC-006): a worker re-adopted across a
   * supervisor restart has no `handle.exited` watcher, so this is its only crash signal.
   */
  WORKER_LIVENESS_SWEEP_MS: z.coerce.number().int().min(1000).default(5_000),
  /** Per-tenant crash-loop budget within SUPERVISOR_WORKER_RESTART_WINDOW_MS, so a crash-looping worker cannot pin a core. */
  SUPERVISOR_MAX_WORKER_RESTARTS: z.coerce.number().int().min(1).default(5),
  SUPERVISOR_WORKER_RESTART_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  /** How long a deregistered tenant's footprint is retained before auto-purge (FR-030); deregister itself revokes immediately (FR-029). */
  SUPERVISOR_GRACE_WINDOW_MS: z.coerce.number().int().min(1000).default(7 * 24 * 60 * 60 * 1000),
  /** Auto-purge sweep cadence (FR-030); the sweep is idempotent. */
  SUPERVISOR_GRACE_PURGE_INTERVAL_MS: z.coerce.number().int().min(1000).default(60 * 60 * 1000),
  /** Approximate MAXLEN cap for the supervisor audit stream (`fugue:supervisor:audit`); bounds attacker or operator growth (#230). */
  SUPERVISOR_AUDIT_STREAM_MAXLEN: z.coerce.number().int().min(1).default(10_000),
  // ── Declarative bootstrap (ADR-0064) ──
  /**
   * A mounted JSON array of tenant configs (each an `/admin/tenants` body plus
   * `id`), registered idempotently at supervisor startup. Non-secret (ConfigMap);
   * secrets stay in each entry's `secretsRef`.
   */
  TENANTS_BOOTSTRAP_PATH: z.string().optional(),
  /** Inline form of TENANTS_BOOTSTRAP_PATH (dev/test); the path wins. */
  TENANTS_BOOTSTRAP: z.string().optional(),
  /**
   * A mounted JSON object `team → pre-provided fug_ token`, each hashed and
   * registered idempotently at startup. Secret (SealedSecret).
   */
  TEAM_TOKENS_BOOTSTRAP_PATH: z.string().optional(),
  /** Inline form of TEAM_TOKENS_BOOTSTRAP_PATH (dev/test); the path wins. Secret. */
  TEAM_TOKENS_BOOTSTRAP: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Cross-field checks — each a pure function of the parsed fields
// ---------------------------------------------------------------------------

type HostConfigFields = z.infer<typeof HostConfigFieldsSchema>;

type ConfigField = keyof HostConfigFields & string;

/** One cross-field finding: the field it is reported at, and why. */
export type ConfigIssue = Readonly<{ field: ConfigField; message: string }>;

const issueWhen = (refused: boolean, field: ConfigField, message: string): readonly ConfigIssue[] =>
  refused ? [{ field, message }] : [];

/** Fields required once some gate is set; a blank value is missing. */
const missingFields = (
  required: readonly (readonly [field: ConfigField, value: unknown, message: string])[],
): readonly ConfigIssue[] => required.flatMap(([field, value, message]) => issueWhen(!value, field, message));

/** Two fields meaningful only together: both set or both unset; the issue names the missing one. */
const unpairedField = (
  [aField, aValue]: readonly [field: ConfigField, value: unknown],
  [bField, bValue]: readonly [field: ConfigField, value: unknown],
  message: string,
): readonly ConfigIssue[] =>
  issueWhen((aValue !== undefined) !== (bValue !== undefined), aValue === undefined ? aField : bField, message);

export const llmProviderIssues = (
  c: Pick<
    HostConfigFields,
    | "LLM_PROVIDER" | "ANTHROPIC_API_KEY" | "OPENAI_API_KEY"
    | "AZURE_OPENAI_ENDPOINT" | "AZURE_OPENAI_API_KEY" | "AZURE_OPENAI_DEPLOYMENT" | "AZURE_OPENAI_MODEL"
  > & Partial<Pick<HostConfigFields, "CLI_LLM_DEFAULT_BACKEND" | "TENANT_ID">>,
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
    .with("cli", () => cliLlmIssues(c))
    .with("none", "stub", () => [])
    .exhaustive();

/** A local DAG directory needs no clone; without one, the repository URL is required. */
export const dagsRepoIssues = (c: Pick<HostConfigFields, "DAGS_REPO_URL" | "DAGS_LOCAL_PATH">): readonly ConfigIssue[] =>
  issueWhen(
    (c.DAGS_LOCAL_PATH === undefined || c.DAGS_LOCAL_PATH.trim() === "") &&
      (c.DAGS_REPO_URL === undefined || c.DAGS_REPO_URL.trim() === ""),
    "DAGS_REPO_URL",
    "Required unless DAGS_LOCAL_PATH is set",
  );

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
 * Every secret-bearing endpoint, each with its own not-https diagnostic,
 * classified by the one `credentialEndpointIssue` so the https and
 * embedded-credentials checks cannot drift per field (`z.string().url()`
 * accepts `https://user:secret@host`).
 */
const SECRET_BEARING_ENDPOINTS = [
  ["MSGRAPH_BASE_URL", "must be an https:// URL (the bearer access token is sent to this endpoint)"],
  ["MSGRAPH_TOKEN_URL", "must be an https:// URL (the MS Graph client secret is sent to this endpoint)"],
  ["CDRATOR_AUTH_URL", "must be an https:// URL (the operator password is POSTed to this endpoint)"],
  ["CDRATOR_URL", "must be an https:// URL (the minted bearer token is sent here on every request)"],
  ["TEAMS_WEBHOOK_URL", "must be an https:// URL (HITL review content must not be sent over cleartext http)"],
  ["BOT_TOKEN_URL", "must be an https:// URL (the bot's credential is sent to this endpoint)"],
  ["KEYCLOAK_TOKEN_URL", "must be an https:// URL (the agent client secret is sent to this endpoint)"],
] as const satisfies readonly (readonly [ConfigField, string])[];

type SecretBearingEndpoint = (typeof SECRET_BEARING_ENDPOINTS)[number][0];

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
 * CDRator (FR-060/NFR-010), gated on CDRATOR_URL: a half-wired capability would
 * fail every request or mint with missing fields. `operator_password` needs
 * username/password; `client_credentials` needs the client id/secret.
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
 * Oracle (FR-033/FR-040/FR-041), gated on ORACLE_CONNECT_STRING. Nothing else
 * rejects pool min > max, which would otherwise fail at pool-open, not boot.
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

export const cdratorBasicClientIssues = (
  c: Pick<HostConfigFields, "CDRATOR_CLIENT_ID" | "CDRATOR_CLIENT_SECRET">,
): readonly ConfigIssue[] =>
  unpairedField(
    ["CDRATOR_CLIENT_ID", c.CDRATOR_CLIENT_ID],
    ["CDRATOR_CLIENT_SECRET", c.CDRATOR_CLIENT_SECRET],
    "CDRATOR_CLIENT_ID and CDRATOR_CLIENT_SECRET must be set together (HTTP Basic on the token request needs both)",
  );

/** One webhook channel belongs to one team: a single URL with no team would send every team's cards there (#232). */
export const webhookTeamIssues = (
  c: Pick<HostConfigFields, "TEAMS_WEBHOOK_URL" | "TEAMS_WEBHOOK_TEAM">,
): readonly ConfigIssue[] =>
  issueWhen(
    c.TEAMS_WEBHOOK_URL !== undefined && c.TEAMS_WEBHOOK_TEAM === undefined,
    "TEAMS_WEBHOOK_TEAM",
    "Required when TEAMS_WEBHOOK_URL is set: one webhook channel belongs to one team",
  );

/** A credential without a bot is unused, but two are refused even so. */
export const botTransportIssues = (
  c: Pick<HostConfigFields, "BOT_APP_ID" | "BOT_APP_CERTIFICATE_PATH" | "BOT_APP_PASSWORD">,
): readonly ConfigIssue[] => {
  const credential = botCredentialOf(c);
  if (credential.ok) return [];
  return credential.error === "ambiguous"
    ? [{ field: "BOT_APP_CERTIFICATE_PATH", message: "Must not be set together with BOT_APP_PASSWORD: the bot has one credential" }]
    : issueWhen(c.BOT_APP_ID !== undefined, "BOT_APP_PASSWORD", "BOT_APP_CERTIFICATE_PATH or BOT_APP_PASSWORD is required when BOT_APP_ID is set");
};

const telegramIssues = (c: HostConfigFields): readonly ConfigIssue[] => {
  const telegram = telegramSettingsOf(c);
  return telegram.ok ? [] : telegram.error;
};

const reviewsViaApiIssues = (c: HostConfigFields): readonly ConfigIssue[] =>
  issueWhen(
    c.HITL_REVIEWS_VIA_API && [c.BOT_APP_ID, c.TEAMS_WEBHOOK_URL, c.HITL_TELEGRAM_BOT_TOKEN].some((other) => other !== undefined),
    "HITL_REVIEWS_VIA_API",
    "Must not be set together with BOT_APP_ID, TEAMS_WEBHOOK_URL or HITL_TELEGRAM_BOT_TOKEN: a host asks for its reviews in one place",
  );

const approverSourceIssues = (c: HostConfigFields): readonly ConfigIssue[] => {
  const source = approverSourceOf(c);
  return source.ok ? [] : source.error;
};

/**
 * NFR-014: with KEYCLOAK_TOKEN_URL unset the token URL derives from the issuer,
 * so an http:// issuer would POST the agent client secret in cleartext — refused
 * only when agent creds are present. An http:// issuer without them (JWKS-only,
 * local/test) is allowed.
 *
 * REALM_JWKS_URL without the issuer would be a silent no-op, so it is refused (FR-001).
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
 * An address the review page can use: browsers offer it their cryptography only
 * over https or on loopback, a sign-in must not cross a network in clear, and
 * paths are appended to it, so it holds no query or fragment.
 */
const isPageAddress = (raw: string): boolean => {
  if (!URL.canParse(raw)) return false;
  const { protocol, hostname } = new URL(raw);
  const secure = protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
  return secure && !/[?#]/.test(raw);
};

/** The review page (ADR-0124) signs in at the realm and returns to the host's public address, so it needs both. */
export const reviewPageIssues = (
  c: Pick<HostConfigFields, "REVIEW_PAGE_CLIENT_ID" | "REALM_JWT_ISSUER" | "HITL_APPROVAL_BASE_URL">,
): readonly ConfigIssue[] => {
  if (c.REVIEW_PAGE_CLIENT_ID === undefined) return [];
  return (["REALM_JWT_ISSUER", "HITL_APPROVAL_BASE_URL"] as const).flatMap((field) => {
    const url = c[field];
    return url === undefined
      ? [{ field, message: "Required when REVIEW_PAGE_CLIENT_ID is set" }]
      : issueWhen(!isPageAddress(url), field, "must be an https:// URL (or http on localhost) with no query or fragment when REVIEW_PAGE_CLIENT_ID is set");
  });
};

/**
 * Worker mode (FR-007): TENANT_ID alone would boot with no secrets (fail-open);
 * the reverse has no tenant to scope keys/ACL under.
 */
export const workerModeIssues = (c: Pick<HostConfigFields, "TENANT_ID" | "FUGUE_SECRETS_REF">): readonly ConfigIssue[] =>
  unpairedField(
    ["TENANT_ID", c.TENANT_ID],
    ["FUGUE_SECRETS_REF", c.FUGUE_SECRETS_REF],
    "TENANT_ID and FUGUE_SECRETS_REF must be set together (worker mode requires both: the bound tenant and where to resolve its secrets)",
  );

/**
 * An unkeyed store reads only SHA-256 records, so legacy read off would
 * authenticate no token. A tenant-scoped keyring holds one tenant's keys, so
 * only that tenant's worker may carry it.
 */
const tokenStoreIssues = (
  c: Pick<HostConfigFields, "FUGUE_TOKEN_STORE_KEYS" | "FUGUE_TOKEN_STORE_LEGACY_READ" | "TENANT_ID">,
): readonly ConfigIssue[] => [
  ...issueWhen(
    c.FUGUE_TOKEN_STORE_KEYS === undefined && !c.FUGUE_TOKEN_STORE_LEGACY_READ,
    "FUGUE_TOKEN_STORE_LEGACY_READ",
    "FUGUE_TOKEN_STORE_LEGACY_READ=false needs FUGUE_TOKEN_STORE_KEYS: an unkeyed token store reads only SHA-256 records",
  ),
  ...issueWhen(
    c.FUGUE_TOKEN_STORE_KEYS?.scope === "tenant" && c.TENANT_ID === undefined,
    "FUGUE_TOKEN_STORE_KEYS",
    "a keyring with scope 'tenant' holds one tenant's keys and is for that tenant's worker only; give this host the master keys",
  ),
];

/** Only a worker (TENANT_ID set) serves without an admin token: it is never an admin endpoint. */
const ADMIN_TOKEN_REQUIRED: ConfigIssue = {
  field: "ADMIN_TOKEN",
  message: "Required unless TENANT_ID is set (only a worker serves without an admin token)",
};

export const adminTokenIssues = (c: Pick<HostConfigFields, "ADMIN_TOKEN" | "TENANT_ID">): readonly ConfigIssue[] =>
  c.ADMIN_TOKEN === undefined && c.TENANT_ID === undefined ? [ADMIN_TOKEN_REQUIRED] : [];

/** The team-token digest posture (ADR-0113): keyed when FUGUE_TOKEN_STORE_KEYS is set. */
export const tokenDigestPostureOf = (
  c: Pick<HostConfigFields, "FUGUE_TOKEN_STORE_KEYS" | "FUGUE_TOKEN_STORE_LEGACY_READ">,
): TokenDigestPosture =>
  c.FUGUE_TOKEN_STORE_KEYS === undefined
    ? UNKEYED_POSTURE
    : { kind: "keyed", keyring: c.FUGUE_TOKEN_STORE_KEYS, legacyRead: c.FUGUE_TOKEN_STORE_LEGACY_READ };

export const observabilityIssues = (c: HostConfigFields): readonly ConfigIssue[] => {
  const plan = observabilityPlanOf(c);
  return plan.ok ? [] : plan.error;
};

/**
 * Every cross-field check, in report order. The Entra identity keys have none:
 * a partial Entra leg is dark with a warning, not refused (AS-013, NFR-020) —
 * that is `planAuthorityLegs`'s call.
 */
const HOST_CONFIG_CHECKS: readonly ((c: HostConfigFields) => readonly ConfigIssue[])[] = [
  dagsRepoIssues,
  llmProviderIssues,
  observabilityIssues,
  documentsAdapterIssues,
  secretBearingEndpointIssues,
  cdratorCapabilityIssues,
  oracleCapabilityIssues,
  cdratorBasicClientIssues,
  botTransportIssues,
  webhookTeamIssues,
  approverSourceIssues,
  telegramIssues,
  reviewsViaApiIssues,
  realmIssuerIssues,
  reviewPageIssues,
  workerModeIssues,
  adminTokenIssues,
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
// Worker UDS path
// ---------------------------------------------------------------------------

/**
 * `<udsDir>/<tenant>.sock` — the supervisor derives the same path to proxy to
 * the worker. `tenant` is a `TenantId`, so the interpolation cannot escape `udsDir`.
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
    }
  | {
      readonly LLM_PROVIDER: "cli";
      readonly TENANT_ID?: undefined;
      readonly CLI_LLM_DEFAULT_BACKEND: CliLlmBackend;
      readonly CLI_LLM_FALLBACK: readonly CliLlmTarget[];
      readonly CLI_LLM_TIMEOUT_MS: number;
    }
  | { readonly LLM_PROVIDER: "none" }
  | { readonly LLM_PROVIDER: "stub" };

/** Parsed host config with the provider's LLM credentials proven present, its Observability Plan decided, the source of its Teams approvers chosen and its Telegram settings put together. */
export type HostConfig = ParsedHostConfig & HostLlmConfig & Readonly<{ observability: ObservabilityPlan; approvers: ApproverSource; telegram: TelegramSettings | undefined }>;

const isSupplied = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0;

const withLlmPostcondition = (config: ParsedHostConfig): (ParsedHostConfig & HostLlmConfig) | undefined =>
  match(config.LLM_PROVIDER)
    .with("none", (): ParsedHostConfig & HostLlmConfig => ({ ...config, LLM_PROVIDER: "none" }))
    .with("stub", (): ParsedHostConfig & HostLlmConfig => ({ ...config, LLM_PROVIDER: "stub" }))
    .with("anthropic", () =>
      isSupplied(config.ANTHROPIC_API_KEY)
        ? { ...config, LLM_PROVIDER: "anthropic" as const, ANTHROPIC_API_KEY: config.ANTHROPIC_API_KEY }
        : undefined,
    )
    .with("openai", () =>
      isSupplied(config.OPENAI_API_KEY)
        ? { ...config, LLM_PROVIDER: "openai" as const, OPENAI_API_KEY: config.OPENAI_API_KEY }
        : undefined,
    )
    .with("cli", () =>
      config.TENANT_ID === undefined && config.CLI_LLM_DEFAULT_BACKEND !== undefined
        ? {
            ...config,
            LLM_PROVIDER: "cli" as const,
            TENANT_ID: undefined,
            CLI_LLM_DEFAULT_BACKEND: config.CLI_LLM_DEFAULT_BACKEND,
            CLI_LLM_FALLBACK: config.CLI_LLM_FALLBACK,
            CLI_LLM_TIMEOUT_MS: config.CLI_LLM_TIMEOUT_MS,
          }
        : undefined,
    )
    .with("azure", () => {
      const endpoint = config.AZURE_OPENAI_ENDPOINT;
      const apiKey = config.AZURE_OPENAI_API_KEY;
      const deployment = config.AZURE_OPENAI_DEPLOYMENT;
      const model = config.AZURE_OPENAI_MODEL;
      return isSupplied(endpoint) && isSupplied(apiKey) && isSupplied(deployment) && isSupplied(model)
        ? {
            ...config,
            LLM_PROVIDER: "azure" as const,
            AZURE_OPENAI_ENDPOINT: endpoint,
            AZURE_OPENAI_API_KEY: apiKey,
            AZURE_OPENAI_DEPLOYMENT: deployment,
            AZURE_OPENAI_MODEL: model,
          }
        : undefined;
    })
    .exhaustive();

// ---------------------------------------------------------------------------
// Per-DAG config — parsed from fugue.yaml (FR-100, FR-041)
// ---------------------------------------------------------------------------

export const FugueYamlSchema = LlmBudgetDeclarationSchema.extend({
  team: z.string().min(1),
  owner: z.string().optional(),
  env: z.array(z.string()).default([]),
  // applyFugueYaml merges these into the DagRegistration, bypassing the dag.ts
  // schema, so a zero/negative would wedge the DAG or give a bad Redis expiry.
  // `.int()` on the ms fields is deliberately stricter than
  // DagRegistrationSchema.config; do not loosen them for symmetry.
  maxConcurrent: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
  /** Defaults to the DAG id. */
  route: z.string().optional(),
  cacheTtlMs: z.number().int().positive().optional(),
  checkpointTtlMs: z.number().int().positive().optional(),
});

export type FugueYaml = z.infer<typeof FugueYamlSchema>;

// ---------------------------------------------------------------------------
// Parse functions — return Result, never throw (functional core)
// ---------------------------------------------------------------------------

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
  // The cross-field checks already refused what these refuse; this keeps the parse total.
  const plan = observabilityPlanOf(config);
  const approvers = approverSourceOf(config);
  const telegram = telegramSettingsOf(config);
  return plan.ok && approvers.ok && telegram.ok
    ? ok({ ...config, observability: plan.value, approvers: approvers.value, telegram: telegram.value })
    : refusedFor([...(plan.ok ? [] : plan.error), ...(approvers.ok ? [] : approvers.error), ...(telegram.ok ? [] : telegram.error)]);
};

/** The multi-tenant supervisor's config: the host's, with an admin token, without Telegram reviews or CLI LLM (single-tenant only). */
export type SupervisorConfig = Exclude<HostConfig, { readonly LLM_PROVIDER: "cli" }> & { readonly ADMIN_TOKEN: string };

export const parseSupervisorConfig = (env: Record<string, string | undefined>): Result<SupervisorConfig, HostError> => {
  const parsed = parseHostConfig(env);
  if (!parsed.ok) return parsed;
  const config = parsed.value;
  const adminToken = config.ADMIN_TOKEN;
  const telegramRefused = config.HITL_TELEGRAM_BOT_TOKEN === undefined ? [] : [TELEGRAM_NEEDS_ONE_TENANT];
  const adminRefused = adminToken === undefined ? [ADMIN_TOKEN_REQUIRED] : [];
  if (config.LLM_PROVIDER === "cli") {
    return refusedFor([...telegramRefused, CLI_LLM_NEEDS_ONE_TENANT, ...adminRefused]);
  }
  const refused = [...telegramRefused, ...adminRefused];
  return refused.length === 0 && adminToken !== undefined ? ok({ ...config, ADMIN_TOKEN: adminToken }) : refusedFor(refused);
};

/** The one rendering every config refusal uses. No issue echoes a value. */
const keyedMessage = (issues: readonly { readonly key: string; readonly message: string }[]): string =>
  issues.map((i) => `${i.key}: ${i.message}`).join("; ");

const refusedFor = (issues: readonly ConfigIssue[]): Result<never, HostError> =>
  err({ kind: "config-invalid", message: keyedMessage(issues.map((i) => ({ key: i.field, message: i.message }))) });

const issuesMessage = (error: z.ZodError): string =>
  keyedMessage(error.issues.map((i) => ({ key: i.path.join("."), message: i.message })));

// ---------------------------------------------------------------------------
// Agent onboarding config (ADR-0109)
// ---------------------------------------------------------------------------

/**
 * The host keys agent onboarding reads, through the host's own field parsers so
 * both read one grammar. No secret is among them.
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

export type OnboardingConfig = z.infer<typeof OnboardingConfigSchema>;

export const parseOnboardingConfig = (env: Record<string, string | undefined>): Result<OnboardingConfig, HostError> => {
  const result = OnboardingConfigSchema.safeParse(env);
  return result.success ? ok(result.data) : err({ kind: "config-invalid", message: issuesMessage(result.error) });
};

export const parseFugueYaml = (
  data: unknown,
  path: string,
): Result<FugueYaml, HostError> => {
  const result = FugueYamlSchema.safeParse(data);
  return result.success ? ok(result.data) : err({ kind: "validation-failed", path, issues: result.error.issues });
};
