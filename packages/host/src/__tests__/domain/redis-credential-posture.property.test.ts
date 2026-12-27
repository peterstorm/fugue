/**
 * `redisCredentialWarning` (domain/redis-credential-posture.ts, #69): the boot
 * warns exactly when a network Redis is reached without a password, and names
 * its host.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { isLoopbackHost, redisCredentialWarning } from "../../domain/redis-credential-posture.js";

const octet = fc.integer({ min: 0, max: 255 });

const loopbackHost = fc.oneof(
  fc.constantFrom("localhost", "LOCALHOST", "::1"),
  fc.tuple(octet, octet, octet).map(([a, b, c]) => `127.${a}.${b}.${c}`),
);

const remoteHost = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9-]{0,12}(\.[a-z]{2,6})?$/).filter((host) => host !== "localhost"),
  fc.tuple(fc.integer({ min: 1, max: 223 }).filter((a) => a !== 127), octet, octet, octet).map((parts) => parts.join(".")),
  // `127.1` is a loopback shorthand the rule does not recognise; it errs toward a warning.
  fc.constantFrom("fd00::1", "2001:db8::7", "127.1", "127.0.0.1.example.com", "localhost.example.com"),
);

describe("redisCredentialWarning", () => {
  it("names a remote host reached without a password", async () => {
    await fc.assert(
      fc.property(remoteHost, (host) => {
        expect(isLoopbackHost(host)).toBe(false);
        expect(redisCredentialWarning({ kind: "network", host, presentsPassword: false })).toStartWith(
          `Redis at ${host} is reached without a password`,
        );
      }),
    );
  });

  it("is silent when the host presents a password, wherever Redis is", async () => {
    await fc.assert(
      fc.property(fc.oneof(loopbackHost, remoteHost), (host) => {
        expect(redisCredentialWarning({ kind: "network", host, presentsPassword: true })).toBeUndefined();
      }),
    );
  });

  it("is silent when only this machine can reach Redis", async () => {
    await fc.assert(
      fc.property(loopbackHost, (host) => {
        expect(redisCredentialWarning({ kind: "network", host, presentsPassword: false })).toBeUndefined();
      }),
    );
    expect(redisCredentialWarning({ kind: "socket" })).toBeUndefined();
  });
});
