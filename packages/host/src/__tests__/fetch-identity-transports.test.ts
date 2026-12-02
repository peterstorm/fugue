/**
 * The production Entra signing-key transport (`fetchIdentityTransports().entraJwks`)
 * over a stubbed global `fetch`. Its documented contract: it SETTLES on any HTTP
 * response (a non-JSON body reads as `{}`) and REJECTS only on a transport fault or
 * the caller's abort, because the adapters above it map only a rejection to
 * `unreachable`. A regression where a non-JSON body throws would turn a settled
 * response (an HTML error page) into an unreachable verdict unnoticed.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { fetchIdentityTransports } from "../host.js";

type FetchCall = { readonly url: string; readonly init: RequestInit | undefined };

const realFetch = globalThis.fetch;

/** Install a fetch stub answering every call with `answer`; returns the recorded calls. */
const stubFetch = (answer: (url: string, init: RequestInit | undefined) => Promise<Response>): FetchCall[] => {
  const calls: FetchCall[] = [];
  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return answer(url, init);
  };
  globalThis.fetch = Object.assign(stub, { preconnect: realFetch.preconnect });
  return calls;
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

const JWKS_URL = "https://login.microsoftonline.com/tenant/discovery/v2.0/keys";

describe("fetchIdentityTransports().entraJwks (production JWKS transport)", () => {
  it("a JSON body settles as {status, json} with the parsed document", async () => {
    const keys = { keys: [{ kid: "k1", kty: "RSA", n: "abc", e: "AQAB" }] };
    const calls = stubFetch(async () => new Response(JSON.stringify(keys), { status: 200 }));

    const answer = await fetchIdentityTransports().entraJwks(JWKS_URL);

    expect(answer).toEqual({ status: 200, json: keys });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(JWKS_URL);
    expect(new Headers(calls[0]?.init?.headers).get("Accept")).toBe("application/json");
  });

  it("a non-JSON body (an HTML error page) settles as {status, json: {}} instead of rejecting", async () => {
    stubFetch(async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 }));

    const answer = await fetchIdentityTransports().entraJwks(JWKS_URL);

    expect(answer).toEqual({ status: 502, json: {} });
  });

  it("an empty body settles as {status, json: {}}", async () => {
    stubFetch(async () => new Response("", { status: 204 }));

    expect(await fetchIdentityTransports().entraJwks(JWKS_URL)).toEqual({ status: 204, json: {} });
  });

  it("forwards the caller's abort signal to fetch", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const controller = new AbortController();

    await fetchIdentityTransports().entraJwks(JWKS_URL, { signal: controller.signal });

    expect(calls[0]?.init?.signal).toBe(controller.signal);
  });

  it("sends no signal when the caller gives none", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));

    await fetchIdentityTransports().entraJwks(JWKS_URL, {});

    expect(calls[0]?.init !== undefined && "signal" in calls[0].init).toBe(false);
  });

  it("a transport fault rejects (the adapters map only a rejection to unreachable)", async () => {
    const fault = new TypeError("fetch failed: ECONNREFUSED");
    stubFetch(async () => {
      throw fault;
    });

    await expect(fetchIdentityTransports().entraJwks(JWKS_URL)).rejects.toBe(fault);
  });

  it("the caller's abort rejects rather than settling", async () => {
    stubFetch(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return new Response("{}", { status: 200 });
    });
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));

    await expect(fetchIdentityTransports().entraJwks(JWKS_URL, { signal: controller.signal })).rejects.toThrow("caller cancelled");
  });
});
