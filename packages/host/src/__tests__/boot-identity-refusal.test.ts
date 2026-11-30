/**
 * The boot identity refusals (AS-013, AS-033, FR-019, SC-013, NFR-020), at
 * createHost.
 *
 * A configured Entra identity leg (ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES
 * both set) must declare its identity model and give every agent client the
 * deployment maps an Entra identity; otherwise createHost returns the
 * identity-config-invalid HostError naming every offender, before any capability
 * connects, any router is built or any socket is bound. The removed
 * ENTRA_CLIENT_ID is refused by name in every leg state. With no ENTRA_* key,
 * or only one presence key, the leg stays dark and fail-closed: the host boots
 * with one warning naming the missing key.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Capability, CapabilityHandle } from "@fuguejs/framework";
import { createHost, type HostDeps, type HostInstance } from "../host.js";
import { formatHostError } from "../domain/host-error.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";

let host: HostInstance | undefined;
let socketPath: string | undefined;

afterEach(async () => {
  if (host !== undefined) await host.shutdown();
  host = undefined;
  if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
  socketPath = undefined;
});

const ISSUER = "https://kc.example.test/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const MAIL_ENTRA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const MAIL = "fugue-agent-mail";

/** A brokered deployment: the realm, the Keycloak leg and one mapped agent client. */
const BROKERED = {
  REALM_JWT_ISSUER: ISSUER,
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL]: { clientId: MAIL, clientSecret: "realm-secret" } }),
  AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL }),
};

/** A configured, complete agent-id Entra leg for that agent client. */
const ENTRA_LEG = {
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }),
  ENTRA_IDENTITY_MODEL: "agent-id",
  ENTRA_BLUEPRINT_CLIENT_ID: BLUEPRINT,
};

/** What one boot left behind: its answer, its log, the capability connects it made and its socket path. */
type Boot = {
  readonly result: Awaited<ReturnType<typeof createHost>>;
  readonly logs: ReadonlyArray<{ readonly level: string; readonly msg: string }>;
  readonly connects: number;
  readonly socket: string;
};

const boot = async (
  env: Readonly<Record<string, string | undefined>>,
  catalog: Pick<HostDeps, "capabilityCatalog"> = {},
): Promise<Boot> => {
  const socket = join(tmpdir(), `fugue-boot-identity-${crypto.randomUUID()}.sock`);
  socketPath = socket;
  const redis = fakeRedis();
  const logger = testLogger();
  // A probe capability recording each connect: a refused boot connects none.
  const connected: string[] = [];
  const probe: CapabilityHandle = {
    name: "identity-probe" as Capability,
    client: {},
    connect: async () => void connected.push("identity-probe"),
    close: async () => {},
  };
  const result = await createHost({
    config: makeConfig(env),
    git: fakeGit(),
    loader: fakeLoader(),
    redis: redis.port,
    sharedInfra: { ...fakeInfra(redis.redis), capabilities: [probe] },
    logger,
    tenant: mkTenant("acme"),
    bind: { unix: socket },
    ...catalog,
  });
  if (result.ok) host = result.value;
  return { result, logs: logger.logs, connects: connected.length, socket };
};

const refusalOf = (booted: Boot) => {
  if (booted.result.ok) throw new Error("expected the boot to be refused");
  return booted.result.error;
};

/** Refused right after startup: no capability connected, no router, no listener. */
const expectNothingBuilt = (booted: Boot): void => {
  expect(booted.connects).toBe(0);
  expect(existsSync(booted.socket)).toBe(false);
  expect(booted.logs.at(-1)?.msg).toBe("Boot sequence complete");
  expect(booted.logs.some((l) => l.msg.startsWith("HTTP server listening"))).toBe(false);
  expect(booted.logs.some((l) => l.msg.includes("fully booted"))).toBe(false);
};

const legWarnings = (booted: Boot) =>
  booted.logs.filter((l) => l.level === "warn" && l.msg.includes("authority leg(s) not wired"));

describe("createHost — a configured Entra leg must declare its identity model (AS-033, FR-019)", () => {
  test("AS-033: a configured leg without ENTRA_IDENTITY_MODEL refuses to boot with an actionable error: there is no default model", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, ENTRA_IDENTITY_MODEL: undefined, ENTRA_BLUEPRINT_CLIENT_ID: undefined });
    const error = refusalOf(booted);
    expect(error).toEqual({ kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing" }] });
    const line = formatHostError(error);
    expect(line).toContain("ENTRA_IDENTITY_MODEL");
    expect(line).toContain("agent-id");
    expect(line).toContain("app-registration");
    expectNothingBuilt(booted);
  });

  test("AS-033: an unknown identity model refuses to boot, naming the value given", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, ENTRA_IDENTITY_MODEL: "per-tenant" });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "identity-model-unknown", value: "per-tenant" }],
    });
    expect(formatHostError(error)).toContain("'per-tenant'");
    expectNothingBuilt(booted);
  });

  test("AS-033: an unbrokered host with a configured leg and no model is refused too", async () => {
    const booted = await boot({ ...ENTRA_LEG, AGENT_CLIENT_MAP: BROKERED.AGENT_CLIENT_MAP, ENTRA_IDENTITY_MODEL: undefined, ENTRA_BLUEPRINT_CLIENT_ID: undefined });
    expect(refusalOf(booted)).toEqual({ kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing" }] });
    expectNothingBuilt(booted);
  });
});

describe("createHost — every mapped agent client needs an Entra identity (AS-013, FR-019, SC-013)", () => {
  test("AS-013: mapped agent clients without an Entra identity refuse the boot, naming every such agent client", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": "fugue-agent-ops", "crm-dag": "fugue-agent-crm" }),
    });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-missing", agentClientIds: ["fugue-agent-crm", "fugue-agent-ops"] }],
    });
    const line = formatHostError(error);
    expect(line).toContain("'fugue-agent-crm'");
    expect(line).toContain("'fugue-agent-ops'");
    expect(line).not.toContain(`'${MAIL}'`);
    expectNothingBuilt(booted);
  });

  test("AS-013: under app-registration too", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      ENTRA_IDENTITY_MODEL: "app-registration",
      ENTRA_BLUEPRINT_CLIENT_ID: undefined,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": "fugue-agent-ops" }),
    });
    expect(refusalOf(booted)).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-missing", agentClientIds: ["fugue-agent-ops"] }],
    });
    expectNothingBuilt(booted);
  });

  test("AS-013: every offender of a misconfigured leg is named in one refusal, not the first", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      ENTRA_IDENTITY_MODEL: undefined,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": "fugue-agent-ops" }),
    });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "identity-model-missing" }, { kind: "agent-identity-missing", agentClientIds: ["fugue-agent-ops"] }],
    });
    expectNothingBuilt(booted);
  });

  test("AS-013: a complete, consistent Entra leg boots", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG });
    expect(booted.result.ok).toBe(true);
    expect(booted.connects).toBe(1);
    expect(existsSync(booted.socket)).toBe(true);
  });
});

describe("createHost — ENTRA_CLIENT_ID was removed (refused by name, every leg state)", () => {
  test.each([
    ["with nothing else set", {}],
    ["beside a partial leg", { ENTRA_TENANT_ID: TENANT }],
    ["beside a complete leg", ENTRA_LEG],
  ])("ENTRA_CLIENT_ID %s refuses the boot with a migration hint", async (_case, leg) => {
    const booted = await boot({ ...BROKERED, ...leg, ENTRA_CLIENT_ID: "fugue-agents" });
    const error = refusalOf(booted);
    if (error.kind !== "identity-config-invalid") throw new Error(`expected identity-config-invalid, got ${error.kind}`);
    expect(error.faults).toEqual([
      { kind: "removed-key", key: "ENTRA_CLIENT_ID", replacement: expect.stringContaining("ENTRA_IDENTITY_MODEL") },
    ]);
    const line = formatHostError(error);
    expect(line).toContain("ENTRA_CLIENT_ID");
    expect(line).toContain("ENTRA_AGENT_IDENTITIES");
    expect(line).not.toContain("fugue-agents");
    expectNothingBuilt(booted);
  });
});

describe("createHost — an unconfigured or partial Entra leg stays dark with one actionable warning (AS-013, NFR-020)", () => {
  test("AS-013: no ENTRA_* key boots dark with one warning naming both missing presence keys", async () => {
    const booted = await boot(BROKERED);
    expect(booted.result.ok).toBe(true);
    const warnings = legWarnings(booted);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("ENTRA_TENANT_ID");
    expect(warnings[0]?.msg).toContain("ENTRA_AGENT_IDENTITIES");
  });

  test("AS-013: only ENTRA_TENANT_ID boots dark with one warning naming the missing ENTRA_AGENT_IDENTITIES", async () => {
    const booted = await boot({ ...BROKERED, ENTRA_TENANT_ID: TENANT, ENTRA_IDENTITY_MODEL: "agent-id" });
    expect(booted.result.ok).toBe(true);
    const warnings = legWarnings(booted);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("ENTRA_AGENT_IDENTITIES");
    expect(warnings[0]?.msg).toContain("ENTRA_IDENTITY_MODEL");
    expect(warnings[0]?.msg).not.toContain(TENANT);
  });

  test("AS-013: only ENTRA_AGENT_IDENTITIES boots dark, naming the missing ENTRA_TENANT_ID, and is never refused for an unmapped identity", async () => {
    const booted = await boot({
      ...BROKERED,
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ "fugue-agent-unmapped": MAIL_ENTRA }),
    });
    expect(booted.result.ok).toBe(true);
    const warnings = legWarnings(booted);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("ENTRA_TENANT_ID");
  });
});

describe("createHost — an unbrokered host names the identity keys it ignores (NFR-020)", () => {
  test("AS-013: no REALM_JWT_ISSUER with a complete Entra leg boots unbrokered with one warning naming every ignored key", async () => {
    const booted = await boot({ AGENT_CLIENT_MAP: BROKERED.AGENT_CLIENT_MAP, ...ENTRA_LEG });
    expect(booted.result.ok).toBe(true);
    expect(legWarnings(booted)).toHaveLength(0);
    const ignored = booted.logs.filter((l) => l.level === "warn" && l.msg.includes("REALM_JWT_ISSUER is unset"));
    expect(ignored).toHaveLength(1);
    for (const key of ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES", "ENTRA_IDENTITY_MODEL", "ENTRA_BLUEPRINT_CLIENT_ID"]) {
      expect(ignored[0]?.msg).toContain(key);
    }
    for (const value of [TENANT, BLUEPRINT, MAIL_ENTRA]) expect(ignored[0]?.msg).not.toContain(value);
  });

  test("an unbrokered host with no identity key warns nothing about identity", async () => {
    const booted = await boot({ AGENT_CLIENT_MAP: BROKERED.AGENT_CLIENT_MAP });
    expect(booted.result.ok).toBe(true);
    expect(booted.logs.some((l) => l.msg.includes("REALM_JWT_ISSUER is unset"))).toBe(false);
  });
});

describe("createHost — the capability catalog is booted before the identity topology", () => {
  test("a refused capability catalog is the boot's refusal even when the identity topology is refused too", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, ENTRA_IDENTITY_MODEL: undefined }, { capabilityCatalog: null });
    expect(refusalOf(booted).kind).toBe("capability-catalog-invalid");
    expectNothingBuilt(booted);
  });

  test("a refused capability catalog stops a boot whose identity topology is sound", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG }, { capabilityCatalog: null });
    expect(refusalOf(booted).kind).toBe("capability-catalog-invalid");
    expectNothingBuilt(booted);
  });
});
