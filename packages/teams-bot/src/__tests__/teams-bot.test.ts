import { describe, it, expect } from "bun:test";
import {
  botCredentialOf,
  createBotConnector,
  createBotTokenVerifier,
  isTrustedBotServiceUrl,
  parseBotServiceUrlAllowlist,
  parseTeamsMessageId,
} from "../index.js";

const appId = "0b0b0b0b-0000-4000-8000-00000000000b";

describe("@fuguejs/teams-bot token verifier", () => {
  it("refuses a missing bearer header before touching the network", async () => {
    let fetches = 0;
    const verify = createBotTokenVerifier({ appId }, {
      fetch: async () => {
        fetches++;
        return new Response("{}", { status: 200 });
      },
    });
    expect(await verify(undefined)).toEqual({
      ok: false,
      error: { kind: "invalid", reason: "missing or malformed Authorization bearer token" },
    });
    expect(fetches).toBe(0);
  });

  it("reports an unreachable OpenID metadata endpoint as unavailable and names the failed step", async () => {
    const failures: unknown[] = [];
    const verify = createBotTokenVerifier({ appId }, {
      fetch: async () => new Response("down", { status: 503 }),
      onKeysUnavailable: (failure) => { failures.push(failure); },
    });
    const result = await verify("Bearer a.b.c");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("unavailable");
      expect(result.error.reason).toContain("JWKS unavailable");
      expect(result.error.reason).toContain("HTTP 503");
    }
    expect(failures).toEqual([{ step: "metadata", reason: expect.stringContaining("HTTP 503") }]);
  });
});

describe("@fuguejs/teams-bot serviceUrl allowlist", () => {
  it("accepts the built-in Bot Framework hosts over https and refuses look-alikes", () => {
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net/amer/")).toBe(true);
    expect(isTrustedBotServiceUrl("https://api.botframework.com")).toBe(true);
    expect(isTrustedBotServiceUrl("http://smba.trafficmanager.net/amer/")).toBe(false);
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net.evil.com/")).toBe(false);
    expect(isTrustedBotServiceUrl("https://attacker.example/")).toBe(false);
  });

  it("supports a configured exact-host allowlist", () => {
    expect(parseBotServiceUrlAllowlist(["Bot.Example"])).toEqual({ ok: true, value: ["bot.example"] });
    expect(parseBotServiceUrlAllowlist([])).toEqual({ ok: false, error: "empty-allowlist" });
    expect(isTrustedBotServiceUrl("https://bot.example/x", { allowedHosts: ["bot.example"] })).toBe(true);
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net/amer/", { allowedHosts: ["bot.example"] })).toBe(false);
  });
});

describe("@fuguejs/teams-bot connector and credential helpers", () => {
  it("refuses to send to an untrusted serviceUrl before acquiring a token", async () => {
    const connector = createBotConnector({ appId: "a", credential: { kind: "secret", secret: "p" } });
    const sent = await connector.sendToConversation(
      { serviceUrl: "https://attacker.example", conversationId: "19:abc" },
      {},
    );
    expect(sent.ok).toBe(false);
    if (!sent.ok) expect(sent.error).toMatchObject({ kind: "notification-failed" });
  });

  it("selects one credential and parses posted message ids", () => {
    expect(botCredentialOf({ BOT_APP_PASSWORD: "p" })).toEqual({ ok: true, value: { kind: "secret", secret: "p" } });
    expect(botCredentialOf({ BOT_APP_CERTIFICATE_PATH: "/x.pem", BOT_APP_PASSWORD: "p" })).toEqual({ ok: false, error: "ambiguous" });
    const parsed = parseTeamsMessageId("msg-1");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect<string>(parsed.value).toBe("msg-1");
    expect(parseTeamsMessageId("")).toEqual({ ok: false, error: "teams-message-id-invalid" });
  });
});
