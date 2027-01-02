/** Bot credential handling lives in the standalone Teams bot package (ADR-0024). */

export type {
  BotCertificate,
  BotCertificateContentFault,
  BotCertificateUnusable,
} from "@fuguejs/teams-bot";
export {
  checkBotCredential,
  clientProofOf,
  describeUnusableCertificate,
  usableBotCertificate,
} from "@fuguejs/teams-bot";
