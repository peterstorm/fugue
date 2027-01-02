import { describe, expect, test } from "bun:test";
import { createFugueDelegationClient } from "../client.js";
import { entraUserToken } from "../entra.js";
import type { EntraUserTokens } from "../user-tokens.js";
import { awaitingBody, HEADER, jwtOf, manifestWith } from "./wire.js";

const TENANT = "3e98947b-7c20-4447-a594-3078a0b728c1";
const AUDIENCE = "e8755d58-c88b-4ecf-a759-50ee22ea3839";
const OID = "0b0e5f6a-1111-4222-8333-944455556666";
const REALM_TOKEN = jwtOf({ sub: "realm-user", entra_oid: OID, entra_tid: TENANT });
const REQUIRED = { kind: "required", header: HEADER, tenant: TENANT, audience: { kind: "audience", audience: AUDIENCE }, scope: "access_agent" };
const tokens: EntraUserTokens = async () => entraUserToken("entra.user.token");

describe("delegation client security boundaries", () => {
  test("requests resolve under the host's subpath, and every request carries a timeout signal", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const host = new URL("https://app.example/fugue");
    const client = createFugueDelegationClient({
      host,
      realmToken: async () => REALM_TOKEN,
      userTokens: tokens,
      timeoutMs: 1234,
      fetch: async (url, init) => {
        sent.push({ url, init });
        const path = new URL(url).pathname;
        if (path === "/fugue/dags/demo/manifest") return Response.json(manifestWith(REQUIRED));
        if (path === "/fugue/dags/demo/run") return Response.json({ ok: true, data: { value: 1 }, runId: "run-1" });
        return new Response("unexpected", { status: 500 });
      },
    });
    const r = await client.startRun("demo", {});
    expect(r.ok).toBe(true);
    expect(sent.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "GET https://app.example/fugue/dags/demo/manifest",
      "POST https://app.example/fugue/dags/demo/run",
    ]);
    for (const s of sent) {
      expect(s.init.signal).toBeInstanceOf(AbortSignal);
      expect(s.init.credentials).toBe("omit");
      expect(s.init.redirect).toBe("error");
    }
  });

  test("a request whose deadline passes fails as host-unreachable rather than hanging", async () => {
    const client = createFugueDelegationClient({
      host: new URL("https://app.example"),
      realmToken: async () => REALM_TOKEN,
      userTokens: tokens,
      timeoutMs: 5,
      fetch: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("deadline")), { once: true });
      }),
    });
    const r = await client.startRun("demo", {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("host-unreachable");
  });

  test("a reauthorization endpoint for a different run is refused before any token is asked or posted", async () => {
    let asked = 0;
    const posts: string[] = [];
    const client = createFugueDelegationClient({
      host: new URL("https://app.example"),
      realmToken: async () => REALM_TOKEN,
      userTokens: async (request) => {
        asked += 1;
        return tokens(request);
      },
      fetch: async (url, init) => {
        if (init.method === "POST") posts.push(url);
        return Response.json(awaitingBody({
          window: "open",
          header: HEADER,
          tenant: TENANT,
          audience: AUDIENCE,
          scope: "access_agent",
          endpoint: "/runs/other-run/delegation",
        }));
      },
    });
    const r = await client.reauthorize("run-7");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("answer-unreadable");
      if (r.error.kind === "answer-unreadable") {
        expect(r.error.why).toBe("reauthorization endpoint does not match the run id");
      }
    }
    expect(asked).toBe(0);
    expect(posts).toHaveLength(0);
  });
});
