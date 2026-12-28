import { parseEntraClientId } from "../../entra-guid.js";
import type { EntraClientId } from "../../run-authority-contract.js";
import { unwrap } from "../fixtures.js";

/** The application id of a Teams bot. */
export const botAppId = (raw: string): EntraClientId => unwrap(parseEntraClientId(raw));

/** For a test in which any bot will do. */
export const A_BOT = botAppId("b07b07b0-1111-4222-8333-444444444444");
