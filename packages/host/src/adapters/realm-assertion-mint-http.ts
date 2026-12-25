/**
 * The HTTP RealmAssertionMint: an agent's federation assertion from the realm
 * token endpoint (AD-4).
 *
 * Every request is client_credentials as the agent's own realm client, with
 * `scope="entra-exchange <capability>"` and no `audience`: the realm, as policy
 * decision point, is asked for both grants on every mint, and no user token is
 * ever exchanged (FR-001, FR-003). Outcomes:
 *
 *   - no KEYCLOAK_AGENT_CLIENT_CREDENTIALS entry → unconfigured{absent}, zero egress;
 *   - a 2xx assertion → inspectFederatedAssertion, so a missing grant or audience
 *     is grant-missing before any Entra egress;
 *   - a 2xx without a usable access_token → grant-missing naming every grant, logged;
 *   - any non-2xx or transport failure → classifyTokenEndpointError;
 *   - the caller's signal aborted → `timeout`.
 *
 * The answer is wire data: a non-object body has no fields; an answer with no
 * readable status is a `network` failure. The mint never rejects. Failures the
 * classifier cannot tell from an outage are logged first, without body or message
 * text; only the OAuth error code is read from an error body, and the client
 * secret appears only in the request body (FR-022, NFR-014).
 */

import { err } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import type { AppAcquisitionFault, FederationGrant, TokenEndpointFailure } from "../domain/capability-authority-contract.js";
import { inspectFederatedAssertion } from "../domain/federated-assertion.js";
import { isOAuthErrorCode } from "../domain/oauth-error-code.js";
import type { RealmAssertionMint } from "../domain/port/realm-assertion-mint.js";
import type { AdmittedCapability, TokenEndpointTransport } from "../domain/run-authority-contract.js";
import type { NonEmptyArray } from "../domain/primitives.js";
import { classifyTokenEndpointError } from "../domain/token-endpoint-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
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
  readonly logger: LogPort;
};

/** Scope order: the Entra exchange, then the capability. */
const federationGrantsFor = (capability: AdmittedCapability): NonEmptyArray<FederationGrant> => [
  { kind: "entra-exchange" },
  { kind: "capability", capability },
];

const scopeTokenOf = (grant: FederationGrant): string => (grant.kind === "entra-exchange" ? "entra-exchange" : grant.capability.name);

/** No audience and no subject: only the agent's client and both grants as scope. */
const clientCredentialsBody = (credential: KeycloakClientCredential, grants: NonEmptyArray<FederationGrant>): string =>
  new URLSearchParams({
    grant_type: "client_credentials",
    client_id: credential.clientId,
    client_secret: credential.clientSecret,
    scope: grants.map(scopeTokenOf).join(" "),
  }).toString();

type RealmAnswer =
  | { readonly kind: "minted"; readonly assertion: string }
  | { readonly kind: "not-minted"; readonly status: number }
  | { readonly kind: "failed"; readonly failure: TokenEndpointFailure }
  | { readonly kind: "unreadable" };

const UNREADABLE: RealmAnswer = { kind: "unreadable" };

const TIMEOUT: TokenEndpointFailure = { kind: "timeout" };
const NETWORK: TokenEndpointFailure = { kind: "network" };

const GRANT = "client_credentials";

const ANSWER_UNREADABLE = "realm-token-answer-unreadable";
const ANSWER_UNMINTED = "realm-token-answer-unminted";
const TRANSPORT_FAILED = "realm-token-transport-failed";

/** A minted answer has no `error`. A non-object body or empty access_token reads as absent; a non-numeric status fails the parse. */
const realmResponseSchema = z.object({
  status: z.number(),
  json: z.object({ access_token: z.string().min(1).optional().catch(undefined), error: z.unknown().optional() }).catch({}),
});

/** The realm answers no AADSTS codes, so a failure carries only status and OAuth error code. */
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

/** A network failure's cause is lost to the classifier, so it is logged first. */
const unansweredFailureOf = (logger: LogPort, unanswered: Unanswered): TokenEndpointFailure => {
  if (unanswered.kind === "timeout") return TIMEOUT;
  logWithoutThrowing(logger, "warn", TRANSPORT_FAILED, { grant: GRANT, cause: unanswered.cause });
  return NETWORK;
};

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
