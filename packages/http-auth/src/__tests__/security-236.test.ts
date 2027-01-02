import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createTokenProvider, type FetchLike, type TokenProvider } from "../auth.js";
import { createAuthedHttpClient, type AuthedClientConfig } from "../client.js";

const okJson = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const mintedTokenProvider = async (seen?: { fetchCalls: Parameters<FetchLike>[] }): Promise<TokenProvider> => {
  const fetch: FetchLike = async (url, init) => {
    seen?.fetchCalls.push([url, init]);
    return okJson({ access_token: "managed-token", expires_in: 3600 });
  };
  return createTokenProvider({ auth: { tokenUrl: "https://auth.example/token", grantType: "client_credentials" }, fetch, now: () => 1000 });
};

describe("http-auth security boundaries", () => {
  test("token mint refuses redirects and passes a bound signal", async () => {
    const calls: Parameters<FetchLike>[] = [];
    const provider = await mintedTokenProvider({ fetchCalls: calls });
    const r = await provider.get();
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1].redirect).toBe("error");
    expect(calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  test("the managed Authorization header replaces every caller casing and never leaks an older value", async () => {
    const provider = await mintedTokenProvider();
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return okJson({ ok: true });
    };
    const config: AuthedClientConfig = {
      baseUrl: "https://api.example/v1",
      defaultHeaders: { authorization: "Bearer stale-default", "X-Default": "d" },
    };
    const client = createAuthedHttpClient({ config, tokens: provider, fetch });
    const r = await client.get("/items", {
      schema: z.object({ ok: z.boolean() }),
      headers: { AUTHORIZATION: "Bearer stale-call", "X-Call": "c" },
    });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init.headers ?? {};
    expect(headers.Authorization).toBe("Bearer managed-token");
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === "authorization")).toEqual(["Authorization"]);
    expect(JSON.stringify(headers)).not.toContain("stale");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("an already-aborted caller signal fails before fetch and passes the signal to the token provider", async () => {
    const provider = await mintedTokenProvider();
    const signals: (AbortSignal | undefined)[] = [];
    const tokens: TokenProvider = {
      get: async (signal) => {
        signals.push(signal);
        return provider.get(signal);
      },
      probe: provider.probe,
      invalidate: provider.invalidate,
    };
    let fetches = 0;
    const fetch: FetchLike = async () => {
      fetches += 1;
      return okJson({ ok: true });
    };
    const client = createAuthedHttpClient({ config: { baseUrl: "https://api.example" }, tokens, fetch });
    const controller = new AbortController();
    controller.abort();
    const r = await client.get("/items", { schema: z.object({ ok: z.boolean() }), signal: controller.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("node-crash");
      expect(r.error.kind === "node-crash" ? r.error.message : "").toContain("HTTP request cancelled: GET https://api.example/items");
    }
    expect(fetches).toBe(0);
    expect(signals).toEqual([]);

    const live = new AbortController();
    const ok = await client.get("/items", { schema: z.object({ ok: z.boolean() }), signal: live.signal });
    expect(ok.ok).toBe(true);
    expect(signals).toEqual([live.signal]);
    expect(fetches).toBe(1);
  });

  test("a signal aborted mid-flight cancels the request without retrying", async () => {
    const provider = await mintedTokenProvider();
    let fetches = 0;
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const fetch: FetchLike = async (_url, init) => new Promise((_resolve, reject) => {
      fetches += 1;
      markStarted();
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const client = createAuthedHttpClient({ config: { baseUrl: "https://api.example" }, tokens: provider, fetch });
    const controller = new AbortController();
    const pending = client.get("/slow", { schema: z.object({ ok: z.boolean() }), signal: controller.signal });
    await started;
    controller.abort();
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("node-crash");
      expect(r.error.kind === "node-crash" ? r.error.message : "").toContain("HTTP request cancelled");
    }
    expect(fetches).toBe(1);
  });
});
