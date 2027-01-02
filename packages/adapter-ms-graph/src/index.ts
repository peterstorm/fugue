/**
 * @fuguejs/ms-graph — Microsoft Graph adapter for the `DocumentSource`
 * capability (`@fuguejs/document-source`): reads SharePoint and OneDrive files
 * for `ctx.documents`. The port types are re-exported here.
 *
 * ```ts
 * // `getAccessToken` is the caller's MSAL / @azure/identity wiring (app-only
 * // client credentials); this adapter bundles no auth SDK.
 * const docsHandle = createMsGraphAdapter({
 *   getAccessToken: () => credential.getToken("https://graph.microsoft.com/.default").then(t => t.token),
 * });
 * // in a node:
 * fetch: async (input, ctx) => ctx.documents.getContent(sharePointPathRef({
 *   siteHostname: "contoso.sharepoint.com", sitePath: "/sites/Finance", filePath: "/Reports/2026-Q2.xlsx",
 * })),
 * ```
 *
 * @satisfies ADR-0052 — Document-source capability (MS Graph adapter)
 * @satisfies ADR-0051 — Extensible capability registry
 */

import { z } from "zod";
import { encodePathSegments } from "./path-encoding.js";
import { signalField } from "./request-signal.js";
import { match } from "ts-pattern";
import type { Result, FrameworkError, CapabilityHandle } from "@fuguejs/framework";
import { ok, err, nodeId, frameworkError, safeErrorMessage } from "@fuguejs/framework";
import type { DocumentSource, FileRef, FileMeta, ReadOpts } from "@fuguejs/document-source";
import { unsupportedRefError, parseIsoUtc } from "@fuguejs/document-source";

// `localPathRef` is re-exported for port-surface completeness only: this
// adapter fails closed on `localPath`; use `@fuguejs/fs` for local files.
export {
  sharePointPathRef,
  driveItemRef,
  shareUrlRef,
  localPathRef,
  fileRefKey,
  createFakeDocumentSource,
  isoUtcFromDate,
  parseIsoUtc,
} from "@fuguejs/document-source";
export type {
  FileRef,
  FileMeta,
  ReadOpts,
  DocumentSource,
  FakeDocRoute,
  IsoUtcTimestamp,
} from "@fuguejs/document-source";

/** The slice of the global `fetch` the adapter uses. */
export type FetchLike = (
  url: string,
  init: {
    readonly method: "GET";
    readonly headers: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly redirect?: RequestRedirect;
  },
) => Promise<Response>;

export interface MsGraphAdapterConfig {
  /**
   * Bearer token for the Graph resource. Injected so the adapter ships no auth
   * SDK and the token cache/refresh policy stays the caller's.
   */
  readonly getAccessToken: () => Promise<string>;
  /** Default: 30000. */
  readonly requestTimeoutMs?: number;
  /** Default: the global cloud. Override for sovereign clouds (`https://graph.microsoft.us`) or tests. */
  readonly graphBaseUrl?: string;
  /** Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
}

const MS_GRAPH_NODE_ID = nodeId("ms-graph-capability");

export const DEFAULT_GRAPH_BASE = "https://graph.microsoft.com/v1.0";
export const DEFAULT_TIMEOUT_MS = 30_000;

const transientErr = (message: string, httpStatus?: number): FrameworkError =>
  frameworkError.transient(MS_GRAPH_NODE_ID, message, httpStatus);

const crashErr = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: MS_GRAPH_NODE_ID,
  message,
  retriability: "non-retriable",
});

const abortedErr = (url: string): FrameworkError => ({
  kind: "aborted",
  reason: `Graph request aborted by caller signal: ${url.split("?")[0]}`,
});

/**
 * 401 (token expiry), 408, 429 and 5xx are `transient`; 403, 404 and other 4xx
 * are non-retriable `node-crash`. Exported for testing — this classification
 * drives retry behaviour.
 */
export const mapGraphStatus = (status: number, url: string): FrameworkError => {
  const where = url.split("?")[0];
  if (status === 401 || status === 408 || status === 429 || status >= 500) {
    return transientErr(`Graph ${status} for ${where}`, status);
  }
  return crashErr(`Graph ${status} for ${where}`);
};

/** Encode a sharing URL as a Graph `/shares` token (`u!{base64url}`). Exported for testing. */
export const encodeShareUrl = (url: string): string => {
  const b64 = Buffer.from(url, "utf8").toString("base64");
  const b64url = b64.replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  return `u!${b64url}`;
};

/**
 * Resolve a `FileRef` to its Graph content + metadata URLs; non-Graph variants
 * fail closed (ADR-0052). Exported for testing.
 */
export const resolveUrls = (
  ref: FileRef,
  base: string = DEFAULT_GRAPH_BASE,
): Result<{ content: string; metadata: string }, FrameworkError> =>
  match(ref)
    .with({ kind: "driveItem" }, (r) => {
      const item = `${base}/drives/${encodeURIComponent(r.driveId)}/items/${encodeURIComponent(r.itemId)}`;
      return ok({ content: `${item}/content`, metadata: item });
    })
    .with({ kind: "sharePointPath" }, (r) => {
      const site = `${base}/sites/${encodeURIComponent(r.siteHostname)}:/${encodePathSegments(r.sitePath)}:`;
      const item = `${site}/drive/root:/${encodePathSegments(r.filePath)}`;
      return ok({ content: `${item}:/content`, metadata: item });
    })
    .with({ kind: "shareUrl" }, (r) => {
      const item = `${base}/shares/${encodeShareUrl(r.url)}/driveItem`;
      return ok({ content: `${item}/content`, metadata: item });
    })
    .otherwise((r) => err(unsupportedRefError("ms-graph", r)));

const DriveItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().optional(),
  // Re-normalised to canonical UTC by `parseIsoUtc` in `toFileMeta`.
  lastModifiedDateTime: z.string().datetime({ offset: true }),
  eTag: z.string().optional(),
  file: z.object({ mimeType: z.string().optional() }).optional(),
});

const acquireToken = async (
  getAccessToken: () => Promise<string>,
): Promise<Result<string, FrameworkError>> => {
  try {
    const token = await getAccessToken();
    if (!token) return err(transientErr("token provider returned an empty token"));
    return ok(token);
  } catch (e) {
    return err(transientErr(`token acquisition failed: ${safeErrorMessage(e)}`));
  }
};

/** Hosts a pre-authenticated storage redirect must never point at. */
const isPrivateRedirectHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal" || host === "metadata") return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const parts = bare.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    const [a, b] = parts.map(Number) as [number, number, number, number];
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224;
  }
  if (bare.includes(":")) {
    if (bare === "::" || bare === "::1") return true;
    const first = bare.toLowerCase().split(":")[0] ?? "";
    return /^f[cd][0-9a-f]{0,2}$/.test(first) || /^fe[89ab][0-9a-f]{0,2}$/.test(first) || /^ff[0-9a-f]{0,2}$/.test(first);
  }
  return false;
};

/** A `/content` redirect may only go to a public HTTPS URL, never to an internal address. */
const safeRedirectTarget = (location: string, baseUrl: string): Result<string, FrameworkError> => {
  let target: URL;
  try {
    target = new URL(location, baseUrl);
  } catch {
    return err(crashErr("Graph content redirect has an invalid Location"));
  }
  if (target.protocol !== "https:") return err(crashErr(`Graph refused non-HTTPS redirect: ${target.protocol}`));
  if (target.username !== "" || target.password !== "") return err(crashErr("Graph refused redirect carrying credentials"));
  if (isPrivateRedirectHost(target.hostname)) return err(crashErr(`Graph refused redirect to private host '${target.hostname}'`));
  return ok(target.href);
};

const graphGet = async (
  fetchImpl: FetchLike,
  url: string,
  token: string,
  accept: string,
  opts: ReadOpts | undefined,
  timeoutMs: number,
): Promise<Result<Response, FrameworkError>> => {
  if (opts?.signal?.aborted) return err(abortedErr(url));
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: accept },
      ...signalField(opts, timeoutMs),
      // Graph `/content` 302-redirects to a short-lived pre-authenticated URL on
      // a foreign storage host. Follow manually so the bearer token is not
      // forwarded off the Graph origin; the target authenticates by its signed query.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const cleanUrl = url.split("?")[0]!;
      if (!cleanUrl.endsWith("/content")) {
        return err(crashErr(`Graph refused redirect (status ${res.status}) for ${cleanUrl}`));
      }
      const location = res.headers.get("location");
      if (location == null || location.length === 0) {
        return err(transientErr(`Graph ${res.status} redirect missing Location for ${cleanUrl}`));
      }
      const target = safeRedirectTarget(location, url);
      if (!target.ok) return target;
      const redirected = await fetchImpl(target.value, {
        method: "GET",
        headers: { Accept: accept }, // deliberately no Authorization on the off-origin hop
        ...signalField(opts, timeoutMs),
        redirect: "error",
      });
      if (redirected.status >= 300 && redirected.status < 400) {
        return err(crashErr(`Graph refused chained redirect (status ${redirected.status}) for ${cleanUrl}`));
      }
      if (!redirected.ok) return err(mapGraphStatus(redirected.status, url));
      return ok(redirected);
    }
    if (!res.ok) return err(mapGraphStatus(res.status, url));
    return ok(res);
  } catch (e) {
    // A caller cancel is terminal (`aborted`); the adapter's own timeout is a
    // retriable `transient`. Both surface as AbortError on the composed signal,
    // so discriminate on the caller's own signal, not the error name.
    if (opts?.signal?.aborted) return err(abortedErr(url));
    return err(transientErr(`Graph request failed for ${url.split("?")[0]}: ${safeErrorMessage(e)}`));
  }
};

/** Everything one Graph read needs. */
type GraphReadContext = Readonly<{
  getAccessToken: () => Promise<string>;
  fetchImpl: FetchLike;
  base: string;
  timeoutMs: number;
}>;

/** The Accept header each Graph resource target requires. */
const ACCEPT: Readonly<Record<"content" | "metadata", string>> = Object.freeze({
  content: "application/octet-stream",
  metadata: "application/json",
});

/** Acquire a token, resolve the ref, and GET the chosen URL (content or metadata). */
const fetchGraphResource = async (
  gctx: GraphReadContext,
  ref: FileRef,
  target: "content" | "metadata",
  opts: ReadOpts | undefined,
): Promise<Result<Response, FrameworkError>> => {
  const token = await acquireToken(gctx.getAccessToken);
  if (!token.ok) return token;
  const urls = resolveUrls(ref, gctx.base);
  if (!urls.ok) return urls;
  return graphGet(gctx.fetchImpl, urls.value[target], token.value, ACCEPT[target], opts, gctx.timeoutMs);
};

const toFileMeta = (d: z.infer<typeof DriveItemSchema>): Result<FileMeta, FrameworkError> => {
  const lastModified = parseIsoUtc(d.lastModifiedDateTime);
  // Unreachable after zod's datetime check, but keeps the brand honest without a cast.
  if (!lastModified.ok) return lastModified;
  return ok({
    id: d.id,
    name: d.name,
    sizeBytes: d.size ?? null,
    lastModified: lastModified.value,
    ...(d.eTag !== undefined ? { eTag: d.eTag } : {}),
    ...(d.file?.mimeType !== undefined ? { mimeType: d.file.mimeType } : {}),
  });
};

const readContent = async (
  gctx: GraphReadContext,
  ref: FileRef,
  opts: ReadOpts | undefined,
): Promise<Result<Uint8Array, FrameworkError>> => {
  const res = await fetchGraphResource(gctx, ref, "content", opts);
  if (!res.ok) return res;
  try {
    const buf = await res.value.arrayBuffer();
    return ok(new Uint8Array(buf));
  } catch (e) {
    return err(transientErr(`failed reading Graph response body: ${safeErrorMessage(e)}`));
  }
};

const readMetadata = async (
  gctx: GraphReadContext,
  ref: FileRef,
  opts: ReadOpts | undefined,
): Promise<Result<FileMeta, FrameworkError>> => {
  const res = await fetchGraphResource(gctx, ref, "metadata", opts);
  if (!res.ok) return res;
  let json: unknown;
  try {
    json = await res.value.json();
  } catch (e) {
    return err(transientErr(`failed parsing Graph metadata JSON: ${safeErrorMessage(e)}`));
  }
  const parsed = DriveItemSchema.safeParse(json);
  if (!parsed.success) {
    return err(crashErr(`unexpected Graph driveItem shape: ${parsed.error.message}`));
  }
  return toFileMeta(parsed.data);
};

/**
 * A Microsoft Graph `DocumentSource` handle. `connect()` and `healthCheck()`
 * acquire a token to prove the auth wiring; `close()` is a no-op (the token
 * provider owns its cache).
 */
export const createMsGraphAdapter = (config: MsGraphAdapterConfig): CapabilityHandle<"documents"> => {
  const gctx: GraphReadContext = {
    getAccessToken: config.getAccessToken,
    fetchImpl: config.fetchImpl ?? ((url, init) => fetch(url, init)),
    base: config.graphBaseUrl ?? DEFAULT_GRAPH_BASE,
    timeoutMs: config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  };

  const client: DocumentSource = {
    getContent: (ref, opts) => readContent(gctx, ref, opts),
    getMetadata: (ref, opts) => readMetadata(gctx, ref, opts),
  };

  return {
    name: "documents",
    client,

    connect: async () => {
      const token = await config.getAccessToken();
      if (!token) {
        throw new Error("ms-graph: token provider returned an empty token at connect");
      }
    },

    close: async () => {},

    healthCheck: async (): Promise<Result<void, string>> => {
      try {
        const token = await config.getAccessToken();
        return token ? ok(undefined) : err("ms-graph: empty token");
      } catch (e) {
        return err(`ms-graph: ${safeErrorMessage(e)}`);
      }
    },
  };
};

/**
 * Opt-in wrapper for tenants whose Graph backend rejects item-path URLs
 * (peterstorm/fugue#36); the host selects it via `MSGRAPH_RESOLVE_PATHS`.
 */
export {
  createPathResolvingMsGraphAdapter,
  type PathResolvingMsGraphHandle,
  type SharePointListItem,
} from "./path-resolving.js";
