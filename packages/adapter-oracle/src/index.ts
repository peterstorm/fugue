/**
 * @fuguejs/oracle — Oracle capability adapter for Fugue.
 *
 * Nodes declare `requires: ["oracle"]` and use `ctx.oracle`. Wraps an `oracledb`
 * thin-mode pool (pure JS, no Instant Client, musl-safe; lazy-loaded via
 * `createRequire` like `@fuguejs/pg` loads `pg`) with Zod row validation,
 * Result-based errors and a `SELECT 1 FROM DUAL` health check.
 *
 * Read-only: `query`/`queryOne`/`queryRaw` accept only `SELECT`/`WITH` statement
 * shapes (FR-032). Production database grants remain the authoritative defense
 * against side effects hidden in stored functions.
 *
 * ```ts
 * const oracleHandle = createOracleAdapter({
 *   connectString: process.env.ORACLE_CONNECT_STRING!, // HOST:PORT/SERVICE
 *   user: process.env.ORACLE_USER!,
 *   password: process.env.ORACLE_PASSWORD!,
 *   poolMax: 8,
 * });
 * const sharedInfra = { ..., capabilities: [oracleHandle] };
 *
 * // In a node (named binds — :name):
 * fetch: async (input, ctx) =>
 *   ctx.oracle.queryOne(PackageInfoRowSchema,
 *     "SELECT * FROM TABLE(GET_PACKAGE_INFO(:subId)) pkg", { subId: input.subId }),
 * ```
 *
 * The capability key is `"oracle"`, not `"db"`: `@fuguejs/pg` already claims
 * `"db"`, and two adapters cannot augment the same registry key.
 *
 * @satisfies ADR-0051 — Extensible capability registry
 */

import { createRequire } from "node:module";
import type { z } from "zod";
import type { Result, FrameworkError, CapabilityHandle, NodeId } from "@fuguejs/framework";

const ORACLE_NODE_ID = "oracle-capability" as NodeId;

// The adapter ships without the framework at runtime (ADR-0023): the tiny
// Result helpers and diagnostics it needs live here, and only the types above
// are imported (erased at build time).
const ok = <T,>(value: T): Result<T, never> => ({ ok: true, value });
const err = <E,>(error: E): Result<never, E> => ({ ok: false, error });
const safeErrorMessage = (error: unknown): string => {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "unknown error (message unreadable)";
  }
};

declare const __oracleReadSqlBrand: unique symbol;
export type OracleReadSql = string & { readonly [__oracleReadSqlBrand]: void };

const firstOracleStatementToken = (sql: string): string | undefined => {
  let cursor = 0;
  while (cursor < sql.length) {
    const rest = sql.slice(cursor);
    const whitespace = /^\s+/.exec(rest);
    if (whitespace !== null) {
      cursor += whitespace[0].length;
      continue;
    }
    if (rest.startsWith("--")) {
      const newline = rest.indexOf("\n");
      if (newline === -1) return undefined;
      cursor += newline + 1;
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end === -1) return undefined;
      cursor += end + 2;
      continue;
    }
    return /^[A-Za-z]+/.exec(rest)?.[0].toUpperCase();
  }
  return undefined;
};

/**
 * The one `node-crash` for this adapter. Every crash it reports (malformed
 * statement, schema mismatch, non-transient ORA error) is deterministic, so
 * `retriability` is fixed here: an omission at a call site would fall back to
 * retriable and turn a permanent failure into a retry storm against the database.
 */
const oracleCrash = (message: string): FrameworkError => ({
  kind: "node-crash",
  nodeId: ORACLE_NODE_ID,
  message,
  retriability: "non-retriable",
});

/** Parse caller SQL into the adapter's read-only statement domain. */
export const parseOracleReadSql = (sql: string): Result<OracleReadSql, FrameworkError> => {
  if (typeof sql !== "string") {
    return err(oracleCrash("Oracle capability accepts only string SELECT/WITH read statements"));
  }
  const token = firstOracleStatementToken(sql);
  if (token === "SELECT" || token === "WITH") return ok(sql as OracleReadSql);
  return err(
    oracleCrash(
      `Oracle capability accepts only SELECT/WITH read statements; received ${token ?? "no complete statement token"}`,
    ),
  );
};

/** Per-query options a caller can pass beside its binds. */
export interface OracleQueryOptions {
  /** Run within `SET TRANSACTION READ ONLY` (default: adapter config, default true). */
  readonly readOnlyTransaction?: boolean;
  /** Session audit metadata (DBMS_SESSION client identifier) for this call. */
  readonly clientIdentifier?: string;
  /** Session audit metadata (Oracle session module) for this call. */
  readonly module?: string;
  /** Session audit metadata (Oracle session action) for this call. */
  readonly action?: string;
  /** Maximum rows returned; the adapter default applies when omitted. */
  readonly maxRows?: number;
  /** Per-statement timeout advertised to the queryable, in milliseconds. */
  readonly timeoutMs?: number;
}

/**
 * What nodes see on `ctx.oracle`. Every method returns `Result`; nothing throws.
 * Binds are named (`:name`) as a `Record` — the one API divergence from
 * `@fuguejs/pg`'s positional `$1` / `unknown[]`.
 */
export interface OracleCapability {
  /** All rows, each validated against the schema. */
  query<T>(schema: z.ZodType<T>, sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<T[], FrameworkError>>;

  /** The first row validated against the schema, or `null`; additional rows are ignored. */
  queryOne<T>(schema: z.ZodType<T>, sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<T | null, FrameworkError>>;

  /**
   * Escape hatch: raw rows with no schema validation — every row must be
   * narrowed before use. Prefer `query`; use this only for genuinely dynamic
   * schemas or pass-through tooling.
   */
  queryRaw(sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<unknown[], FrameworkError>>;
}

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    /** Oracle database capability (SELECT/WITH statements only). */
    oracle: OracleCapability;
  }
}

/** Credentials come from env config only — never hardcoded (FR-040) and never logged (FR-041). */
export interface OracleAdapterConfig {
  /** Easy-connect string: `HOST:PORT/SERVICE`. */
  readonly connectString: string;
  readonly user: string;
  /** Never logged nor included in any error message. */
  readonly password: string;
  /** Default: 0. */
  readonly poolMin?: number;
  /** Default: 4. */
  readonly poolMax?: number;
  /** Per-call timeout in milliseconds; default 30000. */
  readonly callTimeout?: number;
  /** Default: true — each query runs in `SET TRANSACTION READ ONLY`. */
  readonly readOnlyTransaction?: boolean;
  /** Default: 1000 rows per query; 0 removes the cap. */
  readonly maxRows?: number;
  /** Default session module recorded in Oracle's audit trail. */
  readonly module?: string;
  /** Default session action recorded in Oracle's audit trail. */
  readonly action?: string;
  /** Default session client identifier recorded in Oracle's audit trail. */
  readonly clientIdentifier?: string;
}

/**
 * Connection-class ORA codes treated as transient (retriable): end-of-file on
 * channel, not connected, no listener, connect timeout, unknown service.
 */
const TRANSIENT_ORA_CODES: ReadonlySet<string> = new Set([
  "ORA-03113",
  "ORA-03114",
  "ORA-12541",
  "ORA-12170",
  "ORA-12514",
]);

const ORA_CODE_GLOBAL = /ORA-\d{5}/g;

/** Render the driver's structured numeric `errorNum` (e.g. `12541`) as `ORA-NNNNN`. */
const oraCodeFromErrorNum = (error: unknown): string | undefined => {
  if (error == null || typeof error !== "object") return undefined;
  try {
    const errorNum = (error as { readonly errorNum?: unknown }).errorNum;
    if (typeof errorNum !== "number" || !Number.isInteger(errorNum) || errorNum < 0) {
      return undefined;
    }
    return `ORA-${String(errorNum).padStart(5, "0")}`;
  } catch { // unread-failure: an unreadable errorNum is not a structured ORA code
    return undefined;
  }
};

/**
 * Strip anything that could be a credential from a string before it is surfaced
 * or logged (FR-041, NFR-020, SC-008):
 *
 *  1. easy-connect / DSN user/password@host → `***@host`. The password may
 *     itself contain `@`, so the match is greedy to the last `@` of the token;
 *     a non-greedy match would leak the rest of the password. Over-redacting
 *     toward the host is the safe direction.
 *  2. `password=` / `pwd=` / `user=` / `uid=` pairs (TNS/JDBC descriptors) →
 *     `key=***`, case-insensitive, bounded by `;`, `,`, whitespace or `)`.
 *
 * Idempotent. Exported so the host's `connectStringHost` delegates to this
 * stripper rather than re-implementing a weaker one.
 */
export const stripCredentials = (message: string): string =>
  message
    .replace(/\b[\w.$-]+\/[^\s]*@/g, "***@")
    // Bare `user@host:port/svc`: the lookahead requires `:` or `/` after the
    // host so ordinary prose is untouched; `***@` stays stable (`*` ∉ [\w.$-]).
    .replace(/\b[\w.$-]+@(?=[\w.$-]+[:/])/g, "***@")
    .replace(/\b(password|pwd|user|uid)\s*=\s*[^;,\s)]+/gi, "$1=***");

const oracleDiagnostic = (error: unknown): string =>
  stripCredentials(safeErrorMessage(error));

const warnOracleWithoutThrowing = (context: string, error: unknown): void => {
  const diagnostic = oracleDiagnostic(error);
  try {
    console.warn(`[oracle] ${context}: ${diagnostic}`);
  } catch { // unread-failure: diagnostics are secondary to the already-decided query/probe outcome
    // Diagnostics are secondary to the already-decided query/probe outcome.
  }
};

/**
 * Connection-class ORA codes map to `transient`; everything else is a
 * non-retriable `node-crash`. Credentials are stripped from every message.
 * Exported for testing — this classification drives retry behavior.
 */
export const mapOracleError = (error: unknown, _sql: string): FrameworkError => {
  const message = stripCredentials(safeErrorMessage(error));

  // Oracle stacks codes (a generic ORA-06512 wrapping a transient ORA-12541),
  // so classify transient if any code, structured or in the message, is.
  const structuredCode = oraCodeFromErrorNum(error);
  const messageCodes = message.match(ORA_CODE_GLOBAL) ?? [];
  const allCodes = structuredCode != null ? [structuredCode, ...messageCodes] : messageCodes;

  const transientCode = allCodes.find((code) => TRANSIENT_ORA_CODES.has(code));
  if (transientCode != null) {
    return { kind: "transient", nodeId: ORACLE_NODE_ID, message: `Oracle transient: ${message} (${transientCode})` };
  }

  // SQL text may contain credentials or literals; it never enters an error or log line.
  return oracleCrash(`Oracle error: ${message}`);
};

/** Options passed through to a queryable's `execute`. */
export interface OracleExecuteOptions extends OracleQueryOptions {
  readonly outFormat?: unknown;
}

/** The slice of a pooled `oracledb` connection the capability client uses. */
export interface OracleQueryable {
  execute(
    sql: string,
    binds?: Record<string, unknown>,
    opts?: OracleExecuteOptions,
  ): Promise<{ rows?: unknown[] }>;
}

export const ORACLE_DEFAULT_MAX_ROWS = 1000;

const positiveRowCap = (maxRows: number | undefined): number | undefined =>
  maxRows === undefined || maxRows <= 0 ? undefined : Math.floor(maxRows);

const cappedRows = (rows: readonly unknown[], maxRows: number | undefined): readonly unknown[] => {
  const cap = positiveRowCap(maxRows);
  return cap === undefined ? rows : rows.slice(0, cap);
};

const parseRow = <T,>(
  schema: z.ZodType<T>,
  row: unknown,
  label: string,
): Result<T, FrameworkError> => {
  const parsed = schema.safeParse(row);
  return parsed.success
    ? ok(parsed.data)
    : err(oracleCrash(label + ": " + parsed.error.message));
};

/** Validate every row, failing on the first bad one. */
const validateRows = <T,>(
  schema: z.ZodType<T>,
  rows: readonly unknown[],
  label: string,
): Result<T[], FrameworkError> => {
  const validated: T[] = [];
  for (const row of rows) {
    const parsed = parseRow(schema, row, label);
    if (!parsed.ok) return parsed;
    validated.push(parsed.value);
  }
  return ok(validated);
};

const validateFirstRow = <T,>(
  schema: z.ZodType<T>,
  rows: readonly unknown[],
  label: string,
): Result<T | null, FrameworkError> =>
  rows.length === 0 ? ok(null) : parseRow(schema, rows[0], label);

/**
 * Build an `OracleCapability` over an injected queryable. Exported for testing;
 * `createOracleAdapter` is the production entry point.
 */
export const createOracleClient = (
  queryable: OracleQueryable,
  defaults: OracleQueryOptions = {},
): OracleCapability => {
  // Every method goes through the read-only parse: a method that skipped it
  // would let a write statement through a read-only capability.
  const run = async <T,>(
    sql: string,
    binds: Record<string, unknown> | undefined,
    options: OracleQueryOptions | undefined,
    project: (rows: readonly unknown[]) => Result<T, FrameworkError>,
  ): Promise<Result<T, FrameworkError>> => {
    const readSql = parseOracleReadSql(sql);
    if (!readSql.ok) return readSql;
    const merged: OracleQueryOptions = { ...defaults, ...options };
    try {
      const result = await queryable.execute(readSql.value, binds ?? {}, merged);
      return project(cappedRows(result.rows ?? [], merged.maxRows));
    } catch (error) {
      return err(mapOracleError(error, sql));
    }
  };

  return {
    query: <T,>(schema: z.ZodType<T>, sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<T[], FrameworkError>> =>
      run(sql, binds, options, (rows) => validateRows(schema, rows, "Row validation failed")),

    queryOne: <T,>(schema: z.ZodType<T>, sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<T | null, FrameworkError>> =>
      run(sql, binds, options, (rows) => validateFirstRow(schema, rows, "Row validation failed")),

    queryRaw: (sql: string, binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<unknown[], FrameworkError>> =>
      run(sql, binds, options, (rows) => ok([...rows])),
  };
};

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/**
 * Run once per new pooled connection to pin a period decimal separator for
 * NUMBER→string conversion, independent of the database's default locale.
 *
 * The production Oracle database defaults to a Danish locale
 * (`NLS_NUMERIC_CHARACTERS = ',.'`), so price columns (e.g. `GET_PACKAGE_INFO`'s
 * `PACK_FEE_PRICE`) came back as `"74,25"` and a period-decimal parser
 * rejected them. The separator is a locale artifact, so the fix belongs at the
 * adapter seam rather than in one caller's parser. Only the leading (decimal)
 * char matters; implicit conversion emits no group separators.
 */
export const ORACLE_SESSION_NLS_SQL = "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '. '";

/** Structural view of the `oracledb` module, so the vendor types stay out of signatures. */
interface OracleDbModule {
  readonly OUT_FORMAT_OBJECT: number;
  createPool(config: {
    readonly connectString: string;
    readonly user: string;
    readonly password: string;
    readonly poolMin: number;
    readonly poolMax: number;
    readonly callTimeout: number;
    // Must be the node-callback form: the promise form hangs under thin mode
    // (getConnection never resolves).
    readonly sessionCallback?: (
      connection: OracleConnection,
      requestedTag: string,
      callbackFn: (error?: unknown) => void,
    ) => void;
  }): Promise<OraclePool>;
}

interface OracleConnection {
  execute(
    sql: string,
    binds?: Record<string, unknown>,
    opts?: { readonly outFormat?: unknown; readonly maxRows?: number; readonly timeout?: number },
  ): Promise<{ rows?: unknown[] }>;
  close(): Promise<void>;
}

interface OraclePool {
  getConnection(): Promise<OracleConnection>;
  close(drainTimeSeconds: number): Promise<void>;
}

interface OraclePoolLifecycle {
  readonly getPool: () => Promise<OraclePool>;
  readonly closePool: () => Promise<void>;
}

const applySessionNls = (
  connection: OracleConnection,
  _requestedTag: string,
  callbackFn: (error?: unknown) => void,
): void => {
  connection
    .execute(ORACLE_SESSION_NLS_SQL)
    .then(() => callbackFn())
    .catch((e: unknown) => callbackFn(e));
};

/** The pool is created lazily so the handle is synchronous to build. */
export const ORACLE_DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const ORACLE_POOL_CLOSE_DRAIN_SECONDS = 10;

const createPoolLifecycle = (oracledb: OracleDbModule, config: OracleAdapterConfig): OraclePoolLifecycle => {
  const poolMin = config.poolMin ?? 0;
  const poolMax = config.poolMax ?? 4;
  const callTimeout = config.callTimeout ?? ORACLE_DEFAULT_CALL_TIMEOUT_MS;
  let poolPromise: Promise<OraclePool> | undefined;

  const getPool = (): Promise<OraclePool> => {
    if (poolPromise == null) {
      poolPromise = oracledb
        .createPool({
          connectString: config.connectString,
          user: config.user,
          password: config.password,
          poolMin,
          poolMax,
          callTimeout,
          sessionCallback: applySessionNls,
        })
        .catch((e) => {
          // Reset so a transient createPool failure (listener not yet up during a
          // rolling restart) is retried on the next call instead of caching the
          // rejection; also makes `close()` a no-op after a failed open.
          poolPromise = undefined;
          throw e;
        });
    }
    return poolPromise;
  };

  const closePool = async (): Promise<void> => {
    if (poolPromise == null) return;
    const pool = await poolPromise;
    // Graceful drain: in-flight calls finish (bounded by callTimeout) instead
    // of being cut off immediately by a zero-second close.
    await pool.close(ORACLE_POOL_CLOSE_DRAIN_SECONDS);
  };

  return { getPool, closePool };
};

/**
 * Release a pooled connection, warning instead of throwing: a release failure
 * must never mask the outcome the caller returns, but its evidence must survive
 * (a repeated release fault can exhaust the pool).
 */
const releaseQuietly = async (conn: OracleConnection, message: string): Promise<void> => {
  try {
    await conn.close();
  } catch (closeError) {
    warnOracleWithoutThrowing(message, closeError);
  }
};

/** A single-quoted Oracle literal with embedded quotes doubled. */
const oracleLiteral = (value: string): string => `'${value.slice(0, 64).replaceAll("'", "''")}'`;

/** Session audit metadata and the read-only transaction statement for one query. */
const sessionPreludeOf = (options: OracleQueryOptions): readonly string[] => {
  const statements: string[] = [];
  if (options.clientIdentifier !== undefined && options.clientIdentifier !== "") {
    statements.push(`BEGIN DBMS_SESSION.SET_IDENTIFIER(${oracleLiteral(options.clientIdentifier)}); END;`);
  }
  if (options.module !== undefined && options.module !== "") {
    const action = options.action === undefined || options.action === "" ? "" : ` ACTION = ${oracleLiteral(options.action)}`;
    statements.push(`ALTER SESSION SET MODULE = ${oracleLiteral(options.module)}${action}`);
  } else if (options.action !== undefined && options.action !== "") {
    statements.push(`ALTER SESSION SET ACTION = ${oracleLiteral(options.action)}`);
  }
  return statements;
};

/** Ends a read-only transaction quietly; a failure is a warning beside the already-decided result. */
const rollbackReadOnly = async (conn: OracleConnection): Promise<void> => {
  try {
    await conn.execute("ROLLBACK");
  } catch (rollbackError) {
    warnOracleWithoutThrowing("read-only transaction rollback failed", rollbackError);
  }
};

/** Acquire a pooled connection, apply session policy, execute with OUT_FORMAT_OBJECT, always release. */
const createPooledQueryable = (
  oracledb: OracleDbModule,
  getPool: () => Promise<OraclePool>,
  defaults: OracleQueryOptions,
): OracleQueryable => ({
  execute: async (sql, binds, opts) => {
    const effective: OracleQueryOptions = { ...defaults, ...opts };
    const pool = await getPool();
    const conn = await pool.getConnection();
    let inReadOnly = false;
    try {
      for (const statement of sessionPreludeOf(effective)) {
        await conn.execute(statement);
      }
      if (effective.readOnlyTransaction !== false) {
        await conn.execute("SET TRANSACTION READ ONLY");
        inReadOnly = true;
      }
      const result = await conn.execute(sql, binds ?? {}, {
        outFormat: opts?.outFormat ?? oracledb.OUT_FORMAT_OBJECT,
        ...(effective.maxRows !== undefined && effective.maxRows > 0 ? { maxRows: effective.maxRows } : {}),
        ...(effective.timeoutMs !== undefined && effective.timeoutMs > 0 ? { timeout: effective.timeoutMs } : {}),
      });
      if (inReadOnly) await rollbackReadOnly(conn);
      await releaseQuietly(conn, "query succeeded but connection release failed");
      return result;
    } catch (e) {
      if (inReadOnly) await rollbackReadOnly(conn);
      await releaseQuietly(conn, "query failed and connection release also failed; preserving statement error");
      throw e;
    }
  },
});

/**
 * Validate connectivity through the pool. Any failure is re-thrown
 * credential-stripped: oracledb connect-time errors routinely echo the DSN, and
 * this error reaches the boot log and the abort HostError (FR-041 / NFR-020 /
 * SC-008). A release failure is warned when a validation failure already exists
 * (that one is thrown), and otherwise thrown itself.
 */
const validateConnectivity = async (
  oracledb: OracleDbModule,
  getPool: () => Promise<OraclePool>,
): Promise<void> => {
  let conn: OracleConnection | undefined;
  let primaryFailure: Error | undefined;
  try {
    const pool = await getPool();
    conn = await pool.getConnection();
    await conn.execute("SELECT 1 FROM DUAL", {}, { outFormat: oracledb.OUT_FORMAT_OBJECT });
  } catch (error) {
    primaryFailure = new Error(oracleDiagnostic(error));
  }

  if (conn !== undefined) {
    try {
      await conn.close();
    } catch (releaseError) {
      if (primaryFailure !== undefined) {
        warnOracleWithoutThrowing(
          "connect validation failed and connection release also failed; preserving validation error",
          releaseError,
        );
      } else {
        throw new Error(`Oracle connect validation release failed: ${oracleDiagnostic(releaseError)}`);
      }
    }
  }
  if (primaryFailure !== undefined) throw primaryFailure;
};

/**
 * Create an Oracle capability handle: `connect()` validates with
 * `SELECT 1 FROM DUAL`, `close()` drains the pool, and
 * `healthCheck()` races the probe against a 5s timeout. Each query acquires
 * and releases a pooled connection so a single lookup stays within the p95
 * budget (NFR-001 / SC-004).
 */
export const createOracleAdapter = (config: OracleAdapterConfig): CapabilityHandle<"oracle"> => {
  // `createRequire` keeps the lazy CJS load working under Bun and plain Node
  // ESM, where a bare `require` is undefined.
  const requireModule = createRequire(import.meta.url);
  const oracledb = requireModule("oracledb") as OracleDbModule;

  const { getPool, closePool } = createPoolLifecycle(oracledb, config);
  const defaults: OracleQueryOptions = {
    readOnlyTransaction: config.readOnlyTransaction ?? true,
    maxRows: config.maxRows ?? ORACLE_DEFAULT_MAX_ROWS,
    ...(config.module !== undefined ? { module: config.module } : {}),
    ...(config.action !== undefined ? { action: config.action } : {}),
    ...(config.clientIdentifier !== undefined ? { clientIdentifier: config.clientIdentifier } : {}),
  };
  const queryable = createPooledQueryable(oracledb, getPool, defaults);

  return {
    name: "oracle",
    client: createOracleClient(queryable, defaults),
    connect: () => validateConnectivity(oracledb, getPool),
    close: closePool,
    healthCheck: () => healthCheckWithTimeout(queryable, HEALTH_CHECK_TIMEOUT_MS),
  };
};

/**
 * Race `SELECT 1 FROM DUAL` against a timeout, so a hung pool reports unhealthy
 * instead of stalling the caller. Exported for testing.
 */
export const healthCheckWithTimeout = async (
  queryable: OracleQueryable,
  timeoutMs: number,
): Promise<Result<void, string>> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Set only by the timer, so the late-failure warning fires only when the
  // timeout actually won; a fast rejection is already returned by the catch.
  let timedOut = false;
  // A catch on the losing execute keeps a late rejection from becoming an
  // unhandledRejection after Err(timeout) was returned, and logs its cause
  // (credential-stripped) so the operator can see why the probe was slow.
  const executePromise = queryable.execute("SELECT 1 FROM DUAL", {});
  executePromise.catch((lateError: unknown) => {
    if (timedOut) {
      warnOracleWithoutThrowing("health check: late probe failure after timeout", lateError);
    }
  });
  try {
    await Promise.race([
      executePromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`health check timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    return ok(undefined);
  } catch (e) {
    return err(oracleDiagnostic(e));
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

interface FakeOracleRoute {
  readonly rows?: unknown[];
  /**
   * Match any SQL that `startsWith` the key (longest flagged prefix wins), only
   * after an exact-key match fails. Opt-in so an unrelated query sharing a
   * prefix is not silently swallowed.
   */
  readonly prefix?: boolean;
}

/**
 * In-memory fake for unit-testing nodes that use `ctx.oracle`. Routes match the
 * exact SQL by default, so a test cannot pass against a query production would
 * never run; `{ rows, prefix: true }` opts a route into prefix matching. Binds
 * are not inspected.
 *
 * ```ts
 * createFakeOracleCapability({
 *   "SELECT * FROM packages": [{ optionKey: "X" }],
 *   "SELECT * FROM TABLE(GET_PACKAGE_INFO": { prefix: true, rows: [{ optionKey: "Y" }] },
 * });
 * ```
 */
export const createFakeOracleCapability = (
  routes: Readonly<Record<string, unknown[] | FakeOracleRoute>>,
): CapabilityHandle<"oracle"> => {
  const matchRoute = (sql: OracleReadSql): FakeOracleRoute | null => {
    // A parsed SELECT/WITH statement is never the name of an inherited member.
    const direct = routes[sql];
    if (direct !== undefined) {
      return Array.isArray(direct) ? { rows: direct } : direct;
    }
    let bestMatch: FakeOracleRoute | null = null;
    let bestLength = 0;
    for (const [pattern, value] of Object.entries(routes)) {
      if (Array.isArray(value) || value.prefix !== true) continue;
      if (sql.startsWith(pattern) && pattern.length > bestLength) {
        bestMatch = value;
        bestLength = pattern.length;
      }
    }
    return bestMatch;
  };

  const run = async <T,>(
    sql: string,
    project: (rows: unknown[]) => Result<T, FrameworkError>,
  ): Promise<Result<T, FrameworkError>> => {
    const readSql = parseOracleReadSql(sql);
    if (!readSql.ok) return readSql;
    return project(matchRoute(readSql.value)?.rows ?? []);
  };

  const client: OracleCapability = {
    query: <T,>(schema: z.ZodType<T>, sql: string, _binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<T[], FrameworkError>> =>
      run(sql, (rows) => validateRows(schema, cappedRows(rows, options?.maxRows), "Fake row validation")),

    queryOne: <T,>(schema: z.ZodType<T>, sql: string, _binds?: Record<string, unknown>): Promise<Result<T | null, FrameworkError>> =>
      run(sql, (rows) => validateFirstRow(schema, rows, "Fake row validation")),

    queryRaw: (sql: string, _binds?: Record<string, unknown>, options?: OracleQueryOptions): Promise<Result<unknown[], FrameworkError>> =>
      run(sql, (rows) => ok([...cappedRows(rows, options?.maxRows)])),
  };

  return { name: "oracle", client };
};
