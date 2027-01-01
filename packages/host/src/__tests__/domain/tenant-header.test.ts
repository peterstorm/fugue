/**
 * The `X-Fugue-Tenant` header contract (T6/T7 SHARED). Asserts sign/verify round
 * trips and every fail-closed verification branch — these are the exact functions
 * T7's supervisor imports to STAMP the header, so a regression here breaks proxy
 * routing for every worker.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import {
  deriveWorkerHmacKey,
  TENANT_HEADER_NAME,
  signTenantHeader,
  verifyTenantHeader,
} from "../../domain/tenant-header.js";
import type { TenantId } from "../../domain/tenant.js";
import { tid } from "../fixtures/tenant-id.js";

const KEY = "internal-supervisor-hmac-key";

// ── fast-check arbitraries ────────────────────────────────────────────────────

/**
 * An arbitrary VALID branded `TenantId`. Strings are generated to the exact
 * `TENANT_ID_REGEX` shape (`[A-Za-z0-9_-]{1,64}`) and then run through the REAL
 * `tenantId` smart constructor, so the brand is genuine and the generator can
 * never drift from the production parser — if `TENANT_ID_REGEX` changes and a
 * generated value stops matching, `tid` throws and the property fails loudly
 * rather than silently testing an invalid id.
 */
const tenantIdArb: fc.Arbitrary<TenantId> = fc
  .stringMatching(/^[A-Za-z0-9_-]{1,64}$/)
  .map(tid);

/** An arbitrary HMAC key. The signer accepts any non-empty key material. */
const keyArb: fc.Arbitrary<string> = fc.string({ minLength: 1, maxLength: 128 });

/** Mutate exactly one character of `s` at `index` to a guaranteed-different char. */
const flipCharAt = (s: string, index: number): string => {
  const i = index % s.length;
  const original = s[i]!;
  // Pick a replacement that differs from the original so the mutation is real.
  const replacement = original === "0" ? "1" : "0";
  return s.slice(0, i) + replacement + s.slice(i + 1);
};

describe("tenant-header — contract shape", () => {
  it("header name is exactly X-Fugue-Tenant", () => {
    expect(TENANT_HEADER_NAME).toBe("X-Fugue-Tenant");
  });

  it("signs as <tenantId>.<hmacHex> and is deterministic", () => {
    const a = signTenantHeader(KEY, tid("acme-corp"));
    const b = signTenantHeader(KEY, tid("acme-corp"));
    expect(a).toBe(b);
    expect(a.startsWith("acme-corp.")).toBe(true);
    expect(a.split(".")[1]).toMatch(/^[0-9a-f]{64}$/); // hex SHA-256
  });

  it("a different key produces a different signature", () => {
    expect(signTenantHeader(KEY, tid("t1"))).not.toBe(signTenantHeader("other-key", tid("t1")));
  });
});

describe("tenant-header — verify (fail-closed)", () => {
  it("accepts a header the same key signed for the bound tenant", () => {
    const header = signTenantHeader(KEY, tid("acme-corp"));
    expect(verifyTenantHeader(KEY, tid("acme-corp"), header)).toEqual({ kind: "ok" });
  });

  it("absent header → absent", () => {
    expect(verifyTenantHeader(KEY, tid("acme-corp"), undefined)).toEqual({ kind: "absent" });
  });

  it("malformed header (no dot) → malformed", () => {
    expect(verifyTenantHeader(KEY, tid("acme-corp"), "no-dot-here")).toEqual({ kind: "malformed" });
  });

  it("malformed header (empty hmac) → malformed", () => {
    expect(verifyTenantHeader(KEY, tid("acme-corp"), "acme-corp.")).toEqual({ kind: "malformed" });
  });

  it("malformed header (empty tenant id) → malformed", () => {
    expect(verifyTenantHeader(KEY, tid("acme-corp"), ".deadbeef")).toEqual({ kind: "malformed" });
  });

  it("header for a DIFFERENT tenant → tenant-mismatch", () => {
    const headerForB = signTenantHeader(KEY, tid("tenant-b"));
    expect(verifyTenantHeader(KEY, tid("tenant-a"), headerForB)).toEqual({ kind: "tenant-mismatch" });
  });

  it("right tenant, wrong key → bad-signature", () => {
    const forged = signTenantHeader("wrong-key", tid("acme-corp"));
    expect(verifyTenantHeader(KEY, tid("acme-corp"), forged)).toEqual({ kind: "bad-signature" });
  });

  it("right tenant, tampered hmac of wrong length → bad-signature", () => {
    expect(verifyTenantHeader(KEY, tid("acme-corp"), "acme-corp.deadbeef")).toEqual({ kind: "bad-signature" });
  });
});

describe("tenant-header — HMAC properties (fast-check)", () => {
  // 1. ROUNDTRIP — a header signed by a key always verifies `ok` for that key
  // and the tenant it was signed for, across ALL valid keys and tenant ids.
  it("PROPERTY roundtrip: verify(key, t, sign(key, t)) === ok", async () => {
    await fc.assert(
      fc.property(keyArb, tenantIdArb, (key, tenant) => {
        const header = signTenantHeader(key, tenant);
        expect(verifyTenantHeader(key, tenant, header)).toEqual({ kind: "ok" });
      }),
    );
  });

  // 2a. SINGLE-CHAR TAMPER (signature) — mutating any one character of the hex
  // HMAC portion must NEVER verify `ok`. The bound tenant id is unchanged, so a
  // tampered signature can only land on `bad-signature` (the id still matches).
  it("PROPERTY tamper: flipping one signature char never verifies ok", async () => {
    await fc.assert(
      fc.property(keyArb, tenantIdArb, fc.nat(), (key, tenant, idx) => {
        const header = signTenantHeader(key, tenant);
        const dot = header.indexOf(".");
        const id = header.slice(0, dot);
        const sig = header.slice(dot + 1);

        const tamperedSig = flipCharAt(sig, idx);
        // Guard the (improbable) case where the flip is a no-op; here it never
        // is because flipCharAt always substitutes a differing char, but assert
        // the precondition so the property's meaning stays honest.
        expect(tamperedSig).not.toBe(sig);

        const tampered = `${id}.${tamperedSig}`;
        const result = verifyTenantHeader(key, tenant, tampered);
        expect(result.kind).not.toBe("ok");
        expect(result.kind).toBe("bad-signature");
      }),
    );
  });

  // 2b. SINGLE-CHAR TAMPER (bound tenant) — mutating one character of the tenant
  // id portion of the header, while the worker stays bound to the ORIGINAL
  // tenant, must NEVER verify `ok`. Because the signer signs the id, a changed
  // id no longer matches the worker's bound id → `tenant-mismatch`.
  it("PROPERTY tamper: flipping one bound-tenant char never verifies ok", async () => {
    await fc.assert(
      fc.property(keyArb, tenantIdArb, fc.nat(), (key, tenant, idx) => {
        const header = signTenantHeader(key, tenant);
        const dot = header.indexOf(".");
        const id = header.slice(0, dot);
        const sig = header.slice(dot + 1);

        // Flip a char in the id that keeps it TENANT_ID_REGEX-safe (0/1 are both
        // in the charset and never `.`), so the header stays well-formed and the
        // failure is a true tenant-mismatch rather than `malformed`.
        const tamperedId = flipCharAt(id, idx);
        expect(tamperedId).not.toBe(id);

        const tampered = `${tamperedId}.${sig}`;
        const result = verifyTenantHeader(key, tenant, tampered);
        expect(result.kind).not.toBe("ok");
        expect(result.kind).toBe("tenant-mismatch");
      }),
    );
  });

  // 3. WRONG-KEY REJECTION — a header signed under key A must never verify `ok`
  // under a DIFFERENT key B for the same tenant. Generated keys are constrained
  // to be distinct (`fc.pre`) so the property is not vacuous.
  it("PROPERTY wrong key: header signed with A never verifies ok under B", async () => {
    await fc.assert(
      fc.property(keyArb, keyArb, tenantIdArb, (keyA, keyB, tenant) => {
        fc.pre(keyA !== keyB);
        const header = signTenantHeader(keyA, tenant);
        const result = verifyTenantHeader(keyB, tenant, header);
        expect(result.kind).not.toBe("ok");
        expect(result.kind).toBe("bad-signature");
      }),
    );
  });
});

describe("tenant-header — worker key derivation (#229)", () => {
  it("gives each tenant its own key, never the supervisor's master key", async () => {
    await fc.assert(
      fc.property(keyArb, tenantIdArb, (key, tenant) => {
        const workerKey = deriveWorkerHmacKey(key, tenant);
        expect(workerKey).not.toBe(key);
        const header = signTenantHeader(workerKey, tenant);
        expect(verifyTenantHeader(workerKey, tenant, header)).toEqual({ kind: "ok" });
        // A worker that found the supervisor's key instead could not verify what the supervisor signed.
        expect(verifyTenantHeader(key, tenant, header)).toEqual({ kind: "bad-signature" });
      }),
    );
  });

  it("two tenants never share a worker key", async () => {
    await fc.assert(
      fc.property(keyArb, tenantIdArb, tenantIdArb, (key, a, b) => {
        fc.pre(a !== b);
        expect(deriveWorkerHmacKey(key, a)).not.toBe(deriveWorkerHmacKey(key, b));
      }),
    );
  });
});
