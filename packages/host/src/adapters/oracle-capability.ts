/**
 * The `oracle` capability (host boot): maps the validated `ORACLE_*` config into
 * `@fuguejs/oracle`'s read-only thin-mode pool. Returns `undefined` when
 * ORACLE_CONNECT_STRING is unset (FR-033). Credentials flow only from config
 * into the factory and are never logged; only the host portion of the connect
 * string is surfaced (FR-040 / FR-041 / NFR-020 / SC-008).
 *
 * @satisfies FR-031, FR-033, FR-040, FR-041, NFR-001, NFR-020, SC-004, SC-008
 */

import { createOracleAdapter, stripCredentials } from "@fuguejs/oracle";
import type { CapabilityHandle } from "@fuguejs/framework";
import type { HostConfig } from "../domain/config.js";
import type { SyncLogger } from "../sync/sync-loop.js";

/**
 * The non-secret host portion of an Oracle connect string, safe to log.
 *
 * An operator may still embed credentials (the schema only enforces `min(1)`),
 * in three shapes that must all come out credential-free (FR-041 / SC-008):
 * `user/password@host…`, a password containing `@` (`u/p@ss@host:1521/SVC`), and
 * a TNS DSN `(DESCRIPTION=...(PASSWORD=secret)...)`. `stripCredentials` redacts
 * all three; the regex then drops a leading redacted `***@` prefix (a no-op for
 * a TNS descriptor, whose secret is already `***`).
 */
export const connectStringHost = (connectString: string): string =>
  stripCredentials(connectString.trim()).replace(/^[^\s@]*@/, "");

type OracleAdapterFactory = typeof createOracleAdapter;

/**
 * The `oracle` capability handle, or `undefined` meaning only "not configured"
 * (FR-033), never a wiring failure.
 *
 * Construction does not dial Oracle: host boot awaits every handle's `connect()`
 * (`SELECT 1 FROM DUAL`) before going ready, so bad config fails at boot. A
 * construction throw (`oracledb` failing to load) is logged with the safe host
 * and re-thrown credential-stripped. `factory` is a test seam.
 */
export const buildOracleCapability = (
  config: HostConfig,
  logger?: SyncLogger,
  factory: OracleAdapterFactory = createOracleAdapter,
): CapabilityHandle<"oracle"> | undefined => {
  // HostConfigSchema's superRefine guarantees ORACLE_USER and ORACLE_PASSWORD with it.
  if (config.ORACLE_CONNECT_STRING === undefined) return undefined;

  try {
    return factory({
      connectString: config.ORACLE_CONNECT_STRING,
      user: config.ORACLE_USER!,
      password: config.ORACLE_PASSWORD!,
      // Pool sizing for the p95 lookup budget (NFR-001 / SC-004).
      ...(config.ORACLE_POOL_MIN !== undefined ? { poolMin: config.ORACLE_POOL_MIN } : {}),
      ...(config.ORACLE_POOL_MAX !== undefined ? { poolMax: config.ORACLE_POOL_MAX } : {}),
    });
  } catch (e) {
    const safeHost = connectStringHost(config.ORACLE_CONNECT_STRING);
    const safeError = stripCredentials(e instanceof Error ? e.message : String(e));
    logger?.error(`Oracle capability wiring failed for host ${safeHost} — ${safeError}`);
    // Not the raw `e`: oracledb's error can echo the DSN, credentials and all (SC-008).
    throw new Error(safeError);
  }
};
