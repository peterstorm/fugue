/**
 * A token store that throws, on either team-token path (the host's auth
 * middleware and the supervisor's `authenticateIdentity`), answers as the
 * store being unavailable whatever was thrown and whatever the logger does:
 * a thrown value with no printable form, or a logger that throws, never turns
 * that answer into an escaped exception. The diagnostic still reaches the
 * logger (or stderr, when the logger throws).
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { err } from "@fuguejs/framework";
import { authenticateIdentity } from "../../http/authenticate-identity.js";
import { createAuthMiddleware, type AuthEnv } from "../../http/middleware/auth.js";
import type { LogPort, TokenStorePort } from "../../ports.js";
import { throwingLogger, withStderrCaptured } from "../fixtures/stderr-capture.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const TEAM_TOKEN = "fug_well-formed-team-token-not-the-admin-secret";

/** Values a store could throw that `String(value)` cannot print: each throws when coerced. */
const UNPRINTABLE_THROWS: readonly (readonly [string, () => unknown])[] = [
  ["a symbol", () => Symbol("boom")],
  ["an object whose toString throws", () => ({ toString: () => { throw new Error("toString exploded"); } })],
  [
    "a revoked proxy",
    () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    },
  ],
];

const storeThrowing = (thrown: unknown): TokenStorePort => ({
  resolve: async () => { throw thrown; },
  store: async () => err({ kind: "redis-unavailable", operation: "store" }),
  listTeams: async () => err({ kind: "redis-unavailable", operation: "listTeams" }),
  revoke: async () => err({ kind: "redis-unavailable", operation: "revoke" }),
});

const recordingLogger = () => {
  const errors: { readonly msg: string; readonly data: Record<string, unknown> | undefined }[] = [];
  const logger: LogPort = { info: () => {}, warn: () => {}, error: (msg, data) => { errors.push({ msg, data }); } };
  return { logger, errors };
};

const middlewareStatus = async (tokenStore: TokenStorePort, logger: LogPort): Promise<number> => {
  const app = new Hono<AuthEnv>();
  app.use("*", createAuthMiddleware({ adminToken: ADMIN_TOKEN, tokenStore, logger }));
  app.get("/protected", (c) => c.json({ reached: true }));
  const res = await app.request("/protected", { headers: { Authorization: `Bearer ${TEAM_TOKEN}` } });
  return res.status;
};

describe("a token store that throws something unprintable", () => {
  it.each(UNPRINTABLE_THROWS)("auth middleware: %s → 503, logged with a printable message", async (_label, thrown) => {
    const { logger, errors } = recordingLogger();

    expect(await middlewareStatus(storeThrowing(thrown()), logger)).toBe(503);

    const [logged] = errors;
    expect(logged?.msg).toBe("[auth-middleware] Token resolution failed unexpectedly");
    expect(typeof logged?.data?.error).toBe("string");
    expect(Object.keys(logged?.data ?? {}).sort()).toEqual(["error", "stack"]);
  });

  it.each(UNPRINTABLE_THROWS)("authenticateIdentity: %s → redis-unavailable, logged with a printable message", async (_label, thrown) => {
    const { logger, errors } = recordingLogger();

    const result = await authenticateIdentity({ adminToken: ADMIN_TOKEN, tokenStore: storeThrowing(thrown()), logger }, `Bearer ${TEAM_TOKEN}`);

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "token-resolve" } });
    const [logged] = errors;
    expect(logged?.msg).toBe("[supervisor] Token resolution failed unexpectedly");
    expect(typeof logged?.data?.error).toBe("string");
    expect(Object.keys(logged?.data ?? {}).sort()).toEqual(["error", "stack"]);
  });
});

describe("a token store that throws, with a logger that throws too", () => {
  it("auth middleware still answers 503, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      middlewareStatus(storeThrowing(new Error("redis socket exploded")), throwingLogger));

    expect(result).toBe(503);
    expect(writes).toEqual([
      expect.stringContaining("error [auth-middleware] Token resolution failed unexpectedly; error=redis socket exploded stack=Error: redis socket exploded"),
    ]);
  });

  it("authenticateIdentity still answers redis-unavailable, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      authenticateIdentity(
        { adminToken: ADMIN_TOKEN, tokenStore: storeThrowing(new Error("redis socket exploded")), logger: throwingLogger },
        `Bearer ${TEAM_TOKEN}`,
      ));

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "token-resolve" } });
    expect(writes).toEqual([
      expect.stringContaining("error [supervisor] Token resolution failed unexpectedly; error=redis socket exploded stack=Error: redis socket exploded"),
    ]);
  });
});
