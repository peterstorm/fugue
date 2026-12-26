// bot-credential.test.ts — how the bot proves who it is at the token endpoint
// (ADR-0127): what a certificate file must hold, when it is refused, and that
// the signed statement checks out against the certificate's own public key.

import { afterEach, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { jwtVerify } from "jose";
import { checkBotCredential, clientProofOf, describeUnusableCertificate, usableBotCertificate } from "../bot-credential.js";
import { certificateFile, certificatePemOf, keyPemOf, rsaKeyPair } from "./fixtures/certificates.js";
import { warningLogger } from "./fixtures/review-cards.js";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const NOW = Date.UTC(2026, 11, 26, 12);
const EXPIRES = NOW + 365 * DAY_MS;
const CLIENT = { appId: "app-1", tokenUrl: "https://login.example/token" };

const BOT = rsaKeyPair();
const OTHER = rsaKeyPair();
const BOT_KEY = keyPemOf(BOT);
const BOT_CERTIFICATE = certificatePemOf(BOT, EXPIRES);
const OTHER_CERTIFICATE = certificatePemOf(OTHER, EXPIRES);
const DAMAGED_CERTIFICATE = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

const files: { readonly remove: () => void }[] = [];
const fileOf = (pem: string) => {
  const file = certificateFile(pem);
  files.push(file);
  return file;
};
afterEach(() => { for (const file of files.splice(0)) file.remove(); });

const thumbprintOf = (pem: string): string => createHash("sha256").update(new X509Certificate(pem).raw).digest("base64url");

const assertionOf = async (path: string, nowMs = NOW): Promise<string> => {
  const proof = await clientProofOf({ kind: "certificate", path }, CLIENT, nowMs);
  if (!proof.ok) throw new Error(describeUnusableCertificate(proof.error));
  expect(Object.keys(proof.value)).toEqual(["client_assertion_type", "client_assertion"]);
  expect(proof.value.client_assertion_type).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  return proof.value.client_assertion ?? "";
};

describe("usableBotCertificate", () => {
  const EXPIRED = certificatePemOf(BOT, NOW - DAY_MS);
  const SHORTER = certificatePemOf(BOT, NOW + DAY_MS);
  const NEXT_YEARS = certificatePemOf(BOT, EXPIRES + 365 * DAY_MS, EXPIRES - DAY_MS);

  it.each([
    ["the key first", BOT_KEY + BOT_CERTIFICATE],
    ["the certificate first", BOT_CERTIFICATE + BOT_KEY],
    ["a traditional RSA key block", keyPemOf(BOT, "pkcs1") + BOT_CERTIFICATE],
    ["a chain, whatever its order", OTHER_CERTIFICATE + BOT_KEY + BOT_CERTIFICATE],
    ["text between the blocks", `subject=bot\n${BOT_CERTIFICATE}\nkey follows\n${BOT_KEY}`],
    ["Windows line ends", (BOT_KEY + BOT_CERTIFICATE).replaceAll("\n", "\r\n")],
    ["a renewal after the expired one it replaces", BOT_KEY + EXPIRED + BOT_CERTIFICATE],
    ["several valid ones: the longest-lasting", BOT_KEY + SHORTER + BOT_CERTIFICATE],
    ["next year's beside the valid one", BOT_KEY + NEXT_YEARS + BOT_CERTIFICATE],
    ["a damaged block beside it", BOT_KEY + DAMAGED_CERTIFICATE + BOT_CERTIFICATE],
  ])("finds the key's valid certificate: %s", (_case, pem) => {
    const found = usableBotCertificate(pem, NOW);
    if (!found.ok) throw new Error(found.error.kind);
    expect(found.value.thumbprint).toBe(thumbprintOf(BOT_CERTIFICATE));
    expect(found.value.expiresAtMs).toBe(EXPIRES);
  });

  const encrypted = BOT.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pw" }).toString();
  const elliptic = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  it.each([
    ["an empty file", "", { kind: "no-private-key" }],
    ["a certificate alone", BOT_CERTIFICATE, { kind: "no-private-key" }],
    ["an encrypted key", encrypted + BOT_CERTIFICATE, { kind: "private-key-unreadable" }],
    ["a damaged key", `-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n${BOT_CERTIFICATE}`, { kind: "private-key-unreadable" }],
    ["an elliptic key", elliptic + BOT_CERTIFICATE, { kind: "private-key-unsupported" }],
    ["a short RSA key", keyPemOf(rsaKeyPair(1024)) + BOT_CERTIFICATE, { kind: "private-key-unsupported" }],
    ["a key alone", BOT_KEY, { kind: "no-certificate-for-key" }],
    ["another key's certificate", BOT_KEY + OTHER_CERTIFICATE, { kind: "no-certificate-for-key" }],
    ["a damaged certificate", BOT_KEY + DAMAGED_CERTIFICATE, { kind: "certificate-unreadable" }],
    ["expired ones, by the last", BOT_KEY + certificatePemOf(BOT, NOW - 9 * DAY_MS) + EXPIRED, { kind: "expired", at: new Date(NOW - DAY_MS).toISOString() }],
    ["one for next year", BOT_KEY + NEXT_YEARS, { kind: "not-yet-valid", from: new Date(EXPIRES - DAY_MS).toISOString() }],
  ] as const)("refuses %s", (_case, pem, fault) => {
    expect(usableBotCertificate(pem, NOW)).toEqual({ ok: false, error: fault });
  });

  it.each([
    ["a certificate from five minutes ahead", 5 * MINUTE_MS, true],
    ["one from six minutes ahead", 6 * MINUTE_MS, false],
  ])("a host clock may run a little behind: %s", (_case, aheadMs, usable) => {
    expect(usableBotCertificate(BOT_KEY + certificatePemOf(BOT, EXPIRES, NOW + aheadMs), NOW).ok).toBe(usable);
  });
});

describe("checkBotCredential", () => {
  it("a secret has nothing to check", () => {
    expect(checkBotCredential({ kind: "secret", secret: "s3cret" }, NOW)).toEqual({ ok: true, value: undefined });
  });

  it("refuses a file it cannot read, naming the file", () => {
    const checked = checkBotCredential({ kind: "certificate", path: "/nonexistent/bot.pem" }, NOW);
    if (checked.ok) throw new Error("expected a refusal");
    expect(checked.error.fault.kind).toBe("file-unreadable");
    expect(describeUnusableCertificate(checked.error)).toStartWith("the bot certificate '/nonexistent/bot.pem' is unusable: the file cannot be read (");
  });

  it.each([
    ["31 days before it expires", 31 * DAY_MS, true, 0],
    ["30 days before", 30 * DAY_MS, true, 1],
    ["a second before", 1000, true, 1],
    ["at the moment it expires", 0, false, 0],
    ["a day after", -DAY_MS, false, 0],
  ])("%s", (_case, remainingMs, usable, warned) => {
    const { path } = fileOf(BOT_KEY + BOT_CERTIFICATE);
    const { logger, warnings } = warningLogger();
    const checked = checkBotCredential({ kind: "certificate", path }, EXPIRES - remainingMs, logger);
    const expiresAt = new Date(EXPIRES).toISOString();
    expect(checked.ok ? "usable" : checked.error).toEqual(usable ? "usable" : { path, fault: { kind: "expired", at: expiresAt } });
    expect(warnings.map((w) => w.data)).toEqual(Array.from({ length: warned }, () => ({ path, expiresAt })));
  });
});

describe("clientProofOf", () => {
  it("a secret is sent as it is", async () => {
    expect(await clientProofOf({ kind: "secret", secret: "s3cret" }, CLIENT, NOW)).toEqual({ ok: true, value: { client_secret: "s3cret" } });
  });

  it("a certificate signs a statement for this client and endpoint, good for five minutes", async () => {
    const { path } = fileOf(BOT_KEY + BOT_CERTIFICATE);
    const assertion = await assertionOf(path);
    const { payload, protectedHeader } = await jwtVerify(assertion, BOT.publicKey, {
      issuer: CLIENT.appId, subject: CLIENT.appId, audience: CLIENT.tokenUrl, currentDate: new Date(NOW),
    });
    expect(protectedHeader).toEqual({ alg: "PS256", typ: "JWT", "x5t#S256": thumbprintOf(BOT_CERTIFICATE) });
    const nowSec = NOW / 1000;
    expect([payload.nbf, payload.iat, payload.exp]).toEqual([nowSec, nowSec, nowSec + 300]);
  });

  it("no two statements share an id: the endpoint may refuse a repeated one", async () => {
    const { path } = fileOf(BOT_KEY + BOT_CERTIFICATE);
    const ids = await Promise.all([1, 2].map(async () => (await jwtVerify(await assertionOf(path), BOT.publicKey, { currentDate: new Date(NOW) })).payload.jti));
    expect(new Set(ids).size).toBe(2);
  });

  it("an unusable certificate is a refusal that names the file and holds no line of it", async () => {
    const pem = BOT_KEY + OTHER_CERTIFICATE;
    const { path } = fileOf(pem);
    const proof = await clientProofOf({ kind: "certificate", path }, CLIENT, NOW);
    if (proof.ok) throw new Error("expected a refusal");
    expect(proof.error).toEqual({ path, fault: { kind: "no-certificate-for-key" } });
    const said = describeUnusableCertificate(proof.error);
    expect(said).toBe(`the bot certificate '${path}' is unusable: it holds no certificate that belongs to its private key`);
    for (const line of pem.split("\n").filter((l) => l.length > 16)) expect(JSON.stringify(proof) + said).not.toContain(line);
  });
});
