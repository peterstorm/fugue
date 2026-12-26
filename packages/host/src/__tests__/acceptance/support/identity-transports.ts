/**
 * The identity stack's network edges, faked: zero-latency realm-token,
 * Entra-token, Entra-JWKS and Graph transports with request capture.
 *
 * No fake here or beside it stands in for a realm mint, Entra authority,
 * user-token verifier, custody cipher, custody store, capability authority or
 * planner. Those come from composeRunAuthorityWiring, so an acceptance test
 * exercises production's adapters, request bodies and decisions.
 *
 * Every signed JWT a fake issues carries a sentinel as its jti claim, but its
 * own value differs from that sentinel, so it is recorded in the ledger and the
 * FR-022 scan looks for it too.
 */

import type { IdentityTransports, JwksTransport } from "../../../domain/run-authority-contract.js";
import type { HttpPost, HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { GraphHttp, GraphRequest, GraphResponse } from "../../../adapters/graph-capability.js";
import type { CredentialLedger } from "./credential-sentinel.js";
import { createIssuedTokens, entraTokenAnswer } from "./entra-token-endpoint.js";
import type { EntraCredentialValues, IssuedTokens, CapturedFormPost } from "./entra-token-endpoint.js";
import type { JwtSigner } from "./jwt-signer.js";

/** A transport that never answered: the request timed out, or the network failed. */
type TransportRejection = { readonly reject: "timeout" | "network" };

/** A scripted answer for one token request, or its transport's rejection; `undefined` falls through to the default answer. */
export type TokenEndpointScript = (request: CapturedFormPost) => HttpPostResponse | TransportRejection | undefined;

export type IdentityRequests = {
  readonly realmToken: readonly CapturedFormPost[];
  readonly entraToken: readonly CapturedFormPost[];
  readonly entraJwks: readonly string[];
  readonly graph: readonly GraphRequest[];
};

export type IdentityTransportFakes = {
  /** The transports composeRunAuthorityWiring takes, as instantly-answering fakes. */
  readonly transports: IdentityTransports;
  readonly requests: IdentityRequests;
  /** Every credential the Entra token endpoint issued, keyed by its value: what it was issued for. */
  readonly issued: IssuedTokens;
  /** Every assertion the realm token endpoint issued by its default answer, in order. */
  readonly realmAssertions: readonly string[];
  /** The Entra requests that were on-behalf-of exchanges. */
  readonly onBehalfOfExchanges: () => readonly CapturedFormPost[];
  /** Realm-token, Entra-token and Graph requests: every token or resource egress (JWKS excluded). */
  readonly tokenEgress: () => number;
};

export const ENTRA_EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";

/** Entra's v2.0 signing-key URL for a tenant. */
export const entraJwksUrl = (tenant: string): string => `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`;

export type IdentityTransportOptions = {
  readonly ledger: CredentialLedger;
  readonly realm: { readonly issuer: string; readonly signer: JwtSigner };
  /** The Entra tenants whose JWKS URL publishes this signer's keys. */
  readonly entra: { readonly tenants: readonly string[]; readonly signer: JwtSigner };
  /**
   * The issued-credential store the Entra token endpoint writes and redeems
   * refresh credentials against: a fresh one unless a rebooted host shares an
   * earlier host's, so a refresh credential issued before the reboot still redeems.
   */
  readonly issued?: IssuedTokens | undefined;
  /** The values the Entra token endpoint issues: tagged per issue (the default), or each kind's bare sentinel. */
  readonly entraCredentials?: EntraCredentialValues;
  /** How the Graph transport answers each request; 200 with an empty body unless given. */
  readonly graphAnswer?: ((request: GraphRequest) => GraphResponse) | undefined;
  readonly script?: { readonly realmToken?: TokenEndpointScript; readonly entraToken?: TokenEndpointScript } | undefined;
};

const formOf = (url: string, body: string): CapturedFormPost => ({
  url,
  form: Object.fromEntries(new URLSearchParams(body)),
});

const nowSec = (): number => Math.floor(Date.now() / 1000);

/**
 * The kid the realm signs its client-credentials assertions under, apart from
 * the kid of the realm user tokens it issues. Under one kid both tokens would
 * share their JWT header segment, so an assertion legitimately presented to
 * Entra would read as the inbound user bearer to the credential scan. The
 * realm signer publishes its key under this kid too (createAcceptanceSigners).
 */
export const REALM_ASSERTION_KID = "realm-assertion-key";

/** A realm token endpoint answering client_credentials, scope "entra-exchange <capability>", with an RS256 assertion whose aud and scope carry exactly what the realm granted (AD-4). */
const realmTokenAnswer =
  (options: Pick<IdentityTransportOptions, "ledger" | "realm">, issued: string[]) =>
  async (request: CapturedFormPost): Promise<HttpPostResponse> => {
    if (request.form.grant_type !== "client_credentials") {
      return { status: 400, json: { error: "unsupported_grant_type" } };
    }
    const scope = request.form.scope ?? "";
    const assertion = await options.realm.signer.sign(
      {
        iss: options.realm.issuer,
        aud: scope.split(" ").includes("entra-exchange") ? [ENTRA_EXCHANGE_AUDIENCE] : ["account"],
        azp: request.form.client_id,
        sub: `service-account-${request.form.client_id ?? "unknown"}`,
        scope,
        iat: nowSec(),
        exp: nowSec() + 300,
        jti: options.ledger.sentinels["realm-assertion"],
      },
      { kid: REALM_ASSERTION_KID },
    );
    options.ledger.record("realm-assertion", assertion);
    issued.push(assertion);
    return { status: 200, json: { token_type: "Bearer", access_token: assertion, expires_in: 300, scope } };
  };

const rejectionError = ({ reject }: TransportRejection): Error =>
  reject === "timeout" ? new DOMException("The operation was aborted due to timeout", "TimeoutError") : new TypeError("fetch failed");

/** A form-POST transport that captures each request, then answers or rejects it by script or, failing that, answers by default. */
const capturingTokenEndpoint = (
  captured: CapturedFormPost[],
  scripted: TokenEndpointScript | undefined,
  answer: (request: CapturedFormPost) => HttpPostResponse | Promise<HttpPostResponse>,
): HttpPost => ({
  post: async (url, body) => {
    const request = formOf(url, body);
    captured.push(request);
    const scriptedAnswer = scripted?.(request);
    if (scriptedAnswer === undefined) return answer(request);
    if ("reject" in scriptedAnswer) throw rejectionError(scriptedAnswer);
    return scriptedAnswer;
  },
});

/** Entra's signing-key endpoint: publishes the signer's keys at each configured tenant's URL, 404 elsewhere. */
const capturingEntraJwks =
  (captured: string[], entra: IdentityTransportOptions["entra"]): JwksTransport =>
  async (url) => {
    captured.push(url);
    const published = entra.tenants.some((tenant) => entraJwksUrl(tenant) === url);
    return published ? { status: 200, json: entra.signer.jwks } : { status: 404, json: {} };
  };

/** The Graph transport: captures each request, then answers it by `answer`. */
const capturingGraph = (captured: GraphRequest[], answer: (request: GraphRequest) => GraphResponse): GraphHttp => ({
  request: async (req) => {
    captured.push(req);
    return answer(req);
  },
});

const EMPTY_GRAPH_ANSWER = (): GraphResponse => ({ status: 200, json: {} });

export const createIdentityTransports = (options: IdentityTransportOptions): IdentityTransportFakes => {
  const realmToken: CapturedFormPost[] = [];
  const entraToken: CapturedFormPost[] = [];
  const entraJwks: string[] = [];
  const graph: GraphRequest[] = [];
  const realmAssertions: string[] = [];
  const issued = options.issued ?? createIssuedTokens();

  const transports: IdentityTransports = {
    realmToken: capturingTokenEndpoint(realmToken, options.script?.realmToken, realmTokenAnswer(options, realmAssertions)),
    entraToken: capturingTokenEndpoint(
      entraToken,
      options.script?.entraToken,
      entraTokenAnswer(options.ledger, issued, options.entraCredentials ?? "tagged"),
    ),
    entraJwks: capturingEntraJwks(entraJwks, options.entra),
    graph: capturingGraph(graph, options.graphAnswer ?? EMPTY_GRAPH_ANSWER),
  };

  return {
    transports,
    requests: { realmToken, entraToken, entraJwks, graph },
    issued,
    realmAssertions,
    onBehalfOfExchanges: () => entraToken.filter((r) => r.form.requested_token_use === "on_behalf_of"),
    tokenEgress: () => realmToken.length + entraToken.length + graph.length,
  };
};
