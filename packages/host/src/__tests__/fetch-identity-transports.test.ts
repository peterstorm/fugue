/**
 * The production Entra signing-key transport (`fetchIdentityTransports(logger).entraJwks`)
 * over a stubbed global `fetch`. Its documented contract: it SETTLES on an HTTP
 * response whose body is JSON (any status: the key-set reader judges a non-200)
 * and REJECTS on a transport fault, the caller's abort, or a body that is not
 * JSON, because the adapters above it map only a rejection to an outage. A
 * non-JSON body (an HTML captive-portal or proxy page) is the key endpoint not
 * being reached: read as an empty key set, it would refuse a valid token as a
 * bad signature, blaming the token for the endpoint's fault. It is logged.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { fetchIdentityTransports } from "../host.js";
import type { LogPort } from "../ports.js";

type LogLine = { readonly level: "info" | "warn" | "error"; readonly msg: string; readonly data: Record<string, unknown> | undefined };

const capturingLogger = (): { readonly logger: LogPort; readonly lines: readonly LogLine[] } => {
  const lines: LogLine[] = [];
  return {
    logger: {
      info: (msg, data) => { lines.push({ level: "info", msg, data }); },
      warn: (msg, data) => { lines.push({ level: "warn", msg, data }); },
      error: (msg, data) => { lines.push({ level: "error", msg, data }); },
    },
    lines,
  };
};

/** The production transports over a logger nobody reads, for the rows that assert no log. */
const transports = () => fetchIdentityTransports(capturingLogger().logger);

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

describe("fetchIdentityTransports(logger).entraJwks (production JWKS transport)", () => {
  it("a JSON body settles as {status, json} with the parsed document, nothing logged", async () => {
    const keys = { keys: [{ kid: "k1", kty: "RSA", n: "abc", e: "AQAB" }] };
    const calls = stubFetch(async () => new Response(JSON.stringify(keys), { status: 200 }));
    const { logger, lines } = capturingLogger();

    const answer = await fetchIdentityTransports(logger).entraJwks(JWKS_URL);

    expect(answer).toEqual({ status: 200, json: keys });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(JWKS_URL);
    expect(new Headers(calls[0]?.init?.headers).get("Accept")).toBe("application/json");
    expect(lines).toEqual([]);
  });

  it("a JSON body under a non-200 status settles with that status (the key-set reader judges it)", async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 }));

    expect(await transports().entraJwks(JWKS_URL)).toEqual({ status: 503, json: { error: "temporarily_unavailable" } });
  });

  it("a 200 whose body is not JSON (a captive-portal page) rejects as a transport fault, never an empty key set, and is logged", async () => {
    stubFetch(async () => new Response("<html><body>Sign in to the guest network</body></html>", { status: 200 }));
    const { logger, lines } = capturingLogger();

    await expect(fetchIdentityTransports(logger).entraJwks(JWKS_URL)).rejects.toThrow(
      `Entra signing-key response from ${JWKS_URL} is not JSON (HTTP 200)`,
    );
    expect(lines).toEqual([
      {
        level: "error",
        msg: "Entra signing-key response is not JSON — answering it as a key-endpoint outage",
        data: { url: JWKS_URL, status: 200 },
      },
    ]);
  });

  it("a non-200 whose body is not JSON (an HTML error page) rejects as a transport fault", async () => {
    stubFetch(async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 }));

    await expect(transports().entraJwks(JWKS_URL)).rejects.toThrow("is not JSON (HTTP 502)");
  });

  it("an empty body rejects as a transport fault", async () => {
    stubFetch(async () => new Response("", { status: 204 }));

    await expect(transports().entraJwks(JWKS_URL)).rejects.toThrow("is not JSON (HTTP 204)");
  });

  it("forwards the caller's abort signal to fetch", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const controller = new AbortController();

    await transports().entraJwks(JWKS_URL, { signal: controller.signal });

    expect(calls[0]?.init?.signal).toBe(controller.signal);
  });

  it("sends no signal when the caller gives none", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));

    await transports().entraJwks(JWKS_URL, {});

    expect(calls[0]?.init !== undefined && "signal" in calls[0].init).toBe(false);
  });

  it("a transport fault rejects (the adapters map only a rejection to unreachable)", async () => {
    const fault = new TypeError("fetch failed: ECONNREFUSED");
    stubFetch(async () => {
      throw fault;
    });

    await expect(transports().entraJwks(JWKS_URL)).rejects.toBe(fault);
  });

  it("the caller's abort rejects rather than settling", async () => {
    stubFetch(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return new Response("{}", { status: 200 });
    });
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));

    await expect(transports().entraJwks(JWKS_URL, { signal: controller.signal })).rejects.toThrow("caller cancelled");
  });
});
