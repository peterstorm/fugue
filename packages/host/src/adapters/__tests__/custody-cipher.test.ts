/**
 * Tests for the custody cipher (adapters/custody-cipher.ts) and the custody
 * record at rest (domain/port/delegated-custody-store.ts, through the store's
 * in-memory fake): AES-256-GCM round-trip under the binding as AAD; a binding
 * differing in any field, a tampered iv or ciphertext, and a kid the keyring
 * no longer holds are all refused `unopenable`; kid rotation keeps old records
 * opening until their kid is dropped; and the plaintext, in any encoding,
 * never reaches the stored bytes (FR-017 encrypted at rest, FR-022, AS-038).
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as fc from "fast-check";
import type { RunId } from "@fuguejs/framework";
import { createCustodyCipher } from "../custody-cipher.js";
import { custodyKeyOf, encodeCustody, establishmentOf, readCustody, revocationOf } from "../../domain/port/delegated-custody-store.js";
import { epochMsOf } from "../../domain/duration.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type { CustodyBinding, HeldRead, SealedRefreshCredential } from "../../domain/delegated-custody-contract.js";
import type { CustodyKeyring } from "../../domain/run-authority-contract.js";
import type { EpochMs } from "../../domain/primitives.js";
import { CUSTODY_BINDING_FIELDS, custodyBindingFrom, heldOf, tenantOf, type CustodyBindingFields } from "./fixtures/custody-binding.js";
import { custodyKeyringOf, custodyKeyringWith, freshCustodyKey } from "./fixtures/custody-keyring.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// Every keyring here is built by parseCustodyKeyring (fixtures/custody-keyring.ts):
// custodyKeyringOf for one fresh key under k1, custodyKeyringWith where keys are shared across keyrings.

const SECRET = "sentinel-refresh-token-6b1f0c9e2d7a4b3c8e5f1a0d9c2b7e4f";

const opened = async (
  cipher: ReturnType<typeof createCustodyCipher>,
  binding: CustodyBinding,
  sealed: SealedRefreshCredential,
): Promise<string | "unopenable"> => {
  const result = await cipher.open(binding, sealed);
  return result.ok ? revealSecret(result.value) : result.error;
};

/**
 * `keyring` behind a view that counts each read of key bytes: the active key,
 * and a retired lookup that finds its kid. A test-side forge of the brand (the
 * keyring itself is frozen), so a row can see when the cipher reads a key.
 */
const countingKeyReads = (keyring: CustodyKeyring): { readonly keyring: CustodyKeyring; readonly reads: () => number } => {
  let reads = 0;
  // Widened, not cast: the cipher looks a stored kid up as a plain string.
  const held: ReadonlyMap<string, Uint8Array<ArrayBuffer>> = keyring.retired;
  const retiredGet = (kid: string): Uint8Array<ArrayBuffer> | undefined => {
    const key = held.get(kid);
    if (key !== undefined) reads++;
    return key;
  };
  const retired = new Proxy(keyring.retired, {
    get: (target, property) => {
      if (property === "get") return retiredGet;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const active = {
    kid: keyring.active.kid,
    get key(): Uint8Array<ArrayBuffer> {
      reads++;
      return keyring.active.key;
    },
  };
  return { keyring: { active, retired } as CustodyKeyring, reads: () => reads };
};

/** Flips one bit of one decoded byte and re-encodes, so the result stays canonical base64url. */
const flipByte = (encoded: string, index: number): string => {
  const bytes = Buffer.from(encoded, "base64url");
  bytes[index % bytes.length] = (bytes[index % bytes.length] ?? 0) ^ 0x01;
  return bytes.toString("base64url");
};

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Flips the lowest bit of the last character, unused when the byte length is not a multiple of 3: same bytes, non-canonical text. */
const withUnusedBitFlipped = (encoded: string): string =>
  encoded.slice(0, -1) + BASE64URL_ALPHABET.charAt(BASE64URL_ALPHABET.indexOf(encoded.slice(-1)) ^ 1);

/** Every encoding of the secret a store or log could carry. */
const encodingsOf = (secret: string): readonly string[] => [
  secret,
  Buffer.from(secret).toString("base64"),
  Buffer.from(secret).toString("base64url"),
  Buffer.from(secret).toString("hex"),
  encodeURIComponent(secret),
  JSON.stringify(secret),
];

const bindingFieldsArb: fc.Arbitrary<CustodyBindingFields> = fc.record({
  run: fc.string({ minLength: 1, maxLength: 40 }),
  agentClientId: fc.string({ minLength: 1, maxLength: 40 }),
  oid: fc.uuid(),
  tid: fc.uuid(),
  expiresAtMs: fc.integer({ min: 0, max: 4_102_444_800_000 }),
});

// ── The cipher ───────────────────────────────────────────────────────────────

describe("custody cipher: seal and open", () => {
  it("round-trips any plaintext under the binding it was sealed with", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "grapheme", maxLength: 200 }), bindingFieldsArb, async (plaintext, fields) => {
        const binding = custodyBindingFrom(fields);
        const sealed = await cipher.seal(binding, redactSecret(plaintext));
        expect(await opened(cipher, binding, sealed.credential)).toBe(plaintext);
      }),
      { numRuns: 60 },
    );
  });

  it("seals under the active kid and carries the binding it was sealed under", async () => {
    const binding = custodyBindingFrom();
    const cipher = createCustodyCipher(custodyKeyringWith("k2", { k1: freshCustodyKey(), k2: freshCustodyKey() }));
    const sealed = await cipher.seal(binding, redactSecret(SECRET));
    expect(sealed.credential.kid).toBe("k2");
    expect(sealed.binding).toBe(binding);
    expect(Object.keys(sealed.credential).sort()).toEqual(["ciphertext", "iv", "kid"]);
  });

  it("draws a fresh 96-bit iv on every seal, so equal plaintexts never share ciphertext", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const binding = custodyBindingFrom();
    const first = await cipher.seal(binding, redactSecret(SECRET));
    const second = await cipher.seal(binding, redactSecret(SECRET));
    expect(Buffer.from(first.credential.iv, "base64url")).toHaveLength(12);
    expect(first.credential.iv).not.toBe(second.credential.iv);
    expect(first.credential.ciphertext).not.toBe(second.credential.ciphertext);
  });

  it("emits ciphertext and tag as unpadded base64url: plaintext bytes plus a 128-bit tag", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const sealed = await cipher.seal(custodyBindingFrom(), redactSecret(SECRET));
    expect(sealed.credential.ciphertext).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sealed.credential.iv).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(sealed.credential.ciphertext, "base64url")).toHaveLength(Buffer.byteLength(SECRET) + 16);
  });
});

describe("custody cipher: tampering is refused unopenable", () => {
  const FIELDS = ["run", "agentClientId", "oid", "tid", "expiresAtMs"] as const;

  for (const field of FIELDS) {
    it(`refuses a binding that differs only in ${field} (the AAD binds every field)`, async () => {
      const cipher = createCustodyCipher(custodyKeyringOf());
      const sealed = await cipher.seal(custodyBindingFrom(), redactSecret(SECRET));
      const tampered: CustodyBindingFields =
        field === "expiresAtMs" ? { ...CUSTODY_BINDING_FIELDS, expiresAtMs: CUSTODY_BINDING_FIELDS.expiresAtMs + 1 } : { ...CUSTODY_BINDING_FIELDS, [field]: `${CUSTODY_BINDING_FIELDS[field]}x` };
      expect(await opened(cipher, custodyBindingFrom(tampered), sealed.credential)).toBe("unopenable");
      expect(await opened(cipher, custodyBindingFrom(), sealed.credential)).toBe(SECRET);
    });
  }

  it("refuses every binding but its own (property)", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    await fc.assert(
      fc.asyncProperty(bindingFieldsArb, bindingFieldsArb, async (own, other) => {
        fc.pre(JSON.stringify(own) !== JSON.stringify(other));
        const sealed = await cipher.seal(custodyBindingFrom(own), redactSecret(SECRET));
        expect(await opened(cipher, custodyBindingFrom(other), sealed.credential)).toBe("unopenable");
      }),
      { numRuns: 40 },
    );
  });

  it("does not let field boundaries shift: moving a character between adjacent fields is another binding", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const own = { ...CUSTODY_BINDING_FIELDS, run: "run-a", agentClientId: "b-agent" };
    const shifted = { ...CUSTODY_BINDING_FIELDS, run: "run-a-b", agentClientId: "agent" };
    const sealed = await cipher.seal(custodyBindingFrom(own), redactSecret(SECRET));
    expect(await opened(cipher, custodyBindingFrom(shifted), sealed.credential)).toBe("unopenable");
  });

  it("refuses a ciphertext with any one byte flipped (property over the byte index)", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const binding = custodyBindingFrom();
    const sealed = await cipher.seal(binding, redactSecret(SECRET));
    await fc.assert(
      fc.asyncProperty(fc.nat(), async (index) => {
        const ciphertext = flipByte(sealed.credential.ciphertext, index);
        expect(await opened(cipher, binding, { ...sealed.credential, ciphertext })).toBe("unopenable");
      }),
      { numRuns: 40 },
    );
  });

  it("refuses a truncated ciphertext, an empty one and a dropped tag", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const binding = custodyBindingFrom();
    const { credential } = await cipher.seal(binding, redactSecret(SECRET));
    const bytes = Buffer.from(credential.ciphertext, "base64url");
    for (const ciphertext of [bytes.subarray(1).toString("base64url"), "", bytes.subarray(0, bytes.length - 16).toString("base64url")]) {
      expect(await opened(cipher, binding, { ...credential, ciphertext })).toBe("unopenable");
    }
  });

  it("refuses a tampered, shortened or lengthened iv", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const binding = custodyBindingFrom();
    const { credential } = await cipher.seal(binding, redactSecret(SECRET));
    const ivBytes = Buffer.from(credential.iv, "base64url");
    const ivs = [
      flipByte(credential.iv, 0),
      ivBytes.subarray(1).toString("base64url"),
      Buffer.concat([ivBytes, Buffer.from([0])]).toString("base64url"),
      "",
    ];
    for (const iv of ivs) {
      expect(await opened(cipher, binding, { ...credential, iv })).toBe("unopenable");
    }
  });

  it("refuses non-base64url and non-canonical encodings instead of decoding them leniently", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    const binding = custodyBindingFrom();
    const { credential } = await cipher.seal(binding, redactSecret(SECRET));
    const bytes = Buffer.from(credential.ciphertext, "base64url");
    // 71 bytes: the last character carries 4 bits, so its lowest 2 are unused.
    expect(bytes.length % 3).not.toBe(0);
    const variants: readonly SealedRefreshCredential[] = [
      { ...credential, ciphertext: `${credential.ciphertext}!` },
      { ...credential, ciphertext: `${credential.ciphertext}=` },
      { ...credential, ciphertext: ` ${credential.ciphertext}` },
      { ...credential, ciphertext: bytes.toString("base64") },
      { ...credential, ciphertext: withUnusedBitFlipped(credential.ciphertext) },
      { ...credential, iv: `${credential.iv}*` },
    ];
    for (const variant of variants) {
      // Each variant decodes leniently to the very bytes sealed, so only strict decoding refuses it.
      expect(Buffer.from(variant.ciphertext, "base64url")).toEqual(bytes);
      expect(await opened(cipher, binding, variant)).toBe("unopenable");
    }
  });

  it("refuses a kid the keyring does not hold, and a record relabelled with another held kid", async () => {
    const keyring = custodyKeyringWith("k1", { k1: freshCustodyKey(), k2: freshCustodyKey() });
    const cipher = createCustodyCipher(keyring);
    const binding = custodyBindingFrom();
    const { credential } = await cipher.seal(binding, redactSecret(SECRET));
    expect(await opened(cipher, binding, { ...credential, kid: "k9" })).toBe("unopenable");
    expect(await opened(cipher, binding, { ...credential, kid: "k2" })).toBe("unopenable");
  });

  it("refuses a record sealed under another deployment's keyring with the same kid", async () => {
    const binding = custodyBindingFrom();
    const sealed = await createCustodyCipher(custodyKeyringOf()).seal(binding, redactSecret(SECRET));
    expect(await opened(createCustodyCipher(custodyKeyringOf()), binding, sealed.credential)).toBe("unopenable");
  });
});

describe("custody cipher: kid rotation", () => {
  it("opens a record under its retired kid while the keyring keeps it, and seals new records under the new active kid", async () => {
    const k1 = freshCustodyKey();
    const k2 = freshCustodyKey();
    const binding = custodyBindingFrom();
    const before = await createCustodyCipher(custodyKeyringWith("k1", { k1 })).seal(binding, redactSecret(SECRET));

    const rotated = createCustodyCipher(custodyKeyringWith("k2", { k1, k2 }));
    expect(await opened(rotated, binding, before.credential)).toBe(SECRET);
    const after = await rotated.seal(binding, redactSecret("after-rotation"));
    expect(after.credential.kid).toBe("k2");
    expect(await opened(rotated, binding, after.credential)).toBe("after-rotation");

    const dropped = createCustodyCipher(custodyKeyringWith("k2", { k2 }));
    expect(await opened(dropped, binding, before.credential)).toBe("unopenable");
    expect(await opened(dropped, binding, after.credential)).toBe("after-rotation");
  });
});

describe("custody cipher: each kid's key is imported once, when first used", () => {
  it("imports nothing at creation; two opens under the same retired kid, concurrent or not, import it once; two seals import the active key once", async () => {
    const k1 = freshCustodyKey();
    const k2 = freshCustodyKey();
    const binding = custodyBindingFrom();
    const before = await createCustodyCipher(custodyKeyringWith("k1", { k1 })).seal(binding, redactSecret(SECRET));
    const importKey = spyOn(crypto.subtle, "importKey");
    try {
      const rotated = createCustodyCipher(custodyKeyringWith("k2", { k1, k2 }));
      expect(importKey).toHaveBeenCalledTimes(0);
      expect(await Promise.all([opened(rotated, binding, before.credential), opened(rotated, binding, before.credential)])).toEqual([SECRET, SECRET]);
      expect(await opened(rotated, binding, before.credential)).toBe(SECRET);
      expect(importKey).toHaveBeenCalledTimes(1);
      const after = await rotated.seal(binding, redactSecret("after-rotation"));
      await rotated.seal(binding, redactSecret("again"));
      expect(await opened(rotated, binding, after.credential)).toBe("after-rotation");
      expect(importKey).toHaveBeenCalledTimes(2);
      // A kid the keyring does not hold is refused before any import.
      expect(await opened(rotated, binding, { ...before.credential, kid: "k9" })).toBe("unopenable");
      expect(importKey).toHaveBeenCalledTimes(2);
    } finally {
      importKey.mockRestore();
    }
  });

  it("does not keep a failed import: the open it failed rejects, and the next open under that kid imports again and opens", async () => {
    const keyring = custodyKeyringOf();
    const binding = custodyBindingFrom();
    const { credential } = await createCustodyCipher(keyring).seal(binding, redactSecret(SECRET));
    const cipher = createCustodyCipher(keyring);
    const importKey = spyOn(crypto.subtle, "importKey").mockImplementationOnce(() => Promise.reject(new Error("import failed")));
    try {
      await expect(cipher.open(binding, credential)).rejects.toThrow("import failed");
      expect(await opened(cipher, binding, credential)).toBe(SECRET);
      expect(importKey).toHaveBeenCalledTimes(2);
    } finally {
      importKey.mockRestore();
    }
  });

  it("reads a kid's key bytes only on a miss: once per kid however many seals and opens, and never for a kid it does not hold", async () => {
    const k1 = freshCustodyKey();
    const binding = custodyBindingFrom();
    const before = await createCustodyCipher(custodyKeyringWith("k1", { k1 })).seal(binding, redactSecret(SECRET));
    const counted = countingKeyReads(custodyKeyringWith("k2", { k1, k2: freshCustodyKey() }));
    const cipher = createCustodyCipher(counted.keyring);
    for (let i = 0; i < 3; i++) expect(await opened(cipher, binding, before.credential)).toBe(SECRET);
    expect(counted.reads()).toBe(1);
    await cipher.seal(binding, redactSecret("one"));
    await cipher.seal(binding, redactSecret("two"));
    expect(counted.reads()).toBe(2);
    expect(await opened(cipher, binding, { ...before.credential, kid: "k9" })).toBe("unopenable");
    expect(counted.reads()).toBe(2);
  });
});

// ── The record at rest (domain/port/delegated-custody-store.ts) ──────────────

const TENANT = tenantOf("tenant-a");
const NOW = 1_700_000_000_000;
const at = (ms: number): EpochMs => epochMsOf(ms);

/** A cipher and one credential sealed under a binding expiring `ttlMs` after NOW. */
const sealedWorld = async (ttlMs = 3_600_000, fields: CustodyBindingFields = CUSTODY_BINDING_FIELDS) => {
  const cipher = createCustodyCipher(custodyKeyringOf());
  const binding = custodyBindingFrom({ ...fields, expiresAtMs: NOW + ttlMs });
  const sealed = await cipher.seal(binding, redactSecret(SECRET));
  return { cipher, binding, sealed };
};

const heldReadOf = (binding: CustodyBinding, raw: string): HeldRead => {
  const read = readCustody(binding, raw);
  if (!read.ok || read.value.kind !== "held") throw new Error(`expected a held read, got ${JSON.stringify(read)}`);
  return read.value;
};

describe("custody at rest: ciphertext only", () => {
  it("keys custody under fugue:<tenant>:authority:custody:<runId>", () => {
    expect(custodyKeyOf(TENANT, "run-0001" as RunId)).toBe("fugue:tenant-a:authority:custody:run-0001");
  });

  it("encodes a held record as its sealed fields alone, and no encoding of the plaintext appears (property)", async () => {
    const cipher = createCustodyCipher(custodyKeyringOf());
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 8, maxLength: 120 }), async (secret) => {
        const sealed = await cipher.seal(custodyBindingFrom(), redactSecret(secret));
        const bytes = encodeCustody(heldOf(sealed));
        expect(JSON.parse(bytes)).toEqual({ kind: "held", sealed: { ...sealed.credential } });
        for (const encoding of encodingsOf(secret)) expect(bytes.includes(encoding)).toBe(false);
      }),
      { numRuns: 40 },
    );
  });

  it("stores no binding field: the binding is the AAD and the key, never a stored copy", async () => {
    const { binding, sealed } = await sealedWorld();
    const bytes = encodeCustody(heldOf(sealed));
    for (const field of [binding.agentClientId, binding.entra.oid, binding.entra.tid, String(binding.expiresAtMs)]) {
      expect(bytes.includes(field)).toBe(false);
    }
  });

  it("encodes the revoked state as a marker with no sealed bytes", () => {
    expect(JSON.parse(encodeCustody({ kind: "revoked", reason: "refused" }))).toEqual({ kind: "revoked", reason: "refused" });
  });

  it("establishes the sealed bytes alone under the binding's run key, which read back open to the plaintext", async () => {
    const { cipher, binding, sealed } = await sealedWorld();
    const write = establishmentOf(TENANT, heldOf(sealed), at(NOW));
    if (!write.ok) throw new Error("expected an establishment write");
    expect(write.value).toEqual({
      key: custodyKeyOf(TENANT, binding.runId),
      value: encodeCustody(heldOf(sealed)),
      expiresInSec: 3600,
    });
    for (const encoding of encodingsOf(SECRET)) expect(write.value.value.includes(encoding)).toBe(false);
    const read = heldReadOf(binding, write.value.value);
    expect(await opened(cipher, binding, read.sealed)).toBe(SECRET);
  });
});

describe("custody at rest: the establishment write", () => {
  it("expires in custodyTtlSecOf whole seconds, so the record never outlives its binding", async () => {
    const { sealed } = await sealedWorld(3_600_999);
    const write = establishmentOf(TENANT, heldOf(sealed), at(NOW));
    expect(write.ok && write.value.expiresInSec).toBe(3600);
  });

  it("refuses a binding with under one second left: a defect naming the run, nothing to write", async () => {
    const { binding, sealed } = await sealedWorld(999);
    const write = establishmentOf(TENANT, heldOf(sealed), at(NOW));
    expect(write.ok).toBe(false);
    if (!write.ok) {
      expect(write.error.kind).toBe("internal-invariant-violated");
      expect(JSON.stringify(write.error)).toContain(binding.runId);
    }
    expect(establishmentOf(TENANT, heldOf(sealed), at(NOW - 1)).ok).toBe(true);
  });
});

describe("custody at rest: the revocation write", () => {
  it("replaces the read's exact bytes with the revoked marker, expiring at the binding's expiry", async () => {
    const { binding, sealed } = await sealedWorld(10_500);
    const raw = encodeCustody(heldOf(sealed));
    const write = revocationOf(TENANT, heldReadOf(binding, raw), at(NOW + 1_000));
    // Widened to unknown: the plain 9_500 compares equal to the branded RevocationTtlMs it is at runtime.
    expect<unknown>(write).toEqual({
      ok: true,
      value: {
        key: custodyKeyOf(TENANT, binding.runId),
        expected: raw,
        value: encodeCustody({ kind: "revoked", reason: "refused" }),
        expiresInMs: 9_500,
      },
    });
    expect(write.ok && write.value.value.includes(sealed.credential.ciphertext)).toBe(false);
  });

  it("guards on the bytes as read, never a re-encoding of them", async () => {
    const { binding, sealed } = await sealedWorld();
    const reordered = JSON.stringify({ sealed: { ciphertext: sealed.credential.ciphertext, iv: sealed.credential.iv, kid: sealed.credential.kid }, kind: "held" });
    const write = revocationOf(TENANT, heldReadOf(binding, reordered), at(NOW));
    expect(write.ok && write.value.expected).toBe(reordered);
  });

  it("derives the key from the read's own binding, so a read revokes only its own run", async () => {
    const { binding, sealed } = await sealedWorld(60_000, { ...CUSTODY_BINDING_FIELDS, run: "run-0002" });
    const write = revocationOf(TENANT, heldReadOf(binding, encodeCustody(heldOf(sealed))), at(NOW));
    expect(write.ok && write.value.key).toBe("fugue:tenant-a:authority:custody:run-0002");
  });

  it("answers not-current once the binding expiry has passed: the record it read cannot still be live", async () => {
    const { binding, sealed } = await sealedWorld(5_000);
    const read = heldReadOf(binding, encodeCustody(heldOf(sealed)));
    expect(revocationOf(TENANT, read, at(NOW + 5_000))).toEqual({ ok: false, error: "not-current" });
    expect(revocationOf(TENANT, read, at(NOW + 4_999)).ok).toBe(true);
  });

  it("floors a fractional remainder to whole milliseconds, so the marker never outlives the binding expiry", async () => {
    const { binding, sealed } = await sealedWorld(9_500.75);
    const write = revocationOf(TENANT, heldReadOf(binding, encodeCustody(heldOf(sealed))), at(NOW));
    expect(write).toMatchObject({ ok: true, value: { expiresInMs: 9_500 } });
  });

  it("answers not-current with under one whole millisecond left, and expires in exactly 1 ms with one to two left", async () => {
    const { binding, sealed } = await sealedWorld(5_000);
    const read = heldReadOf(binding, encodeCustody(heldOf(sealed)));
    expect(revocationOf(TENANT, read, at(NOW + 4_999.5))).toEqual({ ok: false, error: "not-current" });
    expect(revocationOf(TENANT, read, at(NOW + 4_999.25))).toEqual({ ok: false, error: "not-current" });
    expect(revocationOf(TENANT, read, at(NOW + 4_999))).toMatchObject({ ok: true, value: { expiresInMs: 1 } });
    expect(revocationOf(TENANT, read, at(NOW + 4_998.5))).toMatchObject({ ok: true, value: { expiresInMs: 1 } });
  });

  it("expires in the whole milliseconds left, at least 1 and never past the binding expiry; under 1 ms left is not-current (property)", async () => {
    const { binding, sealed } = await sealedWorld();
    const raw = encodeCustody(heldOf(sealed));
    // Hundredths of a millisecond either side of NOW: an expiry can fall between milliseconds (a JWT NumericDate's).
    const hundredths = fc.integer({ min: -500_000, max: 500_000 }).map((n) => n / 100);
    fc.assert(
      fc.property(hundredths, hundredths, (expiryOffset, nowOffset) => {
        const read = heldReadOf({ ...binding, expiresAtMs: at(NOW + expiryOffset) }, raw);
        const nowMs = at(NOW + nowOffset);
        const remaining = read.binding.expiresAtMs - nowMs;
        const write = revocationOf(TENANT, read, nowMs);
        if (remaining < 1) {
          expect(write).toEqual({ ok: false, error: "not-current" });
          return;
        }
        if (!write.ok) throw new Error(`expected a revocation write with ${remaining} ms left`);
        expect(Number.isInteger(write.value.expiresInMs)).toBe(true);
        expect(write.value.expiresInMs).toBeGreaterThanOrEqual(1);
        expect(write.value.expiresInMs).toBeGreaterThan(remaining - 1);
        expect(nowMs + write.value.expiresInMs).toBeLessThanOrEqual(read.binding.expiresAtMs);
      }),
      { numRuns: 500, examples: [[0.5, 0], [1, 0], [1.99, 0], [0, 0], [-0.5, 0]] },
    );
  });

  // epochMsOf refuses a non-finite instant, so these rows forge one past it: revocationOf fails closed regardless.
  const nonFinite = (ms: number): EpochMs => ms as EpochMs;

  it.each([
    ["a NaN binding expiry", Number.NaN, NOW],
    ["a NaN instant", NOW + 5_000, Number.NaN],
    ["an infinite binding expiry", Number.POSITIVE_INFINITY, NOW],
    ["an instant at minus infinity", NOW + 5_000, Number.NEGATIVE_INFINITY],
    ["infinite expiry and instant both", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ])("answers not-current for %s: a non-finite remainder is never a marker TTL", async (_, expiresAtMs, nowMs) => {
    const { binding, sealed } = await sealedWorld();
    const read = heldReadOf({ ...binding, expiresAtMs: nonFinite(expiresAtMs) }, encodeCustody(heldOf(sealed)));
    expect(revocationOf(TENANT, read, nonFinite(nowMs))).toEqual({ ok: false, error: "not-current" });
  });
});

describe("custody at rest: the shared read", () => {
  it("parses stored bytes back to the state encodeCustody wrote, with the version and binding of the read", async () => {
    const { binding, sealed } = await sealedWorld();
    const raw = encodeCustody(heldOf(sealed));
    expect(readCustody(binding, raw)).toEqual({
      ok: true,
      value: { kind: "held", sealed: { ...sealed.credential }, version: { runId: binding.runId, raw }, binding } as HeldRead,
    });
    expect(heldReadOf(binding, raw).binding).toBe(binding);
    expect(readCustody(binding, undefined)).toEqual({ ok: true, value: { kind: "absent" } });
    expect(readCustody(binding, encodeCustody({ kind: "revoked", reason: "refused" }))).toEqual({
      ok: true,
      value: { kind: "revoked", reason: "refused" },
    });
  });

  it("refuses bytes that are not a sealed record or a revoked marker, naming the run and never the bytes", () => {
    const binding = custodyBindingFrom();
    const corrupt = [
      "not json",
      "",
      JSON.stringify({ kind: "held", plaintext: SECRET }),
      JSON.stringify({ kind: "held", sealed: { kid: "k1", iv: "aXY", ciphertext: "Y2lwaGVy", plaintext: SECRET } }),
      JSON.stringify({ kind: "held", sealed: { kid: "", iv: "aXY", ciphertext: "Y2lwaGVy" } }),
      JSON.stringify({ kind: "held", sealed: { kid: "k1", iv: "a+Y", ciphertext: "Y2lwaGVy" } }),
      JSON.stringify({ kind: "held", sealed: { kid: "k1", iv: "aXY", ciphertext: "Y2lw/GVy" } }),
      JSON.stringify({ kind: "held", sealed: { kid: "k1", iv: "aXY", ciphertext: "Y2lwaGVy" }, plaintext: SECRET }),
      JSON.stringify({ kind: "revoked", reason: "expired" }),
      JSON.stringify({ kind: "revoked", reason: "refused", sealed: { kid: "k1", iv: "aXY", ciphertext: "Y2lwaGVy" } }),
      JSON.stringify({ kind: "absent" }),
      JSON.stringify(SECRET),
    ];
    for (const raw of corrupt) {
      const read = readCustody(binding, raw);
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.error.kind).toBe("internal-invariant-violated");
        expect(JSON.stringify(read.error)).toContain(binding.runId);
        expect(JSON.stringify(read.error).includes(SECRET)).toBe(false);
      }
    }
  });
});

describe("custody cipher: no plaintext on any surface", () => {
  it("keeps the opened plaintext inside a RedactedSecret: JSON, String() and inspect render none of it", async () => {
    const { cipher, binding, sealed } = await sealedWorld();
    const result = await cipher.open(binding, sealed.credential);
    expect(result.ok).toBe(true);
    const rendered = [JSON.stringify(result), String(result.ok ? result.value : ""), Bun.inspect(result), Bun.inspect(sealed)];
    for (const text of rendered) for (const encoding of encodingsOf(SECRET)) expect(text.includes(encoding)).toBe(false);
  });

  it("refuses with the bare unopenable tag: no key, iv, ciphertext or plaintext on the error", async () => {
    const { cipher, sealed } = await sealedWorld();
    expect(await cipher.open(custodyBindingFrom({ run: "run-other" }), sealed.credential)).toEqual({ ok: false, error: "unopenable" });
  });
});
