// connector.test.ts — production BotConnector (ADR-0060): app-only token
// acquisition + caching, proactive-send HTTP mapping, and the trusted-serviceUrl
// guard. Drives the real connector over a fake `fetch` + injected clock.

import { describe, it, expect, afterEach } from "bun:test";
import { decodeProtectedHeader } from "jose";
import type { BotCredential } from "../../../../domain/bot-credential.js";
import { createBotConnector } from "../connector.js";
import { parseTeamsMessageId } from "../ports.js";
import type { ConversationReference, TeamsMessageId } from "../ports.js";
import { certificateFile, certificatePemOf, keyPemOf, rsaKeyPair } from "./fixtures/certificates.js";
import { warningLogger } from "./fixtures/review-cards.js";

const TOKEN_URL = "https://login.example/token";
const SECRET: BotCredential = { kind: "secret", secret: "p" };
const ref: ConversationReference = { serviceUrl: "https://smba.trafficmanager.net/amer/", conversationId: "19:abc" };

const messageId = (raw: string): TeamsMessageId => {
  const parsed = parseTeamsMessageId(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

type Resp = { ok: boolean; status: number; json: () => Promise<unknown> };
const resp = (status: number, body: unknown): Resp => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** Install a fake global fetch that routes by URL; returns the recorded calls. */
const installFetch = (handler: (url: string, init?: RequestInit) => Resp) => {
  const calls: { url: string; init?: RequestInit | undefined }[] = [];
  // @ts-expect-error — override global fetch for the test
  globalThis.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init) as unknown as Response;
  };
  return calls;
};

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const tokenBody = (expiresIn: number) => ({ access_token: "tok-" + expiresIn, expires_in: expiresIn });

describe("createBotConnector", () => {
  it("caches the token across sends and refetches after expiry", async () => {
    let nowMs = 1_000_000;
    let tokenFetches = 0;
    const calls = installFetch((url) => {
      if (url === TOKEN_URL) { tokenFetches++; return resp(200, tokenBody(3600)); }
      return resp(200, {}); // send
    });
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => nowMs });

    expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
    expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
    expect(tokenFetches).toBe(1); // second send reused the cached token

    // Advance past (expires_in - 60s) → the next send refetches.
    nowMs += 3600 * 1000;
    expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
    expect(tokenFetches).toBe(2);
    // Sanity: every send hit the activities endpoint.
    expect(calls.filter((c) => c.url.includes("/v3/conversations/"))).toHaveLength(3);
  });

  it.each([
    ["names the refusal's codes, never its text", async () => ({ error: "invalid_client", error_description: "AADSTS700027: secret-ish text", error_codes: [700027] }), "bot token endpoint HTTP 401 (invalid_client, AADSTS700027)"],
    ["names no code it does not know", async () => ({ error: "<script>", error_codes: ["x"] }), "bot token endpoint HTTP 401"],
    ["is the status alone without a readable answer", async () => { throw new SyntaxError("not JSON"); }, "bot token endpoint HTTP 401"],
  ])("a refused token request %s", async (_label, json, operation) => {
    installFetch((url) => (url === TOKEN_URL ? { ok: false, status: 401, json } : resp(200, {})));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    expect(await connector.sendToConversation(ref, {})).toEqual({ ok: false, error: { kind: "notification-failed", operation } });
  });

  it("a running bot signs its next sign-in with the replaced certificate, and warns at each while it expires soon (ADR-0127)", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    let nowMs = Date.UTC(2026, 11, 26);
    const [before, after] = [rsaKeyPair(), rsaKeyPair()];
    const soon = nowMs + 10 * DAY_MS;
    const file = certificateFile(keyPemOf(before) + certificatePemOf(before, soon));
    const calls = installFetch((url) => resp(200, url === TOKEN_URL ? tokenBody(3600) : {}));
    const { logger, warnings } = warningLogger();
    const connector = createBotConnector({ appId: "a", credential: { kind: "certificate", path: file.path }, tokenUrl: TOKEN_URL, now: () => nowMs }, logger);
    try {
      expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
      file.replace(keyPemOf(after) + certificatePemOf(after, nowMs + 365 * DAY_MS));
      expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
      nowMs += 3600 * 1000;
      expect((await connector.sendToConversation(ref, {})).ok).toBe(true);
    } finally {
      file.remove();
    }
    const thumbprints = calls
      .filter((c) => c.url === TOKEN_URL)
      .map((c) => decodeProtectedHeader(new URLSearchParams(String(c.init?.body)).get("client_assertion") ?? "")["x5t#S256"]);
    expect(thumbprints).toHaveLength(2); // the second send used the token the first one got
    expect(new Set(thumbprints).size).toBe(2);
    expect(warnings.map((w) => w.data)).toEqual([{ path: file.path, expiresAt: new Date(soon).toISOString() }]);
  });

  it("keeps a hostile token-fetch throw inside the notification-failed Result", async () => {
    const hostile = Object.create(null) as unknown;
    installFetch(() => { throw hostile; });
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });

    const res = await connector.sendToConversation(ref, {});

    expect(res.ok).toBe(false);
    if (!res.ok && res.error.kind === "notification-failed") {
      expect(typeof res.error.operation).toBe("string");
    }
  });

  it("maps a malformed token response (missing expires_in) to notification-failed", async () => {
    installFetch((url) => (url === TOKEN_URL ? resp(200, { access_token: "t" }) : resp(200, {})));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    const res = await connector.sendToConversation(ref, {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("notification-failed");
  });

  // A negative/zero expires_in would mint a past-dated (permanently stale)
  // grant; NaN/Infinity a never-expiring one. Both must fail the response
  // schema (NaN fails `.int()`), never reach the grant cache.
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    it(`rejects an out-of-grammar expires_in (${String(bad)}) as notification-failed`, async () => {
      installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(bad)) : resp(200, {})));
      const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
      const res = await connector.sendToConversation(ref, {});
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("notification-failed");
    });
  }

  it("keeps a hostile token JSON rejection inside the notification-failed Result", async () => {
    const hostile = Object.create(null) as unknown;
    installFetch((url) => url === TOKEN_URL
      ? { ok: true, status: 200, json: async () => { throw hostile; } }
      : resp(200, {}));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });

    const res = await connector.sendToConversation(ref, {});

    expect(res.ok).toBe(false);
    if (!res.ok && res.error.kind === "notification-failed") {
      expect(typeof res.error.operation).toBe("string");
    }
  });

  it("maps a send non-2xx to notification-failed", async () => {
    installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(3600)) : resp(502, {})));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    const res = await connector.sendToConversation(ref, {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("notification-failed");
  });

  it("keeps a hostile proactive-send throw inside the notification-failed Result", async () => {
    const hostile = Object.create(null) as unknown;
    installFetch((url) => {
      if (url === TOKEN_URL) return resp(200, tokenBody(3600));
      throw hostile;
    });
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });

    const res = await connector.sendToConversation(ref, {});

    expect(res.ok).toBe(false);
    if (!res.ok && res.error.kind === "notification-failed") {
      expect(typeof res.error.operation).toBe("string");
    }
  });

  it("edits a posted message with a PUT to it, under the same token as a send", async () => {
    const calls = installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(3600)) : resp(200, {})));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    expect(await connector.editMessage({ ...ref, messageId: messageId("17/29") }, { type: "message" })).toEqual({ ok: true, value: undefined });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("https://smba.trafficmanager.net/amer/v3/conversations/19%3Aabc/activities/17%2F29");
    expect(calls[1]?.init).toEqual({
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer tok-3600" },
      body: '{"type":"message"}',
      signal: expect.any(AbortSignal),
      redirect: "error",
    });
  });

  it("a send answers the message it posted, as an edit needs it: without the reference's other fields", async () => {
    installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(3600)) : resp(201, { id: "1759", other: 1 })));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    expect(await connector.sendToConversation({ ...ref, botId: "28:bot" }, {})).toEqual({ ok: true, value: { ...ref, messageId: messageId("1759") } });
  });

  it.each([
    ["names no id", async () => ({}), []],
    ["names an empty id", async () => ({ id: "" }), []],
    ["is not an object", async () => null, []],
    ["is not JSON", async () => { throw new SyntaxError("Unexpected end of JSON input"); }, ["Unexpected end of JSON input"]],
  ])("a send whose answer %s is still sent: the message is in the channel, and an unreadable answer is logged", async (_label, json, causes) => {
    const { logger, warnings } = warningLogger();
    installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(3600)) : { ok: true, status: 201, json }));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 }, logger);
    expect(await connector.sendToConversation(ref, {})).toEqual({ ok: true, value: undefined });
    expect(warnings.map((w) => w.data)).toEqual(causes.map((cause) => ({ conversationId: ref.conversationId, error: expect.stringContaining(cause) })));
  });

  it("maps an edit non-2xx to notification-failed, and never sends its token to an untrusted serviceUrl", async () => {
    const calls = installFetch((url) => (url === TOKEN_URL ? resp(200, tokenBody(3600)) : resp(404, {})));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    const untrusted = await connector.editMessage({ serviceUrl: "https://attacker.example.com/", conversationId: "19:x", messageId: messageId("1") }, {});
    expect(untrusted.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect(await connector.editMessage({ ...ref, messageId: messageId("1") }, {})).toEqual({ ok: false, error: { kind: "notification-failed", operation: "bot edit HTTP 404" } });
  });

  it("an id that no URL can carry is a notification-failed Result, never a throw", async () => {
    const calls = installFetch(() => resp(200, tokenBody(3600)));
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    const results = [
      await connector.editMessage({ ...ref, messageId: messageId("\ud800") }, {}),
      await connector.sendToConversation({ ...ref, conversationId: "\ud800" }, {}),
    ];
    expect(results.map((r) => !r.ok && r.error.kind)).toEqual(["notification-failed", "notification-failed"]);
    expect(calls.map((c) => c.url)).toEqual([TOKEN_URL]);
  });

  it("refuses to send to an untrusted serviceUrl WITHOUT acquiring a token", async () => {
    let tokenFetches = 0;
    installFetch((url) => { if (url === TOKEN_URL) tokenFetches++; return resp(200, tokenBody(3600)); });
    const connector = createBotConnector({ appId: "a", credential: SECRET, tokenUrl: TOKEN_URL, now: () => 1 });
    const res = await connector.sendToConversation({ serviceUrl: "https://attacker.example.com/", conversationId: "19:x" }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("notification-failed");
    expect(tokenFetches).toBe(0); // never minted a token for the attacker host
  });
});
