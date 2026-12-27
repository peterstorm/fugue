/**
 * Tests for token-endpoint-call.ts: the one signal-bounded, never-rejecting
 * token-endpoint request both identity hops (the realm mint and the Entra
 * token endpoint) make, and its pure transport-failure classification.
 *
 * - unansweredOf: a deadline or abort is `timeout` by its name, a DOMException
 *   or not (a cross-realm or polyfilled AbortError alike); anything else is
 *   `network`, carrying only the thrown value's name (thrownNameOf), never the
 *   value itself; a hostile thrown value never throws
 * - askTokenEndpoint: the answer through the reader; an already-aborted signal
 *   is a timeout with zero egress; an abort in flight settles a timeout; a
 *   synchronous throw, a rejection and a throwing reader all classify alike;
 *   it never rejects and leaves no abort listener behind
 * - the realm and Entra hops classify the same thrown value the same way
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createAgentClientCredentials } from "../agent-client-credentials.js";
import { collectLogs } from "./fixtures/log-capture.js";
import { liveSignal } from "./fixtures/scripted-transport.js";
import { ADMITTED_MAIL_SEND, GRAPH, REALM_ASSERTION } from "./fixtures/token-request.js";
import { requestClientCredentials } from "../entra-token-endpoint.js";
import { createHttpRealmAssertionMint } from "../realm-assertion-mint-http.js";
import { askTokenEndpoint, thrownNameOf, unansweredOf, type TokenEndpointAnswer } from "../token-endpoint-call.js";
import type { AgentClientId } from "../../domain/auth.js";
import type { EntraClientId, EntraTenantId, TokenEndpointTransport } from "../../domain/run-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const URL_ = "https://idp.example/token";
const BODY = "grant_type=client_credentials";
const ANSWER: TokenEndpointAnswer = { status: 200, json: { access_token: "a" } };

/** A transport whose `post` does whatever `answer` does, counting its calls. */
const transport = (answer: () => Promise<TokenEndpointAnswer>) => {
  let calls = 0;
  const http: TokenEndpointTransport = {
    post: () => {
      calls += 1;
      return answer();
    },
  };
  return { http, calls: () => calls };
};

/** A cross-realm or polyfilled abort: named like one, but no DOMException. */
const foreignError = (name: string): Error => Object.assign(new Error("aborted elsewhere"), { name });

const identity = (answer: TokenEndpointAnswer): TokenEndpointAnswer => answer;

// ── unansweredOf: the pure classification ────────────────────────────────────

describe("unansweredOf — a transport failure classified by what was thrown", () => {
  test.each([
    ["a DOMException TimeoutError", new DOMException("timed out", "TimeoutError")],
    ["a DOMException AbortError", new DOMException("aborted", "AbortError")],
    ["a non-DOMException AbortError (cross-realm or polyfilled)", foreignError("AbortError")],
    ["a non-DOMException TimeoutError", foreignError("TimeoutError")],
    ["a plain object named AbortError", { name: "AbortError" }],
  ])("%s is a timeout", (_label, thrown) => {
    expect(unansweredOf(thrown)).toEqual({ kind: "timeout" });
  });

  test.each([
    ["a TypeError", new TypeError("fetch failed"), "TypeError"],
    ["a string", "boom", "string"],
    ["undefined", undefined, "undefined"],
    ["null", null, "null"],
    ["a number", 42, "number"],
    ["an object with no name", { message: "x" }, "object"],
  ])("%s is a network failure carrying only its name", (_label, thrown, cause) => {
    expect(unansweredOf(thrown)).toEqual({ kind: "network", cause });
  });

  test("FR-022: a network failure carries no part of the thrown value but its name", () => {
    const unanswered = unansweredOf(new TypeError("message-sentinel-9f2a"));
    expect(unanswered).toEqual({ kind: "network", cause: "TypeError" });
    expect(JSON.stringify(unanswered)).not.toContain("message-sentinel-9f2a");
  });

  test("a thrown value whose name getter throws is a network failure, never a throw", () => {
    const hostile = Object.defineProperty({}, "name", {
      get: () => {
        throw new Error("hostile getter");
      },
    });
    expect(unansweredOf(hostile)).toEqual({ kind: "network", cause: "object" });
  });

  test("property: only the two deadline names are a timeout; every other name is a network failure", async () => {
    await fc.assert(
      fc.property(fc.string(), (name) => {
        const expected = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
        expect(unansweredOf(foreignError(name)).kind).toBe(expected);
        expect(unansweredOf({ name }).kind).toBe(expected);
      }),
    );
  });
});

describe("thrownNameOf — what a diagnostic may name of a thrown value: its name, never its message", () => {
  test.each([
    [new TypeError("secret-bearing message"), "TypeError"],
    [foreignError("AbortError"), "AbortError"],
    ["a thrown string", "string"],
    [undefined, "undefined"],
    [null, "null"],
    [{ message: "no name" }, "object"],
  ])("%p → %p", (thrown, name) => {
    expect(thrownNameOf(thrown)).toBe(name);
  });

  test("a hostile name getter yields the value's type, never a throw", () => {
    const hostile = Object.defineProperty({}, "name", {
      get: () => {
        throw new Error("hostile getter");
      },
    });
    expect(thrownNameOf(hostile)).toBe("object");
  });
});

// ── askTokenEndpoint: the one bounded call ───────────────────────────────────

describe("askTokenEndpoint — one POST bounded by the caller's signal, never rejecting", () => {
  test("an answer is read by the reader", async () => {
    const { http, calls } = transport(async () => ANSWER);
    expect(await askTokenEndpoint(http, URL_, BODY, liveSignal(), (answer) => answer.status)).toEqual({ ok: true, value: 200 });
    expect(calls()).toBe(1);
  });

  test("the transport is asked once, with the url and body given", async () => {
    const seen: [string, string][] = [];
    const http: TokenEndpointTransport = {
      post: async (url, body) => {
        seen.push([url, body]);
        return ANSWER;
      },
    };
    await askTokenEndpoint(http, URL_, BODY, liveSignal(), identity);
    expect(seen).toEqual([[URL_, BODY]]);
  });

  test("an already-aborted signal is a timeout with zero egress", async () => {
    const { http, calls } = transport(async () => ANSWER);
    const controller = new AbortController();
    controller.abort();
    expect(await askTokenEndpoint(http, URL_, BODY, controller.signal, identity)).toEqual({ ok: false, error: { kind: "timeout" } });
    expect(calls()).toBe(0);
  });

  test("the request leaves synchronously, so no request is sent after an abort has settled the result", () => {
    const { http, calls } = transport(() => new Promise<TokenEndpointAnswer>(() => undefined));
    void askTokenEndpoint(http, URL_, BODY, liveSignal(), identity);
    expect(calls()).toBe(1);
  });

  test("an abort while the request is in flight settles a timeout", async () => {
    const { http } = transport(() => new Promise<TokenEndpointAnswer>(() => undefined));
    const controller = new AbortController();
    const pending = askTokenEndpoint(http, URL_, BODY, controller.signal, identity);
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: { kind: "timeout" } });
  });

  test("an answer that arrives first is kept; a later abort changes nothing", async () => {
    const { http } = transport(async () => ANSWER);
    const controller = new AbortController();
    const result = await askTokenEndpoint(http, URL_, BODY, controller.signal, identity);
    controller.abort();
    expect(result).toEqual({ ok: true, value: ANSWER });
  });

  test("a rejected deadline of any realm is a timeout; any other rejection is a network failure carrying its name", async () => {
    const cause = new TypeError("fetch failed");
    const rejecting = (thrown: unknown) => transport(() => Promise.reject(thrown)).http;
    expect(await askTokenEndpoint(rejecting(foreignError("AbortError")), URL_, BODY, liveSignal(), identity)).toEqual({
      ok: false,
      error: { kind: "timeout" },
    });
    expect(await askTokenEndpoint(rejecting(cause), URL_, BODY, liveSignal(), identity)).toEqual({
      ok: false,
      error: { kind: "network", cause: "TypeError" },
    });
  });

  test("a post that throws synchronously classifies as its rejection would", async () => {
    const cause = new TypeError("invalid url");
    const throwing = (thrown: unknown): TokenEndpointTransport => ({
      post: () => {
        throw thrown;
      },
    });
    expect(await askTokenEndpoint(throwing(cause), URL_, BODY, liveSignal(), identity)).toEqual({
      ok: false,
      error: { kind: "network", cause: "TypeError" },
    });
    expect(await askTokenEndpoint(throwing(new DOMException("t", "TimeoutError")), URL_, BODY, liveSignal(), identity)).toEqual({
      ok: false,
      error: { kind: "timeout" },
    });
  });

  test("a reader that throws is a network failure carrying its throw's name", async () => {
    const { http } = transport(async () => ANSWER);
    const cause = new RangeError("unreadable");
    const result = await askTokenEndpoint(http, URL_, BODY, liveSignal(), () => {
      throw cause;
    });
    expect(result).toEqual({ ok: false, error: { kind: "network", cause: "RangeError" } });
  });

  test("the abort listener is removed once the request settles", async () => {
    const { http } = transport(async () => ANSWER);
    const controller = new AbortController();
    const added: string[] = [];
    const removed: string[] = [];
    const original = { add: controller.signal.addEventListener.bind(controller.signal), remove: controller.signal.removeEventListener.bind(controller.signal) };
    controller.signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
      added.push(type);
      original.add(type, listener, options);
    };
    controller.signal.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
      removed.push(type);
      original.remove(type, listener, options);
    };
    await askTokenEndpoint(http, URL_, BODY, controller.signal, identity);
    await Promise.resolve();
    expect(added).toEqual(["abort"]);
    expect(removed).toEqual(["abort"]);
  });
});

// ── Both hops agree ──────────────────────────────────────────────────────────

const AGENT = "fugue-agent-mail" as AgentClientId;
// The configuration parser that mints these brands is not this module's; the casts stand in for its validated output.
const TENANT = "0f1e2d3c-4b5a-4968-8776-655443322110" as EntraTenantId;
const AGENT_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000002" as EntraClientId;

const realmCauseOf = async (http: TokenEndpointTransport, logger = collectLogs().logger) => {
  const mint = createHttpRealmAssertionMint({
    tokenUrl: URL_,
    credentials: createAgentClientCredentials({ [AGENT]: { clientId: "c", clientSecret: "s" } }),
    http,
    logger,
  });
  const result = await mint.mintFederationAssertion(AGENT, ADMITTED_MAIL_SEND,liveSignal());
  return !result.ok && result.error.kind === "unreachable" ? result.error.cause : undefined;
};

const entraCauseOf = async (http: TokenEndpointTransport, logger = collectLogs().logger) => {
  const result = await requestClientCredentials(
    { http, logger },
    {
      kind: "resource",
      client: { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "realm-assertion", assertion: REALM_ASSERTION } },
      resource: GRAPH,
    },
    liveSignal(),
  );
  return !result.ok && result.error.kind === "unreachable" ? result.error.cause : undefined;
};

describe("the realm and Entra hops classify a transport failure alike", () => {
  test.each<[string, unknown, "timeout" | "network"]>([
    ["a DOMException TimeoutError", new DOMException("t", "TimeoutError"), "timeout"],
    ["a DOMException AbortError", new DOMException("a", "AbortError"), "timeout"],
    ["a non-DOMException AbortError", foreignError("AbortError"), "timeout"],
    ["a non-DOMException TimeoutError", foreignError("TimeoutError"), "timeout"],
    ["a TypeError", new TypeError("fetch failed"), "network"],
  ])("%s → %s on both hops", async (_label, thrown, kind) => {
    const http: TokenEndpointTransport = { post: () => Promise.reject(thrown) };
    expect(await realmCauseOf(http)).toEqual({ kind });
    expect(await entraCauseOf(http)).toEqual({ kind });
  });

  test("both hops log a non-deadline transport failure naming only its cause, and log nothing for a deadline", async () => {
    const realm = collectLogs();
    const entra = collectLogs();
    const failing: TokenEndpointTransport = { post: () => Promise.reject(new TypeError("message-sentinel-31b7")) };
    await realmCauseOf(failing, realm.logger);
    await entraCauseOf(failing, entra.logger);
    expect(realm.logs).toEqual([{ level: "warn", msg: "realm-token-transport-failed", data: { grant: "client_credentials", cause: "TypeError" } }]);
    expect(entra.logs).toEqual([{ level: "warn", msg: "entra-token-transport-failed", data: { grant: "client_credentials", cause: "TypeError" } }]);
    expect(JSON.stringify([realm.logs, entra.logs])).not.toContain("message-sentinel-31b7");

    const quiet = collectLogs();
    const deadline: TokenEndpointTransport = { post: () => Promise.reject(new DOMException("t", "TimeoutError")) };
    await realmCauseOf(deadline, quiet.logger);
    await entraCauseOf(deadline, quiet.logger);
    expect(quiet.logs).toEqual([]);
  });
});
