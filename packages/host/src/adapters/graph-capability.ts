/**
 * The operation bodies behind the narrowed handle types (`MailSendHandle`,
 * `SitesReadHandle`, `DynamicsReadHandle`) the capability authority hands a node.
 * Each builder closes over the acquired token and exposes only its operation
 * method: no `client`, `token` or `apiKey` field is reachable (SC-007). Egress is
 * the injected `GraphHttp` transport, never a hardcoded `fetch`.
 *
 * Error mapping: an authorization status is `downstream-denied`; a transport
 * rejection, throttle or unexpected status is `infra-unreachable`. Operations
 * never throw. A denial's `reason`, returned to the caller at 403, carries the
 * service, the status and a bounded upstream code only; the upstream message
 * goes to the operator log.
 *
 * @satisfies US7 — the node calls Graph/Dynamics through a narrowly-scoped handle.
 * @satisfies FR-405 — the operation/URL narrowing half (the token-request half,
 *   ADR-0106, lives in entra-token-endpoint.ts).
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

/** A single Graph request. The bearer is passed per call, never stored on the transport. */
export interface GraphRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  /** Presented as `Authorization: Bearer <token>`. */
  readonly bearer: string;
  readonly body?: Record<string, unknown>;
}

export interface GraphResponse {
  readonly status: number;
  readonly json: Record<string, unknown>;
}

export interface GraphHttp {
  readonly request: (req: GraphRequest) => Promise<GraphResponse>;
}

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/** Who answered, as an error names it: `dynamics:read` asks Dataverse, the other scopes Graph. */
type DownstreamService = "Graph" | "Dataverse";

/** The Graph and Dataverse error envelope, `{ error: { code, message } }`; non-string fields are ignored. */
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

/** A non-2xx Graph or Dataverse answer, read once: what the caller may read and the operator's record. */
export interface GraphErrorReading {
  /** `denied (HTTP <status>, <code>)`, or `denied (HTTP <status>)` with no bounded code. */
  readonly refusal: string;
  readonly upstream: GraphUpstreamError;
}

/** A 2xx: the one answer `runGraph` returns as data and the transport does not log. */
export const isGraphSuccess = (status: number): boolean => status >= 200 && status < 300;

/**
 * Read a non-2xx answer's body (#59). The caller-facing `refusal` carries the
 * status and a bounded code, never the upstream message; `upstream` keeps both,
 * cut to 500 characters, for the operator log.
 */
export const readGraphError = (status: number, json: unknown): GraphErrorReading => {
  const body = graphErrorBodySchema.safeParse(json);
  // unread-failure: a body in another shape leaves the status alone to report
  const { code, message } = body.success ? body.data.error : {};
  const callerCode = graphErrorCodeSchema.safeParse(code);
  return {
    refusal: callerCode.success ? `denied (HTTP ${status}, ${callerCode.data})` : `denied (HTTP ${status})`,
    upstream: {
      status,
      ...(code === undefined ? {} : { code: boundedForOperator(code) }),
      ...(message === undefined ? {} : { message: boundedForOperator(message) }),
    },
  };
};

const graphUnreachable = (message: string): FrameworkError => ({
  kind: "infra-unreachable",
  operation: "downstream",
  hop: "graph",
  message,
});

/**
 * The denial/reach split. 400/401/403 are `downstream-denied`, and so is 404:
 * on a resource-scoped path (`/sites/<id>`, Sites.Selected) Graph answers 404
 * rather than 403 to avoid confirming a resource the caller may not enumerate.
 * 429/503 are a named throttle.
 */
const mapGraphError = (
  service: DownstreamService,
  resource: string,
  res: GraphResponse,
): FrameworkError => {
  if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
    // The upstream message is logged by the transport (fetch-graph-http.ts).
    return { kind: "downstream-denied", resource, reason: `${service} ${readGraphError(res.status, res.json).refusal}` };
  }
  if (res.status === 429 || res.status === 503) return graphUnreachable(`${service} throttled (HTTP ${res.status})`);
  return graphUnreachable(`${service} unreachable or unexpected status (HTTP ${res.status})`);
};

/** One request to `service`: the raw 2xx response for the caller to shape, or the mapped error. Never throws. */
const runGraph = async (
  http: GraphHttp,
  service: DownstreamService,
  req: GraphRequest,
): Promise<Result<GraphResponse, FrameworkError>> => {
  let res: GraphResponse;
  try {
    res = await http.request(req);
  } catch (e) {
    // `infra-unreachable` is a 503, whose message the host logs and does not return.
    return err(graphUnreachable(`${service} transport failure: ${e instanceof Error ? e.message : String(e)}`));
  }
  if (isGraphSuccess(res.status)) return ok(res);
  return err(mapGraphError(service, req.url, res));
};

// Each handle's only own member is its operation: `Object.keys(handle)` is exactly `[operation]` (SC-007).

/**
 * `msgraph:mail.send`. Targets `/users/{message.from}/sendMail`, not `/me`: Graph
 * rejects `/me` for an application-permission token. Graph gates which mailboxes
 * the agent may send as (ApplicationAccessPolicy): a disallowed one is `downstream-denied`.
 */
export const buildMailSendHandle = (token: string, http: GraphHttp): MailSendHandle => ({
  sendMail: async (message: MailMessage): Promise<Result<MailSendReceipt, FrameworkError>> => {
    const url = `${GRAPH_BASE}/users/${encodeURIComponent(message.from)}/sendMail`;
    const ran = await runGraph(
      http,
      "Graph",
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
    );
    if (!ran.ok) return err(ran.error);
    // Graph guarantees no message id on its 202: `"accepted"` is an intentional sentinel.
    const messageId =
      typeof ran.value.json.id === "string" ? ran.value.json.id : "accepted";
    return ok({ messageId });
  },
});

/** `msgraph:sites.read`. */
export const buildSitesReadHandle = (token: string, http: GraphHttp): SitesReadHandle => ({
  readSite: async (siteId: string): Promise<Result<SiteContent, FrameworkError>> => {
    const url = `${GRAPH_BASE}/sites/${encodeURIComponent(siteId)}`;
    const ran = await runGraph(http, "Graph", { method: "GET", url, bearer: token });
    if (!ran.ok) return err(ran.error);
    const title = [ran.value.json.displayName, ran.value.json.name]
      .find((value): value is string => typeof value === "string");
    // A 2xx with no usable title is a malformed success, not a blank site.
    if (title === undefined) return err(graphUnreachable(`Graph returned 2xx for site '${siteId}' with no displayName/name`));
    return ok({ siteId, title });
  },
});

/** `dynamics:read`, against the per-org Dataverse Web API `https://<orgHost>/api/data/v9.2` (FR-042). */
export const buildDynamicsReadHandle = (
  token: string,
  http: GraphHttp,
  orgHost: DynamicsOrgHost,
): DynamicsReadHandle => ({
  read: async (query: DynamicsQuery): Promise<Result<DynamicsResult, FrameworkError>> => {
    const base = `https://${orgHost}/api/data/v9.2`;
    const filter = query.filter !== undefined ? `?$filter=${encodeURIComponent(query.filter)}` : "";
    const url = `${base}/${encodeURIComponent(query.entity)}${filter}`;
    const ran = await runGraph(http, "Dataverse", { method: "GET", url, bearer: token });
    if (!ran.ok) return err(ran.error);
    const value = ran.value.json.value;
    // A Dataverse collection always carries `value`; its absence on a 2xx is a
    // malformed success, never "matched nothing".
    if (!Array.isArray(value)) {
      return err(graphUnreachable(`Dataverse returned 2xx for entity '${query.entity}' with no 'value' array`));
    }
    const rows = value.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object");
    // Likewise a non-object row: a quietly smaller row set would read as fewer matches.
    if (rows.length !== value.length) {
      return err(
        graphUnreachable(
          `Dataverse returned 2xx for entity '${query.entity}' with ${value.length - rows.length} non-object row(s) in 'value'`,
        ),
      );
    }
    return ok({ rows });
  },
});

/**
 * Builder dispatch, compile-pinned: each entry returns exactly its catalog key's
 * handle (`CatalogHandles[K]`), so a swapped or missing builder is a compile
 * error. With `capability-registry.ts`'s assertion this makes the capability
 * authority's `ScopedCapabilityHandle` cast sound by construction (C6).
 * Only the Dataverse builder reads `dynamicsOrgHost` (FR-042).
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
      // gateAdmitted refuses this with zero egress; reaching here means it was
      // bypassed, so refuse loudly rather than emit `https:///api/data/v9.2`.
      throw new Error("internal-invariant-violated: dynamics:read handle built without DYNAMICS_ORG_HOST");
    }
    return buildDynamicsReadHandle(token, http, orgHost);
  },
};

/** The operation-narrowed handle for a parsed scope, exactly `HandleForScope<S>` (pinned by `HANDLE_BUILDERS`). */
export const buildGraphHandle = <S extends DownstreamScope>(
  scope: S,
  token: string,
  http: GraphHttp,
  dynamicsOrgHost: DynamicsOrgHost | undefined,
): HandleForScope<S> => {
  // The scope parser builds a scope only from a catalog key, so the key cast is
  // tautological; HANDLE_BUILDERS pins the return cast.
  const key = `${scope.provider}:${scope.operation}` as CatalogScope;
  return HANDLE_BUILDERS[key](token, http, dynamicsOrgHost) as HandleForScope<S>;
};
