/** The Bot Framework serviceUrl allowlist lives in the standalone Teams bot package (ADR-0024). */

export type { BotServiceUrlOptions } from "@fuguejs/teams-bot";
export { isTrustedBotServiceUrl, parseBotServiceUrlAllowlist } from "@fuguejs/teams-bot";
