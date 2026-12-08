/**
 * Tests for the Dynamics org host grammar (domain/dynamics-org-host.ts) and its
 * one reader: config's DYNAMICS_ORG_HOST parse refuses a value that is not a
 * bare host name at boot. The contracts carry the parsed DynamicsOrgHost from
 * there (#73), so no audience is ever built from a padded, schemed or pathed
 * value (FR-042): capability-gate.test.ts pins that a raw string cannot reach
 * the gate.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { audienceOfResource } from "../capability-gate.js";
import { parseHostConfig } from "../config.js";
import { parseDynamicsOrgHost } from "../dynamics-org-host.js";

const HOST = "org.crm4.dynamics.com";

/** Values that are not a bare host name: blank, padded, schemed, pathed, ported or with an empty label. */
const NOT_HOSTS: string[] = [
  "",
  " ",
  "\t\n",
  ` ${HOST}`,
  `${HOST} `,
  `${HOST}\n`,
  `https://${HOST}`,
  `${HOST}/`,
  `${HOST}/api`,
  `${HOST}:443`,
  "org crm4.dynamics.com",
  "org..dynamics.com",
  ".dynamics.com",
  "dynamics.com.",
  "-org.dynamics.com",
  "org-.dynamics.com",
  `${"a".repeat(64)}.dynamics.com`,
];

describe("parseDynamicsOrgHost", () => {
  it("admits every DNS host name, unchanged", () => {
    fc.assert(
      fc.property(fc.domain(), (host) => {
        expect<unknown>(parseDynamicsOrgHost(host)).toEqual({ ok: true, value: host });
      }),
    );
  });

  it.each(NOT_HOSTS)("refuses %p, naming it", (raw) => {
    expect(parseDynamicsOrgHost(raw)).toEqual({ ok: false, error: { kind: "dynamics-org-host-invalid", raw } });
  });

  it("refuses a host name longer than 253 characters", () => {
    const long = Array.from({ length: 4 }, () => "a".repeat(63)).join(".");
    expect(long.length).toBe(255);
    expect(parseDynamicsOrgHost(long).ok).toBe(false);
  });

  it("is idempotent: a parsed host parses to itself", () => {
    fc.assert(
      fc.property(fc.domain(), (host) => {
        const parsed = parseDynamicsOrgHost(host);
        if (!parsed.ok) throw new Error("fc.domain() yields host names");
        expect(parseDynamicsOrgHost(parsed.value)).toEqual(parsed);
      }),
    );
  });

  it("a parsed host's dynamics audience is exactly https://<host>", () => {
    fc.assert(
      fc.property(fc.domain(), (raw) => {
        const parsed = parseDynamicsOrgHost(raw);
        if (!parsed.ok) throw new Error("fc.domain() yields host names");
        expect<string | undefined>(audienceOfResource("dynamics", parsed.value)).toBe(`https://${raw}`);
      }),
    );
  });
});

describe("HostConfig — DYNAMICS_ORG_HOST is parsed at boot", () => {
  // A minimal env that parses successfully.
  const baseEnv = {
    DAGS_REPO_URL: "https://example.com/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "0123456789abcdef-admin-token",
    ANTHROPIC_API_KEY: "sk-ant-test",
  };

  it("a host name is the configured DynamicsOrgHost", () => {
    const result = parseHostConfig({ ...baseEnv, DYNAMICS_ORG_HOST: HOST });
    if (!result.ok) throw new Error(`expected the host to parse: ${JSON.stringify(result.error)}`);
    expect<string | undefined>(result.value.DYNAMICS_ORG_HOST).toBe(HOST);
  });

  it.each(NOT_HOSTS)("%p fails boot at DYNAMICS_ORG_HOST", (raw) => {
    const result = parseHostConfig({ ...baseEnv, DYNAMICS_ORG_HOST: raw });
    if (result.ok || result.error.kind !== "config-invalid") throw new Error(`expected config-invalid for ${JSON.stringify(raw)}`);
    expect(result.error.message).toContain("DYNAMICS_ORG_HOST");
  });
});
