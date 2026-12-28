/**
 * Whose fault a failed `jose.jwtVerify` is, for the realm and Bot Framework verifiers.
 * jose fetches the keys inside `jwtVerify`, so an outage of the key source surfaces there
 * beside the faults of the token itself.
 */

/** A non-200 or unparseable answer, a timeout, and a broken key set. */
const KEY_SOURCE_CODES: ReadonlySet<unknown> = new Set(["ERR_JOSE_GENERIC", "ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID"]);

/** Bun rejects a failed fetch with an Error carrying one of these. */
const SOCKET_CODES: ReadonlySet<unknown> = new Set(["ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket"]);

const FETCH_FAILURE = /fetch failed|unable to connect|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed? ?out/i;

/**
 * `unavailable` (503, retriable) only for a clear fault of the key source, else `invalid`
 * (401, fail closed). An error of jose is decided by its code alone: its message can quote
 * the token, so a token could otherwise claim an outage.
 */
export const joseFaultKind = (error: unknown): "invalid" | "unavailable" => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "string" && /^ERR_J[OW]/.test(code)) return KEY_SOURCE_CODES.has(code) ? "unavailable" : "invalid";
  // undici rejects a failed fetch with a TypeError.
  const fetchFailed =
    error instanceof TypeError || SOCKET_CODES.has(code) || FETCH_FAILURE.test(error instanceof Error ? error.message : String(error));
  return fetchFailed ? "unavailable" : "invalid";
};
