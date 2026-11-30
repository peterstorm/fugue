/**
 * The HTTP RealmAssertionMint: an agent's federation assertion from the realm
 * token endpoint (AD-4), selected by the wiring when both mint legs are wired.
 *
 * Every request is client_credentials AS the agent's own realm client, with
 * `scope="entra-exchange <capability>"` and no `audience` parameter: the realm,
 * as the policy decision point, is asked for both grants on every mint, and no
 * user token is ever exchanged (FR-001, FR-003). The adapter decides nothing
 * itself:
 *
 *   - no KEYCLOAK_AGENT_CLIENT_CREDENTIALS entry for the agent → unconfigured{absent},
 *     with zero egress (the credential lookup's miss is fail-closed);
 *   - a 2xx assertion → inspectFederatedAssertion, so a realm that omitted a
 *     grant or the Entra-exchange audience is grant-missing before any Entra egress;
 *   - a 2xx without a usable access_token minted nothing, so it proves no
 *     requested grant: grant-missing naming them all;
 *   - every non-2xx answer, and every transport failure (a request deadline is
 *     `timeout`, anything else `network`) → classifyTokenEndpointError;
 *   - the caller's signal, aborted before or during the request → `timeout`.
 *
 * The transport's answer is wire data, read as `unknown`: a body that is no
 * JSON object has no fields, and an answer that cannot be read at all (no
 * numeric status, a throwing getter, a `post` that throws synchronously) is a
 * `network` failure. The mint never rejects.
 *
 * Only the OAuth error code is read from an error body, never its description
 * or any other text, and the client secret appears only in the request body
 * (FR-022, NFR-014).
 */

import { err } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import type { AppAcquisitionFault, FederationGrant, TokenEndpointFailure } from "../domain/capability-authority-contract.js";
import { inspectFederatedAssertion } from "../domain/federated-assertion.js";
import { isOAuthErrorCode } from "../domain/oauth-error-code.js";
import type { RealmAssertionMint } from "../domain/port/realm-assertion-mint.js";
import type { AdmittedCapability, NonEmptyArray, TokenEndpointTransport } from "../domain/run-authority-contract.js";
import { classifyTokenEndpointError } from "../domain/token-endpoint-error.js";
import type { AgentClientCredentials, KeycloakClientCredential } from "./agent-client-credentials.js";

type RealmAssertionMintHttpDeps = {
  /** The realm token endpoint (KEYCLOAK_TOKEN_URL, https-validated at boot, or derived from the realm issuer). */
  readonly tokenUrl: string;
  /** The agent's realm client credential; a miss is fail-closed with zero egress. */
  readonly credentials: AgentClientCredentials;
  readonly http: TokenEndpointTransport;
};

// ── The request ──────────────────────────────────────────────────────────────

/** The grants every mint asks the realm for, in scope order: the Entra exchange, then the capability. */
const federationGrantsFor = (capability: AdmittedCapability): NonEmptyArray<FederationGrant> => [
  { kind: "entra-exchange" },
  { kind: "capability", capability },
];

const scopeTokenOf = (grant: FederationGrant): string => (grant.kind === "entra-exchange" ? "entra-exchange" : grant.capability.name);

/** The client_credentials form: the agent's client, both grants as scope, and nothing else (no audience, no subject). */
const clientCredentialsBody = (credential: KeycloakClientCredential, grants: NonEmptyArray<FederationGrant>): string =>
  new URLSearchParams({
    grant_type: "client_credentials",
    client_id: credential.clientId,
    client_secret: credential.clientSecret,
    scope: grants.map(scopeTokenOf).join(" "),
  }).toString();

// ── Reading the answer ───────────────────────────────────────────────────────

/** What the realm answered: an assertion to inspect, a success that minted none, or a failure for the classifier. */
type RealmAnswer =
  | { readonly kind: "minted"; readonly assertion: string }
  | { readonly kind: "not-minted" }
  | { readonly kind: "failed"; readonly failure: TokenEndpointFailure };

const NOT_MINTED: RealmAnswer = { kind: "not-minted" };
const TIMED_OUT: RealmAnswer = { kind: "failed", failure: { kind: "timeout" } };
const NETWORK_FAILED: RealmAnswer = { kind: "failed", failure: { kind: "network" } };

/**
 * The two fields the mint reads. A body that is no JSON object has neither,
 * and an access_token that is no non-empty string is none; a missing or
 * non-numeric status fails the parse.
 */
const realmResponseSchema = z.object({
  status: z.number(),
  json: z.object({ access_token: z.string().min(1).optional().catch(undefined), error: z.unknown() }).catch({ error: undefined }),
});

/**
 * A settled answer: a 2xx carries the access_token the realm minted, or none;
 * any other status is its status and OAuth error code, nothing else. The realm
 * answers no AADSTS codes. An answer with no readable status is a network failure.
 */
const realmAnswerOf = (response: unknown): RealmAnswer => {
  const parsed = realmResponseSchema.safeParse(response);
  if (!parsed.success) return NETWORK_FAILED;
  const { status, json } = parsed.data;
  if (status >= 200 && status <= 299) {
    return json.access_token === undefined ? NOT_MINTED : { kind: "minted", assertion: json.access_token };
  }
  const failure: TokenEndpointFailure = isOAuthErrorCode(json.error)
    ? { kind: "status", status, error: json.error, errorCodes: [] }
    : { kind: "status", status, errorCodes: [] };
  return { kind: "failed", failure };
};

/** No answer to read: the request deadline elapsed (or the request was aborted), else the network failed. */
const transportFailureOf = (thrown: unknown): RealmAnswer =>
  thrown instanceof DOMException && (thrown.name === "TimeoutError" || thrown.name === "AbortError") ? TIMED_OUT : NETWORK_FAILED;

// ── The transport call, bounded by the caller's signal ───────────────────────

/** One POST, or a timeout once the signal aborts; an already-aborted signal makes zero egress. Never rejects. */
const askRealm = async (http: TokenEndpointTransport, url: string, body: string, signal: AbortSignal): Promise<RealmAnswer> => {
  if (signal.aborted) return TIMED_OUT;
  return new Promise<RealmAnswer>((resolve) => {
    const onAbort = (): void => resolve(TIMED_OUT);
    signal.addEventListener("abort", onAbort, { once: true });
    // `post` runs inside `then`, so its synchronous throw rejects like its rejection does,
    // and a throw while reading the answer lands in the same `catch`.
    Promise.resolve()
      .then(() => http.post(url, body))
      .then(realmAnswerOf)
      .catch(transportFailureOf)
      .then(resolve)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
};

// ── The mint ─────────────────────────────────────────────────────────────────

export const createHttpRealmAssertionMint = ({ tokenUrl, credentials, http }: RealmAssertionMintHttpDeps): RealmAssertionMint => ({
  mintFederationAssertion: async (agent, capability, signal) => {
    const credential = credentials(agent);
    if (credential === undefined) return err({ kind: "unconfigured", why: "absent", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
    const requested = federationGrantsFor(capability);
    const answer = await askRealm(http, tokenUrl, clientCredentialsBody(credential, requested), signal);
    return match(answer)
      .with({ kind: "minted" }, ({ assertion }) => inspectFederatedAssertion(assertion, capability))
      .with({ kind: "not-minted" }, () => err<AppAcquisitionFault>({ kind: "grant-missing", grants: requested }))
      .with({ kind: "failed" }, ({ failure }) =>
        err(classifyTokenEndpointError({ hop: "realm", grant: "client_credentials", requested, failure })),
      )
      .exhaustive();
  },
});
