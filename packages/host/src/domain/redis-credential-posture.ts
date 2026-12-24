/**
 * Whether the host reaches its Redis without a password, so boot can warn (#69).
 *
 * Redis holds the host's whole state, so the deployment guide's Security
 * Checklist requires authentication. The driver's own reading of `REDIS_URL`
 * (`readRedisTarget`) proves something narrow, and the warning claims only that:
 *   - a password means the host presents one. It does not show whether the
 *     server enforces it: a Redis 6+ `default` user left without a password
 *     accepts any password;
 *   - no password means the host connects unauthenticated. If that works, the
 *     server answers anyone with the same network access;
 *   - a loopback host or a Unix socket keeps that to the machine itself, which
 *     the checklist allows for development.
 */

/** What the driver dials for a `REDIS_URL`. Never carries the password. */
export type RedisTarget =
  | { readonly kind: "socket" }
  | { readonly kind: "network"; readonly host: string; readonly presentsPassword: boolean };

/**
 * `localhost`, 127.0.0.0/8 in dotted-quad form, and `::1`. The spelling is
 * matched as written; a shorthand such as `127.1` reads as remote and warns,
 * erring toward saying too much.
 */
export const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
};

/**
 * The boot warning for a target, or `undefined` when there is nothing to say.
 * It names the host only: a URL can carry a username, and the line is written
 * where operators and log pipelines read it.
 */
export const redisCredentialWarning = (target: RedisTarget): string | undefined =>
  target.kind === "socket" || target.presentsPassword || isLoopbackHost(target.host)
    ? undefined
    : `Redis at ${target.host} is reached without a password on a network address: anyone who can reach it ` +
      "can read and change every key, including run records, team-token hashes and sealed delegated custody. " +
      "Set a password or an ACL user in REDIS_URL (deployment guide, Security Checklist).";
