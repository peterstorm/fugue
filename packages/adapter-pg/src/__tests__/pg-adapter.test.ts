/**
 * Unit tests for @fuguejs/pg adapter.
 *
 * Covers the real client (`createPgClient` over an injected fake pool —
 * error classification, row validation, health-check timeout) and the
 * in-memory fake (`createFakePgCapability`). No real database needed;
 * integration tests with a real Postgres would use Testcontainers.
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { isOk, isErr, ok, nodeId } from "@fuguejs/framework";
import type { FrameworkError } from "@fuguejs/framework";
import {
  createFakePgCapability,
  createPgAdapter,
  createPgClient,
  mapPgError,
  healthCheckWithTimeout,
} from "../index.js";
import type { PgCapability, PgConnection, PgPool, PgQueryable } from "../index.js";
import { startPgWireServer } from "./support/pg-wire-server.js";

const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
});

describe("@fuguejs/pg — createFakePgCapability", () => {
  const fakeHandle = createFakePgCapability({
    "SELECT * FROM users": [
      { id: "1", name: "Alice", email: "alice@example.com" },
      { id: "2", name: "Bob", email: "bob@example.com" },
    ],
    "SELECT * FROM users WHERE id = $1": {
      rows: [{ id: "1", name: "Alice", email: "alice@example.com" }],
      params: ["1"],
    },
    "INSERT INTO orders VALUES ($1)": { rowCount: 1, params: ["data"] },
  });

  const db: PgCapability = fakeHandle.client;

  describe("query", () => {
    it("returns all matching rows validated against schema", async () => {
      const result = await db.query(UserSchema, "SELECT * FROM users");
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value).toHaveLength(2);
        expect(result.value[0]?.name).toBe("Alice");
        expect(result.value[1]?.name).toBe("Bob");
      }
    });

    it("matches exact SQL with its configured params", async () => {
      const result = await db.query(UserSchema, "SELECT * FROM users WHERE id = $1", ["1"]);
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value).toHaveLength(1);
        expect(result.value[0]?.name).toBe("Alice");
      }
    });

    it("unmatched SQL returns empty array", async () => {
      const result = await db.query(UserSchema, "SELECT * FROM unknown_table");
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value).toEqual([]);
      }
    });

    it("schema validation failure returns node-crash error", async () => {
      const StrictSchema = z.object({ id: z.number() }); // id is string in data
      const result = await db.query(StrictSchema, "SELECT * FROM users");
      expect(isErr(result)).toBe(true);
      if (!result.ok) {
        expect(result.error.kind).toBe("node-crash");
      }
    });
  });

  describe("queryOne", () => {
    it("returns first row validated against schema", async () => {
      const result = await db.queryOne(UserSchema, "SELECT * FROM users WHERE id = $1", ["1"]);
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value?.name).toBe("Alice");
      }
    });

    it("returns null for unmatched SQL", async () => {
      const result = await db.queryOne(UserSchema, "SELECT * FROM nonexistent");
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value).toBeNull();
      }
    });
  });

  describe("execute", () => {
    it("returns rowCount for matched route", async () => {
      const result = await db.execute("INSERT INTO orders VALUES ($1)", ["data"]);
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value.rowCount).toBe(1);
      }
    });

    it("returns rowCount 0 for unmatched route", async () => {
      const result = await db.execute("DELETE FROM unknown");
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value.rowCount).toBe(0);
      }
    });
  });

  describe("queryRaw", () => {
    it("returns raw rows without validation", async () => {
      const result = await db.queryRaw("SELECT * FROM users");
      expect(isOk(result)).toBe(true);
      if (result.ok) {
        expect(result.value).toHaveLength(2);
      }
    });
  });

  describe("handle metadata", () => {
    it("has name 'db'", () => {
      expect(fakeHandle.name).toBe("db");
    });

    it("client is accessible", () => {
      expect(fakeHandle.client).toBeDefined();
    });
  });

  describe("exact route matching", () => {
    it("does not let a broad route swallow different SQL or bindings", async () => {
      const handle = createFakePgCapability({
        "SELECT * FROM users WHERE id = $1": {
          rows: [{ id: "narrow", name: "Narrow", email: "n@example.com" }],
          params: ["1"],
        },
      });
      const wrongSql = await handle.client.query(UserSchema, "SELECT * FROM users WHERE id = $1 OR true", ["1"]);
      const wrongParams = await handle.client.query(UserSchema, "SELECT * FROM users WHERE id = $1", ["2"]);
      expect(wrongSql).toEqual({ ok: true, value: [] });
      expect(wrongParams).toEqual({ ok: true, value: [] });
    });
  });
});

// ---------------------------------------------------------------------------
// Real client over an injected fake pool
// ---------------------------------------------------------------------------

/** Error shaped like a pg driver error (SQLSTATE in `code`). */
const pgError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

const poolThatThrows = (error: unknown): PgQueryable => ({
  query: async () => { throw error; },
});

const poolWithRows = (rows: unknown[], rowCount: number | null = rows.length): PgQueryable => ({
  query: async () => ({ rows, rowCount }),
});

const revokedProxy = (): unknown => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  return revoked.proxy;
};

const throwingMessageAccessor = (): unknown => Object.defineProperty({}, "message", {
  get: () => { throw new Error("message accessor failed"); },
});

describe("@fuguejs/pg — mapPgError classification", () => {
  it.each([
    ["08006", "connection failure"],
    ["08001", "unable to connect"],
    ["53300", "too many connections"],
    ["57P01", "admin shutdown"],
    ["57P02", "crash shutdown"],
    ["57P03", "the database system is starting up"],
    ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:5432"],
    ["ECONNRESET", "read ECONNRESET"],
    ["EPIPE", "write EPIPE"],
    ["ETIMEDOUT", "connect ETIMEDOUT 10.0.0.1:5432"],
    ["EAI_AGAIN", "getaddrinfo EAI_AGAIN db"],
    ["ENETUNREACH", "connect ENETUNREACH 10.0.0.1:5432"],
    ["EHOSTUNREACH", "connect EHOSTUNREACH 10.0.0.1:5432"],
  ])("error code %s → transient (retriable)", (code, message) => {
    const mapped = mapPgError(pgError(code, message), "SELECT 1");
    expect(mapped.kind).toBe("transient");
    if (mapped.kind === "transient") {
      expect(mapped.message).toContain(message);
      expect(mapped.message).toContain(code);
    }
  });

  it.each([
    ["42601", "syntax error"],
    ["23505", "unique constraint violation"],
    ["42P01", "relation does not exist"],
    ["57P04", "database dropped"],
    ["ENOTFOUND", "getaddrinfo ENOTFOUND db"],
  ])("error code %s → non-retriable node-crash", (code, message) => {
    const mapped = mapPgError(pgError(code, message), "SELECT * FROM t");
    expect(mapped.kind).toBe("node-crash");
    if (mapped.kind === "node-crash") {
      expect(mapped.retriability).toBe("non-retriable");
      expect(mapped.message).toContain(message);
    }
  });

  it.each([
    "Connection terminated unexpectedly",
    "Connection terminated due to connection timeout",
    "timeout exceeded when trying to connect",
  ])("the driver's codeless connection failure '%s' → transient", (message) => {
    expect(mapPgError(new Error(message), "SELECT 1").kind).toBe("transient");
  });

  it("error without a code → non-retriable node-crash with truncated sql", () => {
    const longSql = `SELECT ${"x".repeat(200)}`;
    const mapped = mapPgError(new Error("plain failure"), longSql);
    expect(mapped.kind).toBe("node-crash");
    if (mapped.kind === "node-crash") {
      expect(mapped.retriability).toBe("non-retriable");
      expect(mapped.message.length).toBeLessThan(longSql.length + 50);
    }
  });

  it("non-Error value → node-crash with stringified message", () => {
    const mapped = mapPgError("weird string failure", "SELECT 1");
    expect(mapped.kind).toBe("node-crash");
    if (mapped.kind === "node-crash") {
      expect(mapped.message).toContain("weird string failure");
    }
  });

  it("revoked proxies and throwing accessors cannot escape the mapper", () => {
    for (const hostile of [revokedProxy(), throwingMessageAccessor()]) {
      const mapped = mapPgError(hostile, "SELECT 1");
      expect(mapped.kind).toBe("node-crash");
      if (mapped.kind === "node-crash") expect(typeof mapped.message).toBe("string");
    }
  });

  it("a non-string `code` does not throw — falls through to non-retriable node-crash", () => {
    // A driver/edge case that sets `code` to a non-string (here: numeric) must
    // not make `pgCode.startsWith(...)` throw out of mapPgError and escape the
    // client's catch as an unclassified rejection.
    const weird = Object.assign(new Error("odd driver error"), { code: 42 });
    const mapped = mapPgError(weird, "SELECT 1");
    expect(mapped.kind).toBe("node-crash");
    if (mapped.kind === "node-crash") {
      expect(mapped.retriability).toBe("non-retriable");
      expect(mapped.message).toContain("odd driver error");
    }
  });
});

describe("@fuguejs/pg — createPgClient (real client, fake pool)", () => {
  it("query validates all rows against the schema", async () => {
    const client = createPgClient(poolWithRows([
      { id: "1", name: "Alice", email: "alice@example.com" },
      { id: "2", name: "Bob", email: "bob@example.com" },
    ]));
    const result = await client.query(UserSchema, "SELECT * FROM users");
    expect(isOk(result)).toBe(true);
    if (result.ok) expect(result.value).toHaveLength(2);
  });

  it("query returns node-crash when any row fails validation", async () => {
    const client = createPgClient(poolWithRows([
      { id: "1", name: "Alice", email: "alice@example.com" },
      { id: "2", name: "Bob", email: "not-an-email" },
    ]));
    const result = await client.query(UserSchema, "SELECT * FROM users");
    expect(isErr(result)).toBe(true);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      expect(result.error.kind === "node-crash" && result.error.retriability).toBe("non-retriable");
    }
  });

  it("query contains a revoked proxy thrown by the pool", async () => {
    const result = await createPgClient(poolThatThrows(revokedProxy())).query(
      UserSchema,
      "SELECT * FROM users",
    );

    expect(isErr(result)).toBe(true);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") expect(typeof result.error.message).toBe("string");
    }
  });

  it("query maps a connection-class throw to transient", async () => {
    const client = createPgClient(poolThatThrows(pgError("08006", "connection reset")));
    const result = await client.query(UserSchema, "SELECT * FROM users");
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error.kind).toBe("transient");
  });

  it("queryOne returns null on zero rows and the validated row otherwise", async () => {
    const empty = createPgClient(poolWithRows([]));
    const one = createPgClient(poolWithRows([{ id: "1", name: "Alice", email: "alice@example.com" }]));

    const noneResult = await empty.queryOne(UserSchema, "SELECT * FROM users WHERE id = $1", ["x"]);
    expect(isOk(noneResult)).toBe(true);
    if (noneResult.ok) expect(noneResult.value).toBeNull();

    const oneResult = await one.queryOne(UserSchema, "SELECT * FROM users WHERE id = $1", ["1"]);
    expect(isOk(oneResult)).toBe(true);
    if (oneResult.ok) expect(oneResult.value?.name).toBe("Alice");
  });

  it("queryOne returns node-crash on row validation failure", async () => {
    const client = createPgClient(poolWithRows([{ id: 1 }]));
    const result = await client.queryOne(UserSchema, "SELECT * FROM users WHERE id = $1", ["1"]);
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");
  });

  it("execute returns rowCount, defaulting null to 0", async () => {
    const counted = createPgClient(poolWithRows([], 3));
    const uncounted = createPgClient(poolWithRows([], null));

    const countedResult = await counted.execute("UPDATE t SET x = 1");
    expect(isOk(countedResult)).toBe(true);
    if (countedResult.ok) expect(countedResult.value.rowCount).toBe(3);

    const uncountedResult = await uncounted.execute("UPDATE t SET x = 1");
    expect(isOk(uncountedResult)).toBe(true);
    if (uncountedResult.ok) expect(uncountedResult.value.rowCount).toBe(0);
  });

  it("execute maps errors through mapPgError", async () => {
    const client = createPgClient(poolThatThrows(pgError("23505", "duplicate key")));
    const result = await client.execute("INSERT INTO t VALUES (1)");
    expect(isErr(result)).toBe(true);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      expect(result.error.kind === "node-crash" && result.error.retriability).toBe("non-retriable");
    }
  });

  it("queryRaw returns rows unvalidated and maps errors", async () => {
    const client = createPgClient(poolWithRows([{ anything: true }]));
    const result = await client.queryRaw("SELECT * FROM t");
    expect(isOk(result)).toBe(true);
    if (result.ok) expect(result.value).toEqual([{ anything: true }]);

    const failing = createPgClient(poolThatThrows(pgError("53300", "too many connections")));
    const errResult = await failing.queryRaw("SELECT * FROM t");
    expect(isErr(errResult)).toBe(true);
    if (!errResult.ok) expect(errResult.error.kind).toBe("transient");
  });
});

describe("@fuguejs/pg — transactions", () => {
  const recordingPool = (opts: { failOn?: string } = {}) => {
    const seen: string[] = [];
    let releases = 0;
    let releaseError: Error | boolean | undefined;
    const conn: PgConnection = {
      query: async (sql: string) => {
        seen.push(sql);
        if (opts.failOn !== undefined && sql === opts.failOn) throw pgError("08006", `failed ${sql}`);
        return { rows: sql === "SELECT * FROM users" ? [{ id: "1", name: "Alice", email: "alice@example.com" }] : [], rowCount: 0 };
      },
      release: (error?: Error | boolean) => { releases += 1; releaseError = error; },
    };
    const pool: PgPool = {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => conn,
    };
    return { pool, seen, releases: () => releases, releaseError: () => releaseError };
  };

  it("commits when the work returns Ok and releases the connection", async () => {
    const p = recordingPool();
    const client = createPgClient(p.pool);
    const result = await client.transaction(async (tx) => tx.query(UserSchema, "SELECT * FROM users"));
    expect(isOk(result)).toBe(true);
    if (result.ok) expect(result.value).toHaveLength(1);
    expect(p.seen).toEqual(["BEGIN", "SELECT * FROM users", "COMMIT"]);
    expect(p.releases()).toBe(1);
  });

  it("rolls back when the work returns Err and preserves that error", async () => {
    const p = recordingPool();
    const client = createPgClient(p.pool);
    const failure = pgCrashTestError();
    const result = await client.transaction(async () => ({ ok: false as const, error: failure }));
    expect(result).toEqual({ ok: false, error: failure });
    expect(p.seen).toEqual(["BEGIN", "ROLLBACK"]);
    expect(p.releases()).toBe(1);
  });

  it("rolls back and maps a thrown callback failure", async () => {
    const p = recordingPool();
    const client = createPgClient(p.pool);
    const result = await client.transaction(async () => { throw pgError("23505", "duplicate key"); });
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");
    expect(p.seen).toEqual(["BEGIN", "ROLLBACK"]);
    expect(p.releases()).toBe(1);
  });

  it("maps a failure to begin or commit and releases the connection", async () => {
    const begin = recordingPool({ failOn: "BEGIN" });
    const begun = await createPgClient(begin.pool).transaction(async (tx) => tx.queryRaw("SELECT 1"));
    expect(isErr(begun)).toBe(true);
    if (!begun.ok) expect(begun.error.kind).toBe("transient");
    expect(begin.releases()).toBe(1);

    const commit = recordingPool({ failOn: "COMMIT" });
    const committed = await createPgClient(commit.pool).transaction(async (tx) => tx.queryRaw("SELECT 1"));
    expect(isErr(committed)).toBe(true);
    if (!committed.ok) expect(committed.error.kind).toBe("transient");
    expect(commit.releases()).toBe(1);
    expect(commit.releaseError()).toBe(true);
  });

  it("fails closed when the pool cannot check out a connection", async () => {
    const result = await createPgClient(poolWithRows([])).transaction(async () => ok(1));
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");
  });
});

const pgCrashTestError = (): FrameworkError => ({
  kind: "node-crash",
  nodeId: nodeId("pg-test"),
  message: "work refused",
  retriability: "non-retriable",
});

describe("@fuguejs/pg — healthCheckWithTimeout", () => {
  it("healthy pool → Ok", async () => {
    const result = await healthCheckWithTimeout(poolWithRows([{ "?column?": 1 }]), 1_000);
    expect(isOk(result)).toBe(true);
  });

  it("throwing pool → Err with reason", async () => {
    const result = await healthCheckWithTimeout(poolThatThrows(pgError("08006", "down")), 1_000);
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error).toContain("down");
  });

  it("a throwing message accessor returns Err instead of escaping", async () => {
    const result = await healthCheckWithTimeout(poolThatThrows(throwingMessageAccessor()), 1_000);

    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(typeof result.error).toBe("string");
  });

  it("hung pool → Err after the timeout", async () => {
    const hung: PgQueryable = { query: () => new Promise(() => {}) };
    const result = await healthCheckWithTimeout(hung, 20);
    expect(isErr(result)).toBe(true);
    if (!result.ok) expect(result.error).toContain("timed out after 20ms");
  });

  it("logs a late probe rejection after the timeout without changing the verdict", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown): void => { warnings.push(String(message)); };
    try {
      const lateRejector: PgQueryable = {
        query: () => new Promise((_, reject) => {
          setTimeout(() => reject(pgError("08006", "connection reset late")), 30);
        }),
      };

      const result = await healthCheckWithTimeout(lateRejector, 5);
      expect(isErr(result)).toBe(true);
      if (!result.ok) expect(result.error).toContain("timed out after 5ms");
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(warnings.some((warning) => warning.includes("late probe failure after timeout"))).toBe(true);
      expect(warnings.some((warning) => warning.includes("connection reset late"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe("@fuguejs/pg — createPgAdapter (real driver)", () => {
  it("logs a lost idle connection without credentials, and the process lives on", () => {
    // In a child process: an unhandled pool error ends the process it happens in.
    const child = Bun.spawnSync([process.execPath, `${import.meta.dir}/support/lose-idle-connection.ts`]);
    const output = `${child.stdout}${child.stderr}`;
    expect(output).toContain("queried again: true");
    expect(output).toContain("[pg] idle connection lost: terminating connection");
    expect(output).not.toContain("zqpwdzq");
    expect(child.exitCode).toBe(0);
  });

  it("lazy adapter has no boot probe and tolerates an unreachable server", async () => {
    const server = await startPgWireServer("answer");
    const port = server.port;
    await server.stop();
    const handle = createPgAdapter({ connectionString: `postgres://u:p@127.0.0.1:${port}/d`, lazy: true, connectionTimeoutMs: 200 });
    expect(handle.connect).toBeUndefined();
    const healthy = await handle.healthCheck?.();
    expect(healthy?.ok).toBe(false);
    await handle.close?.();
  });

  it("connect rejects when the server shuts down during the probe", async () => {
    const server = await startPgWireServer("shut-down");
    const handle = createPgAdapter({ connectionString: `postgres://u:p@127.0.0.1:${server.port}/d` });
    await expect(handle.connect?.()).rejects.toThrow("terminating connection");
    await handle.close?.();
    await server.stop();
  });

  // The driver gives these two no code, only a message, so they hold the message it really uses.
  it.each([
    ["hang-up", "Connection terminated"],
    ["silent", "timeout"],
  ] as const)("a %s server is transient", async (behaviour, message) => {
    const server = await startPgWireServer(behaviour);
    const handle = createPgAdapter({ connectionString: `postgres://u:p@127.0.0.1:${server.port}/d`, connectionTimeoutMs: 200 });
    const result = await handle.client.execute("SELECT 1");
    if (result.ok) throw new Error("the query was answered");
    expect(result.error).toMatchObject({ kind: "transient", message: expect.stringContaining(message) });
    await handle.close?.();
    await server.stop();
  });

  it("a query to a stopped server is transient", async () => {
    const server = await startPgWireServer("answer");
    await server.stop();
    const handle = createPgAdapter({ connectionString: `postgres://u:p@127.0.0.1:${server.port}/d` });
    const result = await handle.client.execute("SELECT 1");
    expect(result.ok ? "ok" : result.error.kind).toBe("transient");
    await handle.close?.();
  });
});
