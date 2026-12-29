/**
 * The Entra v2.0 token endpoint (AD-3, AD-6, AD-8): one request function per
 * grant (client_credentials incl. the agent-id blueprint exchange yielding T1,
 * on-behalf-of with offline_access, refresh).
 *
 * Delegated grants ask for exactly their permissions, never `.default`
 * (ADR-0106). Client authentication is always a jwt-bearer client_assertion:
 * the agent's realm assertion or its T1, never the user's token (FR-002), never
 * a secret or certificate (FR-012).
 *
 * Reading classifies nothing (AD-8): failures reach classifyTokenEndpointError
 * carrying only status, OAuth error code, AADSTS codes and a parsed `claims`
 * challenge (ADR-0111), never response text (FR-022). A 2xx without a readable
 * credential and a non-deadline transport failure look like an outage to the
 * classifier, so each is logged first (grant + status or thrown name only). A
 * refused `claims` value is logged by length only (INV-3). A refresh Entra
 * refuses is logged with its AADSTS codes: the fault says only `refused`.
 *
 * This module's own outcomes: a non-GUID tenant is
 * unconfigured{ENTRA_TENANT_ID} with zero egress; an on-behalf-of 2xx without
 * refresh_token is unconfigured{offline_access} (D8 a). Only on-behalf-of reads
 * refresh_token (write-once custody, D1).
 */

import { claimsField, err, ok, parseAadstsCode, parseClaimsChallenge, type ClaimsChallenge, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  DelegatedRequest,
  DelegationEstablished,
  ExpiresInSec,
  FederatedAssertion,
  ResourceAudience,
  TokenEndpointFailure,
  TokenEndpointGrant,
} from "../domain/capability-authority-contract.js";
import { parseEntraTenantId } from "../domain/entra-guid.js";
import { redactSecret, revealSecret } from "../domain/redacted-secret.js";
import { tokenRefusalOf } from "../domain/token-refusal.js";
import type {
  EntraClientId,
  EntraTenantId,
  RedactedSecret,
  TokenEndpointTransport,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { classifyTokenEndpointError } from "../domain/token-endpoint-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { askTokenEndpoint, type TokenEndpointAnswer, type Unanswered } from "./token-endpoint-call.js";

// ── Requests ─────────────────────────────────────────────────────────────────

/** The agent's realm assertion or its T1; a user's token is neither, by type (FR-002). */
export type ClientAssertion =
  | { readonly kind: "realm-assertion"; readonly assertion: FederatedAssertion }
  | { readonly kind: "t1"; readonly t1: AcquiredCredential };

export type EntraClient = {
  readonly tenant: EntraTenantId;
  readonly clientId: EntraClientId;
  readonly assertion: ClientAssertion;
};

/** A resource credential, or the blueprint exchange: realm assertion for the agent identity (fmi_path) → T1. */
export type ClientCredentialsRequest =
  | { readonly kind: "resource"; readonly client: EntraClient; readonly resource: ResourceAudience }
  | {
      readonly kind: "blueprint-exchange";
      readonly tenant: EntraTenantId;
      readonly blueprint: EntraClientId;
      readonly agentIdentity: EntraClientId;
      readonly assertion: FederatedAssertion;
    };

// ── Form bodies ──────────────────────────────────────────────────────────────

type Form = readonly (readonly [name: string, value: string])[];

const JWT_BEARER_CLIENT_ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TOKEN_EXCHANGE_SCOPE = "api://AzureADTokenExchange/.default";

const defaultScopeOf = (resource: ResourceAudience): string => `${resource}/.default`;

/** Each permission at its audience, in canonical order; never `.default` (ADR-0106). */
export const delegatedScopeOf = ({ audience, permissions }: DelegatedRequest): string =>
  permissions.map((permission) => `${audience}/${permission}`).join(" ");

/** Never a client secret or certificate (FR-012). */
const clientAuthentication = (clientId: EntraClientId, assertion: ClientAssertion): Form => [
  ["client_id", clientId],
  ["client_assertion_type", JWT_BEARER_CLIENT_ASSERTION],
  [
    "client_assertion",
    match(assertion)
      .with({ kind: "realm-assertion" }, ({ assertion: realm }) => revealSecret(realm.token))
      .with({ kind: "t1" }, ({ t1 }) => revealSecret(t1.accessToken))
      .exhaustive(),
  ],
];

const clientCredentialsForm = (request: ClientCredentialsRequest): Form =>
  match(request)
    .with({ kind: "resource" }, ({ client, resource }): Form => [
      ["grant_type", "client_credentials"],
      ...clientAuthentication(client.clientId, client.assertion),
      ["scope", defaultScopeOf(resource)],
    ])
    .with({ kind: "blueprint-exchange" }, ({ blueprint, agentIdentity, assertion }): Form => [
      ["grant_type", "client_credentials"],
      ...clientAuthentication(blueprint, { kind: "realm-assertion", assertion }),
      ["scope", TOKEN_EXCHANGE_SCOPE],
      ["fmi_path", agentIdentity],
    ])
    .exhaustive();

const onBehalfOfForm = (client: EntraClient, user: VerifiedDelegationGrant, delegated: DelegatedRequest): Form => [
  ["grant_type", JWT_BEARER_GRANT],
  ...clientAuthentication(client.clientId, client.assertion),
  ["assertion", revealSecret(user.token)],
  ["requested_token_use", "on_behalf_of"],
  ["scope", `${delegatedScopeOf(delegated)} offline_access`],
];

const refreshForm = (client: EntraClient, refresh: RedactedSecret, delegated: DelegatedRequest): Form => [
  ["grant_type", "refresh_token"],
  ...clientAuthentication(client.clientId, client.assertion),
  ["refresh_token", revealSecret(refresh)],
  ["scope", delegatedScopeOf(delegated)],
];

const encoded = (form: Form): string => new URLSearchParams(form.map(([name, value]) => [name, value])).toString();

// ── The endpoint ─────────────────────────────────────────────────────────────

/** Undefined for a non-GUID tenant: nothing unchecked reaches the URL. */
const tokenEndpointOf = (tenant: EntraTenantId): string | undefined => {
  const parsed = parseEntraTenantId(tenant);
  return parsed.ok ? `https://login.microsoftonline.com/${parsed.value}/oauth2/v2.0/token` : undefined;
};

export type EntraTokenEndpoint = {
  readonly http: TokenEndpointTransport;
  readonly logger: LogPort;
};

// ── Answers ──────────────────────────────────────────────────────────────────

const TIMEOUT: TokenEndpointFailure = { kind: "timeout" };
const NETWORK: TokenEndpointFailure = { kind: "network" };

type RequestFailure = { readonly kind: "tenant-rejected" } | TokenEndpointFailure;

/** Diagnostics never carry body, message or claims text (FR-022, INV-3). */
const ANSWER_UNREADABLE = "entra-token-answer-unreadable";
const TRANSPORT_FAILED = "entra-token-transport-failed";
const CLAIMS_REFUSED = "entra-token-claims-refused";
const REFRESH_REFUSED = "entra-refresh-refused";

/** A network failure's cause would be lost to the classifier, so it is logged first. */
const unansweredFailureOf = (logger: LogPort, grant: TokenEndpointGrant, unanswered: Unanswered): TokenEndpointFailure => {
  if (unanswered.kind === "timeout") return TIMEOUT;
  logWithoutThrowing(logger, "warn", TRANSPORT_FAILED, { grant, cause: unanswered.cause });
  return NETWORK;
};

/** A body that is no object has no `claims`. */
const claimsBodySchema = z.object({ claims: z.unknown().optional() }).catch({});

type StatusFailure = Extract<TokenEndpointFailure, { readonly kind: "status" }>;

/** A string's length, never its text (INV-3). */
type RefusedClaims = { readonly length?: number };

/** Entra's `claims` value (ADR-0111); a refused value's text never leaves this module. */
type ClaimsReading =
  | { readonly kind: "absent" }
  | { readonly kind: "challenge"; readonly challenge: ClaimsChallenge }
  | { readonly kind: "refused"; readonly refused: RefusedClaims };

const CLAIMS_ABSENT: ClaimsReading = { kind: "absent" };

const claimsReadingOf = (claims: unknown): ClaimsReading => {
  if (claims === undefined) return CLAIMS_ABSENT;
  if (typeof claims !== "string") return { kind: "refused", refused: {} };
  const challenge = parseClaimsChallenge(claims);
  return challenge === undefined ? { kind: "refused", refused: { length: claims.length } } : { kind: "challenge", challenge };
};

/** Raw numeric AADSTS entries: only the classifier mints an AadstsCode. */
const statusFailureOf = (status: number, body: unknown): Extract<EntraAnswer<never>, { readonly kind: "failed" }> => {
  const reading = claimsReadingOf(claimsBodySchema.parse(body).claims);
  const claims = claimsField(reading.kind === "challenge" ? reading.challenge : undefined);
  const failure: StatusFailure = { kind: "status", status, ...tokenRefusalOf(body), ...claims };
  return { kind: "failed", failure, refusedClaims: reading.kind === "refused" ? reading.refused : undefined };
};

/** `expires_in` is a positive safe integer: no credential is held for a lifetime Entra did not grant. */
const accessBodySchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/** The only builder of AcquiredCredential and ExpiresInSec. */
const acquiredCredentialOf = (body: unknown): AcquiredCredential | undefined => {
  const parsed = accessBodySchema.safeParse(body);
  if (!parsed.success) return undefined;
  const expiresInSec = parsed.data.expires_in as ExpiresInSec;
  return { accessToken: redactSecret(parsed.data.access_token), expiresInSec } as AcquiredCredential;
};

const OFFLINE_ACCESS_REJECTED = { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } as const;

const refreshBodySchema = z.object({ refresh_token: z.string().min(1) });

/** The one reader of refresh_token: without one, offline_access was not granted (D8 a). */
const establishmentOf = (body: unknown): Result<DelegationEstablished, DelegatedGrantFault> | undefined => {
  const access = acquiredCredentialOf(body);
  if (access === undefined) return undefined;
  const refresh = refreshBodySchema.safeParse(body);
  return refresh.success ? ok({ access, refresh: redactSecret(refresh.data.refresh_token) }) : err(OFFLINE_ACCESS_REJECTED);
};

type EntraAnswer<T> =
  | { readonly kind: "issued"; readonly issued: T }
  | { readonly kind: "failed"; readonly failure: StatusFailure; readonly refusedClaims: RefusedClaims | undefined }
  | { readonly kind: "unreadable"; readonly status: number };

const entraAnswerOf =
  <T>(read: (body: unknown) => T | undefined) =>
  ({ status, json }: TokenEndpointAnswer): EntraAnswer<T> => {
    const body: unknown = json;
    if (status < 200 || status > 299) return statusFailureOf(status, body);
    const issued = read(body);
    return issued === undefined ? { kind: "unreadable", status } : { kind: "issued", issued };
  };

/** The answer is read inside askTokenEndpoint, so a read that throws fails as the realm hop's does. */
const request = async <T>(
  { http, logger }: EntraTokenEndpoint,
  grant: TokenEndpointGrant,
  tenant: EntraTenantId,
  form: Form,
  read: (body: unknown) => T | undefined,
  signal: AbortSignal,
): Promise<Result<T, RequestFailure>> => {
  const url = tokenEndpointOf(tenant);
  if (url === undefined) return err({ kind: "tenant-rejected" });
  const answer = await askTokenEndpoint(http, url, encoded(form), signal, entraAnswerOf(read));
  if (!answer.ok) return err(unansweredFailureOf(logger, grant, answer.error));
  return match(answer.value)
    .returnType<Result<T, RequestFailure>>()
    .with({ kind: "issued" }, ({ issued }) => ok(issued))
    .with({ kind: "failed" }, ({ failure, refusedClaims }) => {
      if (refusedClaims !== undefined) logWithoutThrowing(logger, "warn", CLAIMS_REFUSED, { grant, status: failure.status, ...refusedClaims });
      return err(failure);
    })
    .with({ kind: "unreadable" }, ({ status }) => {
      logWithoutThrowing(logger, "warn", ANSWER_UNREADABLE, { grant, status });
      return err(NETWORK);
    })
    .exhaustive();
};

// ── Faults ───────────────────────────────────────────────────────────────────

const TENANT_REJECTED = { kind: "unconfigured", why: "rejected", keys: ["ENTRA_TENANT_ID"] } as const;

const appFaultOf = (failure: RequestFailure): AppAcquisitionFault =>
  failure.kind === "tenant-rejected"
    ? TENANT_REJECTED
    : classifyTokenEndpointError({ hop: "entra", grant: "client_credentials", failure });

const delegatedFaultOf = (grant: "on-behalf-of" | "refresh", failure: RequestFailure): DelegatedGrantFault =>
  failure.kind === "tenant-rejected" ? TENANT_REJECTED : classifyTokenEndpointError({ hop: "entra", grant, failure });

/**
 * The codes behind a refresh that ends in re-authorization, which the fault does not carry: they tell a
 * disabled account from an agent whose Entra identity changed (ADR-0133). Silent when Entra sent none.
 */
const logRefusedRefresh = (logger: LogPort, failure: RequestFailure, fault: DelegatedGrantFault): void => {
  if (failure.kind !== "status" || fault.kind !== "reauthorization-required") return;
  const aadsts = failure.errorCodes.filter((code) => parseAadstsCode(code) !== undefined);
  if (aadsts.length > 0) logWithoutThrowing(logger, "warn", REFRESH_REFUSED, { status: failure.status, aadsts });
};

// ── The grants ───────────────────────────────────────────────────────────────

export const requestClientCredentials = async (
  endpoint: EntraTokenEndpoint,
  credentials: ClientCredentialsRequest,
  signal: AbortSignal,
): Promise<Result<AcquiredCredential, AppAcquisitionFault>> => {
  const tenant = credentials.kind === "resource" ? credentials.client.tenant : credentials.tenant;
  const form = clientCredentialsForm(credentials);
  const issued = await request(endpoint, "client_credentials", tenant, form, acquiredCredentialOf, signal);
  return issued.ok ? issued : err(appFaultOf(issued.error));
};

export const requestOnBehalfOf = async (
  endpoint: EntraTokenEndpoint,
  client: EntraClient,
  user: VerifiedDelegationGrant,
  delegated: DelegatedRequest,
  signal: AbortSignal,
): Promise<Result<DelegationEstablished, DelegatedGrantFault>> => {
  const form = onBehalfOfForm(client, user, delegated);
  const issued = await request(endpoint, "on-behalf-of", client.tenant, form, establishmentOf, signal);
  return issued.ok ? issued.value : err(delegatedFaultOf("on-behalf-of", issued.error));
};

/** A refresh credential in the answer is never read (D1). */
export const requestRefresh = async (
  endpoint: EntraTokenEndpoint,
  client: EntraClient,
  refresh: RedactedSecret,
  delegated: DelegatedRequest,
  signal: AbortSignal,
): Promise<Result<AcquiredCredential, DelegatedGrantFault>> => {
  const form = refreshForm(client, refresh, delegated);
  const issued = await request(endpoint, "refresh", client.tenant, form, acquiredCredentialOf, signal);
  if (issued.ok) return issued;
  const fault = delegatedFaultOf("refresh", issued.error);
  logRefusedRefresh(endpoint.logger, issued.error, fault);
  return err(fault);
};
