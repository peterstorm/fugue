/** Where a host asks for its reviews, decided once from its settings: every module that depends on the choice asks here. Pure. */

import type { EntraClientId } from "../domain/run-authority-contract.js";
import type { Team } from "../domain/auth.js";
import { botCredentialOf } from "../domain/bot-credential.js";
import type { BotCredential } from "../domain/bot-credential.js";
import type { HostConfig } from "../domain/config.js";
import type { TelegramSettings } from "../domain/telegram-settings.js";
import { tcpListenerOf } from "../domain/tcp-listener.js";

/**
 * HITL notifier transport (ADR-0060, ADR-0138, ADR-0142). Telegram, and an app
 * that asks for the reviews, are never configured beside another. Of the Teams
 * ones, precedence: a Bot Framework id with its credential, then
 * `TEAMS_WEBHOOK_URL` with its owning `TEAMS_WEBHOOK_TEAM` (so a webhook beats a
 * bot with none), then a lone `BOT_APP_ID` (disabled, warned once), then
 * unconfigured.
 */
export type HitlNotifierSelection =
  | {
      readonly kind: "bot-framework";
      readonly appId: EntraClientId;
      readonly credential: BotCredential;
      readonly tokenUrl?: string;
    }
  | {
      readonly kind: "webhook";
      readonly webhookUrl: string;
      /** The one owning team this channel belongs to; another team's cards are refused. */
      readonly team: Team;
      /** `HITL_APPROVAL_BASE_URL`, else the host's own port: `http://localhost:<PORT>`, or at BIND_ADDRESS. */
      readonly approvalBaseUrl: string;
    }
  | { readonly kind: "telegram"; readonly settings: TelegramSettings }
  /** Nothing is sent: another app asks for the open reviews. */
  | { readonly kind: "api" }
  | {
      readonly kind: "disabled";
      readonly reason: "bot-credential-missing" | "webhook-team-missing" | "unconfigured";
    };

export type HitlTransportConfig = Pick<
  HostConfig,
  | "BOT_APP_ID" | "BOT_APP_CERTIFICATE_PATH" | "BOT_APP_PASSWORD" | "BOT_TOKEN_URL"
  | "TEAMS_WEBHOOK_URL" | "TEAMS_WEBHOOK_TEAM" | "HITL_APPROVAL_BASE_URL" | "PORT" | "BIND_ADDRESS" | "telegram" | "HITL_REVIEWS_VIA_API"
>;

export const selectHitlNotifierTransport = (config: HitlTransportConfig): HitlNotifierSelection => {
  if (config.HITL_REVIEWS_VIA_API) return { kind: "api" };
  if (config.telegram !== undefined) return { kind: "telegram", settings: config.telegram };
  const credential = botCredentialOf(config);
  if (config.BOT_APP_ID !== undefined && credential.ok) { // unread-failure: a bot without one is reported as disabled below
    return {
      kind: "bot-framework",
      appId: config.BOT_APP_ID,
      credential: credential.value,
      ...(config.BOT_TOKEN_URL !== undefined ? { tokenUrl: config.BOT_TOKEN_URL } : {}),
    };
  }
  if (config.TEAMS_WEBHOOK_URL !== undefined) {
    if (config.TEAMS_WEBHOOK_TEAM === undefined) return { kind: "disabled", reason: "webhook-team-missing" };
    return {
      kind: "webhook",
      webhookUrl: config.TEAMS_WEBHOOK_URL,
      team: config.TEAMS_WEBHOOK_TEAM,
      approvalBaseUrl: config.HITL_APPROVAL_BASE_URL ?? tcpListenerOf(config).selfUrl,
    };
  }
  if (config.BOT_APP_ID !== undefined) {
    return { kind: "disabled", reason: "bot-credential-missing" };
  }
  return { kind: "disabled", reason: "unconfigured" };
};
