/**
 * The app's pure decisions:
 *
 *   - proxy: only /dags/... and /runs/... go to the host, at the host's base
 *     path with the query kept; any other path, or one climbing with ".."
 *     (plain or percent-encoded), goes nowhere outside the run API; only the
 *     allowlisted headers travel, so the browser's cookies never reach the host
 *   - the forward: a body travels on a write (POST, PUT) and never on a read
 *     (GET, HEAD); a host redirect is passed back, not followed; the host's
 *     status and content type come back; a host that does not answer is a 502
 *     host-unreachable; a browser body that cannot be read is a 400
 *     request-unreadable, and the host is never asked
 *   - pending action: what is stored reads back as the same action; anything
 *     else stored reads as nothing pending, never a throw
 *   - configuration: a complete environment parses with GUIDs lowercased; a
 *     missing or malformed variable is named, and its value never echoed
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { ENV_VARIABLE_OF, frontendConfigFromEnv, parseFrontendConfig } from "../config.js";
import { decodePending, encodePending, type PendingAction } from "../pending.js";
import { FORWARDED_HEADERS, forwardedHeaders, forwardToHost, upstreamOf, type Fetch } from "../proxy.js";

const HOST = new URL("http://127.0.0.1:3077");
const segmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);

describe("upstreamOf", () => {
  test("the run API goes to the host at the same path, query kept, under the host's base path", async () => {
    await fc.assert(
      fc.property(fc.constantFrom("dags", "runs"), fc.array(segmentArb, { minLength: 1, maxLength: 3 }), fc.constantFrom("", "?a=1"), fc.constantFrom("", "/base", "/base/"), (root, segments, search, base) => {
        const path = `/${root}/${segments.join("/")}`;
        const upstream = upstreamOf(new URL(`http://localhost:5173${path}${search}`), new URL(`http://127.0.0.1:3077${base}`));
        expect(upstream?.toString()).toBe(`http://127.0.0.1:3077${base.replace(/\/$/, "")}${path}${search}`);
      }),
    );
  });

  test("any other path goes nowhere", async () => {
    await fc.assert(
      fc.property(fc.array(segmentArb, { maxLength: 3 }), (segments) => {
        fc.pre(segments[0] !== "dags" && segments[0] !== "runs");
        expect(upstreamOf(new URL(`http://localhost:5173/${segments.join("/")}`), HOST)).toBeUndefined();
      }),
    );
    for (const path of ["/dags", "/runs", "/config.json", "/admin/dags/x", "/dagsx/y"]) expect(upstreamOf(new URL(`http://localhost:5173${path}`), HOST)).toBeUndefined();
  });

  test("a path climbing with .., plain or percent-encoded, never leaves the run API", () => {
    // WHATWG URL resolves dot segments before upstreamOf sees the path; the guard pins that a parser that did not stays refused.
    for (const path of ["/runs/../admin", "/dags/%2e%2e/admin", "/runs/%2E%2E/%2e%2e/config.json", "/runs/a/../../health", "/dags/x/.%2e/.%2E/admin"]) {
      const upstream = upstreamOf(new URL(`http://localhost:5173${path}`), HOST);
      if (upstream !== undefined) expect(upstream.pathname).toMatch(/^\/(dags|runs)\/[^]+$/);
      expect(upstream?.pathname.split("/").includes("..") ?? false).toBe(false);
    }
    expect(upstreamOf(new URL("http://localhost:5173/runs/../admin"), HOST)).toBeUndefined();
    expect(upstreamOf(new URL("http://localhost:5173/runs/a/%2e%2e/b"), HOST)?.pathname).toBe("/runs/b");
  });

  test("the upstream is always the host's origin", async () => {
    await fc.assert(
      fc.property(fc.webPath(), (path) => {
        const upstream = upstreamOf(new URL(`http://localhost:5173${path}`), HOST);
        if (upstream !== undefined) expect(upstream.origin).toBe(HOST.origin);
      }),
    );
  });
});

describe("forwardedHeaders", () => {
  test("only the allowlisted headers travel, unchanged", async () => {
    const nameArb = fc.oneof(fc.constantFrom(...FORWARDED_HEADERS, "cookie", "origin", "x-forwarded-for", "host"), fc.stringMatching(/^[a-z][a-z-]{0,12}$/));
    await fc.assert(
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

describe("forwardToHost", () => {
  /** A host answering `answer` (or not answering at all), recording what reached it. */
  const fakeHost = (answer: Response | Error) => {
    const reached: { readonly url: string; readonly init: RequestInit }[] = [];
    const fetchImpl: Fetch = async (url, init) => {
      reached.push({ url: url.toString(), init });
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { fetchImpl, reached };
  };
  const browser = (path: string, init: RequestInit = {}) =>
    new Request(`http://localhost:5173${path}`, { ...init, headers: { cookie: "session=browser", origin: "http://localhost:5173", authorization: "Bearer realm", ...init.headers } });

  test("a write carries its body and the allowlisted headers, never the browser's cookie, and refuses to follow a redirect", async () => {
    const host = fakeHost(Response.json({ ok: true }, { status: 202 }));
    const answer = await forwardToHost(browser("/dags/d/run?x=1", { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } }), HOST, host.fetchImpl);
    expect(answer.status).toBe(202);
    const [sent] = host.reached;
    expect(sent?.url).toBe("http://127.0.0.1:3077/dags/d/run?x=1");
    expect(sent?.init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(new TextDecoder().decode(sent?.init.body as ArrayBuffer)).toBe('{"a":1}');
    const headers = new Headers(sent?.init.headers);
    expect(headers.get("authorization")).toBe("Bearer realm");
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("origin")).toBeNull();
  });

  test("a read carries no body; the host's status, body and content type come back, and nothing else of its headers", async () => {
    const host = fakeHost(new Response("<html/>", { status: 302, headers: { "content-type": "text/html", location: "https://elsewhere.example/", "set-cookie": "h=1" } }));
    const answer = await forwardToHost(browser("/runs/r"), HOST, host.fetchImpl);
    expect(host.reached[0]?.init.body).toBeUndefined();
    expect(answer.status).toBe(302);
    expect(await answer.text()).toBe("<html/>");
    expect(answer.headers.get("content-type")).toBe("text/html");
    expect(answer.headers.get("location")).toBeNull();
    expect(answer.headers.get("set-cookie")).toBeNull();
  });

  test("a path outside the run API is a 404 that never reaches the host", async () => {
    const host = fakeHost(new Response("{}"));
    for (const path of ["/config.json", "/admin/x", "/dagsx/y"]) expect((await forwardToHost(browser(path), HOST, host.fetchImpl)).status).toBe(404);
    expect(host.reached).toEqual([]);
  });

  test("PUT carries its body and HEAD none", async () => {
    const put = fakeHost(new Response("{}"));
    await forwardToHost(browser("/runs/r", { method: "PUT", body: "x" }), HOST, put.fetchImpl);
    expect(new TextDecoder().decode(put.reached[0]?.init.body as ArrayBuffer)).toBe("x");
    const head = fakeHost(new Response(null));
    await forwardToHost(browser("/runs/r", { method: "HEAD" }), HOST, head.fetchImpl);
    expect(head.reached[0]?.init).toMatchObject({ method: "HEAD" });
    expect(head.reached[0]?.init.body).toBeUndefined();
  });

  test("a browser body that cannot be read is a 400, and the host is never asked", async () => {
    const host = fakeHost(new Response("{}"));
    const aborted = new ReadableStream({
      start: (controller) => {
        controller.error(new Error("upload aborted"));
      },
    });
    const answer = await forwardToHost(browser("/dags/d/run", { method: "POST", body: aborted, duplex: "half" } as RequestInit), HOST, host.fetchImpl);
    expect(answer.status).toBe(400);
    expect<unknown>(await answer.json()).toEqual({ ok: false, error: "request-unreadable", message: "the request body could not be read: upload aborted" });
    expect(host.reached).toEqual([]);
  });

  test("a host that does not answer is a 502 in the host's error shape", async () => {
    const answer = await forwardToHost(browser("/runs/r"), HOST, fakeHost(new TypeError("connection refused")).fetchImpl);
    expect(answer.status).toBe(502);
    expect<unknown>(await answer.json()).toEqual({ ok: false, error: "host-unreachable", message: "the host did not answer: connection refused" });
  });
});

describe("pending action", () => {
  const actionArb: fc.Arbitrary<PendingAction> = fc.oneof(
    fc.record({ kind: fc.constant("start" as const), dagId: fc.string({ minLength: 1 }), input: fc.string() }),
    fc.record({ kind: fc.constant("reauthorize" as const), runId: fc.string({ minLength: 1 }) }),
  );

  test("round trip: what is stored reads back as the same action", async () => {
    await fc.assert(fc.property(actionArb, (action) => expect(decodePending(encodePending(action))).toEqual(action)));
  });

  test("anything else stored is nothing pending, never a throw", async () => {
    expect(decodePending(null)).toBeUndefined();
    await fc.assert(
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

  test("a missing or malformed variable is named, its value never echoed", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...Object.keys(ENV).filter((k) => k !== "KEYCLOAK_IDP_HINT")), fc.constantFrom(undefined, "not-a-guid-or-url-zz"), (key, value) => {
        const read = frontendConfigFromEnv({ ...ENV, [key]: value });
        if (read.ok) return; // realm and client id accept any non-empty name
        expect(read.error.kind).toBe("config-invalid");
        expect(read.error.why.startsWith(`${key}: `)).toBe(true);
        expect(read.error.why).not.toContain("not-a-guid-or-url-zz");
      }),
    );
    const bad = frontendConfigFromEnv({ ...ENV, MSAL_FALLBACK: "iframe" });
    expect(bad.ok === false && bad.error.why).toStartWith("MSAL_FALLBACK: ");
    expect(new Set<string>(Object.values(ENV_VARIABLE_OF))).toEqual(new Set([...Object.keys(ENV), "MSAL_FALLBACK", "DEFAULT_DAG", "DEFAULT_INPUT"]));
  });

  test("the served configuration names the config field, not a variable the browser never saw", () => {
    const read = parseFrontendConfig({ keycloak: { url: "https://kc.example/", realm: "r", clientId: "c" }, entra: { tenantId: "nope", clientId: ENV.ENTRA_SPA_CLIENT_ID }, fallback: "none", dagId: "d", input: "{}" });
    expect(read.ok === false && read.error.why).toStartWith("entra.tenantId: ");
  });
});
