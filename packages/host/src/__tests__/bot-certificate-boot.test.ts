/**
 * The bot's certificate at boot and at its first card (ADR-0127): `createHost`
 * refuses a bot that could not sign in before it asks Redis or git anything, and
 * a usable certificate reaches the token endpoint in place of the password.
 */

import { afterEach, expect, it } from "bun:test";
import { err, ok } from "@fuguejs/framework";
import { createMemoryRedis } from "../adapters/__tests__/fixtures/memory-redis.js";
import { reviewNotificationOf } from "../hitl/adapters/__tests__/fixtures/run-notifications.js";
import { certificateFile, certificatePemOf, keyPemOf, rsaKeyPair } from "../hitl/adapters/bot/__tests__/fixtures/certificates.js";
import { buildHitlNotifier, checkBotCertificate, createHost } from "../host.js";
import { selectHitlNotifierTransport } from "../hitl/notifier-transport.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";
import { A_BOT } from "../domain/__tests__/fixtures/bot-app-id.js";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const TOKEN_URL = "https://login.example/token";
const PAIR = rsaKeyPair();
const USABLE = keyPemOf(PAIR) + certificatePemOf(PAIR, Date.now() + YEAR_MS);
const EXPIRED = keyPemOf(PAIR) + certificatePemOf(PAIR, Date.UTC(2021, 0, 1));

const realFetch = globalThis.fetch;
const cleanups: (() => void)[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const botWith = (pem: string) => {
  const file = certificateFile(pem);
  cleanups.push(file.remove);
  return { file, config: makeConfig({ BOT_APP_ID: A_BOT, BOT_APP_CERTIFICATE_PATH: file.path, BOT_TOKEN_URL: TOKEN_URL }) };
};

it("createHost refuses an expired certificate before it reads Redis or the DAGs", async () => {
  const { file, config } = botWith(EXPIRED);
  const touched: string[] = [];
  const { redis } = fakeRedis();
  const refused = await createHost({
    config,
    git: { ...fakeGit(), currentSha: async () => { touched.push("git"); return fakeGit().currentSha("/"); } },
    loader: fakeLoader(),
    redis: { ping: async () => { touched.push("redis"); return ok(undefined); } },
    sharedInfra: fakeInfra(redis),
    logger: testLogger(),
  });
  expect(refused).toEqual(err({
    kind: "config-invalid",
    message: `BOT_APP_CERTIFICATE_PATH: the bot certificate '${file.path}' is unusable: it expired at 2021-01-01T00:00:00.000Z`,
  }));
  expect(touched).toEqual([]);
});

it("a usable certificate, a password and no bot at all pass the boot check", () => {
  const { config } = botWith(USABLE);
  for (const selected of [config, makeConfig({ BOT_APP_ID: A_BOT, BOT_APP_PASSWORD: "pw" }), makeConfig()]) {
    expect(checkBotCertificate(selectHitlNotifierTransport(selected), Date.now(), testLogger())).toEqual(ok(undefined));
  }
});

it("the wired bot signs in with its certificate, and stops at the sign-in once the file is no longer usable", async () => {
  const { config, file } = botWith(USABLE);
  const tokenRequests: URLSearchParams[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== TOKEN_URL) return Response.json({ id: "message-1" });
    tokenRequests.push(new URLSearchParams(String(init?.body)));
    return Response.json({ access_token: "t", expires_in: 3600 });
  }) as typeof fetch;
  const notifyFromNewBot = () => {
    const wired = buildHitlNotifier(selectHitlNotifierTransport(config), {
      config, sharedInfra: fakeInfra(createMemoryRedis({ now: () => 0 }).port), routedTenant: mkTenant("acme"), logger: testLogger(),
    });
    if (wired.kind !== "wired" || wired.inbound.kind !== "bot") throw new Error("the bot is configured");
    return wired.inbound.conversations
      .claimTeamReference("sales", { serviceUrl: "https://smba.trafficmanager.net/emea/", conversationId: "19:sales" })
      .then(() => wired.notifier.notify(reviewNotificationOf()));
  };

  expect(await notifyFromNewBot()).toEqual(ok(undefined));
  expect(tokenRequests.map((fields) => [...fields.keys()])).toEqual([["grant_type", "client_id", "client_assertion_type", "client_assertion", "scope"]]);

  file.replace(EXPIRED);
  expect(await notifyFromNewBot()).toEqual(err({
    kind: "notification-failed",
    operation: `bot token: the bot certificate '${file.path}' is unusable: it expired at 2021-01-01T00:00:00.000Z`,
  }));
  expect(tokenRequests).toHaveLength(1);
});
