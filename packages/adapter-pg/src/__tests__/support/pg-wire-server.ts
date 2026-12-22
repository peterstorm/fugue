/** A server that speaks just enough of the Postgres protocol for the real driver to connect, query and be hung up on. */

import { createServer, type Socket } from "node:net";

const int32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};

const message = (type: string, body: Buffer): Buffer => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);

const READY = message("Z", Buffer.from("I"));
const AUTHENTICATED = Buffer.concat([message("R", int32(0)), READY]);
const EMPTY_RESULT = Buffer.concat([message("C", Buffer.from("SELECT 0\0")), READY]);
const SHUTDOWN = message("E", Buffer.from("SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0"));

export interface PgWireServer {
  readonly port: number;
  /** End every open connection the way a database restart does. */
  readonly shutDownConnections: () => void;
  readonly stop: () => Promise<void>;
}

export const startPgWireServer = async (onQuery: "answer" | "shut-down"): Promise<PgWireServer> => {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => open.delete(socket));
    socket.once("data", () => {
      socket.write(AUTHENTICATED);
      socket.on("data", () => (onQuery === "answer" ? socket.write(EMPTY_RESULT) : socket.end(SHUTDOWN)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not listening on a port");
  return {
    port: address.port,
    shutDownConnections: () => {
      for (const socket of open) socket.end(SHUTDOWN);
    },
    stop: () =>
      new Promise((resolve) => {
        for (const socket of open) socket.destroy();
        server.close(() => resolve());
      }),
  };
};
