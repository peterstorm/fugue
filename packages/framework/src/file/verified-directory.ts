// Verified-directory containment policy for the file backend (FR-016/FR-029).
//
// Portable Node has no openat traversal, so a directory is established as a
// non-symlink trust anchor (canonical realpath + device/inode, proven before
// I/O) and its identity is re-proven around writes. Pre-existing substitutions
// are rejected; races with a concurrent renamer are narrowed, not closed.
//
//   - `verifyDirectory` — establish (optionally create) an anchor; `null` when
//     a non-creating probe finds no entry.
//   - `assertDirectoryIdentity` — fail closed if the anchor was swapped.
//   - `verifyExistingFile` — a regular non-symlink file directly inside the
//     anchor; ENOENT propagates for the caller to classify.
//
// Helpers throw raw `Error`s; callers convert them to typed errors (ADR-0080).
//
// INV-1: `node:fs` and `node:path` only among node built-ins.

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMissingPathError, probeErrorCode, safeDiagnosticRender } from "../types/safe-error.js";

const render = safeDiagnosticRender;

export interface VerifiedDirectory {
  readonly path: string;
  readonly device: number;
  readonly inode: number;
}

/**
 * Establish a directory as a non-symlink trust anchor. A creating call returns
 * the anchor or throws; a non-creating probe returns `null` only on ENOENT.
 */
export function verifyDirectory(
  path: string,
  expectedParent: string | null,
  create: true,
): VerifiedDirectory;
export function verifyDirectory(
  path: string,
  expectedParent: string | null,
  create: false,
): VerifiedDirectory | null;
export function verifyDirectory(
  path: string,
  expectedParent: string | null,
  create: boolean,
): VerifiedDirectory | null;
export function verifyDirectory(
  path: string,
  expectedParent: string | null,
  create: boolean,
): VerifiedDirectory | null {
  if (create) {
    try {
      mkdirSync(path, { recursive: expectedParent === null });
    } catch (error) {
      const probe = probeErrorCode(error);
      if (!(probe.kind === "code" && probe.code === "EEXIST")) throw error;
    }
  }

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (!create && isMissingPathError(error)) return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing symbolic-link directory ${render(path)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`expected directory at ${render(path)}, found a non-directory entry`);
  }

  const canonical = realpathSync(path);
  if (expectedParent !== null && dirname(canonical) !== expectedParent) {
    throw new Error(
      `directory ${render(path)} resolves to ${render(canonical)}, outside verified parent ${render(expectedParent)}`,
    );
  }
  return Object.freeze({ path: canonical, device: stat.dev, inode: stat.ino });
}

export const assertDirectoryIdentity = (directory: VerifiedDirectory): void => {
  const stat = lstatSync(directory.path);
  if (
    stat.isSymbolicLink() || !stat.isDirectory() ||
    stat.dev !== directory.device || stat.ino !== directory.inode ||
    realpathSync(directory.path) !== directory.path
  ) {
    throw new Error(`verified directory identity changed during operation: ${render(directory.path)}`);
  }
};

export const verifyExistingFile = (
  parent: VerifiedDirectory,
  fileName: string,
): string => {
  assertDirectoryIdentity(parent);
  const candidate = join(parent.path, fileName);
  const stat = lstatSync(candidate);
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing symbolic-link file ${render(candidate)}`);
  }
  if (!stat.isFile()) {
    throw new Error(`expected regular file at ${render(candidate)}, found a non-file entry`);
  }
  const canonical = realpathSync(candidate);
  if (dirname(canonical) !== parent.path) {
    throw new Error(
      `file ${render(candidate)} resolves to ${render(canonical)}, outside verified parent ${render(parent.path)}`,
    );
  }
  return canonical;
};
