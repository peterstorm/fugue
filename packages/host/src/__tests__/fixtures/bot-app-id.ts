import { parseEntraClientId } from "../../domain/entra-guid.js";
import type { EntraClientId } from "../../domain/run-authority-contract.js";

/** The application id of a Teams bot. */
export const botAppId = (raw: string): EntraClientId => {
  const parsed = parseEntraClientId(raw);
  if (!parsed.ok) throw new Error(`not an application id: ${raw}`);
  return parsed.value;
};
