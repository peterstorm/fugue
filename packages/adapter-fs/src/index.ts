/**
 * @fuguejs/fs — local-filesystem adapter for the generic `DocumentSource`
 * capability (`@fuguejs/document-source`).
 *
 * Reads files from a mounted directory for `ctx.documents`. No auth, no
 * network: wire a DAG end-to-end against a local `.xlsx`, then swap in
 * `@fuguejs/ms-graph` by configuration with no node changes. Handles only the
 * `localPath` `FileRef` variant; any other fails closed (ADR-0052).
 *
 * Security: every `localPath` is resolved against `rootDir` and rejected
 * (non-retriable) if it escapes it lexically or through a symlink — the local
 * equivalent of SharePoint's `Sites.Selected`.
 *
 * ```ts
 * const docs = createFsAdapter({ rootDir: "/data/reports" });
 * // in a node:
 * fetch: (input, ctx) => ctx.documents.getContent(localPathRef(`${input.period}.xlsx`)),
 * ```
 *
 * @satisfies ADR-0052 — Document-source capability (filesystem adapter)
 */

import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { readFile as nodeReadFile, realpath as nodeRealpath, stat as nodeStat } from "node:fs/promises";
import { match } from "ts-pattern";
import type { Result, FrameworkError, CapabilityHandle } from "@fuguejs/framework";
import { ok, err, nodeId, safeErrorMessage, probeErrorCode } from "@fuguejs/framework";
import type { DocumentSource, FileRef, FileMeta, ReadOpts } from "@fuguejs/document-source";
import { unsupportedRefError, isoUtcFromDate } from "@fuguejs/document-source";

// Re-export the port surface so `@fuguejs/fs` is a one-stop import.
export {
  localPathRef,
  fileRefKey,
  createFakeDocumentSource,
  isoUtcFromDate,
  parseIsoUtc,
} from "@fuguejs/document-source";
export type { FileRef, FileMeta, ReadOpts, DocumentSource, FakeDocRoute, IsoUtcTimestamp } from "@fuguejs/document-source";

/** The slice of `node:fs/promises` the adapter uses. */
export interface FsLike {
  /** Read a file. `opts.signal` aborts an in-flight read (`node:fs` honors it). */
  readFile(path: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array>;
  stat(path: string): Promise<{ size: number; mtimeMs: number }>;
  /** Resolve symlinks for confinement checks; production defaults to `node:fs/promises.realpath`. */
  realpath?(path: string): Promise<string>;
}

interface FsAdapterConfig {
  /** All `localPath` references resolve against, and are confined to, this tree (e.g. a PVC mount). */
  readonly rootDir: string;
  /** Defaults to `node:fs/promises`. */
  readonly fsImpl?: FsLike;
}

const FS_NODE_ID = nodeId("fs-capability");

const crashErr = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: FS_NODE_ID,
  message,
  retriability: "non-retriable",
});

const transientErr = (message: string): FrameworkError => ({
  kind: "transient",
  nodeId: FS_NODE_ID,
  message,
});

const abortedErr = (path: string): FrameworkError => ({
  kind: "aborted",
  reason: `fs read aborted by caller signal: ${path}`,
});

const isAbort = (e: unknown): boolean =>
  e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".csv": "text/csv",
  ".json": "application/json",
};

/**
 * Missing file / permission / is-a-directory are non-retriable; anything else
 * (EIO, EBUSY, EAGAIN, …) is transient. Exported for testing.
 */
export const mapFsError = (e: unknown, path: string): FrameworkError => {
  // Total probe: a hostile thrown value (revoked proxy, throwing getter)
  // cannot throw across this boundary.
  const probe = probeErrorCode(e);
  const code = probe.kind === "code" ? probe.code : "";
  if (code === "ENOENT") return crashErr(`file not found: ${path}`);
  if (code === "EACCES" || code === "EPERM") return crashErr(`permission denied: ${path}`);
  if (code === "EISDIR") return crashErr(`path is a directory: ${path}`);
  return transientErr(`fs error reading ${path}: ${safeErrorMessage(e)}`);
};

/** True when a relative path is the root itself, climbs out, or is absolute. */
const escapesRoot = (rel: string): boolean =>
  rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);

/**
 * Resolve a path against `rootDir`, confined to that tree. Rejects `../`
 * traversal, absolute paths that escape, and the root itself. Exported for testing.
 */
export const resolveWithinRoot = (
  rootDir: string,
  path: string,
): Result<string, FrameworkError> => {
  const root = resolve(rootDir);
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (escapesRoot(rel)) {
    return err(crashErr(`path escapes root '${rootDir}': '${path}'`));
  }
  return ok(abs);
};

const defaultFs: FsLike = {
  readFile: (p, opts) => nodeReadFile(p, opts),
  stat: async (p) => {
    const s = await nodeStat(p);
    return { size: s.size, mtimeMs: s.mtimeMs };
  },
  realpath: (p) => nodeRealpath(p),
};

type ResolvedLocalPath = Readonly<{
  absolutePath: string;
  authoredPath: string;
}>;

const resolveLocalPath = (root: string, ref: FileRef): Result<ResolvedLocalPath, FrameworkError> =>
  match(ref)
    .with({ kind: "localPath" }, (localRef) => {
      const absolute = resolveWithinRoot(root, localRef.path);
      return absolute.ok
        ? ok({ absolutePath: absolute.value, authoredPath: localRef.path })
        : absolute;
    })
    .otherwise((foreignRef) => err(unsupportedRefError("fs", foreignRef)));

/** Verify the realpath of the root and the target, so a symlink cannot escape. */
const confineRealPath = async (
  fs: FsLike,
  root: string,
  absolutePath: string,
): Promise<Result<string, FrameworkError>> => {
  if (fs.realpath === undefined) return ok(absolutePath);
  try {
    const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(absolutePath)]);
    const rel = relative(realRoot, realTarget);
    if (escapesRoot(rel)) {
      return err(crashErr(`path escapes root '${root}' via symlink: '${absolutePath}'`));
    }
    return ok(absolutePath);
  } catch (e) {
    return err(mapFsError(e, absolutePath));
  }
};

const toFileMeta = (
  stat: { size: number; mtimeMs: number },
  resolved: ResolvedLocalPath,
): FileMeta => {
  const name = basename(resolved.absolutePath);
  const mime = MIME_BY_EXT[extname(name).toLowerCase()];
  return {
    id: resolved.authoredPath,
    name,
    sizeBytes: stat.size,
    lastModified: isoUtcFromDate(new Date(stat.mtimeMs)),
    ...(mime !== undefined ? { mimeType: mime } : {}),
  };
};

const readContent = async (
  fs: FsLike,
  root: string,
  ref: FileRef,
  opts: ReadOpts | undefined,
): Promise<Result<Uint8Array, FrameworkError>> => {
  const resolved = resolveLocalPath(root, ref);
  if (!resolved.ok) return resolved;
  const { absolutePath } = resolved.value;
  if (opts?.signal?.aborted) return err(abortedErr(absolutePath));
  const confined = await confineRealPath(fs, root, absolutePath);
  if (!confined.ok) return confined;
  try {
    // A mid-read abort maps to `aborted`, not a transient fs fault, matching
    // the ms-graph adapter.
    return ok(await fs.readFile(absolutePath, opts?.signal !== undefined ? { signal: opts.signal } : {}));
  } catch (e) {
    if (isAbort(e) || opts?.signal?.aborted) return err(abortedErr(absolutePath));
    return err(mapFsError(e, absolutePath));
  }
};

const readMetadata = async (
  fs: FsLike,
  root: string,
  ref: FileRef,
  opts: ReadOpts | undefined,
): Promise<Result<FileMeta, FrameworkError>> => {
  const resolved = resolveLocalPath(root, ref);
  if (!resolved.ok) return resolved;
  const { absolutePath } = resolved.value;
  // `stat` takes no signal, so abort is honored only up front.
  if (opts?.signal?.aborted) return err(abortedErr(absolutePath));
  const confined = await confineRealPath(fs, root, absolutePath);
  if (!confined.ok) return confined;
  try {
    return ok(toFileMeta(await fs.stat(absolutePath), resolved.value));
  } catch (e) {
    return err(mapFsError(e, absolutePath));
  }
};

/**
 * A filesystem `DocumentSource` handle rooted at `config.rootDir`. `connect()`
 * and `healthCheck()` stat `rootDir`; `close()` is a no-op.
 */
export const createFsAdapter = (config: FsAdapterConfig): CapabilityHandle<"documents"> => {
  const fs = config.fsImpl ?? defaultFs;
  const root = resolve(config.rootDir);

  const client: DocumentSource = {
    getContent: (ref, opts) => readContent(fs, root, ref, opts),
    getMetadata: (ref, opts) => readMetadata(fs, root, ref, opts),
  };

  return {
    name: "documents",
    client,

    connect: async () => {
      try {
        await fs.stat(root);
      } catch (e) {
        throw new Error(`fs: rootDir '${config.rootDir}' is not accessible at connect: ${safeErrorMessage(e)}`);
      }
    },

    close: async () => {},

    healthCheck: async (): Promise<Result<void, string>> => {
      try {
        await fs.stat(root);
        return ok(undefined);
      } catch (e) {
        return err(`fs: rootDir '${config.rootDir}' inaccessible: ${safeErrorMessage(e)}`);
      }
    },
  };
};
