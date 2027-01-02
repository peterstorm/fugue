/**
 * How the bot proves who it is at the token endpoint: a client secret, or a
 * certificate whose private key is never sent. The certificate's file is read
 * at every sign-in, so a replaced one is used without a restart. No fault or
 * log line here carries key material.
 */

import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { match } from "ts-pattern";
import type { BotCredential } from "./credential.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import { logSafely, safeErrorMessage, tryCatch } from "./logging.js";
import type { TeamsBotLogger } from "./logging.js";

declare const usable: unique symbol;

/** A certificate with its own key, valid when `usableBotCertificate`, its only maker, was asked. */
export interface BotCertificate {
  readonly [usable]: true;
  readonly key: KeyObject;
  /** The certificate's base64url SHA-256, by which Entra finds the one uploaded. */
  readonly thumbprint: string;
  readonly expiresAtMs: number;
}

/** What a file's content can be refused for. */
export type BotCertificateContentFault =
  | { readonly kind: "no-private-key" }
  | { readonly kind: "private-key-unreadable" }
  | { readonly kind: "private-key-unsupported" }
  | { readonly kind: "certificate-unreadable" }
  | { readonly kind: "no-certificate-for-key" }
  | { readonly kind: "not-yet-valid"; readonly from: string }
  | { readonly kind: "expired"; readonly at: string };

type BotCertificateFileFault = BotCertificateContentFault | { readonly kind: "file-unreadable"; readonly cause: string };

type SigningFault = { readonly kind: "signing-failed"; readonly cause: string };

/** The certificate at `path` cannot sign the bot in. */
export interface BotCertificateUnusable {
  readonly path: string;
  readonly fault: BotCertificateFileFault | SigningFault;
}

const MIN_RSA_BITS = 2048;

/** Names the file, never its content. */
export const describeUnusableCertificate = ({ path, fault }: BotCertificateUnusable): string => {
  const reason = match(fault)
    .with({ kind: "file-unreadable" }, ({ cause }) => `the file cannot be read (${cause})`)
    .with({ kind: "no-private-key" }, () => "it holds no private key")
    .with({ kind: "private-key-unreadable" }, () => "its private key cannot be read, or is encrypted")
    .with({ kind: "private-key-unsupported" }, () => `its private key is not RSA of at least ${MIN_RSA_BITS} bits`)
    .with({ kind: "certificate-unreadable" }, () => "a certificate in it cannot be read, and no other belongs to its private key")
    .with({ kind: "no-certificate-for-key" }, () => "it holds no certificate that belongs to its private key")
    .with({ kind: "not-yet-valid" }, ({ from }) => `it is not valid before ${from}`)
    .with({ kind: "expired" }, ({ at }) => `it expired at ${at}`)
    .with({ kind: "signing-failed" }, ({ cause }) => `it could not sign (${cause})`)
    .exhaustive();
  return `the bot certificate '${path}' is unusable: ${reason}`;
};

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g;

type PemBlock = { readonly label: string; readonly text: string };

const signingKeyOf = (blocks: readonly PemBlock[]): Result<KeyObject, BotCertificateContentFault> => {
  const block = blocks.find(({ label }) => label.endsWith("PRIVATE KEY"));
  if (block === undefined) return err({ kind: "no-private-key" });
  const key = tryCatch(() => createPrivateKey(block.text));
  if (!key.ok) return err({ kind: "private-key-unreadable" });
  const { asymmetricKeyType, asymmetricKeyDetails } = key.value;
  return asymmetricKeyType === "rsa" && (asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS
    ? ok(key.value)
    : err({ kind: "private-key-unsupported" });
};

interface DatedCertificate {
  readonly x509: X509Certificate;
  readonly startsAtMs: number;
  readonly expiresAtMs: number;
}

const datedCertificateOf = ({ text }: PemBlock): DatedCertificate | undefined => {
  const parsed = tryCatch(() => new X509Certificate(text));
  if (!parsed.ok) return undefined; // unread-failure: an unreadable certificate block is skipped
  const x509 = parsed.value;
  const [startsAtMs, expiresAtMs] = [Date.parse(x509.validFrom), Date.parse(x509.validTo)];
  return Number.isFinite(startsAtMs) && Number.isFinite(expiresAtMs) ? { x509, startsAtMs, expiresAtMs } : undefined;
};

/** A certificate made a moment ago is valid, though this host's clock runs a little behind its maker's. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Blocks may stand in any order, and a chain or a renewal that kept the key may
 * be among them: the certificate is the one of the key's that is valid at
 * `nowMs`, the longest-lasting of several.
 */
export const usableBotCertificate = (pem: string, nowMs: number): Result<BotCertificate, BotCertificateContentFault> => {
  const blocks = [...pem.matchAll(PEM_BLOCK)].map(([text, label = ""]): PemBlock => ({ text, label }));
  const key = signingKeyOf(blocks);
  if (!key.ok) return key;
  const certificates = blocks.filter(({ label }) => label === "CERTIFICATE").map(datedCertificateOf);
  const own = certificates
    .filter((certificate) => certificate !== undefined)
    .filter(({ x509 }) => x509.checkPrivateKey(key.value))
    .sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  const [longest] = own;
  if (longest === undefined) return err({ kind: certificates.includes(undefined) ? "certificate-unreadable" : "no-certificate-for-key" });
  const valid = own.find(({ startsAtMs, expiresAtMs }) => startsAtMs - CLOCK_SKEW_MS <= nowMs && nowMs < expiresAtMs);
  if (valid === undefined) {
    return longest.expiresAtMs <= nowMs
      ? err({ kind: "expired", at: new Date(longest.expiresAtMs).toISOString() })
      : err({ kind: "not-yet-valid", from: new Date(longest.startsAtMs).toISOString() });
  }
  const thumbprint = createHash("sha256").update(valid.x509.raw).digest("base64url");
  return ok({ key: key.value, thumbprint, expiresAtMs: valid.expiresAtMs } as BotCertificate);
};

const EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1000;

/** Warns from 30 days before the certificate expires. */
const readBotCertificate = (path: string, nowMs: number, logger?: TeamsBotLogger): Result<BotCertificate, BotCertificateUnusable> => {
  const pem = tryCatch(() => readFileSync(path, "utf8"), safeErrorMessage);
  if (!pem.ok) return err({ path, fault: { kind: "file-unreadable", cause: pem.error } });
  const certificate = usableBotCertificate(pem.value, nowMs);
  if (!certificate.ok) return err({ path, fault: certificate.error });
  const { expiresAtMs } = certificate.value;
  if (expiresAtMs - nowMs <= EXPIRY_WARNING_MS) {
    logSafely(logger, "warn", "hitl/bot: the bot's certificate expires soon; replace the file before then", { path, expiresAt: new Date(expiresAtMs).toISOString() });
  }
  return certificate;
};

/** Whether the credential could sign a request now. That Entra accepts it shows at the first sign-in only. */
export const checkBotCredential = (credential: BotCredential, nowMs: number, logger?: TeamsBotLogger): Result<void, BotCertificateUnusable> => {
  if (credential.kind === "secret") return ok(undefined);
  const certificate = readBotCertificate(credential.path, nowMs, logger);
  return certificate.ok ? ok(undefined) : certificate;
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
): Promise<Result<string, SigningFault>> => {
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

/** The token request's fields that prove the client. */
export const clientProofOf = async (
  credential: BotCredential,
  client: BotClient,
  nowMs: number,
  logger?: TeamsBotLogger,
): Promise<Result<Readonly<Record<string, string>>, BotCertificateUnusable>> => {
  if (credential.kind === "secret") return ok({ client_secret: credential.secret });
  const { path } = credential;
  const certificate = readBotCertificate(path, nowMs, logger);
  if (!certificate.ok) return certificate;
  const assertion = await signAssertion(certificate.value, client, nowMs);
  return assertion.ok
    ? ok({
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion.value,
      })
    : err({ path, fault: assertion.error });
};
