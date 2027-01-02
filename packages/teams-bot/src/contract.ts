/** Type-only contract for consumers: Result and the bot ports, with no runtime import cost. */

export type { Result } from "./result.js";
export type { TeamsBotLogger } from "./logging.js";
export type { BotCredential } from "./credential.js";
export type {
  BotAuthError,
  BotConnectorError,
  BotConnectorPort,
  BotTokenUnavailable,
  ConversationReference,
  MessageEditPort,
  PostedMessage,
  TeamsMessageId,
  VerifiedBotOf,
  VerifyBotToken,
} from "./ports.js";
export type {
  BotCertificate,
  BotCertificateContentFault,
  BotCertificateUnusable,
} from "./bot-credential.js";
export type { BotSignIn, BotTokenConfig, BotTokenSource } from "./bot-token.js";
export type { BotFetch, BotTokenVerifierOptions, SigningKeysUnavailable } from "./verify.js";
export type { BotServiceUrlOptions } from "./trusted-host.js";
export type { BotConnectorConfig } from "./connector.js";
export type { JwksResolver } from "./lazy-jwks.js";
export type { OAuthErrorCode, TokenRefusal } from "./token-refusal.js";
