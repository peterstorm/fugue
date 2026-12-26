/**
 * How the bot proves who it is at the token endpoint (ADR-0127): a client
 * secret, or a certificate whose private key is never sent. The certificate's
 * file is read at every sign-in, so a replaced one is used without a restart.
 * No fault or log line here carries key material.
 */

import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";

export type BotCredential =
  | { readonly kind: "secret"; readonly secret: string }
  /** One PEM file holding the certificate and its unencrypted private key. */
  | { readonly kind: "certificate"; readonly path: string };

/** A certificate with its own key. Only `parseBotCertificate` makes one. */
export interface BotCertificate {
  readonly key: KeyObject;
  /** The certificate's base64url SHA-256, by which Entra finds the one uploaded. */
  readonly thumbprint: string;
  readonly expiresAtMs: number;
}

export type BotCertificateFault =
  | { readonly kind: "file-unreadable"; readonly cause: string }
  | { readonly kind: "no-private-key" }
  | { readonly kind: "private-key-unreadable" }
  | { readonly kind: "private-key-unsupported" }
  | { readonly kind: "no-certificate-for-key" }
  | { readonly kind: "expired"; readonly at: string }
  | { readonly kind: "signing-failed"; readonly cause: string };

const MIN_RSA_BITS = 2048;

/** Names the file, never its content. */
export const describeCertificateFault = (path: string, fault: BotCertificateFault): string => {
  const reason = match(fault)
    .with({ kind: "file-unreadable" }, ({ cause }) => `the file cannot be read (${cause})`)
    .with({ kind: "no-private-key" }, () => "it holds no private key")
    .with({ kind: "private-key-unreadable" }, () => "its private key cannot be read, or is encrypted")
    .with({ kind: "private-key-unsupported" }, () => `its private key is not RSA of at least ${MIN_RSA_BITS} bits`)
    .with({ kind: "no-certificate-for-key" }, () => "it holds no certificate that belongs to its private key")
    .with({ kind: "expired" }, ({ at }) => `it expired at ${at}`)
    .with({ kind: "signing-failed" }, ({ cause }) => `it could not sign (${cause})`)
    .exhaustive();
  return `the bot certificate '${path}' is unusable: ${reason}`;
};

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g;

const parsedOrUndefined = <T>(parse: () => T): T | undefined => {
  try {
    return parse();
  } catch {
    return undefined;
  }
};

/** Blocks may stand in any order, and a chain may be among them: the certificate is the one the key belongs to. */
export const parseBotCertificate = (pem: string): Result<BotCertificate, BotCertificateFault> => {
  const blocks = [...pem.matchAll(PEM_BLOCK)].map(([text, label = ""]) => ({ text, label }));
  const keyBlock = blocks.find(({ label }) => label.endsWith("PRIVATE KEY"));
  if (keyBlock === undefined) return err({ kind: "no-private-key" });
  const key = parsedOrUndefined(() => createPrivateKey(keyBlock.text));
  if (key === undefined) return err({ kind: "private-key-unreadable" });
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    return err({ kind: "private-key-unsupported" });
  }
  const certificate = blocks
    .filter(({ label }) => label === "CERTIFICATE")
    .flatMap(({ text }) => parsedOrUndefined(() => new X509Certificate(text)) ?? [])
    .find((candidate) => candidate.checkPrivateKey(key));
  if (certificate === undefined) return err({ kind: "no-certificate-for-key" });
  return ok({
    key,
    thumbprint: createHash("sha256").update(certificate.raw).digest("base64url"),
    expiresAtMs: Date.parse(certificate.validTo),
  });
};

const EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1000;

/** The certificate at `path`, unexpired at `nowMs`. Warns from 30 days before it expires. */
export const readBotCertificate = (path: string, nowMs: number, logger?: LogPort): Result<BotCertificate, BotCertificateFault> => {
  let pem: string;
  try {
    pem = readFileSync(path, "utf8");
  } catch (e) {
    return err({ kind: "file-unreadable", cause: safeErrorMessage(e) });
  }
  const parsed = parseBotCertificate(pem);
  if (!parsed.ok) return parsed;
  const expiresAt = new Date(parsed.value.expiresAtMs).toISOString();
  if (parsed.value.expiresAtMs <= nowMs) return err({ kind: "expired", at: expiresAt });
  if (parsed.value.expiresAtMs - nowMs <= EXPIRY_WARNING_MS) {
    logWithoutThrowing(logger, "warn", "hitl/bot: the bot's certificate expires soon; replace the file before then", { path, expiresAt });
  }
  return parsed;
};

interface BotClient {
  readonly appId: string;
  readonly tokenUrl: string;
}

const ASSERTION_LIFETIME_SEC = 300;

/** A signed statement that this client holds the certificate's key, good for one endpoint and a few minutes. */
const signAssertion = async (
  { key, thumbprint }: BotCertificate,
  { appId, tokenUrl }: BotClient,
  nowMs: number,
): Promise<Result<string, BotCertificateFault>> => {
  const nowSec = Math.floor(nowMs / 1000);
  try {
    const { SignJWT } = await import("jose");
    const assertion = new SignJWT({})
      .setProtectedHeader({ alg: "PS256", typ: "JWT", "x5t#S256": thumbprint })
      .setIssuer(appId)
      .setSubject(appId)
      .setAudience(tokenUrl)
      .setJti(crypto.randomUUID())
      .setNotBefore(nowSec)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ASSERTION_LIFETIME_SEC);
    return ok(await assertion.sign(key));
  } catch (e) {
    return err({ kind: "signing-failed", cause: safeErrorMessage(e) });
  }
};

/** The token request's fields that prove the client, or why there are none. */
export const clientProofOf = async (
  credential: BotCredential,
  client: BotClient,
  nowMs: number,
  logger?: LogPort,
): Promise<Result<Readonly<Record<string, string>>, string>> => {
  if (credential.kind === "secret") return ok({ client_secret: credential.secret });
  const certificate = readBotCertificate(credential.path, nowMs, logger);
  const assertion = certificate.ok ? await signAssertion(certificate.value, client, nowMs) : certificate;
  return assertion.ok
    ? ok({
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion.value,
      })
    : err(describeCertificateFault(credential.path, assertion.error));
};
