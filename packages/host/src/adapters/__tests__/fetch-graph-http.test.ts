/**
 * Tests for the Graph transport (adapters/fetch-graph-http.ts).
 *
 * Invariants under test:
 *   - AD-4 — Graph's own bearer GET/POST transport over absolute URLs, distinct
 *     from the shared form-POST `HttpPost`. Implements the existing `GraphHttp` port.
 *   - FR-002 — a live transport for downstream Graph calls.
 *   - NFR-020 — a settled response surfaces as typed `{ status, json }`; a
 *     transport fault PROPAGATES for `runGraph`'s typed mapping.
 *   - #59 / #236 — a non-2xx answer's bounded upstream code goes to an operator log
 *     line, never the upstream message/body or the caller's refusal; a throwing
 *     logger changes nothing. Credential-bearing fetches refuse redirects.
 *
 * `fetch` is INJECTED with a recording fake — NO live network.
 */

import { describe, it, expect } from "bun:test";
import { createFetchGraphHttp, type GraphFetchLike } from "../fetch-graph-http.js";
import { buildMailSendHandle, type GraphHttp } from "../graph-capability.js";
import type { DiagnosticLogger } from "../../diagnostic-logging.js";
import { collectLogs } from "./fixtures/log-capture.js";

/** A logger nobody reads, for the rows that are not about the operator line. */
const unread: DiagnosticLogger = {};

const recordingFetch = (
  script: { status: number; body: string } | (() => never),
) => {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string | undefined; redirect?: RequestRedirect | undefined }[] = [];
  const fetchImpl: GraphFetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
    if (typeof script === "function") return script();
    return { status: script.status, text: async () => script.body };
  };
  return { fetchImpl, calls };
};

describe("createFetchGraphHttp — bearer GET (AD-4 / FR-002)", () => {
  it("implements the GraphHttp port", () => {
    const { fetchImpl } = recordingFetch({ status: 200, body: "{}" });
    const http: GraphHttp = createFetchGraphHttp(unread, fetchImpl);
    expect(typeof http.request).toBe("function");
  });

  it("presents the bearer and targets the absolute URL on a GET (no body)", async () => {
    const { fetchImpl, calls } = recordingFetch({
      status: 200,
      body: JSON.stringify({ displayName: "Marketing" }),
    });
    const http = createFetchGraphHttp(unread, fetchImpl);

    const res = await http.request({
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/sites/site-1",
      bearer: "app-only-token",
    });

    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/sites/site-1");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers.Authorization).toBe("Bearer app-only-token");
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[0]?.redirect).toBe("error");
    expect(res.status).toBe(200);
    expect(res.json.displayName).toBe("Marketing");
  });
});

describe("createFetchGraphHttp — bearer POST with JSON body", () => {
  it("presents the bearer, JSON-encodes the body, sets the JSON content-type", async () => {
    const { fetchImpl, calls } = recordingFetch({ status: 202, body: "" });
    const http = createFetchGraphHttp(unread, fetchImpl);

    const envelope = { message: { subject: "hi", body: { contentType: "Text", content: "hello" } } };
    const res = await http.request({
      method: "POST",
      url: "https://graph.microsoft.com/v1.0/users/me@x/sendMail",
      bearer: "tok-2",
      body: envelope,
    });

    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/users/me@x/sendMail");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok-2");
    expect(calls[0]?.headers["Content-Type"]).toBe("application/json");
    expect(calls[0]?.body).toBe(JSON.stringify(envelope));
    expect(res.status).toBe(202);
    expect(res.json).toEqual({}); // empty 202 body collapses to {}
  });

  it("a POST without a body sends no body and no JSON content-type", async () => {
    const { fetchImpl, calls } = recordingFetch({ status: 200, body: "{}" });
    const http = createFetchGraphHttp(unread, fetchImpl);
    await http.request({ method: "POST", url: "https://graph.microsoft.com/v1.0/x", bearer: "t" });
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[0]?.headers["Content-Type"]).toBeUndefined();
  });
});

describe("createFetchGraphHttp — response mapping (NFR-020)", () => {
  it("a 4xx Graph error body surfaces as { status, json } (caller maps to downstream-denied)", async () => {
    const { fetchImpl } = recordingFetch({
      status: 403,
      body: JSON.stringify({ error: { code: "Authorization_RequestDenied", message: "Access denied" } }),
    });
    const res = await createFetchGraphHttp(unread, fetchImpl).request({
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/sites/forbidden",
      bearer: "t",
    });
    expect(res.status).toBe(403);
    expect((res.json.error as Record<string, unknown>).message).toBe("Access denied");
  });

  it("a non-JSON body surfaces with json={} so the caller classifies by status", async () => {
    const { fetchImpl } = recordingFetch({ status: 500, body: "Internal Server Error" });
    const res = await createFetchGraphHttp(unread, fetchImpl).request({
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/x",
      bearer: "t",
    });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({});
  });
});

describe("createFetchGraphHttp — request deadline (no unbounded hang, NFR-020)", () => {
  it("passes an AbortSignal deadline on both GET and POST", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const fetchImpl: GraphFetchLike = async (_url, init) => {
      seen.push(init.signal);
      return { status: 200, text: async () => "{}" };
    };
    const http = createFetchGraphHttp(unread, fetchImpl);
    await http.request({ method: "GET", url: "https://graph.microsoft.com/v1.0/x", bearer: "t" });
    await http.request({ method: "POST", url: "https://graph.microsoft.com/v1.0/x", bearer: "t", body: { a: 1 } });
    expect(seen.length).toBe(2);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[1]).toBeInstanceOf(AbortSignal);
  });

  it("a hung Graph endpoint REJECTS once the timeout elapses (caller maps abort → infra-unreachable)", async () => {
    const fetchImpl: GraphFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation timed out.", "TimeoutError")),
        );
      });
    const http = createFetchGraphHttp(unread, fetchImpl, 1);
    await expect(
      http.request({ method: "GET", url: "https://black-hole/v1.0/x", bearer: "t" }),
    ).rejects.toThrow();
  });
});

describe("createFetchGraphHttp — transport-unreachable propagates (NFR-020)", () => {
  it("a transport-level reject PROPAGATES (runGraph maps it to infra-unreachable)", async () => {
    const { fetchImpl } = recordingFetch(() => {
      throw new TypeError("fetch failed");
    });
    const http = createFetchGraphHttp(unread, fetchImpl);
    await expect(
      http.request({ method: "GET", url: "https://graph.microsoft.com/v1.0/x", bearer: "t" }),
    ).rejects.toThrow(/fetch failed/);
  });
});

// ── #59: the upstream's own words go to the operator, never the caller ───────

describe("createFetchGraphHttp — operator line for a non-2xx answer (#59)", () => {
  const MAILBOX_URL = "https://graph.microsoft.com/v1.0/users/leaddesk%40contoso.com/sendMail";
  const DATAVERSE_URL = "https://org.crm4.dynamics.com/api/data/v9.2/accounts?$filter=name%20eq%20'Contoso'";
  const LONG_MESSAGE = `Access to mailbox leaddesk@contoso.com is denied by policy ${"x".repeat(1_000)}`;
  const deniedBody = JSON.stringify({ error: { code: "ErrorAccessDenied", message: LONG_MESSAGE } });
  const sendMail = { method: "POST", url: MAILBOX_URL, bearer: "secret-bearer", body: { message: { subject: "s" } } } as const;

  it("logs the method, path, status and bounded code, never the upstream message or body", async () => {
    const { logger, logs } = collectLogs();
    const { fetchImpl } = recordingFetch({ status: 403, body: deniedBody });
    const res = await createFetchGraphHttp(logger, fetchImpl).request(sendMail);

    expect(res.status).toBe(403);
    expect(logs).toEqual([
      {
        level: "warn",
        msg: "Downstream answered with an error status; the caller reads only the status and a bounded code",
        data: {
          method: "POST",
          path: "/v1.0/users/leaddesk%40contoso.com/sendMail",
          status: 403,
          code: "ErrorAccessDenied",
        },
      },
    ]);
    // Never the bearer, the request body, the upstream message or the response body.
    const line = JSON.stringify(logs);
    expect(line).not.toContain("secret-bearer");
    expect(line).not.toContain("subject");
    expect(line).not.toContain("Access to mailbox");
    expect(line).not.toContain("x".repeat(600));
  });

  it("logs the path without the query string (a Dataverse $filter can carry data)", async () => {
    const { logger, logs } = collectLogs();
    const { fetchImpl } = recordingFetch({ status: 404, body: "{}" });
    await createFetchGraphHttp(logger, fetchImpl).request({ method: "GET", url: DATAVERSE_URL, bearer: "t" });
    expect(logs.map((l) => l.data)).toEqual([{ method: "GET", path: "/api/data/v9.2/accounts", status: 404 }]);
  });

  it("logs nothing for a 2xx answer", async () => {
    const { logger, logs } = collectLogs();
    const { fetchImpl } = recordingFetch({ status: 202, body: "" });
    await createFetchGraphHttp(logger, fetchImpl).request(sendMail);
    expect(logs).toEqual([]);
  });

  it("a logger that throws changes neither the transport's answer nor the caller's refusal", async () => {
    const throwing: DiagnosticLogger = {
      warn: () => {
        throw new Error("log sink down");
      },
    };
    const { fetchImpl } = recordingFetch({ status: 403, body: deniedBody });
    const http = createFetchGraphHttp(throwing, fetchImpl);

    const res = await http.request(sendMail);
    expect(res.status).toBe(403);

    const refused = await buildMailSendHandle("t", http).sendMail({
      from: "leaddesk@contoso.com",
      to: "a@b.c",
      subject: "s",
      body: "b",
    });
    expect(refused).toEqual({
      ok: false,
      error: { kind: "downstream-denied", resource: MAILBOX_URL, reason: "Graph denied (HTTP 403, ErrorAccessDenied)" },
    });
  });
});
