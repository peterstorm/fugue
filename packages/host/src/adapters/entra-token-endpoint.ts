/**
 * The Entra v2.0 token endpoint (AD-3, AD-6, AD-8): one request function per
 * grant. Each builds the form body, POSTs it to the tenant's endpoint through
 * the injected TokenEndpointTransport, and reads the answer.
 *
 *   requestClientCredentials  client_credentials, to a resource (`<resource>/.default`)
 *                             or the agent-id blueprint exchange (the token-exchange
 *                             scope with fmi_path), yielding T1
 *   requestOnBehalfOf         on-behalf-of with offline_access: access + refresh credential
 *   requestRefresh            refresh: access credential only
 *
 * The two delegated grants ask for exactly their DelegatedRequest's
 * permissions, `<resource>/<permission>` each (delegatedScopeOf), never
 * `<resource>/.default` (ADR-0106).
 *
 * Client authentication is always a jwt-bearer `client_assertion`: the agent's
 * own realm assertion or its T1, never the user's token, by type (FR-002). No
 * body ever carries a client secret or a certificate (FR-012). The form-body
 * builders here are revealSecret's only callers besides the custody cipher and
 * the user-token verifier.
 *
 * Reading the answer classifies nothing (AD-8): every non-2xx status, request
 * deadline (an abort of the caller's signal included) and network failure is
 * handed to classifyTokenEndpointError as a TokenEndpointFailure carrying only
 * the status, the closed OAuth error code, the numeric AADSTS codes and a
 * `claims` challenge `parseClaimsChallenge` accepted and wrote out again
 * (ADR-0111), never response text (FR-022). The body is wire data, read as `unknown` on every
 * status, so one that is no JSON object is classified, never a rejection. A
 * 2xx whose access_token or expires_in cannot be read is no answer, handed
 * over as a network failure. That and a non-deadline transport failure are
 * the two failures the classifier cannot tell from an outage, so each is first
 * logged as a warning naming the grant and the status or the thrown value's
 * name, never body or message text. A `claims` value the parser refuses is
 * dropped, and logged as a warning naming the grant, the status and its
 * length, never its text (INV-3). The request itself (its signal bound and
 * timeout/network classification) is token-endpoint-call.ts's, shared with
 * the realm mint. Two outcomes are this module's own, both before
 * or beside any classification:
 *
 *   - a tenant that is no GUID is unconfigured{ENTRA_TENANT_ID, rejected}, with
 *     zero egress, so nothing is ever interpolated into the endpoint URL unchecked;
 *   - an on-behalf-of 2xx without a refresh_token is
 *     unconfigured{offline_access, rejected} (D8 a), so establishment writes
 *     no custody.
 *
 * Each grant reads a 2xx through its own reading, and only on-behalf-of's
 * reads refresh_token: a refresh credential in a refresh or client_credentials
 * answer is never read (write-once custody, D1).
 */

import { claimsField, err, ok, parseClaimsChallenge, type ClaimsChallenge, type Result } from "@fuguejs/framework";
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
import { isOAuthErrorCode } from "../domain/oauth-error-code.js";
import { redactSecret, revealSecret } from "../domain/redacted-secret.js";
import type {
  EntraClientId,
  EntraTenantId,
  RedactedSecret,
  TokenEndpointTransport,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { classifyTokenEndpointError } from "../domain/token-endpoint-error.js";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { askTokenEndpoint, type TokenEndpointAnswer, type Unanswered } from "./token-endpoint-call.js";

// ── Requests ─────────────────────────────────────────────────────────────────

/**
 * What a client authenticates with: the agent's realm assertion, or the T1 the
 * blueprint exchange issued for its agent identity. A user's token is neither,
 * so it can never be presented as a client assertion (FR-002).
 */
export type ClientAssertion =
  | { readonly kind: "realm-assertion"; readonly assertion: FederatedAssertion }
  | { readonly kind: "t1"; readonly t1: AcquiredCredential };

/** The Entra application a request is made as, in its tenant, and its client assertion. */
export type EntraClient = {
  readonly tenant: EntraTenantId;
  readonly clientId: EntraClientId;
  readonly assertion: ClientAssertion;
};

/**
 * A client_credentials request: a resource credential for the client, or the
 * agent-id blueprint exchange, the blueprint presenting the realm assertion
 * for its agent identity (fmi_path) and receiving T1.
 */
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

/**
 * A delegated grant's `scope`: each of the request's permissions at its
 * audience, space-separated, in the request's (canonical) order. Never
 * `.default`, so the credential carries only these permissions (ADR-0106).
 */
export const delegatedScopeOf = ({ audience, permissions }: DelegatedRequest): string =>
  permissions.map((permission) => `${audience}/${permission}`).join(" ");

/** Client authentication: a jwt-bearer client_assertion, never a client secret or certificate (FR-012). */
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

/** The tenant's v2.0 token endpoint, or undefined for a tenant that is no GUID: nothing else reaches the URL. */
const tokenEndpointOf = (tenant: EntraTenantId): string | undefined => {
  const parsed = parseEntraTenantId(tenant);
  return parsed.ok ? `https://login.microsoftonline.com/${parsed.value}/oauth2/v2.0/token` : undefined;
};

/**
 * The tenant's token endpoint as the grants reach it: the transport, and the
 * log that records the two failures the classifier cannot tell from an outage
 * (a 2xx with no readable credential, a non-deadline transport failure).
 */
export type EntraTokenEndpoint = {
  readonly http: TokenEndpointTransport;
  readonly logger: LogPort;
};

// ── Answers ──────────────────────────────────────────────────────────────────

const TIMEOUT: TokenEndpointFailure = { kind: "timeout" };
const NETWORK: TokenEndpointFailure = { kind: "network" };

/** Why a request failed before the classifier: a rejected tenant (zero egress), or the failure it is handed. */
type RequestFailure = { readonly kind: "tenant-rejected" } | TokenEndpointFailure;

/**
 * The diagnostics: the grant and the status, the thrown value's name or a
 * refused claims value's length, never body, message or claims text (FR-022,
 * INV-3).
 */
const ANSWER_UNREADABLE = "entra-token-answer-unreadable";
const TRANSPORT_FAILED = "entra-token-transport-failed";
const CLAIMS_REFUSED = "entra-token-claims-refused";

/**
 * No answer to read: a timeout, or a network failure whose cause would be lost
 * to the classifier, so it is named on the log first.
 */
const unansweredFailureOf = (logger: LogPort, grant: TokenEndpointGrant, unanswered: Unanswered): TokenEndpointFailure => {
  if (unanswered.kind === "timeout") return TIMEOUT;
  logWithoutThrowing(logger, "warn", TRANSPORT_FAILED, { grant, cause: unanswered.cause });
  return NETWORK;
};

/**
 * An error body as the classifier reads it: the `error`, the `error_codes`
 * entries and the `claims` value, each still unknown; a body that is no object
 * has none of them.
 */
const errorBodySchema = z
  .object({ error: z.unknown(), error_codes: z.array(z.unknown()).catch([]), claims: z.unknown() })
  .catch({ error: undefined, error_codes: [], claims: undefined });

type StatusFailure = Extract<TokenEndpointFailure, { readonly kind: "status" }>;

/** A `claims` value present that is no challenge, as the log names it: a string's length, never its text (INV-3). */
type RefusedClaims = { readonly length?: number };

/**
 * Entra's `claims` value (ADR-0111): absent; a string `parseClaimsChallenge`
 * accepts, as it writes it out again; or refused (no string, no claims
 * request, past the bound), so its text never leaves this module.
 */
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

/**
 * A settled non-2xx answer: its status, closed OAuth error code, raw numeric
 * AADSTS entries (only the classifier mints an AadstsCode) and parsed claims
 * challenge, no text; and a `claims` value it refused, for the log.
 */
const statusFailureOf = (status: number, body: unknown): Extract<EntraAnswer<never>, { readonly kind: "failed" }> => {
  const parsed = errorBodySchema.parse(body);
  const errorCodes = parsed.error_codes.filter((entry): entry is number => typeof entry === "number");
  const reading = claimsReadingOf(parsed.claims);
  const claims = claimsField(reading.kind === "challenge" ? reading.challenge : undefined);
  const failure: StatusFailure = isOAuthErrorCode(parsed.error)
    ? { kind: "status", status, error: parsed.error, errorCodes, ...claims }
    : { kind: "status", status, errorCodes, ...claims };
  return { kind: "failed", failure, refusedClaims: reading.kind === "refused" ? reading.refused : undefined };
};

/** `expires_in` is a positive safe integer: no credential is held for a lifetime Entra did not grant. */
const accessBodySchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/** The only builder of AcquiredCredential and ExpiresInSec: from a parsed 2xx body, never from anything else. */
const acquiredCredentialOf = (body: unknown): AcquiredCredential | undefined => {
  const parsed = accessBodySchema.safeParse(body);
  if (!parsed.success) return undefined;
  const expiresInSec = parsed.data.expires_in as ExpiresInSec;
  return { accessToken: redactSecret(parsed.data.access_token), expiresInSec } as AcquiredCredential;
};

const OFFLINE_ACCESS_REJECTED = { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } as const;

const refreshBodySchema = z.object({ refresh_token: z.string().min(1) });

/** On-behalf-of's reading of a 2xx, the one reader of refresh_token: without one, offline_access was not granted (D8 a). */
const establishmentOf = (body: unknown): Result<DelegationEstablished, DelegatedGrantFault> | undefined => {
  const access = acquiredCredentialOf(body);
  if (access === undefined) return undefined;
  const refresh = refreshBodySchema.safeParse(body);
  return refresh.success ? ok({ access, refresh: redactSecret(refresh.data.refresh_token) }) : err(OFFLINE_ACCESS_REJECTED);
};

/**
 * What the tenant answered: what the grant's reading issued from a 2xx, a
 * status failure for the classifier (with a `claims` value it refused, logged
 * by `request`), or a 2xx the reading found no credential in (logged by
 * `request` with its status).
 */
type EntraAnswer<T> =
  | { readonly kind: "issued"; readonly issued: T }
  | { readonly kind: "failed"; readonly failure: StatusFailure; readonly refusedClaims: RefusedClaims | undefined }
  | { readonly kind: "unreadable"; readonly status: number };

/**
 * Pure: a settled answer through the grant's `read`, the only reader of a 2xx
 * body; any other status is its status failure. The body is wire data, read
 * as `unknown` on every status.
 */
const entraAnswerOf =
  <T>(read: (body: unknown) => T | undefined) =>
  ({ status, json }: TokenEndpointAnswer): EntraAnswer<T> => {
    const body: unknown = json;
    if (status < 200 || status > 299) return statusFailureOf(status, body);
    const issued = read(body);
    return issued === undefined ? { kind: "unreadable", status } : { kind: "issued", issued };
  };

/**
 * POST one form to the tenant's endpoint and read the answer inside the
 * request (token-endpoint-call.ts: the signal bound, the throw guard and the
 * timeout/network classification the realm hop shares), so a read that throws
 * fails as the realm hop's does. A 2xx with no credential is no answer, logged
 * with the grant and status; anything else is the failure the classifier is
 * handed, a `claims` value it carried but that is no challenge first logged
 * with the grant, the status and its length (ADR-0111).
 */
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

// ── The grants ───────────────────────────────────────────────────────────────

/** client_credentials: a resource credential, or the blueprint exchange's T1. */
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

/**
 * On-behalf-of the verified user for the request's permissions with
 * offline_access: the first access credential and the refresh credential
 * custody seals once.
 */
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

/** Refresh for the request's permissions: the access credential only; a refresh credential in the answer is never read (D1). */
export const requestRefresh = async (
  endpoint: EntraTokenEndpoint,
  client: EntraClient,
  refresh: RedactedSecret,
  delegated: DelegatedRequest,
  signal: AbortSignal,
): Promise<Result<AcquiredCredential, DelegatedGrantFault>> => {
  const form = refreshForm(client, refresh, delegated);
  const issued = await request(endpoint, "refresh", client.tenant, form, acquiredCredentialOf, signal);
  return issued.ok ? issued : err(delegatedFaultOf("refresh", issued.error));
};
