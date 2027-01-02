/** The `db` capability is wired from POSTGRES_URL, only when set, and its log line shows no credentials. */

import { describe, expect, it } from "bun:test";
import { createFakePgCapability, type PgAdapterConfig } from "@fuguejs/pg";
import { makeConfig } from "../fixtures/host-boot-fakes.js";
import { buildPostgresCapability } from "../../adapters/postgres-capability.js";
import { buildRuntimeCapabilities } from "../../adapters/runtime-capabilities.js";

const POSTGRES_URL = "postgres://zquser:zqpwdzq@db.example.com:5432/leads?sslmode=require";

const configsPassedFor = (overrides: Parameters<typeof makeConfig>[0]): readonly PgAdapterConfig[] => {
  const seen: PgAdapterConfig[] = [];
  buildPostgresCapability(makeConfig(overrides), (config) => {
    seen.push(config);
    return createFakePgCapability({});
  });
  return seen;
};

describe("buildPostgresCapability", () => {
  it("passes the whole URL lazily to the driver, and a pool size only when set", () => {
    expect(configsPassedFor({ POSTGRES_URL })).toEqual([{ connectionString: POSTGRES_URL, lazy: true }]);
    expect(configsPassedFor({ POSTGRES_URL, POSTGRES_POOL_MAX: "3" })).toEqual([{ connectionString: POSTGRES_URL, poolSize: 3, lazy: true }]);
  });

  it("never lets an unreachable database refuse host boot", async () => {
    const handle = buildPostgresCapability(makeConfig({ POSTGRES_URL }));
    expect(handle?.connect).toBeUndefined();
    await handle?.close?.();
  });

  it("builds nothing when POSTGRES_URL is unset", () => {
    expect(configsPassedFor({ POSTGRES_POOL_MAX: "3" })).toEqual([]);
    expect(buildPostgresCapability(makeConfig())).toBeUndefined();
  });
});

describe("buildRuntimeCapabilities with POSTGRES_URL", () => {
  it("registers `db` and logs where it points, without credentials", async () => {
    const lines: string[] = [];
    const log = (line: string): void => { lines.push(line); };
    const capabilities = await buildRuntimeCapabilities(makeConfig({ POSTGRES_URL }), { info: log, warn: log, error: log });

    expect(capabilities.map((handle) => handle.name)).toEqual(["http", "clock", "db"]);
    expect(lines).toEqual(["db capability: @fuguejs/pg targeting db.example.com:5432/leads"]);
    await Promise.all(capabilities.map((handle) => handle.close?.()));
  });
});
