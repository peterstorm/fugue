import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

/** Redis behind a proxy, so a test can take it away without stopping the server. */
export const redisBehindProxy = async (redisUrl: string) => {
  const target = new URL(redisUrl);
  const sockets = new Set<Socket>();
  let silent = false;
  const dead = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || "6379"), target.hostname);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(from);
      from.on("error", () => {});
      from.on("close", () => { sockets.delete(from); to.destroy(); });
      from.on("data", (bytes) => { if (!silent && !dead.has(from)) to.write(bytes); });
    }
  });
  const listen = (port: number) => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const { port } = server.address() as AddressInfo;
  const url = new URL(redisUrl);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  return {
    url: url.href,
    /** Refuse and end every connection. */
    cut: (): void => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
    /** Keep the connections open and pass nothing on. */
    silence: (): void => { silent = true; },
    /** Do that to the connections open now; new ones work. */
    failOver: (): void => { for (const socket of sockets) dead.add(socket); },
    openConnections: () => sockets.size,
  };
};
