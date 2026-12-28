/**
 * Which tenant a request from Microsoft Teams belongs to (ADR-0132). It carries
 * no team token but a Bot Framework JWT, whose audience is the bot it was sent
 * to; a bot belongs to at most one active tenant, so the audience names the tenant.
 *
 * The token is verified before any tenant is looked up, so no tenant is found, and
 * no worker started, for a message Microsoft did not send. A bot nobody registered
 * and a bad token are the same 401, and unreadable signing keys are the same 503
 * for every bot, so a caller cannot probe for tenants. The worker verifies the
 * token again and alone decides who may approve.
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { Tenant } from "../domain/tenant.js";
import { authServiceUnavailable } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { VerifiedBotOf } from "../hitl/adapters/bot/ports.js";
import type { LogPort } from "../ports.js";
import type { RegistryView } from "./registry/registry-view.js";

export interface TeamsTenantDeps extends Pick<RegistryView, "tenantForBot"> {
  readonly verifiedBotOf: VerifiedBotOf;
  readonly logger: LogPort;
}

export type AuthenticateTeamsBot = (authHeader: string | undefined) => Promise<Result<Tenant, HostError>>;

const REFUSED: HostError = { kind: "unauthorized", reason: "invalid token" };

export const createTeamsBotAuthenticator = ({ verifiedBotOf, tenantForBot, logger }: TeamsTenantDeps): AuthenticateTeamsBot =>
  async (authHeader) => {
    const bot = await verifiedBotOf(authHeader);
    if (!bot.ok) {
      logWithoutThrowing(logger, "warn", "[supervisor] refused a message from Teams: its token could not be verified", { ...bot.error });
      return err(bot.error.kind === "unavailable" ? authServiceUnavailable("bot-token-verify") : REFUSED);
    }

    const tenant = tenantForBot(bot.value);
    if (tenant !== undefined) return ok(tenant);
    logWithoutThrowing(logger, "warn", "[supervisor] refused a message from Teams: no active tenant has this bot as its teamsBotAppId", { appId: bot.value });
    return err(REFUSED);
  };
