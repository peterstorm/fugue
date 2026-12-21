/**
 * Path-resolving Microsoft Graph adapter: wraps `createMsGraphAdapter` so
 * `sharePointPathRef` works in tenants that reject item-path addressing
 * (peterstorm/fugue#36). Opt-in; standard tenants keep the stock adapter.
 *
 * Probed live (2026-08-17, tenant 3online): every item-path form
 * (`sites/{host}:{path}:/drive/root:/{file}`, `sites/{site-id}/drive/root:/{path}`)
 * 400s on multiple sites, while these work:
 *   ✓ `GET /sites/{hostname}:{path}`            (site entity lookup)
 *   ✓ `GET /sites/{site-id}/drive/root`         (navigation property)
 *   ✓ `GET /drives/{driveId}/items/{itemId}…`   (ID-based item addressing)
 * So a sharePointPath ref is resolved to (driveId, itemId) by listing children
 * per path segment, and the reads are delegated to the stock adapter's
 * driveItem handling (redirect-safe `/content`, error mapping).
 *
 * Caching (per adapter instance):
 *   (siteHostname, sitePath) → siteId                     — forever
 *   siteId                   → { driveId, rootItemId }    — forever
 *   (driveId, folderPrefix)  → folder itemId              — until a 404
 *   (driveId, path)          → file itemId                — until a 404
 * A 404 self-heals with one bounded re-walk: a file deleted and re-uploaded
 * (new id, same name) 404s the delegated read; a folder deleted and recreated
 * 404s the children listing mid-walk. Either way the path's cached ids are
 * dropped and the call retries once, and a failed re-walk surfaces its own
 * error (precise not-found, or a still-retriable throttle), never the original
 * 404. In-place content replacement keeps the item id, so eTag-keyed caches
 * above the capability still work.
 *
 * Resolution failures use the stock `mapGraphStatus`; a segment missing from
 * its folder is a non-retriable node-crash naming folder and segment.
 */

import type { CapabilityHandle, FrameworkError, Result } from "@fuguejs/framework";
import { encodePathSegments } from "./path-encoding.js";
import { buildSignal } from "./request-signal.js";
import { err, frameworkError, nodeId, ok, safeErrorMessage } from "@fuguejs/framework";
import type { DocumentSource, FileRef, ReadOpts } from "@fuguejs/document-source";
import {
  createMsGraphAdapter,
  driveItemRef,
  mapGraphStatus,
  DEFAULT_GRAPH_BASE,
  DEFAULT_TIMEOUT_MS,
} from "./index.js";
import type { FetchLike, MsGraphAdapterConfig } from "./index.js";

const SP_RESOLVE_NODE_ID = nodeId("ms-graph-path-resolve");

/**
 * The stock adapter's 404, anchored to the `mapGraphStatus` message prefix so a
 * 4xx whose URL merely contains "404" (a folder named 404) never triggers the
 * self-heal. Structured detection is impossible: the stock `crashErr` drops httpStatus.
 */
const isGraph404 = (e: FrameworkError): boolean =>
  e.kind === "node-crash" && e.retriability === "non-retriable" && e.message.startsWith("Graph 404 for ");

interface DriveRoot {
  readonly driveId: string;
  readonly rootItemId: string;
}

interface ResolvedItem {
  readonly driveId: string;
  readonly itemId: string;
}

/** One entry of a `listFolder` result (sizeBytes null for folders). */
export interface SharePointListItem {
  readonly name: string;
  readonly sizeBytes: number | null;
}

/** The stock `documents` handle plus `listFolder`, an id-based folder listing for ops tooling. */
export interface PathResolvingMsGraphHandle extends CapabilityHandle<"documents"> {
  readonly listFolder: (
    siteHostname: string,
    sitePath: string,
    folderPath: string,
    opts?: ReadOpts,
  ) => Promise<Result<readonly SharePointListItem[], FrameworkError>>;
}

const enc = encodeURIComponent;

const normPath = (p: string): string => p.replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");

const pathSegments = (path: string): readonly string[] =>
  normPath(path).split("/").filter((segment) => segment.length > 0);

const itemCacheKey = (driveId: string, filePath: string): string => `${driveId}\n${normPath(filePath)}`;

const resolveCrash = (message: string): FrameworkError =>
  frameworkError.nodeCrash(SP_RESOLVE_NODE_ID, message, { retriability: "non-retriable" });

const resolveAborted = (url: string): FrameworkError =>
  frameworkError.aborted(`SharePoint path resolution aborted: ${url.split("?")[0]}`);

const notFoundInFolder = (driveId: string, folderItem: string, segment: string): FrameworkError =>
  resolveCrash(`SharePoint path resolution: no item named '${segment}' in drive ${driveId} folder ${folderItem}`);

/**
 * `fetchImpl` is shared by the resolution calls and the inner stock adapter, so
 * one injected fake covers the whole request path.
 */
export const createPathResolvingMsGraphAdapter = (
  config: MsGraphAdapterConfig,
): PathResolvingMsGraphHandle => {
  const base = config.graphBaseUrl ?? DEFAULT_GRAPH_BASE;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl: FetchLike = config.fetchImpl ?? ((url, init) => fetch(url, init));

  const inner = createMsGraphAdapter(config);
  const innerClient = inner.client;

  const siteIdCache = new Map<string, string>();
  const rootCache = new Map<string, DriveRoot>();
  const itemCache = new Map<string, ResolvedItem>();
  /** (driveId, prefixPath) → folder itemId. */
  const prefixCache = new Map<string, string>();

  const getPathResolutionToken = async (): Promise<Result<string, FrameworkError>> => {
    try {
      const token = await config.getAccessToken();
      return token.length > 0
        ? ok(token)
        : err(frameworkError.transient(
            SP_RESOLVE_NODE_ID,
            "token acquisition failed for SharePoint path resolution",
          ));
    } catch (error) {
      return err(frameworkError.transient(
        SP_RESOLVE_NODE_ID,
        `token acquisition failed for SharePoint path resolution: ${safeErrorMessage(error)}`,
      ));
    }
  };

  const graphJson = async (
    path: string,
    opts: ReadOpts | undefined,
  ): Promise<Result<unknown, FrameworkError>> => {
    const url = base + path;
    // `ReadOpts` is a public JS seam: accessor-backed or proxy values must not
    // throw past the `Result` contract.
    let callerSignal: AbortSignal | undefined;
    try {
      callerSignal = opts?.signal;
      if (callerSignal?.aborted) return err(resolveAborted(url));
    } catch {
      return err(resolveCrash("SharePoint path resolution options violated their runtime contract"));
    }
    const capturedOpts = callerSignal === undefined ? undefined : { signal: callerSignal };
    const token = await getPathResolutionToken();
    if (!token.ok) return token;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token.value}`, Accept: "application/json" },
        // DAG readers pass no caller signal, so without this timeout a hung
        // Graph endpoint would hang the source node forever.
        signal: buildSignal(capturedOpts, requestTimeoutMs),
        redirect: "follow",
      });
    } catch (e) {
      // As in the stock `graphGet`: a caller cancel is terminal, a timeout
      // stays transient; discriminate on the caller's own signal.
      try {
        if (callerSignal?.aborted) return err(resolveAborted(url));
      } catch {
        return err(resolveCrash("SharePoint path resolution signal violated its runtime contract"));
      }
      return err(
        frameworkError.transient(
          SP_RESOLVE_NODE_ID,
          `SharePoint path resolution request failed: ${safeErrorMessage(e)}`,
        ),
      );
    }
    if (!res.ok) return err(mapGraphStatus(res.status, url));
    try {
      return ok((await res.json()) as unknown);
    } catch {
      return err(frameworkError.transient(SP_RESOLVE_NODE_ID, "SharePoint path resolution returned non-JSON"));
    }
  };

  const resolveSiteId = async (
    siteHostname: string,
    sitePath: string,
    opts?: ReadOpts,
  ): Promise<Result<string, FrameworkError>> => {
    const key = `${siteHostname}\n${sitePath}`;
    const hit = siteIdCache.get(key);
    if (hit !== undefined) return ok(hit);
    // The root site (sitePath "/") is `sites/{host}:` with no trailing slash.
    const pathPart = encodePathSegments(sitePath);
    const r = await graphJson(
      pathPart === "" ? `/sites/${enc(siteHostname)}:` : `/sites/${enc(siteHostname)}:/${pathPart}`,
      opts,
    );
    if (!r.ok) return r;
    const id = (r.value as { id?: string }).id;
    if (typeof id !== "string" || id.length === 0) {
      return err(resolveCrash("SharePoint site lookup returned no id"));
    }
    siteIdCache.set(key, id);
    return ok(id);
  };

  const resolveDriveRoot = async (
    siteId: string,
    opts?: ReadOpts,
  ): Promise<Result<DriveRoot, FrameworkError>> => {
    const hit = rootCache.get(siteId);
    if (hit !== undefined) return ok(hit);
    const r = await graphJson(`/sites/${siteId}/drive/root`, opts);
    if (!r.ok) return r;
    const d = r.value as { id?: string; parentReference?: { driveId?: string } };
    if (typeof d.id !== "string" || typeof d.parentReference?.driveId !== "string") {
      return err(resolveCrash("SharePoint drive root returned an unexpected shape"));
    }
    const root: DriveRoot = { driveId: d.parentReference.driveId, rootItemId: d.id };
    rootCache.set(siteId, root);
    return ok(root);
  };

  /** List a folder's children and pick the child named `name` (exact, then case-insensitive). */
  const childItem = async (
    driveId: string,
    folderItemId: string,
    name: string,
    opts?: ReadOpts,
  ): Promise<Result<{ id: string }, FrameworkError>> => {
    const filter = `$filter=${enc(`name eq '${name.replace(/'/g, "''")}'`)}`;
    const r = await graphJson(
      `/drives/${driveId}/items/${folderItemId}/children?$top=200&${filter}`,
      opts,
    );
    if (!r.ok) return r;
    const value = (r.value as { value?: { name?: string; id?: string }[] }).value ?? [];
    const exact = value.find((c) => c.name === name);
    const chosen = exact ?? value.find((c) => c.name?.toLowerCase() === name.toLowerCase());
    if (!chosen || typeof chosen.id !== "string") return err(notFoundInFolder(driveId, folderItemId, name));
    return ok({ id: chosen.id });
  };

  const walkItem = async (
    drive: DriveRoot,
    path: string,
    opts?: ReadOpts,
  ): Promise<Result<ResolvedItem, FrameworkError>> => {
    const segments = pathSegments(path);
    let current = drive.rootItemId;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const isLast = i === segments.length - 1;
      const prefix = segments.slice(0, i + 1).join("/");
      if (!isLast) {
        // Cached per prefix: N files in one folder cost one folder listing, not N walks.
        const hit = prefixCache.get(itemCacheKey(drive.driveId, prefix));
        if (hit !== undefined) {
          current = hit;
          continue;
        }
      }
      const child = await childItem(drive.driveId, current, seg, opts);
      if (!child.ok) return child;
      current = child.value.id;
      if (!isLast) prefixCache.set(itemCacheKey(drive.driveId, prefix), current);
    }
    return ok({ driveId: drive.driveId, itemId: current });
  };

  /** Walk with the folder-level self-heal: a children-listing 404 means a stale folder id; re-walk once. */
  const resolveItem = async (
    drive: DriveRoot,
    path: string,
    opts?: ReadOpts,
  ): Promise<Result<ResolvedItem, FrameworkError>> => {
    let r = await walkItem(drive, path, opts);
    if (!r.ok && isGraph404(r.error)) {
      dropPathCaches(drive.driveId, path);
      r = await walkItem(drive, path, opts);
    }
    return r;
  };

  /** Drop every cached id for `path` and its folder prefixes. */
  const dropPathCaches = (driveId: string, path: string): void => {
    const segments = pathSegments(path);
    itemCache.delete(itemCacheKey(driveId, path));
    for (let i = 1; i < segments.length; i += 1) {
      prefixCache.delete(itemCacheKey(driveId, segments.slice(0, i).join("/")));
    }
  };

  const resolveRef = async (
    ref: FileRef,
    opts?: ReadOpts,
  ): Promise<Result<FileRef, FrameworkError>> => {
    if (ref.kind !== "sharePointPath") return ok(ref);
    const siteIdR = await resolveSiteId(ref.siteHostname, ref.sitePath, opts);
    if (!siteIdR.ok) return siteIdR;
    const rootR = await resolveDriveRoot(siteIdR.value, opts);
    if (!rootR.ok) return rootR;
    const key = itemCacheKey(rootR.value.driveId, ref.filePath);
    const hit = itemCache.get(key);
    if (hit !== undefined) return ok(driveItemRef(hit.driveId, hit.itemId));
    const itemR = await resolveItem(rootR.value, ref.filePath, opts);
    if (!itemR.ok) return itemR;
    itemCache.set(key, itemR.value);
    return ok(driveItemRef(itemR.value.driveId, itemR.value.itemId));
  };

  /**
   * Delegate to the inner adapter; on a 404 (stale file id), drop the path's
   * cache entries, re-walk and retry once. A failed re-walk surfaces its own
   * error rather than the original 404.
   */
  const withStaleItemRetry = async <T>(
    ref: FileRef,
    call: (resolved: FileRef, opts?: ReadOpts) => Promise<Result<T, FrameworkError>>,
    opts?: ReadOpts,
  ): Promise<Result<T, FrameworkError>> => {
    const resolved = await resolveRef(ref, opts);
    if (!resolved.ok) return resolved;
    let r = await call(resolved.value, opts);
    if (!r.ok && isGraph404(r.error) && ref.kind === "sharePointPath" && resolved.value.kind === "driveItem") {
      dropPathCaches(resolved.value.driveId, ref.filePath);
      const retry = await resolveRef(ref, opts);
      if (!retry.ok) return retry;
      r = await call(retry.value, opts);
    }
    return r;
  };

  const client: DocumentSource = {
    getContent: (ref, opts) => withStaleItemRetry(ref, (r, o) => innerClient.getContent(r, o), opts),
    getMetadata: (ref, opts) => withStaleItemRetry(ref, (r, o) => innerClient.getMetadata(r, o), opts),
  };

  const listFolder: PathResolvingMsGraphHandle["listFolder"] = async (
    siteHostname,
    sitePath,
    folderPath,
    opts,
  ) => {
    const siteIdR = await resolveSiteId(siteHostname, sitePath, opts);
    if (!siteIdR.ok) return siteIdR;
    const rootR = await resolveDriveRoot(siteIdR.value, opts);
    if (!rootR.ok) return rootR;
    // A folder path walks like a file path; an empty one lists the drive root.
    let folderItemId = rootR.value.rootItemId;
    const folderNorm = normPath(folderPath);
    if (folderNorm !== "") {
      const itemR = await resolveItem(rootR.value, folderNorm, opts);
      if (!itemR.ok) return itemR;
      folderItemId = itemR.value.itemId;
    }
    const r = await graphJson(`/drives/${rootR.value.driveId}/items/${folderItemId}/children?$top=500`, opts);
    if (!r.ok) return r;
    const value = (r.value as { value?: { name?: string; size?: number }[] }).value ?? [];
    return ok(
      value.map((c) => ({ name: c.name ?? "(unnamed)", sizeBytes: typeof c.size === "number" ? c.size : null })),
    );
  };

  return {
    name: "documents",
    client,
    connect: inner.connect,
    close: inner.close,
    healthCheck: inner.healthCheck,
    listFolder,
  };
};
