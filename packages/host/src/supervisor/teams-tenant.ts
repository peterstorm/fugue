/**
 * Which tenant a request from Microsoft Teams belongs to (ADR-0132). It carries
 * no team token but a Bot Framework JWT, whose audience is the bot it was sent
 * to; a bot belongs to at most one active tenant, so the audience names the tenant.
 *
 * The audience is first read unverified, only to choose which bot to verify for;
 * nothing is routed, and no worker started, before the signature holds. A bot
 * nobody registered and a bad token are the same 401, so a caller cannot probe
 * for tenants. The worker verifies the token again and alone decides who may approve.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { EntraClientId } from "../domain/run-authority-contract.js";
import type { Tenant } from "../domain/tenant.js";
import { authServiceUnavailable } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { BotTokens } from "../hitl/adapters/bot/ports.js";
import type { LogPort } from "../ports.js";

export interface TeamsTenantDeps {
  readonly tokens: BotTokens;
  /** The active tenant that registered this bot (`teamsBotAppId`). */
  readonly tenantForBot: (appId: EntraClientId) => Tenant | undefined;
  readonly logger: LogPort;
}

export type AuthenticateTeamsBot = (authHeader: string | undefined) => Promise<Result<Tenant, HostError>>;

const REFUSED: HostError = { kind: "unauthorized", reason: "invalid token" };

export const createTeamsBotAuthenticator = ({ tokens, tenantForBot, logger }: TeamsTenantDeps): AuthenticateTeamsBot =>
  async (authHeader) => {
    const appId = await tokens.claimedBot(authHeader);
    if (appId === undefined) return err(REFUSED);

    const tenant = tenantForBot(appId);
    if (tenant === undefined) {
      logWithoutThrowing(logger, "warn", "[supervisor] refused a message from Teams: no active tenant has this bot as its teamsBotAppId", { appId });
      return err(REFUSED);
    }

    const verified = await tokens.verifyFor(appId)(authHeader);
    if (verified.ok) return ok(tenant);
    logWithoutThrowing(logger, "warn", "[supervisor] refused a message from Teams: its token could not be verified", { tenant: tenant.id, ...verified.error });
    return err(verified.error.kind === "unavailable" ? authServiceUnavailable("bot-token-verify") : REFUSED);
  };
