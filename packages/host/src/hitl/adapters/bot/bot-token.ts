/** App-only bot tokens live in the standalone Teams bot package (ADR-0024). */

export type { BotSignIn, BotTokenConfig, BotTokenSource } from "@fuguejs/teams-bot";
export { createBotTokenSource } from "@fuguejs/teams-bot";
