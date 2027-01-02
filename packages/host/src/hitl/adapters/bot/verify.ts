/** Bot Framework verification is built in the standalone Teams bot package (ADR-0024). */

import { err, ok } from "@fuguejs/framework";
import { createVerifiedBotOf as createPackageVerifiedBotOf } from "@fuguejs/teams-bot";
import { parseEntraClientId } from "../../../domain/entra-guid.js";
import type { VerifiedBotOf } from "./ports.js";

export type { BotTokenVerifierOptions, SigningKeysUnavailable } from "@fuguejs/teams-bot";
export { bearer, createBotTokenVerifier } from "@fuguejs/teams-bot";

/** The host binds the verified bot's audience to its own EntraClientId brand. */
export const createVerifiedBotOf = (): VerifiedBotOf => {
  const verifiedBotOf = createPackageVerifiedBotOf();
  return async (authHeader) => {
    const verified = await verifiedBotOf(authHeader);
    if (!verified.ok) return verified;
    const appId = parseEntraClientId(verified.value);
    return appId.ok
      ? ok(appId.value)
      : err({ kind: "invalid", reason: "the token names no bot" });
  };
};
