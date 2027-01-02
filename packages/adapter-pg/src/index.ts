/**
 * @fuguejs/pg — PostgreSQL capability adapter for Fugue.
 *
 * Nodes declare `requires: ["db"]` and use `ctx.db`. Wraps a `pg` Pool with Zod
 * row validation, Result-based errors and a `SELECT 1` health check.
 *
 * ```ts
 * const pgHandle = createPgAdapter({ connectionString: process.env.DATABASE_URL, poolSize: 10 });
 * const sharedInfra = { ..., capabilities: [pgHandle] };
 *
 * // In a node:
 * fetch: async (input, ctx) =>
 *   ctx.db.query(UserSchema, "SELECT * FROM users WHERE active = $1", [true]),
 * ```
 *
 * @satisfies ADR-0051 — Extensible capability registry
 */

import { createRequire } from "node:module";
import type { z } from "zod";
import type { Result, FrameworkError, CapabilityHandle } from "@fuguejs/framework";
import { ok, err, nodeId, probeErrorCode, safeErrorMessage } from "@fuguejs/framework";
import type { PoolConfig } from "pg";

const PG_NODE_ID = nodeId("pg-capability");

/**
 * The one `node-crash` for this adapter. Every crash it reports (schema
 * mismatch, PG error outside the transient classes) is deterministic, so
 * `retriability` is fixed here: an omission at a call site would fall back to
 * retriable and turn a permanent failure into a retry storm against the database.
 */
const pgCrash = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: PG_NODE_ID,
  message,
  retriability: "non-retriable",
});

/** The statement surface shared by `ctx.db` and a transaction's handle. */
export interface PgTransaction {
  /** All rows, each validated against the schema. */
  query<T>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T[], FrameworkError>>;

  /** The first row validated against the schema, or `null`; additional rows are ignored. */
  queryOne<T>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T | null, FrameworkError>>;

  /** A write statement (INSERT, UPDATE, DELETE); returns the affected row count. */
  execute(sql: string, params?: unknown[]): Promise<Result<{ rowCount: number }, FrameworkError>>;

  /**
   * Escape hatch: raw rows with no schema validation — every row must be
   * narrowed before use. Prefer `query`; use this only for genuinely dynamic
   * schemas (`information_schema` introspection) or pass-through tooling.
   */
  queryRaw(sql: string, params?: unknown[]): Promise<Result<unknown[], FrameworkError>>;
}

/** What nodes see on `ctx.db`. Every method returns `Result`; nothing throws. */
export interface PgCapability extends PgTransaction {
  /**
   * Run `work` in one transaction on a checked-out connection. `COMMIT` when it
   * returns Ok; `ROLLBACK` on Err or a throw. A throw becomes a typed error.
   * The connection is released on every path.
   */
  transaction<T>(work: (tx: PgTransaction) => Promise<Result<T, FrameworkError>>): Promise<Result<T, FrameworkError>>;
}

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    /** PostgreSQL database capability. */
    db: PgCapability;
  }
}

export interface PgAdapterConfig {
  /** e.g. "postgresql://user:pass@host:5432/db" */
  readonly connectionString: string;
  /** Default: 10. */
  readonly poolSize?: number;
  /** Default: 30000. */
  readonly statementTimeoutMs?: number;
  /** Default: 5000. */
  readonly connectionTimeoutMs?: number;
  /** Default: 10000. */
  readonly idleTimeoutMs?: number;
  /**
   * Skip the boot-time `SELECT 1` probe. The pool connects on the first
   * query instead, so an unreachable database does not refuse host boot and
   * unrelated DAGs still run. Default: false.
   */
  readonly lazy?: boolean;
  /** Alias for `lazy`, kept for callers that read it as a boot policy. */
  readonly connectOnBoot?: boolean;
}

/** SQLSTATEs of a server going down or coming up, and the socket's own error codes. */
const CONNECTION_LOST_CODES: ReadonlySet<string> = new Set([
  "57P01", "57P02", "57P03",
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
]);

/** The driver reports these connection failures without a code. */
const CODELESS_CONNECTION_FAILURE = /^(?:Connection terminated|timeout exceeded when trying to connect)/;

const isTransientCode = (code: string): boolean =>
  code.startsWith("08") || code.startsWith("53") || CONNECTION_LOST_CODES.has(code);

/**
 * A lost or refused connection and insufficient resources (53xxx) map to
 * `transient`; everything else is a non-retriable `node-crash`. A lost
 * connection does not say whether the statement ran, so a retried write must be
 * safe to repeat, which its node declares (ADR-0118). Exported for testing —
 * this classification drives retry behavior.
 */
export const mapPgError = (error: unknown, _sql: string): FrameworkError => {
  const message = safeErrorMessage(error);
  // The total probe keeps the Result boundary even for hostile proxies and
  // throwing accessors.
  const code = probeErrorCode(error);
  if (code.kind === "code" && isTransientCode(code.code)) {
    return { kind: "transient", nodeId: PG_NODE_ID, message: `PG transient: ${message} (${code.code})` };
  }
  if (code.kind !== "code" && CODELESS_CONNECTION_FAILURE.test(message)) {
    return { kind: "transient", nodeId: PG_NODE_ID, message: `PG transient: ${message}` };
  }
  // The SQL text may contain literals or credentials; it never enters an error or log line.
  return pgCrash(`PG error: ${message}`);
};

/** The slice of `pg.Pool` the capability client uses. */
export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

/** The slice of a checked-out pg pool client. */
export interface PgConnection extends PgQueryable {
  release(error?: Error | boolean): void;
}

/** The slice of `pg.Pool` a transaction needs. */
export interface PgPool extends PgQueryable {
  connect(): Promise<PgConnection>;
}

/** Validate every row, failing on the first bad one. */
const validateRows = <T,>(
  schema: z.ZodType<T>,
  rows: readonly unknown[],
  label: string,
): Result<T[], FrameworkError> => {
  const validated: T[] = [];
  for (const row of rows) {
    const parsed = schema.safeParse(row);
    if (!parsed.success) return err(pgCrash(label + ": " + parsed.error.message));
    validated.push(parsed.data);
  }
  return ok(validated);
};

const validateFirstRow = <T,>(
  schema: z.ZodType<T>,
  rows: readonly unknown[],
  label: string,
): Result<T | null, FrameworkError> => {
  if (rows.length === 0) return ok(null);
  const parsed = schema.safeParse(rows[0]);
  return parsed.success ? ok(parsed.data) : err(pgCrash(label + ": " + parsed.error.message));
};

const statementsOf = (queryable: PgQueryable): PgTransaction => {
  // Every method goes through this catch: one that skipped it would surface a
  // raw driver exception through a `Result`-typed port.
  const run = async <T,>(
    sql: string,
    params: unknown[] | undefined,
    project: (result: Awaited<ReturnType<PgQueryable["query"]>>) => Result<T, FrameworkError>,
  ): Promise<Result<T, FrameworkError>> => {
    try {
      return project(await queryable.query(sql, params));
    } catch (error) {
      return err(mapPgError(error, sql));
    }
  };

  return {
    query: <T,>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T[], FrameworkError>> =>
      run(sql, params, (result) => validateRows(schema, result.rows, "Row validation failed")),

    queryOne: <T,>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T | null, FrameworkError>> =>
      run(sql, params, (result) => validateFirstRow(schema, result.rows, "Row validation failed")),

    execute: (sql: string, params?: unknown[]): Promise<Result<{ rowCount: number }, FrameworkError>> =>
      run(sql, params, (result) => ok({ rowCount: result.rowCount ?? 0 })),

    queryRaw: (sql: string, params?: unknown[]): Promise<Result<unknown[], FrameworkError>> =>
      run(sql, params, (result) => ok(result.rows)),
  };
};

const rollbackQuietly = async (connection: PgQueryable): Promise<boolean> => {
  try {
    await connection.query("ROLLBACK");
    return true;
  } catch { // unread-failure: the original outcome is the answer; rollback is best effort
    return false;
  }
};

const transactionOf = <T>(
  pool: PgQueryable & Partial<PgPool>,
): ((work: (tx: PgTransaction) => Promise<Result<T, FrameworkError>>) => Promise<Result<T, FrameworkError>>) =>
  async (work) => {
    if (typeof pool.connect !== "function") {
      return err(pgCrash("PG transactions require a pool with connect()"));
    }
    let connection: PgConnection;
    try {
      connection = await pool.connect();
    } catch (error) {
      return err(mapPgError(error, "BEGIN"));
    }
    let broken = false;
    try {
      const began = await statementsOf(connection).queryRaw("BEGIN");
      if (!began.ok) {
        broken = true;
        return err(began.error);
      }
      let outcome: Result<T, FrameworkError>;
      try {
        outcome = await work(statementsOf(connection));
      } catch (caught) {
        if (!(await rollbackQuietly(connection))) broken = true;
        return err(mapPgError(caught, "transaction"));
      }
      if (!outcome.ok) {
        if (!(await rollbackQuietly(connection))) broken = true;
        return outcome;
      }
      const committed = await statementsOf(connection).queryRaw("COMMIT");
      if (!committed.ok) {
        broken = true;
        return err(committed.error);
      }
      return outcome;
    } finally {
      connection.release(broken);
    }
  };

/**
 * Build a `PgCapability` over an injected pool. Exported for testing;
 * `createPgAdapter` is the production entry point.
 */
export const createPgClient = (pool: PgQueryable & Partial<PgPool>): PgCapability => ({
  ...statementsOf(pool),
  transaction: <T>(work: (tx: PgTransaction) => Promise<Result<T, FrameworkError>>) => transactionOf<T>(pool)(work),
});

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/**
 * Create a PostgreSQL capability handle: `connect()` validates with `SELECT 1`,
 * `close()` drains the pool, and `healthCheck()` races `SELECT 1` against a 5s timeout.
 */
export const createPgAdapter = (config: PgAdapterConfig): CapabilityHandle<"db"> => {
  // `createRequire` keeps the lazy CJS load working under Bun and plain Node
  // ESM, where a bare `require` is undefined.
  const requireModule = createRequire(import.meta.url);
  const { Pool } = requireModule("pg") as typeof import("pg");

  const poolConfig: PoolConfig = {
    connectionString: config.connectionString,
    max: config.poolSize ?? 10,
    connectionTimeoutMillis: config.connectionTimeoutMs ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMs ?? 10_000,
    statement_timeout: config.statementTimeoutMs ?? 30_000,
  };

  const pool = new Pool(poolConfig);
  // The pool has already dropped the connection and opens a new one on demand.
  // Without a listener the error is uncaught: it ends the process, and Bun
  // prints the driver's client object, password included.
  pool.on("error", (error) => warnPgWithoutThrowing("idle connection lost", error));

  const handle: CapabilityHandle<"db"> = {
    name: "db",
    client: createPgClient(pool),

    close: async () => {
      await pool.end();
    },

    healthCheck: () => healthCheckWithTimeout(pool, HEALTH_CHECK_TIMEOUT_MS),
  };
  if (config.lazy === true || config.connectOnBoot === false) return handle;
  return {
    ...handle,
    connect: async () => {
      await pool.query("SELECT 1");
    },
  };
};

const warnPgWithoutThrowing = (context: string, error: unknown): void => {
  try {
    console.warn(`[pg] ${context}: ${safeErrorMessage(error)}`);
  } catch { // unread-failure: diagnostics never change the outcome they describe
    // Diagnostics never change the outcome they describe.
  }
};

/**
 * Race `SELECT 1` against a timeout, so a hung pool reports unhealthy instead
 * of stalling the caller. Exported for testing.
 */
export const healthCheckWithTimeout = async (
  pool: PgQueryable,
  timeoutMs: number,
): Promise<Result<void, string>> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const query = pool.query("SELECT 1");
    query.catch((lateError: unknown) => {
      if (timedOut) warnPgWithoutThrowing("health check: late probe failure after timeout", lateError);
    });
    await Promise.race([
      query,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`health check timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    return ok(undefined);
  } catch (e) {
    return err(safeErrorMessage(e));
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

interface FakePgRoute {
  readonly rows?: unknown[];
  readonly rowCount?: number;
  /** Exact positional bindings required by this canned response. */
  readonly params?: readonly unknown[];
}

/**
 * In-memory fake for unit-testing nodes that use `ctx.db`. Routes match exact
 * SQL; a route's `params`, when given, must match too, so the fake cannot
 * accept a query production would bind differently.
 *
 * ```ts
 * createFakePgCapability({
 *   "SELECT * FROM users": [{ id: "1", name: "Alice" }],
 *   "INSERT INTO orders": { rowCount: 1 },
 * });
 * ```
 */
export const createFakePgCapability = (
  routes: Readonly<Record<string, unknown[] | FakePgRoute>>,
): CapabilityHandle<"db"> => {
  const matchRoute = (sql: string, params?: unknown[]): FakePgRoute | null => {
    const direct = routes[sql];
    if (direct === undefined) return null;
    const route = Array.isArray(direct) ? { rows: direct } : direct;
    return route.params === undefined || JSON.stringify(route.params) === JSON.stringify(params ?? [])
      ? route
      : null;
  };

  const client: PgCapability = {
    query: async <T,>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T[], FrameworkError>> =>
      validateRows(schema, matchRoute(sql, params)?.rows ?? [], "Fake row validation"),

    queryOne: async <T,>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<Result<T | null, FrameworkError>> =>
      validateFirstRow(schema, matchRoute(sql, params)?.rows ?? [], "Fake row validation"),

    execute: async (sql: string, params?: unknown[]): Promise<Result<{ rowCount: number }, FrameworkError>> =>
      ok({ rowCount: matchRoute(sql, params)?.rowCount ?? 0 }),

    queryRaw: async (sql: string, params?: unknown[]): Promise<Result<unknown[], FrameworkError>> =>
      ok(matchRoute(sql, params)?.rows ?? []),

    transaction: async (work) => work(client),
  };

  return { name: "db", client };
};
