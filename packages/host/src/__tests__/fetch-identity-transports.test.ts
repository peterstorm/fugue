/**
 * The production Entra signing-key transport (`fetchIdentityTransports(logger).entraJwks`,
 * adapters/fetch-identity-transports.ts) over a stubbed global `fetch`. Its
 * documented contract: it SETTLES on an HTTP
 * response whose body is JSON (any status: the key-set reader judges a non-200)
 * and REJECTS on a transport fault, the caller's abort, or a body that is not
 * JSON, because the adapters above it map only a rejection to an outage. A
 * non-JSON body (an HTML captive-portal or proxy page) is the key endpoint not
 * being reached: read as an empty key set, it would refuse a valid token as a
 * bad signature, blaming the token for the endpoint's fault. It is logged.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { fetchIdentityTransports } from "../adapters/fetch-identity-transports.js";
import { createCapturingLogger } from "./acceptance/support/capturing-sinks.js";

/** The production transports over a logger nobody reads, for the rows that assert no log. */
const transports = () => fetchIdentityTransports(createCapturingLogger());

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
    const logger = createCapturingLogger();

    const answer = await fetchIdentityTransports(logger).entraJwks(JWKS_URL);

    expect(answer).toEqual({ status: 200, json: keys });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(JWKS_URL);
    expect(new Headers(calls[0]?.init?.headers).get("Accept")).toBe("application/json");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(logger.lines).toEqual([]);
  });

  it("a JSON body under a non-200 status settles with that status (the key-set reader judges it)", async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 }));

    expect(await transports().entraJwks(JWKS_URL)).toEqual({ status: 503, json: { error: "temporarily_unavailable" } });
  });

  it("a 200 whose body is not JSON (a captive-portal page) rejects as a transport fault, never an empty key set, and is logged", async () => {
    stubFetch(async () => new Response("<html><body>Sign in to the guest network</body></html>", { status: 200 }));
    const logger = createCapturingLogger();

    await expect(fetchIdentityTransports(logger).entraJwks(JWKS_URL)).rejects.toThrow(
      `Entra signing-key response from ${JWKS_URL} is not JSON (HTTP 200)`,
    );
    expect(logger.lines).toEqual([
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

describe("fetchIdentityTransports(logger).graph (production Graph transport, #59 / #236)", () => {
  // The caller's 403 reason carries only the status and a bounded code
  // (`denialReason`); the upstream message is untrusted body text and never
  // reaches the operator log either.
  it("an error answer's bounded upstream code reaches the logger, never the upstream message", async () => {
    const upstream = { error: { code: "ErrorAccessDenied", message: "Access is denied. Check credentials and try again." } };
    stubFetch(async () => new Response(JSON.stringify(upstream), { status: 403 }));
    const logger = createCapturingLogger();

    const answer = await fetchIdentityTransports(logger).graph.request({
      method: "POST",
      url: "https://graph.microsoft.com/v1.0/users/u-1/sendMail",
      bearer: "tok",
      body: {},
    });

    expect(answer.status).toBe(403);
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.level).toBe("warn");
    expect(logger.lines[0]?.data).toMatchObject({ method: "POST", path: "/v1.0/users/u-1/sendMail" });
    expect(JSON.stringify(logger.lines[0]?.data)).toContain("ErrorAccessDenied");
    expect(JSON.stringify(logger.lines[0]?.data)).not.toContain("Access is denied");
  });

  it("a 2xx answer logs nothing", async () => {
    stubFetch(async () => new Response(JSON.stringify({ id: "m-1" }), { status: 200 }));
    const logger = createCapturingLogger();

    await fetchIdentityTransports(logger).graph.request({ method: "GET", url: "https://graph.microsoft.com/v1.0/me", bearer: "tok" });

    expect(logger.lines).toEqual([]);
  });
});
