/**
 * Tests for http/delegated-token-header.ts: the inbound delegated-token header
 * contract (AD-7, FR-036).
 *
 * `X-Fugue-Delegated-Authorization: Bearer <compact JWT>` parses to
 * absent | present(RedactedSecret) | malformed:
 *   - no header → absent
 *   - the Bearer scheme over three non-empty base64url segments → present, the
 *     token held only as a RedactedSecret
 *   - anything else → malformed, carrying nothing of what was sent
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { DELEGATED_AUTHORIZATION_HEADER, parseDelegatedTokenHeader } from "../http/delegated-token-header.js";
import { revealSecret } from "../domain/redacted-secret.js";

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlX2J5dGVz";

const base64urlSegment = fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/);
const compactJwt = fc.tuple(base64urlSegment, base64urlSegment, base64urlSegment).map((parts) => parts.join("."));

describe("parseDelegatedTokenHeader", () => {
  test("FR-036: the header is X-Fugue-Delegated-Authorization", () => {
    expect(DELEGATED_AUTHORIZATION_HEADER).toBe("X-Fugue-Delegated-Authorization");
  });

  test("FR-036: no header is absent", () => {
    expect(parseDelegatedTokenHeader(undefined)).toEqual({ kind: "absent" });
  });

  test("FR-036: Bearer <compact JWT> is present, holding exactly the token", () => {
    const parsed = parseDelegatedTokenHeader(`Bearer ${JWT}`);
    expect(parsed.kind).toBe("present");
    if (parsed.kind !== "present") return;
    expect(revealSecret(parsed.token)).toBe(JWT);
  });

  test("FR-036: the scheme is case-insensitive (RFC 7235)", () => {
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      const parsed = parseDelegatedTokenHeader(`${scheme} ${JWT}`);
      expect(parsed.kind === "present" && revealSecret(parsed.token)).toBe(JWT);
    }
  });

  test("FR-022: a present token renders only as [redacted]", () => {
    const parsed = parseDelegatedTokenHeader(`Bearer ${JWT}`);
    expect(JSON.stringify(parsed)).not.toContain(JWT);
    expect(String(parsed.kind === "present" ? parsed.token : "")).toBe("[redacted]");
    expect(Bun.inspect(parsed)).not.toContain(JWT);
  });

  test("AS-023: anything other than Bearer over three non-empty base64url segments is malformed", () => {
    for (const value of [
      "",
      " ",
      "Bearer",
      "Bearer ",
      "Basic abc",
      `Basic ${JWT}`,
      "Bearer not-a-jwt",
      "Bearer a.b",
      "Bearer a.b.c.d",
      "Bearer a.b.",
      "Bearer .b.c",
      "Bearer a..c",
      "Bearer a+b.c.d",
      "Bearer a/b.c.d",
      "Bearer a=.b.c",
      `Bearer  ${JWT}`,
      `Bearer\t${JWT}`,
      `Bearer${JWT}`,
      `Bearer ${JWT} extra`,
      `Bearer ${JWT} `,
      JWT,
      `Token ${JWT}`,
    ]) {
      expect(parseDelegatedTokenHeader(value)).toEqual({ kind: "malformed" });
    }
  });

  test("FR-036: property — Bearer over any compact JWS shape is present with that token", async () => {
    await fc.assert(
      fc.property(compactJwt, (token) => {
        const parsed = parseDelegatedTokenHeader(`Bearer ${token}`);
        return parsed.kind === "present" && revealSecret(parsed.token) === token;
      }),
    );
  });

  test("AS-023: property — a value without the Bearer scheme is malformed, carrying nothing of it", async () => {
    await fc.assert(
      fc.property(
        fc.string().filter((value) => !/^bearer /i.test(value)),
        (value) => {
          expect(parseDelegatedTokenHeader(value)).toEqual({ kind: "malformed" });
        },
      ),
    );
  });

  test("AS-023: property — a Bearer value that is not a compact JWS shape is malformed", async () => {
    await fc.assert(
      fc.property(
        fc.string().filter((token) => !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)),
        (token) => {
          expect(parseDelegatedTokenHeader(`Bearer ${token}`)).toEqual({ kind: "malformed" });
        },
      ),
    );
  });
});
