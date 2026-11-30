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
 * Client authentication is always a jwt-bearer `client_assertion`: the agent's
 * own realm assertion or its T1, never the user's token, by type (FR-002). No
 * body ever carries a client secret or a certificate (FR-012). The form-body
 * builders here are revealSecret's only callers besides the custody cipher and
 * the user-token verifier.
 *
 * Reading the answer classifies nothing (AD-8): every non-2xx status, request
 * deadline (an abort of the caller's signal included) and network failure is
 * handed to classifyTokenEndpointError as a TokenEndpointFailure carrying only
 * the status, the closed OAuth error code and the numeric AADSTS codes, never
 * response text (FR-022). The body is wire data, read as `unknown` on every
 * status, so one that is no JSON object is classified, never a rejection. A
 * 2xx whose access_token or expires_in cannot be read is no answer, handed
 * over as a network failure. Two outcomes are this module's own, both before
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

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  DelegationEstablished,
  ExpiresInSec,
  FederatedAssertion,
  ResourceAudience,
  TokenEndpointFailure,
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

const onBehalfOfForm = (client: EntraClient, user: VerifiedDelegationGrant, resource: ResourceAudience): Form => [
  ["grant_type", JWT_BEARER_GRANT],
  ...clientAuthentication(client.clientId, client.assertion),
  ["assertion", revealSecret(user.token)],
  ["requested_token_use", "on_behalf_of"],
  ["scope", `${defaultScopeOf(resource)} offline_access`],
];

const refreshForm = (client: EntraClient, refresh: RedactedSecret, resource: ResourceAudience): Form => [
  ["grant_type", "refresh_token"],
  ...clientAuthentication(client.clientId, client.assertion),
  ["refresh_token", revealSecret(refresh)],
  ["scope", defaultScopeOf(resource)],
];

const encoded = (form: Form): string => new URLSearchParams(form.map(([name, value]) => [name, value])).toString();

// ── The endpoint ─────────────────────────────────────────────────────────────

/** The tenant's v2.0 token endpoint, or undefined for a tenant that is no GUID: nothing else reaches the URL. */
const tokenEndpointOf = (tenant: EntraTenantId): string | undefined => {
  const parsed = parseEntraTenantId(tenant);
  return parsed.ok ? `https://login.microsoftonline.com/${parsed.value}/oauth2/v2.0/token` : undefined;
};

// ── Answers ──────────────────────────────────────────────────────────────────

type Answer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;
type Unanswered = Extract<TokenEndpointFailure, { readonly kind: "timeout" | "network" }>;

const TIMEOUT: Unanswered = { kind: "timeout" };
const NETWORK: Unanswered = { kind: "network" };

/** Why a request failed before the classifier: a rejected tenant (zero egress), or the failure it is handed. */
type RequestFailure = { readonly kind: "tenant-rejected" } | TokenEndpointFailure;

const isDeadline = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "name" in cause &&
  (cause.name === "TimeoutError" || cause.name === "AbortError");

/**
 * One POST, settled by whichever comes first: the answer, the transport's
 * failure (a deadline is a timeout, anything else the network) or the
 * caller's abort (a timeout, its reason dropped). Never rejects: a transport
 * that throws before returning a promise fails the same way as one that
 * rejects, and it is still called synchronously, so no request leaves after
 * an abort has settled the result.
 */
const askEndpoint = (
  http: TokenEndpointTransport,
  url: string,
  body: string,
  signal: AbortSignal,
): Promise<Result<Answer, Unanswered>> =>
  new Promise((resolve) => {
    const abort = (): void => resolve(err(TIMEOUT));
    signal.addEventListener("abort", abort, { once: true });
    new Promise<Answer>((answered) => answered(http.post(url, body)))
      .then(
        (answer) => resolve(ok(answer)),
        (cause: unknown) => resolve(err(isDeadline(cause) ? TIMEOUT : NETWORK)),
      )
      .finally(() => signal.removeEventListener("abort", abort));
  });

/** An error body as the classifier reads it: the `error` and the `error_codes` entries; a body that is no object has neither. */
const errorBodySchema = z
  .object({ error: z.unknown(), error_codes: z.array(z.unknown()).catch([]) })
  .catch({ error: undefined, error_codes: [] });

/** A settled non-2xx answer: its status, closed OAuth error code and raw numeric AADSTS entries (only the classifier mints an AadstsCode), no text. */
const statusFailureOf = (status: number, body: unknown): TokenEndpointFailure => {
  const parsed = errorBodySchema.parse(body);
  const errorCodes = parsed.error_codes.filter((entry): entry is number => typeof entry === "number");
  return isOAuthErrorCode(parsed.error)
    ? { kind: "status", status, error: parsed.error, errorCodes }
    : { kind: "status", status, errorCodes };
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
 * POST one form to the tenant's endpoint and read the answer: a 2xx through
 * the grant's `read` (undefined is no answer), anything else as the failure
 * the classifier is handed. Only `read` sees the 2xx body.
 */
const request = async <T>(
  http: TokenEndpointTransport,
  tenant: EntraTenantId,
  form: Form,
  read: (body: unknown) => T | undefined,
  signal: AbortSignal,
): Promise<Result<T, RequestFailure>> => {
  const url = tokenEndpointOf(tenant);
  if (url === undefined) return err({ kind: "tenant-rejected" });
  if (signal.aborted) return err(TIMEOUT);
  const answer = await askEndpoint(http, url, encoded(form), signal);
  if (!answer.ok) return answer;
  const { status } = answer.value;
  const body: unknown = answer.value.json;
  if (status < 200 || status > 299) return err(statusFailureOf(status, body));
  const issued = read(body);
  return issued === undefined ? err(NETWORK) : ok(issued);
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
  http: TokenEndpointTransport,
  credentials: ClientCredentialsRequest,
  signal: AbortSignal,
): Promise<Result<AcquiredCredential, AppAcquisitionFault>> => {
  const tenant = credentials.kind === "resource" ? credentials.client.tenant : credentials.tenant;
  const issued = await request(http, tenant, clientCredentialsForm(credentials), acquiredCredentialOf, signal);
  return issued.ok ? issued : err(appFaultOf(issued.error));
};

/** On-behalf-of the verified user with offline_access: the first access credential and the refresh credential custody seals once. */
export const requestOnBehalfOf = async (
  http: TokenEndpointTransport,
  client: EntraClient,
  user: VerifiedDelegationGrant,
  resource: ResourceAudience,
  signal: AbortSignal,
): Promise<Result<DelegationEstablished, DelegatedGrantFault>> => {
  const issued = await request(http, client.tenant, onBehalfOfForm(client, user, resource), establishmentOf, signal);
  return issued.ok ? issued.value : err(delegatedFaultOf("on-behalf-of", issued.error));
};

/** Refresh: the access credential only; a refresh credential in the answer is never read (D1). */
export const requestRefresh = async (
  http: TokenEndpointTransport,
  client: EntraClient,
  refresh: RedactedSecret,
  resource: ResourceAudience,
  signal: AbortSignal,
): Promise<Result<AcquiredCredential, DelegatedGrantFault>> => {
  const issued = await request(http, client.tenant, refreshForm(client, refresh, resource), acquiredCredentialOf, signal);
  return issued.ok ? issued : err(delegatedFaultOf("refresh", issued.error));
};
