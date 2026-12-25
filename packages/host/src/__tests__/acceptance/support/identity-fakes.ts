/**
 * Acceptance fakes for the identity contracts (CT-1 to CT-6): network, storage
 * and clock edges ONLY.
 *
 * Here: zero-latency realm-token, Entra-token, Entra-JWKS and Graph transports
 * with request capture; one Entra token endpoint (entraTokenAnswer) recording
 * what each credential was issued for, its values tagged per issue unless a
 * world opts into bare sentinels; a JWKS signer for realm and Entra user tokens; a fake
 * realm signature verifier; setSystemTime clock control; an in-process UDS
 * transport into the worker app; an in-memory RedisPort / HitlRedisPort with
 * SharedInfra; an in-process QueueBackend; recording Bot Framework and webhook
 * transports; a fake Bot Framework token verifier; a capturing audit sink,
 * logger and tracer; and the deployment configuration fixture.
 *
 * NOT here, by design: no fake realm mint, Entra authority, user-token
 * verifier, custody cipher, custody store, capability authority or planner.
 * Those come from composeRunAuthorityWiring, so an acceptance test exercises
 * production's adapters, request bodies and decisions.
 *
 * Every opaque token a fake issues is one of the ledger's sentinels
 * (credential-sentinel.ts), which the FR-022 scan always looks for. Every signed
 * JWT a fake issues carries a sentinel as its jti claim, but its own value
 * differs from that sentinel, so it is recorded in the ledger and the scan looks
 * for it too. A fake that issued any other opaque token would go unscanned.
 */

import { setSystemTime } from "bun:test";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from "jose";
import type { CryptoKey, JWK } from "jose";
import { match } from "ts-pattern";
import { createInMemoryBackend, err, ok } from "@fuguejs/framework";
import type { CapabilityHandle, QueueBackend, Result, Tracer } from "@fuguejs/framework";
import { markSignatureVerified } from "../../../domain/auth.js";
import type { RealmJwtClaims, VerifyRealmJwt } from "../../../domain/auth.js";
import { addDuration, epochMsOf } from "../../../domain/duration.js";
import type { DurationMs, EpochMs, IdentityTransports, JwksTransport } from "../../../domain/run-authority-contract.js";
import type { HttpPost, HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { GraphHttp, GraphRequest, GraphResponse } from "../../../adapters/graph-capability.js";
import type { HitlRedisPort, LogPort, RedisExpiry, RedisPort, RedisValueGuard, SharedInfra } from "../../../ports.js";
import type { UdsTransport } from "../../../supervisor/uds-proxy.js";
import type { BotConnectorPort, ConversationReference, MessageEditPort, PostedMessage, VerifyBotToken } from "../../../hitl/adapters/bot/ports.js";
import type { WebhookHttp } from "../../../hitl/adapters/webhook-notifier.js";
import { fakeInfra } from "../../fixtures/host-boot-fakes.js";
import type { CredentialLedger } from "./credential-sentinel.js";

/**
 * The in-process QueueBackend: delivers each enqueued job to the started
 * worker. The framework's in-memory backend runs jobs only when its queue is
 * drained, so every enqueue here schedules a drain of its queue `delayMs`
 * (default 0) later, on a timer, as a real queue hands a job to its worker
 * outside the producer's call. One queue's drains run one after another, so
 * the worker's concurrency is never multiplied by overlapping drains. A delay
 * defers the drain only, not the job's visibility: an earlier drain of the same
 * queue may deliver a delayed job sooner. Closing the backend cancels every
 * pending drain.
 *
 * Nothing awaits a timer-fired delivery, so a delivery whose drain rejects is
 * kept in `deliveryErrors` rather than left an unhandled rejection a later test
 * could be blamed for, and `close()` rejects with every one of them: the world
 * that owns the backend reports the lost job in its own teardown. A drain its
 * caller started itself rejects to that caller, as before.
 */
export type InProcessQueueBackend = QueueBackend & {
  /** Every timer-fired delivery that failed, in failure order. */
  readonly deliveryErrors: readonly unknown[];
};

/** The in-process backend over `inner` (the framework's in-memory backend unless given). */
export const createInProcessQueueBackend = (inner: QueueBackend = createInMemoryBackend()): InProcessQueueBackend => {
  const drains = new Map<string, Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const deliveryErrors: unknown[] = [];
  let failuresReported = false;
  /** Runs `drain` after the queue's previous drain settles, whatever its outcome (a rejection is its own caller's). */
  const drainInTurn = (name: string, drain: () => Promise<void>): Promise<void> => {
    const next = (drains.get(name) ?? Promise.resolve()).then(drain, drain);
    drains.set(name, next);
    return next;
  };
  return {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      const drain = (): Promise<void> => drainInTurn(name, () => handle.drain());
      return {
        enqueue: async (id, data, enqueueOpts) => {
          await handle.enqueue(id, data, enqueueOpts);
          const timer = setTimeout(() => {
            timers.delete(timer);
            drain().catch((failure: unknown) => {
              deliveryErrors.push(failure);
            });
          }, enqueueOpts?.delayMs ?? 0);
          timers.add(timer);
        },
        drain,
        close: () => handle.close(),
      };
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    deliveryErrors,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await inner.close();
      // Reported once: a repeated close resolves, as the QueueBackend contract has it.
      if (deliveryErrors.length > 0 && !failuresReported) {
        failuresReported = true;
        throw new AggregateError(deliveryErrors, `${deliveryErrors.length} queued job delivery(ies) failed: each job was lost`);
      }
    },
  };
};

// ── JWT signing (realm and Entra user tokens, realm assertions) ──────────────

export type JwtClaims = Readonly<Record<string, unknown>>;

export type JwtSigner = {
  readonly kid: string;
  /** The public JSON Web Key Set a JWKS endpoint publishes for this signer: its key under its kid and each alias kid. */
  readonly jwks: { readonly keys: readonly JWK[] };
  /** Sign `claims` RS256 under this signer's key; `header.kid` overrides the advertised kid. */
  readonly sign: (claims: JwtClaims, header?: { readonly kid?: string }) => Promise<string>;
  /** Verify a token's signature against this signer's public key (no claim policy). */
  readonly verify: (token: string) => Promise<Result<JwtClaims, string>>;
};

/** A signer whose one key is published under its kid and each alias kid, so a token signed under any of them verifies. */
export const createJwtSigner = async (kid: string, aliasKids: readonly string[] = []): Promise<JwtSigner> => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const published = (publishedKid: string): JWK => ({ ...publicJwk, kid: publishedKid, alg: "RS256", use: "sig" });
  return {
    kid,
    jwks: { keys: [kid, ...aliasKids].map(published) },
    sign: (claims, header) =>
      new SignJWT({ ...claims }).setProtectedHeader({ alg: "RS256", typ: "JWT", kid: header?.kid ?? kid }).sign(privateKey),
    verify: async (token) => verifyWith(publicKey, token),
  };
};

const verifyWith = async (publicKey: CryptoKey, token: string): Promise<Result<JwtClaims, string>> => {
  try {
    const { payload } = await jwtVerify(token, publicKey, { algorithms: ["RS256"] });
    return ok(payload);
  } catch (e) {
    return err(e instanceof Error ? e.name : "verification-failed");
  }
};

/**
 * The realm signature verifier at the network edge: checks the signature
 * against the realm signer's key in-process (no JWKS fetch) and brands the
 * claims. The production claim policy (validateRealmJwtClaims) still runs in
 * the auth middleware.
 */
export const createFakeRealmVerifier = (realm: JwtSigner): VerifyRealmJwt => async (token) => {
  const verified = await realm.verify(token);
  return verified.ok
    ? ok(markSignatureVerified(verified.value as unknown as RealmJwtClaims))
    : err({ kind: "invalid", reason: verified.error });
};

// ── Identity transports ──────────────────────────────────────────────────────

/** One form POST a token endpoint received. */
export type CapturedFormPost = { readonly url: string; readonly form: Readonly<Record<string, string>> };

/** A scripted answer for one token request; `undefined` falls through to the default answer. */
export type TokenEndpointScript = (request: CapturedFormPost) => HttpPostResponse | undefined;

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
  /** The Entra requests that were on-behalf-of exchanges. */
  readonly onBehalfOfExchanges: () => readonly CapturedFormPost[];
  /** Realm-token, Entra-token and Graph requests: every token or resource egress (JWKS excluded). */
  readonly tokenEgress: () => number;
};

export const ENTRA_EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";
export const ON_BEHALF_OF_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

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
  readonly issued?: IssuedTokens;
  /** The values the Entra token endpoint issues: tagged per issue (the default), or each kind's bare sentinel. */
  readonly entraCredentials?: EntraCredentialValues;
  /** How the Graph transport answers each request; 200 with an empty body unless given. */
  readonly graphAnswer?: (request: GraphRequest) => GraphResponse;
  readonly script?: { readonly realmToken?: TokenEndpointScript; readonly entraToken?: TokenEndpointScript };
};

const formOf = (url: string, body: string): CapturedFormPost => ({
  url,
  form: Object.fromEntries(new URLSearchParams(body)),
});

const tokenResponse = (json: Record<string, unknown>): HttpPostResponse => ({
  status: 200,
  json: { token_type: "Bearer", expires_in: 3600, ...json },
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
  (options: Pick<IdentityTransportOptions, "ledger" | "realm">) =>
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
    return tokenResponse({ access_token: assertion, expires_in: 300, scope });
  };

/** A form-POST transport that captures each request, then answers it by script or, failing that, by default. */
const capturingTokenEndpoint = (
  captured: CapturedFormPost[],
  scripted: TokenEndpointScript | undefined,
  answer: (request: CapturedFormPost) => HttpPostResponse | Promise<HttpPostResponse>,
): HttpPost => ({
  post: async (url, body) => {
    const request = formOf(url, body);
    captured.push(request);
    return scripted?.(request) ?? (await answer(request));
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
  const issued = options.issued ?? createIssuedTokens();

  const transports: IdentityTransports = {
    realmToken: capturingTokenEndpoint(realmToken, options.script?.realmToken, realmTokenAnswer(options)),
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
    onBehalfOfExchanges: () => entraToken.filter((r) => r.form.requested_token_use === "on_behalf_of"),
    tokenEgress: () => realmToken.length + entraToken.length + graph.length,
  };
};

// ── The Entra token endpoint: each credential names what it was issued for ───

/**
 * What the fake Entra endpoint issued a credential for: one variant per grant
 * and credential kind, each carrying only what that issue names. Client
 * credentials name the client and either the agent identity (fmi_path, T1) or
 * the scope (an app access token); on-behalf-of names the user assertion and
 * its oid; a refresh redeem names the oid of the refresh credential it redeemed.
 */
export type IssuedToken =
  | { readonly grant: "client_credentials"; readonly kind: "t1-token"; readonly value: string; readonly client: string; readonly fmiPath: string }
  | {
      readonly grant: "client_credentials";
      readonly kind: "entra-app-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
    }
  | {
      readonly grant: "on-behalf-of";
      readonly kind: "obo-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
      readonly oid: string | undefined;
      /** The user assertion the credential was issued for. */
      readonly assertion: string;
    }
  | {
      readonly grant: "on-behalf-of";
      readonly kind: "refresh-token";
      readonly value: string;
      readonly client: string;
      readonly oid: string | undefined;
      /** The user assertion the credential was issued for. */
      readonly assertion: string;
    }
  | {
      readonly grant: "refresh";
      readonly kind: "obo-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
      readonly oid: string | undefined;
    }
  | { readonly grant: "refresh"; readonly kind: "redeem-refresh-token"; readonly value: string; readonly client: string; readonly oid: string | undefined };

/** The credential kinds the Entra endpoint issues. */
export type IssuedKind = IssuedToken["kind"];

declare const issuedTokensBrand: unique symbol;

/**
 * Every credential the Entra endpoint issued, by value: read-only to every
 * consumer. Minted only by createIssuedTokens, which keeps the store's writer
 * in this module for entraTokenAnswer, so the endpoint is its only writer.
 */
export type IssuedTokens = ReadonlyMap<string, IssuedToken> & { readonly [issuedTokensBrand]: "IssuedTokens" };

type RecordIssue = (token: IssuedToken) => void;

/** Each store's one writer, reachable only through writerOf, which only entraTokenAnswer calls. */
const issuedTokenWriters = new WeakMap<IssuedTokens, RecordIssue>();

export const createIssuedTokens = (): IssuedTokens => {
  const tokens = new Map<string, IssuedToken>();
  const readOnly: ReadonlyMap<string, IssuedToken> = tokens;
  // The brand's one mint site: the store is the map this module alone writes.
  const store = readOnly as IssuedTokens;
  issuedTokenWriters.set(store, (token) => {
    tokens.set(token.value, token);
  });
  return store;
};

const writerOf = (issued: IssuedTokens): RecordIssue => {
  const write = issuedTokenWriters.get(issued);
  // Unreachable: the brand is minted only by createIssuedTokens, which registers the writer.
  if (write === undefined) throw new Error("an IssuedTokens store createIssuedTokens did not mint");
  return write;
};

/** The credentials of `kind` the Entra endpoint issued to a world, in issue order, narrowed to that kind's variants. */
export const issuedOfKind = <K extends IssuedKind>(
  world: { readonly issued: ReadonlyMap<string, IssuedToken> },
  kind: K,
): readonly Extract<IssuedToken, { readonly kind: K }>[] =>
  [...world.issued.values()].filter((t): t is Extract<IssuedToken, { readonly kind: K }> => t.kind === kind);

/** The values the Entra endpoint issues: `tagged` (`<sentinel>.<serial>`, one per issue) or `bare` (the kind's sentinel itself). */
export type EntraCredentialValues = "tagged" | "bare";

/** A string claim of decoded JWT claims, or undefined when absent or not a string. */
export const stringClaim = (claims: Readonly<Record<string, unknown>>, name: string): string | undefined => {
  const value = claims[name];
  return typeof value === "string" ? value : undefined;
};

/** The `expires_in` every credential the Entra token endpoint issues carries. */
export const ENTRA_EXPIRES_IN_SEC = 3600;

/** Entra's answer to a refresh credential it never issued (AADSTS70000): settled, nothing issued. */
const INVALID_REFRESH_TOKEN: HttpPostResponse = {
  status: 400,
  json: {
    error: "invalid_grant",
    error_description: "AADSTS70000: The provided value for the 'refresh_token' is not valid.",
    error_codes: [70000],
  },
};

/** An Entra token request, classified by its grant: the one grant dispatch the endpoint answers by. */
export type EntraGrantRequest =
  /** Client credentials naming an agent identity in fmi_path: the agent-id blueprint step, yielding T1. */
  | { readonly grant: "t1"; readonly client: string; readonly fmiPath: string }
  /** Client credentials without fmi_path: an app access token for the client and scope. */
  | { readonly grant: "app"; readonly client: string; readonly scope: string | undefined }
  | { readonly grant: "on-behalf-of"; readonly client: string; readonly scope: string | undefined; readonly assertion: string }
  | { readonly grant: "refresh"; readonly client: string; readonly scope: string | undefined; readonly refreshToken: string };

/** The grant a form asks for, or undefined for a request the endpoint answers `invalid_request`. */
export const classifyEntraGrant = (form: CapturedFormPost["form"]): EntraGrantRequest | undefined => {
  const client = form.client_id ?? "";
  if (form.grant_type === "client_credentials") {
    return form.fmi_path !== undefined ? { grant: "t1", client, fmiPath: form.fmi_path } : { grant: "app", client, scope: form.scope };
  }
  if (form.grant_type === ON_BEHALF_OF_GRANT && form.requested_token_use === "on_behalf_of") {
    return { grant: "on-behalf-of", client, scope: form.scope, assertion: form.assertion ?? "" };
  }
  if (form.grant_type === "refresh_token") return { grant: "refresh", client, scope: form.scope, refreshToken: form.refresh_token ?? "" };
  return undefined;
};

type RefreshCredential = Extract<IssuedToken, { readonly kind: "refresh-token" | "redeem-refresh-token" }>;

const isRefreshCredential = (token: IssuedToken | undefined): token is RefreshCredential =>
  token?.kind === "refresh-token" || token?.kind === "redeem-refresh-token";

type Unissued = IssuedToken extends infer T ? (T extends IssuedToken ? Omit<T, "value"> : never) : never;

/**
 * The Entra token endpoint: each credential recorded in the ledger and the
 * issued store under what it was issued for. T1 for a blueprint step, an app
 * access token for client credentials, an access and a refresh credential for
 * the assertion's user on an on-behalf-of exchange, and an access credential
 * plus a new refresh credential (which custody must drop unread, D1) for the
 * refresh credential's user on a redeem. A refresh presenting anything but a
 * refresh credential this endpoint issued is refused `invalid_grant`
 * (AADSTS70000) and issues nothing, so a host presenting the wrong credential
 * cannot pass. `values` picks only what each issue's value is.
 */
export const entraTokenAnswer = (ledger: CredentialLedger, issued: IssuedTokens, values: EntraCredentialValues = "tagged") => {
  let serial = 0;
  const recordIssue = writerOf(issued);
  const issue = (token: Unissued): string => {
    const value = values === "tagged" ? `${ledger.sentinels[token.kind]}.${++serial}` : ledger.sentinels[token.kind];
    ledger.record(token.kind, value);
    recordIssue({ ...token, value });
    return value;
  };
  const answer = (json: Readonly<Record<string, unknown>>): HttpPostResponse => ({
    status: 200,
    json: { token_type: "Bearer", expires_in: ENTRA_EXPIRES_IN_SEC, ...json },
  });
  return (request: CapturedFormPost): HttpPostResponse => {
    const classified = classifyEntraGrant(request.form);
    if (classified === undefined) return { status: 400, json: { error: "invalid_request" } };
    return match(classified)
      .with({ grant: "t1" }, ({ client, fmiPath }) =>
        answer({ access_token: issue({ grant: "client_credentials", kind: "t1-token", client, fmiPath }) }),
      )
      .with({ grant: "app" }, ({ client, scope }) =>
        answer({ access_token: issue({ grant: "client_credentials", kind: "entra-app-access-token", client, scope }) }),
      )
      .with({ grant: "on-behalf-of" }, ({ client, scope, assertion }) => {
        const oid = stringClaim(decodeJwt(assertion), "oid");
        return answer({
          access_token: issue({ grant: "on-behalf-of", kind: "obo-access-token", client, scope, oid, assertion }),
          refresh_token: issue({ grant: "on-behalf-of", kind: "refresh-token", client, oid, assertion }),
        });
      })
      .with({ grant: "refresh" }, ({ client, scope, refreshToken }) => {
        const presented = issued.get(refreshToken);
        if (!isRefreshCredential(presented)) return INVALID_REFRESH_TOKEN;
        const { oid } = presented;
        return answer({
          access_token: issue({ grant: "refresh", kind: "obo-access-token", client, scope, oid }),
          refresh_token: issue({ grant: "refresh", kind: "redeem-refresh-token", client, oid }),
        });
      })
      .exhaustive();
  };
};

// ── Clock ────────────────────────────────────────────────────────────────────

/**
 * Wall-clock control through setSystemTime, so production clocks
 * (`() => epochMsOf(Date.now())`), jose's temporal checks and Redis TTLs in the
 * storage fake all read the same controlled instant. It writes the brands it
 * reads: an instant is set as the EpochMs `now` answers, and the clock advances
 * by a DurationMs, so a seconds value cannot pass where milliseconds are meant.
 */
export type ClockControl = {
  readonly now: () => EpochMs;
  readonly set: (at: EpochMs) => void;
  readonly advance: (by: DurationMs) => void;
  /** Back to the real wall clock. */
  readonly restore: () => void;
};

export const createClockControl = (): ClockControl => {
  const now = (): EpochMs => epochMsOf(Date.now());
  return {
    now,
    set: (at) => {
      setSystemTime(new Date(at));
    },
    advance: (by) => {
      setSystemTime(new Date(addDuration(now(), by)));
    },
    restore: () => {
      setSystemTime();
    },
  };
};

// ── In-process UDS transport into the worker app ─────────────────────────────

export type WorkerFetch = (request: Request) => Response | Promise<Response>;

/** One request the supervisor forwarded, and the worker's answer, exactly as they crossed the socket. */
export type ForwardedExchange = {
  readonly socketPath: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly body: string;
};

export type InProcessUdsTransport = {
  readonly transport: UdsTransport;
  readonly exchanges: readonly ForwardedExchange[];
  /** While false, every connect fails as a refused socket (the worker is down). */
  readonly setReachable: (reachable: boolean) => void;
};

export const createInProcessUdsTransport = (worker: WorkerFetch): InProcessUdsTransport => {
  const exchanges: ForwardedExchange[] = [];
  let reachable = true;
  const transport: UdsTransport = async (socketPath, request) => {
    if (!reachable) return err({ reason: `connect ECONNREFUSED ${socketPath}` });
    const headers = Object.fromEntries(request.headers);
    const response = await worker(request);
    const body = await response.clone().text();
    exchanges.push({
      socketPath,
      method: request.method,
      path: new URL(request.url).pathname,
      headers,
      status: response.status,
      responseHeaders: Object.fromEntries(response.headers),
      body,
    });
    return ok(response);
  };
  return {
    transport,
    exchanges,
    setReachable: (next) => {
      reachable = next;
    },
  };
};

// ── Storage: in-memory Redis ─────────────────────────────────────────────────

type StoredValue = { readonly value: string; readonly expiresAtMs?: number };

/** A RedisPort whose transaction and hash methods are all present, so it is also a HitlRedisPort. */
export type InMemoryRedisPort = RedisPort &
  HitlRedisPort & {
    readonly hGetAll: NonNullable<RedisPort["hGetAll"]>;
    readonly hSet: NonNullable<RedisPort["hSet"]>;
  };

export type InMemoryRedis = {
  readonly redis: InMemoryRedisPort;
  /** Every live string key (optionally under a prefix) with its stored bytes. */
  readonly entries: (prefix?: string) => readonly { readonly key: string; readonly value: string }[];
  /** Whole seconds left on a live key, or undefined for an absent or non-expiring key. */
  readonly ttlSecOf: (key: string) => number | undefined;
};

type StoredHash = { readonly fields: Map<string, string>; expiresAtMs?: number };

type ExpiryOptions = RedisExpiry | { readonly expiresInSec?: number };

/** The in-memory keyspace every command group reads and writes; expired strings are evicted on read. */
type RedisKeyspace = {
  readonly strings: Map<string, StoredValue>;
  readonly hashes: Map<string, StoredHash>;
  readonly sets: Map<string, Set<string>>;
  readonly live: (key: string) => string | undefined;
  readonly put: (key: string, value: string, opts?: ExpiryOptions) => void;
};

const expiryOf = (opts: ExpiryOptions | undefined): number | undefined => {
  if (opts?.expiresInSec !== undefined) return Date.now() + opts.expiresInSec * 1000;
  if (opts !== undefined && "expiresInMs" in opts && opts.expiresInMs !== undefined) return Date.now() + opts.expiresInMs;
  return undefined;
};

const createRedisKeyspace = (): RedisKeyspace => {
  const strings = new Map<string, StoredValue>();
  const live = (key: string): string | undefined => {
    const stored = strings.get(key);
    if (stored === undefined) return undefined;
    if (stored.expiresAtMs !== undefined && stored.expiresAtMs <= Date.now()) {
      strings.delete(key);
      return undefined;
    }
    return stored.value;
  };
  const put = (key: string, value: string, opts?: ExpiryOptions): void => {
    const expiresAtMs = expiryOf(opts);
    strings.set(key, expiresAtMs === undefined ? { value } : { value, expiresAtMs });
  };
  return { strings, hashes: new Map(), sets: new Map(), live, put };
};

const keyCommands = ({ strings, hashes, sets, live, put }: RedisKeyspace): Pick<InMemoryRedisPort, "get" | "set" | "del" | "scan"> => ({
  get: async (key) => ok(live(key) ?? null),
  set: async (key, value, opts) => {
    put(key, value, opts);
    return ok("OK");
  },
  del: async (key, ...more) => {
    const removed = [key, ...more].filter((k) => {
      const had = live(k) !== undefined || hashes.has(k) || sets.has(k);
      strings.delete(k);
      hashes.delete(k);
      sets.delete(k);
      return had;
    });
    return ok(removed.length);
  },
  scan: async (pattern) => {
    const prefix = pattern.replace(/\*$/, "");
    return ok({ cursor: "0", keys: [...strings.keys()].filter((k) => k.startsWith(prefix) && live(k) !== undefined) });
  },
});

const setCommands = ({ sets }: RedisKeyspace): Pick<InMemoryRedisPort, "sAdd" | "sRem" | "sMembers"> => ({
  sAdd: async (key, member) => {
    const set = sets.get(key) ?? new Set<string>();
    const added = set.has(member) ? 0 : 1;
    set.add(member);
    sets.set(key, set);
    return ok(added);
  },
  sRem: async (key, member) => ok(sets.get(key)?.delete(member) === true ? 1 : 0),
  sMembers: async (key) => ok([...(sets.get(key) ?? [])]),
});

type GuardedWrite =
  | "setNx"
  | "compareAndDelete"
  | "compareAndExpire"
  | "setIfValue"
  | "setAllIfValues"
  | "setNxIfPresent";

const guardedWriteCommands = ({ strings, live, put }: RedisKeyspace): Pick<InMemoryRedisPort, GuardedWrite> => ({
  setNx: async (key, value, opts) => {
    if (live(key) !== undefined) return ok(false);
    put(key, value, opts);
    return ok(true);
  },
  compareAndDelete: async (key, expected) => {
    if (live(key) !== expected) return ok(false);
    strings.delete(key);
    return ok(true);
  },
  compareAndExpire: async (key, expected, expiresInSec) => {
    if (live(key) !== expected) return ok(false);
    put(key, expected, { expiresInSec });
    return ok(true);
  },
  setIfValue: async (guardKey, expected, key, value, opts) => {
    if (live(guardKey) !== expected) return ok(false);
    put(key, value, opts);
    return ok(true);
  },
  // One transaction: every write lands, each with its own expiry, or none.
  setAllIfValues: async (guards: readonly RedisValueGuard[], writes) => {
    if (!guards.every((guard) => live(guard.key) === guard.expectedValue)) return ok(false);
    for (const write of writes) put(write.key, write.value, write.opts);
    return ok(true);
  },
  setNxIfPresent: async (guardKey, key, value, opts) => {
    if (live(guardKey) === undefined) return ok("not-present" as const);
    if (live(key) !== undefined) return ok("exists" as const);
    put(key, value, opts);
    return ok("created" as const);
  },
});

const hashCommands = ({ hashes }: RedisKeyspace): Pick<InMemoryRedisPort, "hGetAll" | "hSet"> => {
  /** The live hash at `key`; an expired one is evicted, as Redis deletes it, so a later write starts empty. */
  const liveHash = (key: string): StoredHash | undefined => {
    const hash = hashes.get(key);
    if (hash?.expiresAtMs !== undefined && hash.expiresAtMs <= Date.now()) {
      hashes.delete(key);
      return undefined;
    }
    return hash;
  };
  return {
    hGetAll: async (key) => {
      const hash = liveHash(key);
      return ok(hash === undefined ? {} : Object.fromEntries(hash.fields));
    },
    hSet: async (key, field, value, opts) => {
      const hash = liveHash(key) ?? { fields: new Map<string, string>() };
      hash.fields.set(field, value);
      const expiresAtMs = expiryOf(opts);
      if (expiresAtMs !== undefined) hash.expiresAtMs = expiresAtMs;
      hashes.set(key, hash);
      return ok(undefined);
    },
  };
};

export const createInMemoryRedis = (): InMemoryRedis => {
  const keyspace = createRedisKeyspace();
  const { strings, live } = keyspace;
  return {
    redis: { ...keyCommands(keyspace), ...setCommands(keyspace), ...guardedWriteCommands(keyspace), ...hashCommands(keyspace) },
    entries: (prefix = "") =>
      [...strings.keys()]
        .filter((key) => key.startsWith(prefix))
        .flatMap((key) => {
          const value = live(key);
          return value === undefined ? [] : [{ key, value }];
        }),
    // Redis's TTL rounds the remaining milliseconds to the nearest second, so a
    // TTL read a few wall-clock milliseconds after its write answers what was set.
    ttlSecOf: (key) => {
      const stored = live(key) === undefined ? undefined : strings.get(key);
      return stored?.expiresAtMs === undefined ? undefined : Math.round((stored.expiresAtMs - Date.now()) / 1000);
    },
  };
};

// ── Storage: an observed Redis edge ──────────────────────────────────────────

/** One recorded call through a fake's port: its method name and arguments, as passed. */
export type RecordedCall<M extends string = string, A extends readonly unknown[] = readonly unknown[]> = {
  readonly method: M;
  readonly args: A;
};

/** One call through an observed Redis: any of the port's methods, its arguments as passed. */
export type RedisCall = RecordedCall;

/**
 * Runs around every call through an observed Redis: `proceed` makes the call
 * on the inner port and resolves to its result, which the interceptor returns
 * (or a fault acts on the inner port before or after it).
 */
export type RedisInterceptor = (call: RedisCall, proceed: () => Promise<unknown>) => Promise<unknown>;

/**
 * `inner` behind an interceptor: every method call goes through the interceptor,
 * in call order, with the inner port's own result; every other member is the
 * inner port's. One seam for each acceptance file's call log or one-shot fault.
 */
export const observeRedis = <R extends RedisPort & HitlRedisPort>(inner: R, intercept: RedisInterceptor): R =>
  new Proxy(inner, {
    get: (target, property, receiver) => {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) =>
        intercept({ method: String(property), args }, async () => Reflect.apply(member, target, args) as unknown);
    },
  });

/** A fault armed for one target and spent by the first call it matches. */
export type OneShotFault<T> = {
  readonly arm: (target: T) => void;
  /** The armed target when `matches` holds for it, which disarms the fault; undefined otherwise. */
  readonly fire: (matches: (target: T) => boolean) => T | undefined;
};

export const oneShotFault = <T>(): OneShotFault<T> => {
  let armed: { readonly target: T } | undefined;
  return {
    arm: (target) => {
      armed = { target };
    },
    fire: (matches) => {
      if (armed === undefined || !matches(armed.target)) return undefined;
      const { target } = armed;
      armed = undefined;
      return target;
    },
  };
};

/**
 * The capabilities the acceptance DAGs pass through rather than have brokered:
 * the built-in `http`, a `crm` operation outside every brokered namespace, and
 * `msgraph:mail.send` on an unbrokered host. A run checks at its start that
 * each one resolves to a static client, so the host wires one per name.
 */
const PASS_THROUGH_CAPABILITIES: readonly string[] = ["http", "crm:accounts.read", "msgraph:mail.send"];

/**
 * A static client that answers nothing: it satisfies the run-start capability
 * check for a requirement whose node never calls it. Capability names are an
 * open registry keyed by string (ADR-0051), so the handle is typed by the cast.
 */
const inertCapability = (name: string): CapabilityHandle => ({ name, client: {} }) as unknown as CapabilityHandle;

/**
 * SharedInfra over the in-memory Redis, logging and tracing into the capturing
 * sinks, with an inert static client for each pass-through capability.
 */
export const createSharedInfra = (deps: {
  readonly redis: RedisPort;
  readonly logger: LogPort;
  readonly tracer: Tracer;
}): SharedInfra => ({
  ...fakeInfra(deps.redis),
  logger: deps.logger,
  tracer: deps.tracer,
  capabilities: PASS_THROUGH_CAPABILITIES.map(inertCapability),
});

// ── Notifier transports and the bot token verifier ───────────────────────────

export type RecordingBotConnector = BotConnectorPort & MessageEditPort & {
  readonly edited: readonly { readonly message: PostedMessage; readonly activity: unknown }[];
  readonly sent: readonly { readonly ref: ConversationReference; readonly activity: unknown }[];
};

export const createRecordingBotConnector = (): RecordingBotConnector => {
  const sent: { readonly ref: ConversationReference; readonly activity: unknown }[] = [];
  const edited: { readonly message: PostedMessage; readonly activity: unknown }[] = [];
  return {
    sent,
    edited,
    editMessage: async (message, activity) => {
      edited.push({ message, activity });
      return ok(undefined);
    },
    sendToConversation: async (ref, activity) => {
      sent.push({ ref, activity });
      return ok(undefined);
    },
  };
};

export type RecordingWebhookHttp = WebhookHttp & {
  readonly posted: readonly { readonly url: string; readonly body: unknown }[];
};

const parseJsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export const createRecordingWebhookHttp = (status = 200): RecordingWebhookHttp => {
  const posted: { readonly url: string; readonly body: unknown }[] = [];
  return {
    posted,
    post: async (url, jsonBody) => {
      posted.push({ url, body: parseJsonOrText(jsonBody) });
      return { status };
    },
  };
};

/** Accepts exactly `Bearer <acceptedToken>`; anything else is an invalid Bot Framework token. */
export const createFakeVerifyBotToken = (acceptedToken: string): VerifyBotToken => async (authHeader) =>
  authHeader === `Bearer ${acceptedToken}` ? ok(undefined) : err({ kind: "invalid", reason: "not the accepted bot token" });

// ── Capturing logger, tracer and audit sink ──────────────────────────────────

export type CapturedLogLine = {
  readonly level: "info" | "warn" | "error";
  readonly msg: string;
  readonly data?: Record<string, unknown>;
};

export type CapturingLogger = LogPort & { readonly lines: readonly CapturedLogLine[] };

export const createCapturingLogger = (): CapturingLogger => {
  const lines: CapturedLogLine[] = [];
  const at = (level: CapturedLogLine["level"]) => (msg: string, data?: Record<string, unknown>) => {
    lines.push(data === undefined ? { level, msg } : { level, msg, data });
  };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
};

export type CapturedSpan = { readonly name: string; readonly spanType: string };

export type CapturingTracer = Tracer & { readonly spans: readonly CapturedSpan[] };

export const createCapturingTracer = (): CapturingTracer => {
  const spans: CapturedSpan[] = [];
  return {
    spans,
    withSpan: async (name, spanType, fn) => {
      spans.push({ name, spanType });
      return fn();
    },
  };
};

/** The audit channel's levels: the wiring's audit port is a LogPort (CT-2's AuditPort brands one). */
type AuditLevel = keyof LogPort;

/**
 * One call the audit sink received, typed by the production audit port: a
 * LogPort level, its message (the record's tag, e.g. `hitl-decision`) and its
 * structured payload. A drift in that port's shape fails to compile here.
 */
export type AuditCall = RecordedCall<AuditLevel, Readonly<Parameters<LogPort[AuditLevel]>>>;

/** An audit sink recording every call on the wiring's audit channel, a LogPort, in call order. */
export type CapturingAuditSink = {
  readonly sink: LogPort;
  readonly records: readonly AuditCall[];
};

export const createCapturingAuditSink = (): CapturingAuditSink => {
  const records: AuditCall[] = [];
  const at =
    (method: AuditLevel): LogPort[AuditLevel] =>
    (...args) => {
      records.push({ method, args });
    };
  return { sink: { info: at("info"), warn: at("warn"), error: at("error") }, records };
};

/**
 * The structured payload of an audit record tagged `tag`, or undefined for any
 * other record. The production audit channel writes each record as one LogPort
 * call whose message is its tag and whose data is its payload
 * (`audit.info("hitl-decision", payload)`), so the message alone decides. A
 * tagged record without data answers `{}`, which no record schema accepts.
 */
export const auditPayloadTagged = (call: AuditCall, tag: string): Readonly<Record<string, unknown>> | undefined => {
  const [message, payload] = call.args;
  return message === tag ? (payload ?? {}) : undefined;
};

// ── Deployment configuration ─────────────────────────────────────────────────

/** A deployment's identity configuration, described by meaning; `identityDeploymentEnv` spells it as host env. */
export type IdentityDeployment = {
  readonly adminToken: string;
  /** The realm; absent → an unbrokered host (no realm JWT path, no capability brokering). */
  readonly realm?: { readonly issuer: string; readonly audience: string; readonly tokenUrl: string };
  /** DAG id → agent client id (AGENT_CLIENT_MAP). */
  readonly agentClientMap: Readonly<Record<string, string>>;
  /** Agent client id → its realm client credentials (KEYCLOAK_AGENT_CLIENT_CREDENTIALS). */
  readonly agentClientCredentials: Readonly<Record<string, { readonly clientId: string; readonly clientSecret: string }>>;
  /** Agent client id → the `<provider>:<operation>` scopes the realm assigns it (AGENT_CLIENT_SCOPES); absent stays unset. */
  readonly agentClientScopes?: Readonly<Record<string, readonly string[]>>;
  /** The Entra leg; absent → dark. A model left undefined is an unset ENTRA_IDENTITY_MODEL. */
  readonly entra?: {
    readonly tenant: string;
    readonly model?: "agent-id" | "app-registration";
    /** Agent client id → its own Agent ID blueprint's client id (ENTRA_AGENT_BLUEPRINTS). */
    readonly blueprints?: Readonly<Record<string, string>>;
    /** Agent client id → its Entra identity (application) id (ENTRA_AGENT_IDENTITIES). */
    readonly agentIdentities: Readonly<Record<string, string>>;
  } | undefined;
  /** The delegation leg's keys; each one left undefined stays unset. */
  readonly delegation?: {
    readonly custodyKeys?: "generated";
    readonly clients?: readonly string[] | undefined;
    readonly scope?: string | undefined;
  };
};

/** A DELEGATED_CUSTODY_KEYS value: the active kid and one fresh base64 32-byte key. */
export const generatedCustodyKeyring = (): string =>
  JSON.stringify({
    active: "k1",
    keys: { k1: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") },
  });

const BASE_HOST_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://github.com/test/dags.git",
  DAGS_LOCAL_PATH: "/tmp/test-dags",
  REDIS_URL: "redis://localhost:6379",
  PORT: "8080",
  DAGS_POLL_INTERVAL_MS: "60000",
  REDIS_PROBE_INTERVAL_MS: "60000",
  LLM_PROVIDER: "anthropic",
  ANTHROPIC_API_KEY: "test-key",
};

const definedEntries = (record: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(record).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** The host env a deployment is configured by, for the production config parser. */
export const identityDeploymentEnv = (deployment: IdentityDeployment): Record<string, string> =>
  definedEntries({
    ...BASE_HOST_ENV,
    ADMIN_TOKEN: deployment.adminToken,
    REALM_JWT_ISSUER: deployment.realm?.issuer,
    REALM_JWT_AUDIENCE: deployment.realm?.audience,
    KEYCLOAK_TOKEN_URL: deployment.realm?.tokenUrl,
    AGENT_CLIENT_MAP: JSON.stringify(deployment.agentClientMap),
    KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify(deployment.agentClientCredentials),
    AGENT_CLIENT_SCOPES: deployment.agentClientScopes === undefined ? undefined : JSON.stringify(deployment.agentClientScopes),
    ENTRA_TENANT_ID: deployment.entra?.tenant,
    ENTRA_IDENTITY_MODEL: deployment.entra?.model,
    ENTRA_AGENT_BLUEPRINTS: deployment.entra?.blueprints === undefined ? undefined : JSON.stringify(deployment.entra.blueprints),
    ENTRA_AGENT_IDENTITIES: deployment.entra === undefined ? undefined : JSON.stringify(deployment.entra.agentIdentities),
    DELEGATED_CUSTODY_KEYS: deployment.delegation?.custodyKeys === "generated" ? generatedCustodyKeyring() : undefined,
    DELEGATED_CLIENT_APPS: deployment.delegation?.clients?.join(","),
    DELEGATED_SCOPE: deployment.delegation?.scope,
  });
