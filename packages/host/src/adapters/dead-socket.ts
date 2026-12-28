/**
 * A process killed outright leaves its Unix socket file behind, and no later
 * process can bind that path until the file is gone (ADR-0066).
 */

import { lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { connect } from "node:net";
import { probeErrorCode, safeErrorMessage } from "@fuguejs/framework";

/** Only `refused` proves that no process listens. */
export type SocketProbe =
  | { readonly kind: "answered" }
  | { readonly kind: "refused" }
  | { readonly kind: "failed"; readonly reason: string };

export type DeadSocketRemoval =
  | { readonly kind: "removed" }
  | { readonly kind: "nothing-dead" }
  /** The socket stays, because the probe could not tell whether a process listens on it. */
  | { readonly kind: "unknown"; readonly reason: string };

const socketAt = (path: string): BigIntStats | undefined => {
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return found?.isSocket() === true ? found : undefined;
};

/**
 * A new file can get the inode number of the one it replaced. The change time
 * tells them apart unless both were created within one tick of the file clock.
 */
const isSameFile = (a: BigIntStats, b: BigIntStats | undefined): boolean =>
  b !== undefined && a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;

const probeSocket = (path: string): Promise<SocketProbe> =>
  new Promise((resolve) => {
    const socket = connect({ path });
    socket.once("connect", () => {
      socket.destroy();
      resolve({ kind: "answered" });
    });
    socket.once("error", (cause) => {
      const code = probeErrorCode(cause);
      resolve(code.kind === "code" && code.code === "ECONNREFUSED"
        ? { kind: "refused" }
        : { kind: "failed", reason: safeErrorMessage(cause) });
    });
  });

/**
 * Remove the socket file at `path` if no process listens on it. A socket that
 * answers, one that replaced the probed one, and any other kind of file stay, so
 * the bind that follows still refuses them. The last check and the removal are
 * two steps: the caller must not let another process bind `path` meanwhile, which
 * for a worker is the supervisor's one spawn per tenant. Throws when a dead socket
 * cannot be removed.
 */
export const removeDeadSocket = async (
  path: string,
  probe: (path: string) => Promise<SocketProbe> = probeSocket,
): Promise<DeadSocketRemoval> => {
  const probed = socketAt(path);
  if (probed === undefined) return { kind: "nothing-dead" };
  const answer = await probe(path);
  if (answer.kind === "failed") return { kind: "unknown", reason: answer.reason };
  if (answer.kind === "answered" || !isSameFile(probed, socketAt(path))) return { kind: "nothing-dead" };
  unlinkSync(path);
  return { kind: "removed" };
};
