/**
 * Self-signed certificates made in the test, so no private key is committed and
 * no `openssl` is needed. The DER is the least X.509 that names a key and its
 * validity.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tlv = (tag: number, ...parts: readonly Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const sequence = (...parts: readonly Uint8Array[]): Buffer => tlv(0x30, ...parts);
const utcTime = (ms: number): Buffer => tlv(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/\D/g, "").slice(2, 14)}Z`));

const SHA256_WITH_RSA = sequence(Buffer.from("06092a864886f70d01010b0500", "hex"));
const COMMON_NAME = Buffer.from("0603550403", "hex");
const nameOf = (commonName: string): Buffer => sequence(tlv(0x31, sequence(COMMON_NAME, tlv(0x0c, Buffer.from(commonName)))));

export interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

export const rsaKeyPair = (modulusLength = 2048): KeyPair => generateKeyPairSync("rsa", { modulusLength });

export const keyPemOf = ({ privateKey }: KeyPair, type: "pkcs8" | "pkcs1" = "pkcs8"): string => privateKey.export({ type, format: "pem" }).toString();

/** To the second, as X.509 keeps time. */
export const certificatePemOf = ({ privateKey, publicKey }: KeyPair, expiresAtMs: number, startsAtMs = Date.UTC(2020, 0, 1)): string => {
  const name = nameOf("fugue-test-bot");
  const statement = sequence(
    tlv(0x02, Buffer.from([1])),
    SHA256_WITH_RSA,
    name,
    sequence(utcTime(startsAtMs), utcTime(expiresAtMs)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const der = sequence(statement, SHA256_WITH_RSA, tlv(0x03, Buffer.from([0]), sign("sha256", statement, privateKey)));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{64}/g, "$&\n").trimEnd()}\n-----END CERTIFICATE-----\n`;
};

/** A certificate file a test can replace, in a directory of its own. */
export const certificateFile = (pem: string) => {
  const directory = mkdtempSync(join(tmpdir(), "fugue-bot-certificate-"));
  const path = join(directory, "bot.pem");
  const replace = (next: string): void => { writeFileSync(path, next, { mode: 0o600 }); };
  replace(pem);
  return { path, replace, remove: (): void => { rmSync(directory, { recursive: true, force: true }); } };
};
