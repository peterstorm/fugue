import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDeadSocket, type SocketProbe } from "../../adapters/dead-socket.js";
import { leaveDeadSocket } from "../fixtures/dead-socket.js";
import { fetchOverUds } from "../fixtures/host-boot-fakes.js";

/** Root passes every permission check, so a refusal by permission cannot be shown. */
const isRoot = process.getuid?.() === 0;

describe("removeDeadSocket", () => {
  let dir = "";
  let path = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fugue-dead-"));
    path = join(dir, "acme.sock");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("removes the socket of a killed process, once", async () => {
    await leaveDeadSocket(path);
    expect(await removeDeadSocket(path)).toEqual({ kind: "removed" });
    expect(existsSync(path)).toBe(false);
    expect(await removeDeadSocket(path)).toEqual({ kind: "nothing-dead" });
  });

  it("leaves a socket that a process listens on", async () => {
    const server = Bun.serve({ unix: path, fetch: () => new Response("still here") });
    try {
      expect(await removeDeadSocket(path)).toEqual({ kind: "nothing-dead" });
      expect(await (await fetchOverUds(path, "/")).text()).toBe("still here");
    } finally {
      await server.stop(true);
    }
  });

  it("hangs up on a process that answers the probe", async () => {
    const hungUp = Promise.withResolvers<"closed">();
    const server = createServer((connection) => { connection.once("close", () => hungUp.resolve("closed")).resume(); });
    await new Promise<void>((listening) => { server.listen(path, listening); });
    try {
      expect(await removeDeadSocket(path)).toEqual({ kind: "nothing-dead" });
      expect(await Promise.race([hungUp.promise, Bun.sleep(2_000)])).toBe("closed");
    } finally {
      server.close();
    }
  });

  it("leaves a socket that replaced the dead one during the probe", async () => {
    await leaveDeadSocket(path);
    let server: ReturnType<typeof Bun.serve> | undefined;
    const replacedMeanwhile = async (): Promise<SocketProbe> => {
      rmSync(path);
      server = Bun.serve({ unix: path, fetch: () => new Response("newer") });
      return { kind: "refused" };
    };
    try {
      expect(await removeDeadSocket(path, replacedMeanwhile)).toEqual({ kind: "nothing-dead" });
      expect(await (await fetchOverUds(path, "/")).text()).toBe("newer");
    } finally {
      await server?.stop(true);
    }
  });

  it.skipIf(isRoot)("leaves a socket it may not connect to, and says why", async () => {
    await leaveDeadSocket(path);
    chmodSync(path, 0);
    expect(await removeDeadSocket(path)).toEqual({ kind: "unknown", reason: expect.stringContaining("EACCES") });
    expect(existsSync(path)).toBe(true);
  });

  it.skipIf(isRoot)("rejects when it cannot remove a dead socket", async () => {
    await leaveDeadSocket(path);
    chmodSync(dir, 0o500);
    try {
      await expect(removeDeadSocket(path)).rejects.toThrow("EACCES");
      expect(existsSync(path)).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("leaves a file that is not a socket, though a connection to it is refused too", async () => {
    writeFileSync(path, "notes");
    expect(await removeDeadSocket(path)).toEqual({ kind: "nothing-dead" });
    expect(readFileSync(path, "utf8")).toBe("notes");
  });

  it("leaves a link to a dead socket", async () => {
    await leaveDeadSocket(path);
    const link = join(dir, "link.sock");
    symlinkSync(path, link);
    expect(await removeDeadSocket(link)).toEqual({ kind: "nothing-dead" });
    expect(existsSync(path)).toBe(true);
  });
});

describe("leaveDeadSocket", () => {
  it("rejects when it could not leave a socket, so no test passes without one", async () => {
    await expect(leaveDeadSocket("/no-such-directory/acme.sock")).rejects.toThrow("no dead socket was left");
  });
});
