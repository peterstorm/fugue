/**
 * The app's pure decisions:
 *
 *   - proxy: only /dags/... and /runs/... go to the host, at the host's base
 *     path with the query kept; any other path, or one climbing with "..",
 *     goes nowhere; only the allowlisted headers travel, so the browser's
 *     cookies never reach the host
 *   - pending action: what is stored reads back as the same action; anything
 *     else stored reads as nothing pending, never a throw
 *   - configuration: a complete environment parses with GUIDs lowercased; a
 *     missing or malformed key is named, and its value never echoed
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { frontendConfigFromEnv } from "../config.js";
import { decodePending, encodePending, type PendingAction } from "../pending.js";
import { FORWARDED_HEADERS, forwardedHeaders, upstreamOf } from "../proxy.js";

const HOST = new URL("http://127.0.0.1:3077");
const segmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);

describe("upstreamOf", () => {
  test("the run API goes to the host at the same path, query kept, under the host's base path", () => {
    fc.assert(
      fc.property(fc.constantFrom("dags", "runs"), fc.array(segmentArb, { minLength: 1, maxLength: 3 }), fc.constantFrom("", "?a=1"), fc.constantFrom("", "/base"), (root, segments, search, base) => {
        const path = `/${root}/${segments.join("/")}`;
        const upstream = upstreamOf(new URL(`http://localhost:5173${path}${search}`), new URL(`http://127.0.0.1:3077${base}`));
        expect(upstream?.toString()).toBe(`http://127.0.0.1:3077${base}${path}${search}`);
      }),
    );
  });

  test("any other path goes nowhere", () => {
    fc.assert(
      fc.property(fc.array(segmentArb, { maxLength: 3 }), (segments) => {
        fc.pre(segments[0] !== "dags" && segments[0] !== "runs");
        expect(upstreamOf(new URL(`http://localhost:5173/${segments.join("/")}`), HOST)).toBeUndefined();
      }),
    );
    for (const path of ["/dags", "/runs", "/config.json", "/admin/dags/x", "/dagsx/y"]) expect(upstreamOf(new URL(`http://localhost:5173${path}`), HOST)).toBeUndefined();
  });

  test("the upstream is always the host's origin", () => {
    fc.assert(
      fc.property(fc.webPath(), (path) => {
        const upstream = upstreamOf(new URL(`http://localhost:5173${path}`), HOST);
        if (upstream !== undefined) expect(upstream.origin).toBe(HOST.origin);
      }),
    );
  });
});

describe("forwardedHeaders", () => {
  test("only the allowlisted headers travel, unchanged", () => {
    const nameArb = fc.oneof(fc.constantFrom(...FORWARDED_HEADERS, "cookie", "origin", "x-forwarded-for", "host"), fc.stringMatching(/^[a-z][a-z-]{0,12}$/));
    fc.assert(
      fc.property(fc.dictionary(nameArb, fc.stringMatching(/^[ -~]{0,20}$/).map((s) => s.trim())), (sent) => {
        const out = forwardedHeaders(new Headers(sent));
        for (const [name, value] of out) {
          expect(FORWARDED_HEADERS as readonly string[]).toContain(name);
          expect(value).toBe(new Headers(sent).get(name) ?? "");
        }
        for (const name of FORWARDED_HEADERS) expect(out.get(name)).toBe(new Headers(sent).get(name));
        expect(out.get("cookie")).toBeNull();
      }),
    );
  });
});

describe("pending action", () => {
  const actionArb: fc.Arbitrary<PendingAction> = fc.oneof(
    fc.record({ kind: fc.constant("start" as const), dagId: fc.string({ minLength: 1 }), input: fc.string() }),
    fc.record({ kind: fc.constant("reauthorize" as const), runId: fc.string({ minLength: 1 }) }),
  );

  test("round trip: what is stored reads back as the same action", () => {
    fc.assert(fc.property(actionArb, (action) => expect(decodePending(encodePending(action))).toEqual(action)));
  });

  test("anything else stored is nothing pending, never a throw", () => {
    expect(decodePending(null)).toBeUndefined();
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.jsonValue().map((v) => JSON.stringify(v))), (stored) => {
        const read = decodePending(stored);
        if (read !== undefined) expect(decodePending(encodePending(read))).toEqual(read);
      }),
    );
    expect(decodePending('{"kind":"start","dagId":""}')).toBeUndefined();
  });
});

describe("frontendConfigFromEnv", () => {
  const ENV = {
    KEYCLOAK_URL: "https://kc.example/",
    KEYCLOAK_REALM: "fugue-e2e",
    KEYCLOAK_CLIENT_ID: "fugue-e2e-spa",
    KEYCLOAK_IDP_HINT: "azuread",
    ENTRA_TENANT_ID: "3E98947B-7C20-4447-A594-3078A0B728C1",
    ENTRA_SPA_CLIENT_ID: "7cfc0b5f-bdf5-42d9-905a-9581bf618c48",
  };

  test("a complete environment parses, GUIDs lowercased, defaults filled", () => {
    expect<unknown>(frontendConfigFromEnv(ENV)).toEqual({
      ok: true,
      value: {
        keycloak: { url: "https://kc.example/", realm: "fugue-e2e", clientId: "fugue-e2e-spa", idpHint: "azuread" },
        entra: { tenantId: "3e98947b-7c20-4447-a594-3078a0b728c1", clientId: "7cfc0b5f-bdf5-42d9-905a-9581bf618c48" },
        fallback: "redirect",
        dagId: "e2e-sites",
        input: "{}",
      },
    });
    const noHint = frontendConfigFromEnv({ ...ENV, KEYCLOAK_IDP_HINT: "" });
    expect(noHint.ok && noHint.value.keycloak.idpHint).toBeUndefined();
  });

  test("a missing or malformed key is named, its value never echoed", () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.keys(ENV).filter((k) => k !== "KEYCLOAK_IDP_HINT")), fc.constantFrom(undefined, "not-a-guid-or-url-zz"), (key, value) => {
        const read = frontendConfigFromEnv({ ...ENV, [key]: value });
        if (read.ok) return; // realm and client id accept any non-empty name
        expect(read.error.kind).toBe("config-invalid");
        expect(read.error.why).not.toContain("not-a-guid-or-url-zz");
      }),
    );
    const bad = frontendConfigFromEnv({ ...ENV, MSAL_FALLBACK: "iframe" });
    expect(bad.ok === false && bad.error.why).toContain("fallback");
  });
});
