/**
 * A process killed outright leaves its Unix socket file behind, and no later
 * process can bind that path until the file is gone (ADR-0066).
 */

import { lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { connect } from "node:net";
import { probeErrorCode } from "@fuguejs/framework";

const socketAt = (path: string): BigIntStats | undefined => {
  const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return found?.isSocket() === true ? found : undefined;
};

/** A new file can get the inode number of the one it replaced, but not its change time. */
const isSameFile = (a: BigIntStats, b: BigIntStats | undefined): boolean =>
  b !== undefined && a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs;

/** Only a refusal proves that no process listens; any other failure proves nothing. */
const refusesConnections = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ path });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (cause) => {
      const probe = probeErrorCode(cause);
      resolve(probe.kind === "code" && probe.code === "ECONNREFUSED");
    });
  });

/**
 * Remove the socket file at `path` if no process listens on it, and say whether
 * one was removed. A live socket and any other kind of file stay, so the bind
 * that follows still refuses them. Throws when a dead socket cannot be removed.
 */
export const removeDeadSocket = async (path: string): Promise<boolean> => {
  const probed = socketAt(path);
  if (probed === undefined || !(await refusesConnections(path))) return false;
  // Another process may have replaced the file during the probe; that one was never asked.
  if (!isSameFile(probed, socketAt(path))) return false;
  unlinkSync(path);
  return true;
};
