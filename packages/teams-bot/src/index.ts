/** @fuguejs/teams-bot — Bot Framework auth, credential, allowlist and connector toolkit. */

export type { Result } from "./result.js";
export { ok, err } from "./result.js";
export type { TeamsBotLogger } from "./logging.js";
export type { BotCredential } from "./credential.js";
export { botCredentialOf } from "./credential.js";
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
export { parseTeamsMessageId } from "./ports.js";
export type {
  BotCertificate,
  BotCertificateContentFault,
  BotCertificateUnusable,
} from "./bot-credential.js";
export {
  checkBotCredential,
  clientProofOf,
  describeUnusableCertificate,
  usableBotCertificate,
} from "./bot-credential.js";
export type { BotSignIn, BotTokenConfig, BotTokenSource } from "./bot-token.js";
export { createBotTokenSource } from "./bot-token.js";
export type { BotFetch, BotTokenVerifierOptions, SigningKeysUnavailable } from "./verify.js";
export { bearer, createBotTokenVerifier, createVerifiedBotOf } from "./verify.js";
export type { BotServiceUrlOptions } from "./trusted-host.js";
export { isTrustedBotServiceUrl, parseBotServiceUrlAllowlist } from "./trusted-host.js";
export type { BotConnectorConfig } from "./connector.js";
export { createBotConnector } from "./connector.js";
export { lazyJwks, type JwksResolver } from "./lazy-jwks.js";
export { joseFaultKind } from "./jose-fault.js";
export type { OAuthErrorCode, TokenRefusal } from "./token-refusal.js";
export { tokenRefusalOf } from "./token-refusal.js";
