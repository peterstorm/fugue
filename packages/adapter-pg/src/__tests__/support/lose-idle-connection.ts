/** Run as a child process by pg-adapter.test.ts: loses an idle connection, then queries again. */

import { createPgAdapter } from "../../index.js";
import { startPgWireServer } from "./pg-wire-server.js";

const server = await startPgWireServer("answer");
const handle = createPgAdapter({ connectionString: `postgres://zquser:zqpwdzq@127.0.0.1:${server.port}/d` });
await handle.connect?.();
server.shutDownConnections();
await Bun.sleep(100);
console.error(`queried again: ${(await handle.client.execute("SELECT 1")).ok}`);
await handle.close?.();
await server.stop();
