/**
 * The Postgres URL (POSTGRES_URL): parsed once at boot into what the driver
 * dials and what a log line may show, so no later code has to strip a password.
 *
 * A password with an unescaped `/`, `?` or `#` ends the authority early, and part
 * of it would then read as the host or the database. Such a URL still has its
 * `@` after the authority, so an `@` there is refused, as is a fragment.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { Brand } from "./run-authority-contract.js";

/** Built only by parsePostgresUrl. */
export type PostgresUrl = Brand<
  Readonly<{
    /** Sensitive: holds the password. */
    connectionString: string;
    /** `host[:port]/database`, safe to log. */
    target: string;
  }>,
  "PostgresUrl"
>;

/** Never carries the value: it may hold a password. */
export type PostgresUrlRefusal = { readonly kind: "postgres-url-invalid" };

const REFUSED: Result<never, PostgresUrlRefusal> = err({ kind: "postgres-url-invalid" });

/** Query parameters the driver prefers over the URL's own authority, so `target` would name another server or role. */
const AUTHORITY_OVERRIDES = ["host", "port", "user", "password"] as const;

export const parsePostgresUrl = (raw: string): Result<PostgresUrl, PostgresUrlRefusal> => {
  if (!URL.canParse(raw)) return REFUSED;
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) return REFUSED;
  if (url.host === "" || (url.pathname + url.search).includes("@") || url.hash !== "") return REFUSED;
  if (AUTHORITY_OVERRIDES.some((name) => url.searchParams.has(name))) return REFUSED;
  if (!/^\/[^/]+$/.test(url.pathname)) return REFUSED;
  return ok({ connectionString: raw, target: url.host + url.pathname } as PostgresUrl);
};
