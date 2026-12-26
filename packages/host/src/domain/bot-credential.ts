/** Which credential the Teams bot signs in with (ADR-0127): exactly one of a client secret and a certificate. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";

export type BotCredential =
  | { readonly kind: "secret"; readonly secret: string }
  /** One PEM file holding the certificate and its unencrypted private key. */
  | { readonly kind: "certificate"; readonly path: string };

/** A blank value is none. */
export const botCredentialOf = (config: {
  readonly BOT_APP_CERTIFICATE_PATH?: string | undefined;
  readonly BOT_APP_PASSWORD?: string | undefined;
}): Result<BotCredential, "missing" | "ambiguous"> => {
  const { BOT_APP_CERTIFICATE_PATH: path, BOT_APP_PASSWORD: secret } = config;
  if (path && secret) return err("ambiguous");
  if (path) return ok({ kind: "certificate", path });
  return secret ? ok({ kind: "secret", secret }) : err("missing");
};
