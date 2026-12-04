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
 *     requested grant: grant-missing naming them all, after a warning (below);
 *   - every non-2xx answer, and every transport failure (a request deadline is
 *     `timeout`, anything else `network`) → classifyTokenEndpointError;
 *   - the caller's signal, aborted before or during the request → `timeout`.
 *
 * The request, its signal bound and its timeout/network classification are
 * token-endpoint-call.ts's, shared with the Entra token endpoint so both hops
 * classify a transport failure alike; this module supplies only the reader.
 *
 * The transport's answer is wire data, read as `unknown`: a body that is no
 * JSON object has no fields, and an answer that cannot be read at all (no
 * numeric status, a throwing getter, a `post` that throws synchronously) is a
 * `network` failure. The mint never rejects.
 *
 * Two failures the classifier cannot tell from an outage are each logged first,
 * as the Entra hop logs them: a non-deadline transport failure, naming the
 * grant and the thrown value's name (token-endpoint-call.ts's `cause`), and an
 * answer with no readable status, naming the grant. A 2xx that minted nothing
 * is logged too, naming the grant and the status, so a realm or proxy answering
 * a malformed success is not mistaken for a scope misconfiguration. No line
 * carries body or message text (FR-022).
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
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import type { AgentClientCredentials, KeycloakClientCredential } from "./agent-client-credentials.js";
import { askTokenEndpoint, type Unanswered } from "./token-endpoint-call.js";
import { absentOf } from "./unwired-mint-path.js";

type RealmAssertionMintHttpDeps = {
  /** The realm token endpoint (KEYCLOAK_TOKEN_URL, https-validated at boot, or derived from the realm issuer). */
  readonly tokenUrl: string;
  /** The agent's realm client credential; a miss is fail-closed with zero egress. */
  readonly credentials: AgentClientCredentials;
  readonly http: TokenEndpointTransport;
  /** Records the two network failures the classifier cannot tell from an outage. */
  readonly logger: LogPort;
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

/**
 * What the realm answered: an assertion to inspect, a success that minted none,
 * a status failure for the classifier, or an answer with no readable status.
 */
type RealmAnswer =
  | { readonly kind: "minted"; readonly assertion: string }
  | { readonly kind: "not-minted"; readonly status: number }
  | { readonly kind: "failed"; readonly failure: TokenEndpointFailure }
  | { readonly kind: "unreadable" };

const UNREADABLE: RealmAnswer = { kind: "unreadable" };

const TIMEOUT: TokenEndpointFailure = { kind: "timeout" };
const NETWORK: TokenEndpointFailure = { kind: "network" };

/** The realm hop's one grant, named on its diagnostics as the Entra hop names its own. */
const GRANT = "client_credentials";

/**
 * The three diagnostics: the grant, and for a transport failure the thrown
 * value's name or for a 2xx that minted nothing its status, never body or
 * message text (FR-022).
 */
const ANSWER_UNREADABLE = "realm-token-answer-unreadable";
const ANSWER_UNMINTED = "realm-token-answer-unminted";
const TRANSPORT_FAILED = "realm-token-transport-failed";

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
 * answers no AADSTS codes. An answer with no readable status is unreadable.
 */
const realmAnswerOf = (response: unknown): RealmAnswer => {
  const parsed = realmResponseSchema.safeParse(response);
  if (!parsed.success) return UNREADABLE;
  const { status, json } = parsed.data;
  if (status >= 200 && status <= 299) {
    return json.access_token === undefined ? { kind: "not-minted", status } : { kind: "minted", assertion: json.access_token };
  }
  const failure: TokenEndpointFailure = isOAuthErrorCode(json.error)
    ? { kind: "status", status, error: json.error, errorCodes: [] }
    : { kind: "status", status, errorCodes: [] };
  return { kind: "failed", failure };
};

/**
 * No answer to read: a timeout, or a network failure whose cause would be lost
 * to the classifier, so it is named on the log first.
 */
const unansweredFailureOf = (logger: LogPort, unanswered: Unanswered): TokenEndpointFailure => {
  if (unanswered.kind === "timeout") return TIMEOUT;
  logWithoutThrowing(logger, "warn", TRANSPORT_FAILED, { grant: GRANT, cause: unanswered.cause });
  return NETWORK;
};

// ── The mint ─────────────────────────────────────────────────────────────────

export const createHttpRealmAssertionMint = ({ tokenUrl, credentials, http, logger }: RealmAssertionMintHttpDeps): RealmAssertionMint => ({
  mintFederationAssertion: async (agent, capability, signal) => {
    const credential = credentials(agent);
    if (credential === undefined) return err(absentOf(["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"]));
    const requested = federationGrantsFor(capability);
    const classified = (failure: TokenEndpointFailure) => err(classifyTokenEndpointError({ hop: "realm", grant: GRANT, requested, failure }));
    const asked = await askTokenEndpoint(http, tokenUrl, clientCredentialsBody(credential, requested), signal, realmAnswerOf);
    if (!asked.ok) return classified(unansweredFailureOf(logger, asked.error));
    return match(asked.value)
      .with({ kind: "minted" }, ({ assertion }) => inspectFederatedAssertion(assertion, capability))
      .with({ kind: "not-minted" }, ({ status }) => {
        logWithoutThrowing(logger, "warn", ANSWER_UNMINTED, { grant: GRANT, status });
        return err<AppAcquisitionFault>({ kind: "grant-missing", grants: requested });
      })
      .with({ kind: "failed" }, ({ failure }) => classified(failure))
      .with({ kind: "unreadable" }, () => {
        logWithoutThrowing(logger, "warn", ANSWER_UNREADABLE, { grant: GRANT });
        return classified(NETWORK);
      })
      .exhaustive();
  },
});
