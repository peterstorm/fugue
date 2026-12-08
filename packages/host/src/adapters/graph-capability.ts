/**
 * Graph Capability — the concrete operation bodies behind the narrowed handle
 * types (`MailSendHandle` / `SitesReadHandle` / `DynamicsReadHandle`) the
 * capability authority (`capability-authority.ts`) hands a node. Each builder
 * closes over the token that authority acquired (under the capability's
 * admitted mode: the agent's own app token, or a delegated one) PRIVATELY and
 * returns an object exposing ONLY its named operation method — there is NO
 * `client`, `token`, or `apiKey` field on the returned handle, so a node holding
 * one cannot reach the raw bearer credential (SC-007). The token lives solely in
 * the closure that calls the injected transport.
 *
 * Like every authority seam in this package, the HTTP egress is an INJECTED
 * transport (`GraphHttp`), never a hardcoded `fetch`, so the bearer-presentation
 * and 4xx→`downstream-denied` mapping are provable against a call-recording fake
 * with no live network.
 *
 * Error mapping: a Graph authorization status is a settled "no" →
 * `downstream-denied` (kept distinct from `infra-unreachable`); a transport
 * rejection, a throttle or an unexpected status is a reach failure →
 * `infra-unreachable`. The operation methods NEVER throw — they return on the
 * framework Result channel. A denial's `reason`, which the host returns to the
 * caller at 403, carries the status and a bounded upstream code only
 * (`readGraphError`); the upstream message goes to the operator log.
 *
 * @satisfies US7 — the node calls Graph/Dynamics through a narrowly-scoped handle
 *   over the acquired token; no raw client/token is reachable.
 * @satisfies FR-405 — the operation-method/URL narrowing half: the handle
 *   targets the specific Graph resource/operation and only the named operation is
 *   reachable. (The other half — requesting the credential at the Entra token
 *   endpoint, `.default` for an app credential and exactly the capability's
 *   permissions for a delegated one, ADR-0106 — lives in entra-token-endpoint.ts.)
 * @satisfies SC-007 — 0 raw-client and 0 token/key fields reachable from a handle.
 */

import { z } from "zod";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { CatalogScope } from "../domain/capability-catalog.js";
import type { DynamicsOrgHost } from "../domain/dynamics-org-host.js";
import type {
  CatalogHandles,
  DownstreamScope,
  HandleForScope,
  MailSendHandle,
  SitesReadHandle,
  DynamicsReadHandle,
  MailMessage,
  MailSendReceipt,
  SiteContent,
  DynamicsQuery,
  DynamicsResult,
} from "../domain/capability-scope.js";

// ───────────────────────────────────────────────────────────────────────────
// Injected HTTP transport
//
// A minimal request/response surface the operation bodies drive. The bearer
// token is passed explicitly per call (never stored on the transport), so a
// test can assert the acquired token was presented as `Authorization: Bearer …`
// without a `fetch` mock.
// ───────────────────────────────────────────────────────────────────────────

/** A single Graph request — method, absolute URL, bearer token, optional JSON body. */
export interface GraphRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  /** The acquired bearer token — presented as `Authorization: Bearer <token>`. */
  readonly bearer: string;
  /** JSON body for a POST (e.g. the sendMail envelope); absent for a GET. */
  readonly body?: Record<string, unknown>;
}

/** The response shape the operation bodies consume from the transport. */
export interface GraphResponse {
  readonly status: number;
  /** Parsed JSON body (Graph error payload on a 4xx, resource on success). */
  readonly json: Record<string, unknown>;
}

/** The injected Graph HTTP transport — fakeable; never a hardcoded `fetch`. */
export interface GraphHttp {
  readonly request: (req: GraphRequest) => Promise<GraphResponse>;
}

// ───────────────────────────────────────────────────────────────────────────
// Shared response mapping
// ───────────────────────────────────────────────────────────────────────────

/** Microsoft Graph API base. The narrowed handles only ever target sub-paths of this. */
const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/**
 * The Graph and Dataverse error envelope, `{ error: { code, message } }`. Each
 * field is read only when it is a string; anything else in the body is ignored.
 */
const graphErrorBodySchema = z.object({
  error: z.object({
    code: z.string().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
  }),
});

/**
 * An upstream error code the caller may read: a bounded token such as Graph's
 * Authorization_RequestDenied or Dataverse's 0x80040220. A code longer than
 * 64 characters or outside this charset is dropped, so it cannot carry the free
 * text the upstream message does.
 */
const graphErrorCodeSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

/** How much of an upstream code or message the operator log keeps. */
const OPERATOR_TEXT_LIMIT = 500;

const boundedForOperator = (text: string): string =>
  text.length > OPERATOR_TEXT_LIMIT ? `${text.slice(0, OPERATOR_TEXT_LIMIT)}…` : text;

/**
 * What the upstream said about a non-2xx answer: operator detail only. The
 * message can name a tenant, a mailbox, a resource or a policy, so it never
 * reaches the caller.
 */
export interface GraphUpstreamError {
  readonly status: number;
  readonly code?: string;
  readonly message?: string;
}

/** A non-2xx Graph or Dataverse answer, read once: the caller's reason and the operator's record. */
export interface GraphErrorReading {
  /** `Graph denied (HTTP <status>, <code>)`, or `Graph denied (HTTP <status>)` with no bounded code. */
  readonly reason: string;
  readonly upstream: GraphUpstreamError;
}

/** A 2xx: the one answer `runGraph` returns as data and the transport does not log. */
export const isGraphSuccess = (status: number): boolean => status >= 200 && status < 300;

/**
 * Read a non-2xx answer's body (#59). The caller-facing `reason` carries the
 * status and a bounded upstream code, never the upstream message; `upstream`
 * keeps the code and message, each cut to 500 characters, for the operator
 * log. Pure and total over any body.
 */
export const readGraphError = (status: number, json: unknown): GraphErrorReading => {
  const body = graphErrorBodySchema.safeParse(json);
  const { code, message } = body.success ? body.data.error : {};
  const callerCode = graphErrorCodeSchema.safeParse(code);
  return {
    reason: callerCode.success ? `Graph denied (HTTP ${status}, ${callerCode.data})` : `Graph denied (HTTP ${status})`,
    upstream: {
      status,
      ...(code === undefined ? {} : { code: boundedForOperator(code) }),
      ...(message === undefined ? {} : { message: boundedForOperator(message) }),
    },
  };
};

/**
 * Map a settled Graph response status to the framework error channel: the
 * denial/reach split. A 400/401/403 authorization status is a settled
 * `downstream-denied` (kept distinct from `infra-unreachable`), and 429/503
 * throttling is a named reach failure. A 404 is `downstream-denied` too: on a
 * resource-scoped Graph path (e.g. `/sites/<id>`, Sites.Selected) a 404 is an
 * authorization-shaped "no": Graph returns 404 rather than 403 to avoid
 * confirming a resource the caller may not enumerate. The `resource` is the
 * operation's target URL.
 */
const mapGraphError = (
  resource: string,
  res: GraphResponse,
): FrameworkError => {
  if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
    // The caller reads the status and a bounded code; the upstream message is
    // operator detail, logged by the transport (fetch-graph-http.ts).
    return { kind: "downstream-denied", resource, reason: readGraphError(res.status, res.json).reason };
  }
  // Throttling (429) / service-unavailable (503): a retriable reach failure named
  // so operators read the throttle, not a generic "unreachable". Retry unchanged.
  if (res.status === 429 || res.status === 503) {
    return { kind: "infra-unreachable", operation: "downstream", hop: "graph", message: `Graph throttled (HTTP ${res.status})` };
  }
  return {
    kind: "infra-unreachable",
    operation: "downstream",
    hop: "graph",
    message: `Graph unreachable or unexpected status (HTTP ${res.status})`,
  };
};

/**
 * Run one Graph request through the injected transport, translating a transport
 * rejection into `infra-unreachable`. Returns the raw response on a 2xx for the
 * caller to shape, or the mapped error otherwise. NEVER throws.
 */
const runGraph = async (
  http: GraphHttp,
  req: GraphRequest,
  resource: string,
): Promise<Result<GraphResponse, FrameworkError>> => {
  let res: GraphResponse;
  try {
    res = await http.request(req);
  } catch (e) {
    // The transport's own text is operator detail: `infra-unreachable` is a
    // 503, whose message the host logs and does not return to the caller.
    return err({
      kind: "infra-unreachable",
      operation: "downstream",
      hop: "graph",
      message: `Graph transport failure: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (isGraphSuccess(res.status)) return ok(res);
  return err(mapGraphError(resource, res));
};

// ───────────────────────────────────────────────────────────────────────────
// Operation-narrowed handle builders
//
// Each builder takes the app-only token + transport and returns a handle whose
// ONLY own member is the operation method. The token is captured in the closure
// and never exposed — `Object.keys(handle)` is exactly `[operation]` (SC-007).
// ───────────────────────────────────────────────────────────────────────────

/**
 * Build the `sendMail`-only handle for `msgraph:mail.send`, over the acquired
 * token. Targets `/users/{message.from}/sendMail` — NOT `/me/sendMail`: under
 * the code catalog's `app` mode the token is application-permission, for which
 * Graph rejects `/me` unconditionally ("/me request is only valid with
 * delegated authentication flow"). The sender mailbox is the caller-supplied
 * `message.from`; Graph gates which mailboxes the agent may send as
 * (ApplicationAccessPolicy), so a disallowed mailbox surfaces as
 * `downstream-denied`.
 */
export const buildMailSendHandle = (token: string, http: GraphHttp): MailSendHandle => ({
  sendMail: async (message: MailMessage): Promise<Result<MailSendReceipt, FrameworkError>> => {
    const url = `${GRAPH_BASE}/users/${encodeURIComponent(message.from)}/sendMail`;
    const ran = await runGraph(
      http,
      {
        method: "POST",
        url,
        bearer: token,
        body: {
          message: {
            subject: message.subject,
            body: { contentType: "Text", content: message.body },
            toRecipients: [{ emailAddress: { address: message.to } }],
          },
        },
      },
      url,
    );
    if (!ran.ok) return err(ran.error);
    // Graph `sendMail` returns 202 Accepted with no id; synthesise a receipt from
    // the response body's id if present, else a stable accepted marker. This
    // is deliberate best effort: Graph guarantees no message id on a 202, so
    // `"accepted"` is an intentional sentinel, not a recoverable failure.
    const messageId =
      typeof ran.value.json.id === "string" ? ran.value.json.id : "accepted";
    return ok({ messageId });
  },
});

/** Build the `readSite`-only handle for `msgraph:sites.read`, over the acquired token. */
export const buildSitesReadHandle = (token: string, http: GraphHttp): SitesReadHandle => ({
  readSite: async (siteId: string): Promise<Result<SiteContent, FrameworkError>> => {
    const url = `${GRAPH_BASE}/sites/${encodeURIComponent(siteId)}`;
    const ran = await runGraph(http, { method: "GET", url, bearer: token }, url);
    if (!ran.ok) return err(ran.error);
    const title = [ran.value.json.displayName, ran.value.json.name]
      .find((value): value is string => typeof value === "string");
    // A 2xx whose body carries NO usable title is a malformed success, not a
    // half-built one: infra-unreachable, rather than an empty title that reads
    // as a real (blank) site.
    if (title === undefined) {
      return err({
        kind: "infra-unreachable",
        operation: "downstream",
        hop: "graph",
        message: `Graph returned 2xx for site '${siteId}' with no displayName/name`,
      });
    }
    return ok({ siteId, title });
  },
});

/**
 * Build the `read`-only handle for `dynamics:read`, over the acquired token, targeting
 * the configured per-org Dataverse host (FR-042). `orgHost` is the bare host
 * config parsed at boot (`DYNAMICS_ORG_HOST`, e.g. org.crm4.dynamics.com, a
 * DynamicsOrgHost, so never blank or schemed); the Dataverse Web API base
 * is `https://<orgHost>/api/data/v9.2`. The caller (the capability authority)
 * only ever reaches this for a `dynamics:read` scope AFTER the scope gate (`gateAdmitted`)
 * resolved a non-undefined audience, so `orgHost` is always present here — an
 * UNSET host fails closed at the scope gate (zero egress) before construction.
 */
export const buildDynamicsReadHandle = (
  token: string,
  http: GraphHttp,
  orgHost: DynamicsOrgHost,
): DynamicsReadHandle => ({
  read: async (query: DynamicsQuery): Promise<Result<DynamicsResult, FrameworkError>> => {
    // Per-org Dataverse Web API base (FR-042): `https://<DYNAMICS_ORG_HOST>/api/data/v9.2`.
    const base = `https://${orgHost}/api/data/v9.2`;
    const filter = query.filter !== undefined ? `?$filter=${encodeURIComponent(query.filter)}` : "";
    const url = `${base}/${encodeURIComponent(query.entity)}${filter}`;
    const ran = await runGraph(http, { method: "GET", url, bearer: token }, url);
    if (!ran.ok) return err(ran.error);
    const value = ran.value.json.value;
    // A Dataverse collection response always carries a `value` array (possibly
    // empty). Its ABSENCE on a 2xx is a malformed success, not an empty result —
    // map it to infra-unreachable instead of silently returning
    // zero rows, which a caller would read as "the query legitimately matched
    // nothing".
    if (!Array.isArray(value)) {
      return err({
        kind: "infra-unreachable",
        operation: "downstream",
        hop: "graph",
        message: `Dynamics returned 2xx for entity '${query.entity}' with no 'value' array`,
      });
    }
    const rows = value.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object");
    // A non-object row inside an otherwise-2xx `value` array is a PARTIALLY
    // malformed success, as the absent `value` above is. Map it
    // to infra-unreachable rather than silently filtering: a quietly smaller row
    // set would read as "the query legitimately matched fewer records".
    if (rows.length !== value.length) {
      return err({
        kind: "infra-unreachable",
        operation: "downstream",
        hop: "graph",
        message: `Dynamics returned 2xx for entity '${query.entity}' with ${value.length - rows.length} non-object row(s) in 'value'`,
      });
    }
    return ok({ rows });
  },
});

/**
 * Builder dispatch, keyed by the code catalog's keys (`CatalogScope`) and
 * compile-pinned: each entry's return type is exactly that key's catalog
 * handle (`CatalogHandles[K]`), so swapping two builders (e.g. wiring
 * `buildSitesReadHandle` under `"msgraph:mail.send"`) is a compile error, not
 * a node crashing on an undefined method. With `capability-registry.ts`'s
 * assertion (every key's registry entry is `HandleForScope` of its scope, and
 * the registry is `CatalogHandles`), this record is what makes the capability
 * authority's `ScopedCapabilityHandle` cast sound by construction (C6) — the
 * catalog-key→handle correspondence is checked HERE, not asserted in a
 * comment. Adding a key to `CAPABILITY_CATALOG` without an entry here is also
 * a compile error (missing key).
 *
 * Every builder takes `(token, http, dynamicsOrgHost)`. Only the Dataverse
 * builder consults `dynamicsOrgHost` (FR-042 — the per-org Dataverse host); the
 * msgraph builders ignore it (their resource is the fixed Graph host). The
 * uniform arity keeps the compile-pinned record sound while letting the one
 * per-org-targeted builder receive its host.
 *
 * `dynamicsOrgHost` is the boot-parsed `DynamicsOrgHost | undefined` (#73), so
 * it is never blank: the msgraph builders ignore it, and the dynamics builder
 * FAILS CLOSED (throws an internal-invariant error) on `undefined` rather than
 * synthesising `https:///api/data/v9.2`. The capability
 * authority only reaches the dynamics builder AFTER the scope gate (`gateAdmitted`) resolved a non-undefined
 * audience (so the host is present), so the throw is defence-in-depth against a
 * future wiring regression — never the normal path.
 */
const HANDLE_BUILDERS: {
  readonly [K in CatalogScope]: (
    token: string,
    http: GraphHttp,
    dynamicsOrgHost: DynamicsOrgHost | undefined,
  ) => CatalogHandles[K];
} = {
  "msgraph:mail.send": (token, http) => buildMailSendHandle(token, http),
  "msgraph:sites.read": (token, http) => buildSitesReadHandle(token, http),
  "dynamics:read": (token, http, orgHost) => {
    if (orgHost === undefined) {
      // Fail closed: never build a Dataverse handle without a host (which
      // would produce `https:///api/data/v9.2`). The scope gate (`gateAdmitted`)
      // already refuses this with zero egress; reaching here means that gate
      // was bypassed — refuse loudly rather than emit a malformed URL.
      throw new Error("internal-invariant-violated: dynamics:read handle built without DYNAMICS_ORG_HOST");
    }
    return buildDynamicsReadHandle(token, http, orgHost);
  },
};

/**
 * Build the operation-narrowed handle for a parsed scope over the acquired
 * token. Returns exactly `HandleForScope<S>` — a `msgraph:mail.send` scope
 * yields a `MailSendHandle` in the types, pinned by `HANDLE_BUILDERS`. The
 * returned handle exposes ONLY its operation method; the token is unreachable.
 *
 * `dynamicsOrgHost` is the configured per-org Dataverse host (FR-042), consumed
 * ONLY by the `dynamics:read` builder (the msgraph builders ignore it). It is a
 * REQUIRED `DynamicsOrgHost | undefined` parameter — no default that could
 * silently produce `https:///api/data/v9.2`. The capability authority only
 * reaches the dynamics builder after the scope gate (`gateAdmitted`) resolved a non-undefined audience (so the host
 * is present); an `undefined` host fails closed inside `HANDLE_BUILDERS`.
 */
export const buildGraphHandle = <S extends DownstreamScope>(
  scope: S,
  token: string,
  http: GraphHttp,
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): HandleForScope<S> => {
  // The key cast is tautological: the parser is the scope ADT's only
  // constructor, and it builds a scope only from a code-catalog key, so
  // `${provider}:${operation}` is always a `CatalogScope`. The return cast
  // cannot select a mismatched handle — the mapped record above pins each
  // catalog key's builder to that key's handle type at compile time.
  const key = `${scope.provider}:${scope.operation}` as CatalogScope;
  return HANDLE_BUILDERS[key](token, http, dynamicsOrgHost) as HandleForScope<S>;
};
