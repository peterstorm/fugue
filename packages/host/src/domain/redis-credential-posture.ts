/**
 * How the host reaches its Redis, read from `REDIS_URL` alone (#69).
 *
 * Redis holds the host's whole state: run records, team-token hashes and their
 * grants, the sealed delegated custody, the queues. A Redis that answers without
 * credentials on a network address hands all of it, and `CONFIG SET`, to anyone
 * who can reach the port. The deployment guide's Security Checklist therefore
 * requires authentication. This module reads, purely, whether the host's own
 * connection string honours that, so the process that owns the URL can say so
 * at boot.
 *
 * What the URL can prove is narrow, and the posture claims only that:
 *   - a password means the host presents one. The URL cannot show whether the
 *     server enforces it: a Redis 6+ `default` user left without a password accepts any
 *     password, so this reads the host's side of the connection only;
 *   - no password means the host connects unauthenticated. If that works, the
 *     server answers anyone with the same network access;
 *   - a loopback host or a Unix socket keeps that to the machine itself, which
 *     the checklist allows for development.
 *
 * The string is read the way ioredis (the host's driver) reads it, so the
 * posture describes the connection the host actually opens:
 *   - all digits is a port on localhost; a leading `/` is a socket path;
 *   - no `scheme://` means `host:port`;
 *   - a scheme other than `redis:`/`rediss:` with a path is a socket path;
 *   - the password is the userinfo's, or a `password` query parameter when the
 *     URL has no userinfo;
 *   - no host means localhost.
 * Only a string the URL parser rejects is `unreadable`; the boot's connectivity
 * check reports that one, so this module stays silent.
 */

/** What `REDIS_URL` says about how the host reaches Redis. */
export type RedisCredentialPosture =
  /** The host presents a password. */
  | { readonly kind: "credentialed" }
  /** No password, but only the machine itself can reach the server. */
  | { readonly kind: "local" }
  /** No password on a network address: the Security Checklist's forbidden case. */
  | { readonly kind: "unauthenticated-remote"; readonly host: string }
  /** Not a connection string the URL parser accepts. */
  | { readonly kind: "unreadable" };

const REDIS_SCHEMES: ReadonlySet<string> = new Set(["redis:", "rediss:"]);

/**
 * `localhost`, 127.0.0.0/8 in dotted-quad form, and `::1`. A `redis:` host is
 * not normalized, so the spelling is matched as written; a shorthand such as
 * `127.1` reads as remote and warns, erring toward saying too much.
 */
const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
};

/** `redisUrl` with the `scheme://` ioredis assumes when it has none (`host:port`). */
const withScheme = (redisUrl: string): string =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(redisUrl) ? redisUrl : `redis://${redisUrl}`;

const parseUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/**
 * The password the driver presents: the userinfo's when the URL has userinfo
 * at all, else the `password` query parameter. Whether there is userinfo is
 * read from the raw authority, because `URL` reports an empty `:@` userinfo
 * the same as none, while ioredis lets it shadow the query.
 */
const presentedPassword = (raw: string, url: URL): string => {
  const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
  return authority.includes("@") ? url.password : (url.searchParams.get("password") ?? "");
};

/** Read the posture of a `REDIS_URL`. */
export const redisCredentialPosture = (redisUrl: string): RedisCredentialPosture => {
  if (/^\d+$/.test(redisUrl) || redisUrl.startsWith("/")) return { kind: "local" };
  const raw = withScheme(redisUrl);
  const url = parseUrl(raw);
  if (url === undefined) return { kind: "unreadable" };
  if (!REDIS_SCHEMES.has(url.protocol) && url.pathname !== "") return { kind: "local" };
  if (presentedPassword(raw, url) !== "") return { kind: "credentialed" };
  if (url.hostname === "" || isLoopbackHost(url.hostname)) return { kind: "local" };
  return { kind: "unauthenticated-remote", host: url.hostname };
};

/**
 * The boot warning for a posture, or `undefined` when there is nothing to say.
 * It names the host only, never the URL: a URL can carry a username, and the
 * line is written where operators and log pipelines read it.
 */
export const redisCredentialWarning = (posture: RedisCredentialPosture): string | undefined =>
  posture.kind === "unauthenticated-remote"
    ? `Redis at ${posture.host} is reached without a password on a network address: anyone who can reach it ` +
      "can read and change every key, including run records, team-token hashes and sealed delegated custody. " +
      "Set a password or an ACL user in REDIS_URL (deployment guide, Security Checklist)."
    : undefined;
