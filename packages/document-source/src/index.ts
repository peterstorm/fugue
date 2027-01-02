/**
 * @fuguejs/document-source — the provider-neutral document-source capability port.
 *
 * Defines the `DocumentSource` capability (registry key `documents`), the
 * `FileRef` ADT, `FileMeta` and a test fake. Adapter packages (`@fuguejs/ms-graph`,
 * `@fuguejs/fs`, …) implement it for one backend, so the backend is a wiring
 * choice, not a code change.
 *
 * The capability is exactly `getContent` and `getMetadata`. Parsing bytes is a
 * pure transform in the functional core. Provider-specific operations (listing,
 * revisions, upload, search) belong on a provider-specific capability, not here.
 *
 * @satisfies ADR-0052 — Document-source capability
 * @satisfies ADR-0051 — Extensible capability registry
 */

import { match } from "ts-pattern";
import type { Result, FrameworkError, CapabilityHandle } from "@fuguejs/framework";
import { ok, err, nodeId } from "@fuguejs/framework";

/**
 * A reference to a file, independent of which provider stores it. New
 * providers extend this union additively; each adapter handles the variants it
 * understands and fails closed (`unsupportedRefError`) on the rest (ADR-0052).
 */
export type FileRef =
  /** SharePoint (MS Graph): site host + server-relative site path + file path. */
  | {
      readonly kind: "sharePointPath";
      readonly siteHostname: string;
      readonly sitePath: string;
      readonly filePath: string;
    }
  /** MS Graph drive item, once the stable drive + item ids are already held. */
  | { readonly kind: "driveItem"; readonly driveId: string; readonly itemId: string }
  /** Any OneDrive/SharePoint sharing link — Graph resolves the backend via `/shares`. */
  | { readonly kind: "shareUrl"; readonly url: string }
  /** A file on the local filesystem, addressed relative to the adapter's root. */
  | { readonly kind: "localPath"; readonly path: string };

/**
 * A blank constructor argument is a wiring error, so it throws at the call site
 * rather than letting an empty field resolve to a surprising URL or the
 * filesystem root. Inside a node `fetch` the throw becomes a retriable
 * `node-crash` (`run-node.ts`): fail-loud, not fail-fast. Returning `Result` was
 * rejected — every `localPathRef(...)` in a `fetch` would need unwrapping.
 */
const requireNonBlank = (value: string, field: string): string => {
  if (value.trim() === "") {
    throw new Error(`FileRef: '${field}' must be a non-empty string`);
  }
  return value;
};

export const sharePointPathRef = (args: {
  siteHostname: string;
  sitePath: string;
  filePath: string;
}): FileRef => ({
  kind: "sharePointPath",
  siteHostname: requireNonBlank(args.siteHostname, "siteHostname"),
  sitePath: requireNonBlank(args.sitePath, "sitePath"),
  filePath: requireNonBlank(args.filePath, "filePath"),
});

export const driveItemRef = (driveId: string, itemId: string): FileRef => ({
  kind: "driveItem",
  driveId: requireNonBlank(driveId, "driveId"),
  itemId: requireNonBlank(itemId, "itemId"),
});

export const shareUrlRef = (url: string): FileRef => ({
  kind: "shareUrl",
  url: requireNonBlank(url, "url"),
});

/** `path` is relative to the adapter root. */
export const localPathRef = (path: string): FileRef => ({
  kind: "localPath",
  path: requireNonBlank(path, "path"),
});

/** Stable string key for a `FileRef` (fake routing, logging, caching). */
export const fileRefKey = (ref: FileRef): string =>
  match(ref)
    .with({ kind: "driveItem" }, (r) => `driveItem:${r.driveId}/${r.itemId}`)
    .with(
      { kind: "sharePointPath" },
      (r) => `sharePointPath:${r.siteHostname}:${r.sitePath}:${r.filePath}`,
    )
    .with({ kind: "shareUrl" }, (r) => `shareUrl:${r.url}`)
    .with({ kind: "localPath" }, (r) => `localPath:${r.path}`)
    .exhaustive();

/**
 * Canonical ISO 8601 UTC (e.g. `2026-01-01T00:00:00.000Z`), minted only by
 * `isoUtcFromDate` or `parseIsoUtc`.
 */
export type IsoUtcTimestamp = string & { readonly __brand: "IsoUtcTimestamp" };

/** Total for a valid `Date`. */
export const isoUtcFromDate = (d: Date): IsoUtcTimestamp =>
  d.toISOString() as IsoUtcTimestamp;

/**
 * Parse a backend timestamp string (e.g. Graph `lastModifiedDateTime`),
 * normalising offset forms like `+02:00` to `…Z`.
 */
export const parseIsoUtc = (value: string): Result<IsoUtcTimestamp, FrameworkError> => {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return err({
      kind: "node-crash",
      nodeId: nodeId("document-source"),
      message: `not a valid ISO 8601 timestamp: '${value}'`,
      retriability: "non-retriable",
    });
  }
  return ok(new Date(ms).toISOString() as IsoUtcTimestamp);
};

/** Lightweight file metadata. Lets a fetch node witness freshness / skip work. */
export interface FileMeta {
  /** Stable identifier (Graph driveItem id, or the relative path for local files). */
  readonly id: string;
  readonly name: string;
  /** `null` when the backend doesn't report it (distinct from an empty `0`-byte file). */
  readonly sizeBytes: number | null;
  readonly lastModified: IsoUtcTimestamp;
  /** Opaque entity tag for change detection, when present. */
  readonly eTag?: string;
  readonly mimeType?: string;
}

export interface ReadOpts {
  /** Caller abort signal (composed with any adapter request timeout). */
  readonly signal?: AbortSignal;
}

/** What nodes see on `ctx.documents` (ADR-0052). Every method returns `Result`; nothing throws. */
export interface DocumentSource {
  /** A missing file is a non-retriable error. */
  getContent(ref: FileRef, opts?: ReadOpts): Promise<Result<Uint8Array, FrameworkError>>;

  /** Also a way to test existence. */
  getMetadata(ref: FileRef, opts?: ReadOpts): Promise<Result<FileMeta, FrameworkError>>;
}

// Registered once, here, for every adapter.
declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    /** Document-source capability; the adapter is chosen at wiring time (ADR-0052). */
    documents: DocumentSource;
  }
}

/**
 * Memoize an expensive bytes→value parse, keyed by file identity + version.
 *
 * The repeat case costs one `getMetadata` round-trip: the parsed value is
 * reused while the fingerprint (`eTag`, else `lastModified` + `sizeBytes`) is
 * unchanged, so dropping a newer export with the same name needs no invalidation.
 *
 * - `getMetadata` failure fails open to a direct read+parse.
 * - Parse failures are never cached.
 * - Concurrent calls for the same (ref, fingerprint) share one in-flight read+parse;
 *   each caller's own AbortSignal cancels only its wait, never the shared work
 *   or another caller.
 * - One entry per `FileRef` (latest fingerprint wins), LRU-bounded to
 *   `maxEntries` (default 128) so memory cannot grow without limit.
 *
 * Create the parser at module scope so the memo is shared across DAG instances
 * and runs. Under hot reload (only the DAG entry is
 * re-imported, as `dag.ts?v=<sha>`): in a lib/ module or package it is
 * evaluated once per worker, so the memo survives deploys and changes to
 * `parse` apply only on worker restart; in the DAG entry module each deploy
 * evaluates a fresh memo and the superseded one is retained until restart.
 *
 * The memo holds the whole parsed value until evicted (LRU, capped at
 * `maxEntries`); for a large workbook, memoize a fold
 * (`openWorkbook`/`foldRows` from `@fuguejs/xlsx`), not the full row array.
 *
 * @example
 * ```ts
 * const readReport = createCachedDocumentParser((bytes) => parseWorkbook(bytes, RowSchema));
 * // inside a fetch node:
 * const rows = await readReport(ctx.documents, localPathRef("report.xlsx"));
 * ```
 */
export interface CachedDocumentParserOpts {
  /** Maximum distinct `FileRef` entries retained; default 128. */
  readonly maxEntries?: number;
}

const DEFAULT_MEMO_MAX_ENTRIES = 128;

const cachedAbortError = (): FrameworkError => ({
  kind: "aborted",
  reason: "cached document read aborted by caller signal",
});

const cachedThrownError = (error: unknown): FrameworkError => ({
  kind: "node-crash",
  nodeId: nodeId("document-source"),
  message: `cached document read threw: ${error instanceof Error ? error.message : String(error)}`,
  retriability: "non-retriable",
});

/** Await shared work without letting one caller's signal cancel it for the others. */
const awaitWithSignal = <T>(
  work: Promise<Result<T, FrameworkError>>,
  signal: AbortSignal | undefined,
): Promise<Result<T, FrameworkError>> => {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.resolve(err(cachedAbortError()));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Result<T, FrameworkError>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish(err(cachedAbortError()));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(finish, (error: unknown) => finish(err({
      kind: "node-crash",
      nodeId: nodeId("document-source"),
      message: `cached document read threw: ${error instanceof Error ? error.message : String(error)}`,
      retriability: "non-retriable",
    })));
  });
};

export const createCachedDocumentParser = <T>(
  parse: (bytes: Uint8Array) => Promise<Result<T, FrameworkError>>,
  options?: CachedDocumentParserOpts,
): ((
  documents: DocumentSource,
  ref: FileRef,
  opts?: ReadOpts,
) => Promise<Result<T, FrameworkError>>) => {
  const requestedMax = options?.maxEntries;
  const maxEntries =
    typeof requestedMax === "number" && Number.isSafeInteger(requestedMax) && requestedMax > 0
      ? requestedMax
      : DEFAULT_MEMO_MAX_ENTRIES;
  const memo = new Map<string, { readonly fingerprint: string; readonly value: T }>();
  const inFlight = new Map<string, Promise<Result<T, FrameworkError>>>();

  const remember = (key: string, fingerprint: string, value: T): void => {
    memo.delete(key);
    memo.set(key, { fingerprint, value });
    while (memo.size > maxEntries) {
      const oldest = memo.keys().next();
      if (oldest.done) break;
      memo.delete(oldest.value);
    }
  };

  const readAndParse = async (
    documents: DocumentSource,
    ref: FileRef,
    key: string,
    fingerprint: string | null,
    opts?: ReadOpts,
  ): Promise<Result<T, FrameworkError>> => {
    try {
      const bytes = await documents.getContent(ref, opts);
      if (!bytes.ok) return bytes;
      const parsed = await parse(bytes.value);
      if (parsed.ok && fingerprint !== null) {
        remember(key, fingerprint, parsed.value);
      }
      return parsed;
    } catch (error) {
      return err(cachedThrownError(error));
    }
  };

  return async (documents, ref, opts) => {
    if (opts?.signal?.aborted) return err(cachedAbortError());
    const key = fileRefKey(ref);

    let meta: Awaited<ReturnType<DocumentSource["getMetadata"]>>;
    try {
      meta = await documents.getMetadata(ref, opts);
    } catch (error) {
      return err(cachedThrownError(error));
    }
    if (!meta.ok) { // unread-failure: fail open — no metadata means no caching, but the read still works
      // Fail open: no metadata → no caching, but the read still works.
      return readAndParse(documents, ref, key, null, opts);
    }

    if (opts?.signal?.aborted) return err(cachedAbortError());
    const m = meta.value;
    const fingerprint = m.eTag ?? `${m.lastModified}:${m.sizeBytes ?? "?"}`;

    const hit = memo.get(key);
    if (hit !== undefined && hit.fingerprint === fingerprint) {
      memo.delete(key);
      memo.set(key, hit);
      return ok(hit.value);
    }

    const flightKey = `${key}@${fingerprint}`;
    let work = inFlight.get(flightKey);
    if (work === undefined) {
      work = readAndParse(documents, ref, key, fingerprint, undefined).finally(() => {
        inFlight.delete(flightKey);
      });
      inFlight.set(flightKey, work);
    }
    return awaitWithSignal(work, opts?.signal);
  };
};

/**
 * The fail-closed error for a `FileRef` variant an adapter does not implement —
 * the runtime half of the ref↔adapter contract the types cannot prove (ADR-0052).
 */
export const unsupportedRefError = (adapter: string, ref: FileRef): FrameworkError => ({
  kind: "node-crash",
  nodeId: nodeId(`${adapter}-capability`),
  message: `${adapter}: unsupported FileRef kind '${ref.kind}'`,
  retriability: "non-retriable",
});

/** A canned response for one `FileRef` (keyed by `fileRefKey`). */
export interface FakeDocRoute {
  readonly content?: Uint8Array;
  readonly metadata?: FileMeta;
  /** If set, both reads return this error (takes precedence). */
  readonly error?: FrameworkError;
}

const FAKE_NODE_ID = nodeId("document-source-fake");

const fakeMiss = (ref: FileRef, op: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: FAKE_NODE_ID,
  message: `fake: no ${op} route for ${fileRefKey(ref)}`,
  retriability: "non-retriable",
});

/**
 * In-memory fake for unit-testing nodes that use `ctx.documents`, keyed by
 * `fileRefKey(ref)`. Wire its `.client` onto the node context.
 *
 * @example
 * ```ts
 * const fakeDocs = createFakeDocumentSource({
 *   [fileRefKey(localPathRef("reports/q2.xlsx"))]: { content: new Uint8Array([1, 2, 3]) },
 * });
 * const ctx = makeNodeContext({ ..., capabilities: { documents: fakeDocs.client } });
 * ```
 */
export const createFakeDocumentSource = (
  routes: Readonly<Record<string, FakeDocRoute>>,
): CapabilityHandle<"documents"> => {
  const client: DocumentSource = {
    getContent: async (ref): Promise<Result<Uint8Array, FrameworkError>> => {
      const route = routes[fileRefKey(ref)];
      if (route?.error) return err(route.error);
      if (route?.content) return ok(route.content);
      return err(fakeMiss(ref, "content"));
    },

    getMetadata: async (ref): Promise<Result<FileMeta, FrameworkError>> => {
      const route = routes[fileRefKey(ref)];
      if (route?.error) return err(route.error);
      if (route?.metadata) return ok(route.metadata);
      return err(fakeMiss(ref, "metadata"));
    },
  };

  return { name: "documents", client };
};
