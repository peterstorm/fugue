/**
 * `redisCredentialPosture` (domain/redis-credential-posture.ts, #69): whether
 * the host's `REDIS_URL` reaches a network Redis without a password.
 *
 * The oracle is the driver itself: ioredis's own URL parser says which password,
 * host and socket path a connection string produces. For any generated string
 * the posture must agree with it:
 *
 *   - a socket path the driver would dial is `local`;
 *   - a password the driver would present is `credentialed`;
 *   - otherwise no host is `local`, and a host is `local` or
 *     `unauthenticated-remote` by whether the generator drew it from the
 *     loopback or the network pool. The driver does not judge loopback; the
 *     generator's label does, and a remote posture names the host the driver
 *     dials.
 *
 * And the warning exists exactly for `unauthenticated-remote`, naming the host
 * and never the URL's username or password.
 */

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
// The driver's own reading of a connection string: the oracle these properties
// compare against. Internal to ioredis, so a driver upgrade that moves it fails
// here loudly rather than letting the posture drift from the driver silently.
import { parseURL } from "ioredis/built/utils/index.js";
import {
  redisCredentialPosture,
  redisCredentialWarning,
  type RedisCredentialPosture,
} from "../../domain/redis-credential-posture.js";

const USER = "zqusrzq";
const PASSWORD = "zqpwdzq";
const QUERY_PASSWORD = "zqqpwzq";

interface GeneratedHost {
  readonly spelling: string;
  readonly loopback: boolean;
}

const octet = fc.integer({ min: 0, max: 255 });

const loopbackHost: fc.Arbitrary<GeneratedHost> = fc
  .oneof(
    fc.constantFrom("localhost", "[::1]"),
    fc.tuple(octet, octet, octet).map(([a, b, c]) => `127.${a}.${b}.${c}`),
  )
  .map((spelling) => ({ spelling, loopback: true }));

const remoteHost: fc.Arbitrary<GeneratedHost> = fc
  .oneof(
    // `xn--` announces punycode, and the driver's parser refuses a name that is not valid punycode.
    fc.stringMatching(/^[a-z][a-z0-9-]{0,12}(\.[a-z]{2,6})?$/).filter((h) => h !== "localhost" && !h.startsWith("xn--")),
    fc
      .tuple(fc.integer({ min: 1, max: 223 }).filter((a) => a !== 127), octet, octet, octet)
      .map((parts) => parts.join(".")),
    fc.constantFrom("[fd00::1]", "[2001:db8::7]"),
  )
  .map((spelling) => ({ spelling, loopback: false }));

const userinfo = fc.constantFrom("", `${USER}@`, `:${PASSWORD}@`, `${USER}:${PASSWORD}@`, ":@", `${USER}:@`);

/** A TCP connection string as operators write them, with and without a scheme. */
const tcpUrl = fc
  .record({
    scheme: fc.constantFrom("redis://", "rediss://", ""),
    userinfo,
    host: fc.oneof(loopbackHost, remoteHost),
    port: fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
    db: fc.option(fc.integer({ min: 0, max: 15 }), { nil: undefined }),
    queryPassword: fc.boolean(),
  })
  // ioredis reads a scheme-less string as `host:port` only from the host on, so
  // userinfo and a db path need the scheme. A scheme-less bracketed IPv6 is a
  // driver quirk with its own example below, so the scheme-less form draws
  // IPv4 and names only.
  .filter((u) => u.scheme !== "" || (u.userinfo === "" && u.db === undefined && !u.host.spelling.startsWith("[")))
  .map((u) => ({
    host: u.host,
    url:
      `${u.scheme}${u.userinfo}${u.host.spelling}` +
      (u.port === undefined ? "" : `:${u.port}`) +
      (u.db === undefined ? "" : `/${u.db}`) +
      (u.queryPassword ? `?password=${QUERY_PASSWORD}` : ""),
  }));

/** What the driver's reading of `url` says the posture is. */
const postureFromDriver = (url: string, host: GeneratedHost): RedisCredentialPosture["kind"] => {
  const driver = parseURL(url) as { readonly password?: string; readonly host?: string; readonly path?: string };
  if (driver.path !== undefined) return "local";
  if (driver.password !== undefined && driver.password !== "") return "credentialed";
  if (driver.host === undefined || host.loopback) return "local";
  return "unauthenticated-remote";
};

const unbracketed = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

describe("redisCredentialPosture agrees with the driver", () => {
  it("names the posture the driver's connection has", () => {
    fc.assert(
      fc.property(tcpUrl, ({ url, host }) => {
        expect(redisCredentialPosture(url).kind).toBe(postureFromDriver(url, host));
      }),
    );
  });

  it("names the host the driver dials when it warns", () => {
    fc.assert(
      fc.property(tcpUrl, ({ url }) => {
        const posture = redisCredentialPosture(url);
        if (posture.kind !== "unauthenticated-remote") return;
        const driver = parseURL(url) as { readonly host?: string };
        expect(unbracketed(posture.host)).toBe(driver.host);
      }),
    );
  });

  it("reads a socket path, a bare port and a non-redis scheme with a path as local", () => {
    for (const url of ["/run/redis/redis.sock", "unix:///run/redis/redis.sock", "6379"]) {
      expect(redisCredentialPosture(url)).toEqual({ kind: "local" });
    }
  });

  it("lets userinfo without a password shadow a query password, as the driver does", () => {
    const url = `redis://${USER}@redis.internal:6379?password=${QUERY_PASSWORD}`;
    expect(redisCredentialPosture(url)).toEqual({ kind: "unauthenticated-remote", host: "redis.internal" });
    expect(redisCredentialPosture("redis://:@redis.internal?password=x").kind).toBe("unauthenticated-remote");
    expect(redisCredentialPosture("redis://redis.internal?password=x").kind).toBe("credentialed");
  });

  it("reads a loopback shorthand it does not recognise (127.1) as remote, erring toward a warning", () => {
    expect(redisCredentialPosture("redis://127.1:6379").kind).toBe("unauthenticated-remote");
  });

  it("reads a scheme-less bracketed IPv6 as the host it names, where the driver cannot connect at all", () => {
    // ioredis's legacy parser gives `[fd00::1]` with no scheme the socket path
    // "/", so the driver never reaches the host. The posture warns about the
    // host written, the safer reading of a URL that cannot work.
    expect((parseURL("[fd00::1]:6379") as { readonly path?: string }).path).toBe("/");
    expect(redisCredentialPosture("[fd00::1]:6379")).toEqual({ kind: "unauthenticated-remote", host: "[fd00::1]" });
  });

  it("is silent about a string the URL parser rejects", () => {
    const posture = redisCredentialPosture("redis://[not-an-address:6379");
    expect(posture).toEqual({ kind: "unreadable" });
    expect(redisCredentialWarning(posture)).toBeUndefined();
  });
});

describe("redisCredentialWarning", () => {
  it("warns exactly for an unauthenticated remote, naming its host and no credential", () => {
    fc.assert(
      fc.property(tcpUrl, ({ url }) => {
        const posture = redisCredentialPosture(url);
        const warning = redisCredentialWarning(posture);
        if (posture.kind !== "unauthenticated-remote") {
          expect(warning).toBeUndefined();
          return;
        }
        expect(warning).toContain(posture.host);
        for (const secret of [USER, PASSWORD, QUERY_PASSWORD]) expect(warning).not.toContain(secret);
        // The whole URL, when it says more than the host (a bare `a` is in any sentence).
        if (url.includes("@") || url.includes("?")) expect(warning).not.toContain(url);
      }),
    );
  });
});
