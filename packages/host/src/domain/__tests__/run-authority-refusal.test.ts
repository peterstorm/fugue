/**
 * The fail-closed parse boundary of CT-1's refusal vocabulary
 * (domain/run-authority-refusal.ts): the snapshot parsers the HostError seam
 * rebuilds a refusal and an identity fault with. Each negative case is set
 * beside a valid snapshot of the same kind that parses, so a refusal is the
 * case's own defect and never a parser that refuses everything.
 */

import { describe, expect, it } from "bun:test";
import { parseIdentityConfigFault, parseRunAuthorityRefusal } from "../run-authority-refusal.js";

const AUDIENCE = "0a0a0a0a-0000-4000-8000-00000000000a";
const REQUIREMENT = { nodeId: "send", capability: "msgraph:mail.send" };

describe("parseRunAuthorityRefusal", () => {
  const tokenRequired = { kind: "delegated-token-required", requirements: [REQUIREMENT], audience: AUDIENCE };

  it("parses a valid snapshot of each shape, frozen", () => {
    for (const snapshot of [
      tokenRequired,
      { kind: "delegated-token-invalid", reason: "audience" },
      { kind: "reauthorization-window-closed" },
      { kind: "delegation-not-established", reason: "federation-rejected" },
    ]) {
      const parsed = parseRunAuthorityRefusal(snapshot);
      expect<unknown>(parsed).toEqual(snapshot);
      expect(Object.isFrozen(parsed)).toBe(true);
    }
  });

  it("rejects an extra key", () => {
    expect(parseRunAuthorityRefusal({ ...tokenRequired, token: "eyJ..." })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ kind: "reauthorization-window-closed", reason: "late" })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ kind: "delegated-token-invalid", reason: "audience", claim: "aud" })).toBeUndefined();
  });

  it("rejects a missing key", () => {
    const { audience: _audience, ...withoutAudience } = tokenRequired;
    expect(parseRunAuthorityRefusal(withoutAudience)).toBeUndefined();
  });

  it("rejects a non-GUID audience", () => {
    for (const audience of ["not-a-guid", "", 42, null]) {
      expect(parseRunAuthorityRefusal({ ...tokenRequired, audience })).toBeUndefined();
      expect(parseRunAuthorityRefusal({ kind: "reauthorization-token-required", audience })).toBeUndefined();
    }
  });

  it("rejects an empty requirements array, and a requirement with an extra key", () => {
    expect(parseRunAuthorityRefusal({ ...tokenRequired, requirements: [] })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ kind: "capability-unknown", capabilities: [] })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ ...tokenRequired, requirements: [{ ...REQUIREMENT, mode: "delegated" }] })).toBeUndefined();
  });

  it("rejects an unknown reason", () => {
    expect(parseRunAuthorityRefusal({ kind: "delegated-token-invalid", reason: "nonce" })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ kind: "delegation-not-established", reason: "timeout" })).toBeUndefined();
    expect(parseRunAuthorityRefusal({ kind: "delegated-token-invalid", reason: "toString" })).toBeUndefined();
  });

  it("rejects an unknown kind, and a kind inherited from Object.prototype", () => {
    for (const kind of ["delegation-revoked", "toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(parseRunAuthorityRefusal({ kind })).toBeUndefined();
    }
  });

  it("rejects a value that is not a record", () => {
    for (const value of [undefined, null, "delegated-token-unexpected", 7, [tokenRequired]]) {
      expect(parseRunAuthorityRefusal(value)).toBeUndefined();
    }
  });
});

describe("parseIdentityConfigFault", () => {
  const exceeds = { kind: "custody-max-exceeds-run-ttl", maxSec: 7200, runTtlSec: 3600 };

  it("parses a valid custody-max-exceeds-run-ttl, frozen", () => {
    const parsed = parseIdentityConfigFault(exceeds);
    expect<unknown>(parsed).toEqual(exceeds);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it("rejects a maxSec or runTtlSec that is not a safe integer", () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "7200"]) {
      expect(parseIdentityConfigFault({ ...exceeds, maxSec: bad })).toBeUndefined();
      expect(parseIdentityConfigFault({ ...exceeds, runTtlSec: bad })).toBeUndefined();
    }
  });

  it("rejects an extra key, an unknown kind and an inherited kind", () => {
    expect(parseIdentityConfigFault({ ...exceeds, detail: "x" })).toBeUndefined();
    expect(parseIdentityConfigFault({ kind: "identity-model-missing", value: "agent-id" })).toBeUndefined();
    for (const kind of ["identity-model-retired", "toString", "constructor"]) {
      expect(parseIdentityConfigFault({ kind })).toBeUndefined();
    }
  });
});
