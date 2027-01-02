// Type-only contract for @fuguejs/oracle. Importing from this subpath pulls no
// runtime code (and no framework or Oracle driver), so callers can name the
// capability shape without depending on the adapter at runtime.

export type {
  OracleCapability,
  OracleQueryOptions,
  OracleReadSql,
  OracleQueryable,
  OracleExecuteOptions,
  OracleAdapterConfig,
} from "./index.js";
