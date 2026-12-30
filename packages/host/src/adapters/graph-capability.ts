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

/** A Web API behind the handles: the name its errors carry, and the base of every URL asked of it. */
interface DownstreamApi {
  readonly service: "Graph" | "Dataverse";
  readonly base: string;
}

const GRAPH: DownstreamApi = { service: "Graph", base: "https://graph.microsoft.com/v1.0" };

/** The per-org Dataverse Web API (FR-042). */
const dataverseAt = (orgHost: DynamicsOrgHost): DownstreamApi => ({
  service: "Dataverse",
  base: `https://${orgHost}/api/data/v9.2`,
});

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

/** A 2xx: the one answer `runGraph` returns as data and the transport does not log. */
export const isGraphSuccess = (status: number): boolean => status >= 200 && status < 300;

const errorOf = (json: unknown): { readonly code?: string | undefined; readonly message?: string | undefined } => {
  const body = graphErrorBodySchema.safeParse(json);
  // unread-failure: a body in another shape leaves the status alone to report
  return body.success ? body.data.error : {};
};

/** The operator's record of a non-2xx answer (#59): its code and message, each cut to 500 characters. */
export const readGraphError = (status: number, json: unknown): GraphUpstreamError => {
  const { code, message } = errorOf(json);
  return {
    status,
    ...(code === undefined ? {} : { code: boundedForOperator(code) }),
    ...(message === undefined ? {} : { message: boundedForOperator(message) }),
  };
};

/**
 * What the caller reads of a refusal (#59): `Graph denied (HTTP <status>, <code>)`,
 * without the code when it is not a bounded token. Never the upstream message.
 */
export const denialReason = (service: DownstreamApi["service"], status: number, json: unknown): string => {
  const code = graphErrorCodeSchema.safeParse(errorOf(json).code);
  return code.success ? `${service} denied (HTTP ${status}, ${code.data})` : `${service} denied (HTTP ${status})`;
};

const unreachable = ({ service }: DownstreamApi, problem: string): FrameworkError => ({
  kind: "infra-unreachable",
  operation: "downstream",
  hop: service.toLowerCase(),
  message: `${service} ${problem}`,
});

/**
 * The denial/reach split. 400/401/403 are `downstream-denied`, and so is 404:
 * on a resource-scoped path (`/sites/<id>`, Sites.Selected) Graph answers 404
 * rather than 403 to avoid confirming a resource the caller may not enumerate.
 * 429/503 are a named throttle.
 */
const mapGraphError = (api: DownstreamApi, resource: string, { status, json }: GraphResponse): FrameworkError => {
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    // The upstream message is logged by the transport (fetch-graph-http.ts).
    return { kind: "downstream-denied", resource, reason: denialReason(api.service, status, json) };
  }
  if (status === 429 || status === 503) return unreachable(api, `throttled (HTTP ${status})`);
  return unreachable(api, `unreachable or unexpected status (HTTP ${status})`);
};

/** One request to `api`: the raw 2xx response for the caller to shape, or the mapped error. Never throws. */
const runGraph = async (
  http: GraphHttp,
  api: DownstreamApi,
  { path, ...request }: Omit<GraphRequest, "url"> & { readonly path: string },
): Promise<Result<GraphResponse, FrameworkError>> => {
  const url = `${api.base}${path}`;
  let res: GraphResponse;
  try {
    res = await http.request({ ...request, url });
  } catch (e) {
    // `infra-unreachable` is a 503, whose message the host logs and does not return.
    return err(unreachable(api, `transport failure: ${e instanceof Error ? e.message : String(e)}`));
  }
  return isGraphSuccess(res.status) ? ok(res) : err(mapGraphError(api, url, res));
};

// Each handle's only own member is its operation: `Object.keys(handle)` is exactly `[operation]` (SC-007).

/**
 * `msgraph:mail.send`. Targets `/users/{message.from}/sendMail`, not `/me`: Graph
 * rejects `/me` for an application-permission token. Graph gates which mailboxes
 * the agent may send as (ApplicationAccessPolicy): a disallowed one is `downstream-denied`.
 */
export const buildMailSendHandle = (token: string, http: GraphHttp): MailSendHandle => ({
  sendMail: async (message: MailMessage): Promise<Result<MailSendReceipt, FrameworkError>> => {
    const ran = await runGraph(http, GRAPH, {
      method: "POST",
      path: `/users/${encodeURIComponent(message.from)}/sendMail`,
      bearer: token,
      body: {
        message: {
          subject: message.subject,
          body: { contentType: "Text", content: message.body },
          toRecipients: [{ emailAddress: { address: message.to } }],
        },
      },
    });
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
    const ran = await runGraph(http, GRAPH, { method: "GET", path: `/sites/${encodeURIComponent(siteId)}`, bearer: token });
    if (!ran.ok) return err(ran.error);
    const title = [ran.value.json.displayName, ran.value.json.name]
      .find((value): value is string => typeof value === "string");
    // A 2xx with no usable title is a malformed success, not a blank site.
    if (title === undefined) return err(unreachable(GRAPH, `returned 2xx for site '${siteId}' with no displayName/name`));
    return ok({ siteId, title });
  },
});

/** `dynamics:read`, against the org's own Dataverse Web API. */
export const buildDynamicsReadHandle = (
  token: string,
  http: GraphHttp,
  orgHost: DynamicsOrgHost,
): DynamicsReadHandle => ({
  read: async (query: DynamicsQuery): Promise<Result<DynamicsResult, FrameworkError>> => {
    const dataverse = dataverseAt(orgHost);
    const filter = query.filter !== undefined ? `?$filter=${encodeURIComponent(query.filter)}` : "";
    const ran = await runGraph(http, dataverse, { method: "GET", path: `/${encodeURIComponent(query.entity)}${filter}`, bearer: token });
    if (!ran.ok) return err(ran.error);
    const value = ran.value.json.value;
    // A Dataverse collection always carries `value`; its absence on a 2xx is a
    // malformed success, never "matched nothing".
    if (!Array.isArray(value)) {
      return err(unreachable(dataverse, `returned 2xx for entity '${query.entity}' with no 'value' array`));
    }
    const rows = value.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object");
    // Likewise a non-object row: a quietly smaller row set would read as fewer matches.
    if (rows.length !== value.length) {
      return err(
        unreachable(
          dataverse,
          `returned 2xx for entity '${query.entity}' with ${value.length - rows.length} non-object row(s) in 'value'`,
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
