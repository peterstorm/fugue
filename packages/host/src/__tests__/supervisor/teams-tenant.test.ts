/**
 * A message from Teams through the supervisor (ADR-0132): the real token verifier
 * over a signing key of the test's own, a real tenant registry, and a worker that
 * records what reaches it.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { ok } from "@fuguejs/framework";
import { createVerifiedBotOf } from "../../hitl/adapters/bot/verify.js";
import { createSupervisor } from "../../supervisor/supervisor.js";
import type { SupervisorDeps } from "../../supervisor/supervisor.js";
import { createTeamsBotAuthenticator } from "../../supervisor/teams-tenant.js";
import { createRegistryView } from "../../supervisor/registry/registry-view.js";
import { deregister, emptyRegistry, register } from "../../supervisor/registry/tenant-registry.js";
import type { TenantRegistry } from "../../supervisor/registry/tenant-registry.js";
import { parseTenantConfigBody } from "../../supervisor/registry/parse-tenant-config.js";
import { workerSocketPath } from "../../domain/config.js";
import { deriveWorkerHmacKey, TENANT_HEADER_NAME, signTenantHeader } from "../../domain/tenant-header.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { KEY, UDS_DIR, aliveRedis, baseConfig } from "../fixtures/supervisor-world.js";
import { fakeWorkerLifecycle } from "../fixtures/worker-lifecycle-fake.js";
import { validTenantBody } from "../fixtures/tenant-body.js";
import { tid } from "../fixtures/tenant-id.js";

const ALPHA_BOT = "aaaaaaaa-1111-4111-8111-111111111111";
const BETA_BOT = "bbbbbbbb-2222-4222-8222-222222222222";
const ISSUER = "https://api.botframework.com";
const JWKS_URL = "https://keys.example/jwks";

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let microsoft: Keys;
let stranger: Keys;
beforeAll(async () => {
  [microsoft, stranger] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
});

const realFetch = globalThis.fetch;
let keyFault: (() => Response) | undefined;
beforeEach(() => {
  keyFault = undefined;
  const stub = async (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== JWKS_URL) return Response.json({ jwks_uri: JWKS_URL });
    return keyFault !== undefined
      ? keyFault()
      : Response.json({ keys: [{ ...(await exportJWK(microsoft.publicKey)), kid: "k1", alg: "RS256" }] });
  };
  globalThis.fetch = Object.assign(stub, { preconnect: realFetch.preconnect });
});
afterEach(() => { globalThis.fetch = realFetch; });

const token = (aud: string | string[], { keys = microsoft, iss = ISSUER, exp = "5m" } = {}): Promise<string> =>
  new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "k1" }).setAudience(aud).setIssuer(iss).setExpirationTime(exp).sign(keys.privateKey);

const tenants = (...bots: readonly (readonly [string, string | undefined])[]): TenantRegistry =>
  bots.reduce((registry, [id, teamsBotAppId]) => {
    const cfg = parseTenantConfigBody(tid(id), { ...validTenantBody(id), ...(teamsBotAppId === undefined ? {} : { teamsBotAppId }) });
    const next = cfg.ok ? register(registry, cfg.value, 1) : cfg;
    if (!next.ok) throw new Error(JSON.stringify(next.error));
    return next.value;
  }, emptyRegistry());

const build = async (initial: TenantRegistry) => {
  let registry = initial;
  const started: string[] = [];
  const forwarded: { readonly socket: string; readonly request: Request }[] = [];
  const logs: { readonly msg: string; readonly data: unknown }[] = [];
  const log = (msg: string, data?: unknown) => { logs.push({ msg, data }); };
  const logger = { info: () => {}, warn: log, error: log };
  const view = createRegistryView(() => registry);
  const deps: SupervisorDeps = {
    config: baseConfig,
    redis: aliveRedis,
    auth: { adminToken: "admin-token-for-the-test", tokenStore: createInMemoryTokenStore(), logger },
    registryView: view,
    admission: { admit: () => ({ decision: { kind: "admitted" }, release: () => {} }) },
    lifecycle: fakeWorkerLifecycle({
      ensureWorker: async (t) => { started.push(t); return ok({ udsPath: workerSocketPath(UDS_DIR, t) }); },
    }),
    authenticateTeamsBot: createTeamsBotAuthenticator({ verifiedBotOf: createVerifiedBotOf(), tenantForBot: view.tenantForBot, logger }),
    transport: async (socket, request) => { forwarded.push({ socket, request }); return ok(Response.json({ statusCode: 200 })); },
    logger,
  };
  const supervisor = await createSupervisor(deps);
  if (!supervisor.ok) throw new Error("supervisor did not start");
  const click = (authorization: string | undefined, path = "/teams/messages", method = "POST") =>
    supervisor.value.handle(new Request(`http://host${path}`, {
      method,
      headers: { ...(authorization === undefined ? {} : { authorization }), [TENANT_HEADER_NAME]: "beta.forged" },
      ...(method === "POST" ? { body: '{"type":"invoke"}' } : {}),
    }));
  return { click, started, forwarded, logs, replace: (next: TenantRegistry) => { registry = next; }, stop: supervisor.value.shutdown };
};

describe("a message from Teams on a multi-tenant host", () => {
  it("reaches the worker of the tenant whose bot it is for, with its token and body, signed for that tenant", async () => {
    const w = await build(tenants(["alpha", ALPHA_BOT], ["beta", BETA_BOT]));
    for (const [bot, id] of [[ALPHA_BOT, "alpha"], [BETA_BOT, "beta"]] as const) {
      const bearer = `Bearer ${await token(bot)}`;
      const res = await w.click(bearer);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ statusCode: 200 });
      const last = w.forwarded.at(-1);
      expect(last?.socket).toBe(workerSocketPath(UDS_DIR, tid(id)));
      expect(last?.request.headers.get("authorization")).toBe(bearer);
      expect(last?.request.headers.get(TENANT_HEADER_NAME)).toBe(
        signTenantHeader(deriveWorkerHmacKey(KEY, tid(id)), tid(id)),
      );
      expect(new URL(last?.request.url ?? "").pathname).toBe("/teams/messages");
      expect(await last?.request.text()).toBe('{"type":"invoke"}');
    }
    await w.stop();
  });

  it("is refused alike, and starts no worker, when the bot is unknown or the token is not Microsoft's for it", async () => {
    const w = await build(tenants(["alpha", ALPHA_BOT], ["beta", undefined]));
    const refused = [
      undefined,
      "Bearer ",
      "Bearer fug_not-a-jwt",
      "Bearer a.b.c",
      `Basic ${await token(ALPHA_BOT)}`,
      `Bearer ${await token(BETA_BOT)}`,
      `Bearer ${await token("not-a-guid")}`,
      `Bearer ${await token([ALPHA_BOT, BETA_BOT])}`,
      `Bearer ${await token(ALPHA_BOT, { keys: stranger })}`,
      `Bearer ${await token(ALPHA_BOT, { iss: "https://sts.windows.net/x/" })}`,
      `Bearer ${await token(ALPHA_BOT, { exp: "-5m" })}`,
    ];
    const answers = await Promise.all(refused.map(async (header) => {
      const res = await w.click(header);
      return `${res.status} ${await res.text()}`;
    }));
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toStartWith("401 ");
    expect(w.started).toEqual([]);
    expect(w.forwarded).toEqual([]);
    await w.stop();
  });

  it("logs which bot nobody registered, so the missing setting can be found", async () => {
    const w = await build(tenants(["alpha", undefined]));
    await w.click(`Bearer ${await token(ALPHA_BOT)}`);
    expect(w.logs).toContainEqual({ msg: expect.stringContaining("teamsBotAppId"), data: { appId: ALPHA_BOT } });
    await w.stop();
  });

  it.each<[string, () => Response]>([
    ["cannot be reached", () => { throw new TypeError("fetch failed"); }],
    ["are answered with a 500", () => new Response("down", { status: 500 })],
    ["are not JSON", () => new Response("<html>")],
    ["are no key set", () => Response.json({ keys: "none" })],
  ])("is answered 503 while Microsoft's keys %s, whether or not the bot is registered", async (_name, fault) => {
    keyFault = fault;
    const w = await build(tenants(["alpha", ALPHA_BOT]));
    const answers = await Promise.all([ALPHA_BOT, BETA_BOT].map(async (bot) => {
      const res = await w.click(`Bearer ${await token(bot, { keys: stranger })}`);
      return `${res.status} ${await res.text()}`;
    }));
    expect(answers[0]).toStartWith("503 ");
    expect(answers[1]).toBe(answers[0] ?? "");
    expect(w.started).toEqual([]);
    await w.stop();
  });

  it("works again once the keys can be read", async () => {
    keyFault = () => new Response("down", { status: 500 });
    const w = await build(tenants(["alpha", ALPHA_BOT]));
    const bearer = `Bearer ${await token(ALPHA_BOT)}`;
    expect((await w.click(bearer)).status).toBe(503);
    keyFault = undefined;
    expect((await w.click(bearer)).status).toBe(200);
    await w.stop();
  });

  it.each([[undefined, "missing or malformed"], ["Bearer a.b.c", "names no bot"]])("logs why %p was refused, never the token", async (header, reason) => {
    const w = await build(tenants(["alpha", ALPHA_BOT]));
    await w.click(header);
    expect(w.logs).toEqual([{ msg: expect.stringContaining("could not be verified"), data: { kind: "invalid", reason: expect.stringContaining(reason) } }]);
    await w.stop();
  });

  it("follows the registry: a bot registered later works, and one of a deregistered tenant stops", async () => {
    const w = await build(tenants(["alpha", undefined]));
    const bearer = `Bearer ${await token(ALPHA_BOT)}`;
    expect((await w.click(bearer)).status).toBe(401);
    const withBot = tenants(["alpha", ALPHA_BOT]);
    w.replace(withBot);
    expect((await w.click(bearer)).status).toBe(200);
    const gone = deregister(withBot, tid("alpha"), 2);
    if (!gone.ok) throw new Error("deregister");
    w.replace(gone.value);
    expect((await w.click(bearer)).status).toBe(401);
    await w.stop();
  });

  it("opens no other route: the same token is refused on every other path and method", async () => {
    const w = await build(tenants(["alpha", ALPHA_BOT]));
    const bearer = `Bearer ${await token(ALPHA_BOT)}`;
    const others = [["/runs/r1/approve", "POST"], ["/dags", "GET"], ["/teams/messages", "GET"], ["/teams/messages/", "POST"], ["/admin/tenants/x", "DELETE"]] as const;
    for (const [path, method] of others) expect((await w.click(bearer, path, method)).status).toBe(401);
    expect(w.started).toEqual([]);
    await w.stop();
  });
});
