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
 * with one warning naming the missing key, and a second one when
 * CAPABILITY_AUTHORITY marks a capability delegated (ADR-0133).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { formatHostError } from "../domain/host-error.js";
import {
  type Boot,
  bootHarness,
  ENTRA_BLUEPRINT as BLUEPRINT,
  expectRefusedBeforeBuild,
  getAsAdmin,
  MAIL_AGENT as MAIL,
  MAIL_CAPABILITY,
  MAIL_DAG,
  MAIL_ENTRA,
  mailDagLoader,
  REALM_ISSUER as ISSUER,
  refusalOf,
} from "./fixtures/boot-harness.js";

const harness = bootHarness("fugue-boot-identity");
afterEach(harness.teardown);

const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";

/** A brokered deployment: the realm, the Keycloak leg and one mapped agent client. */
const BROKERED = {
  REALM_JWT_ISSUER: ISSUER,
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL]: { clientId: MAIL, clientSecret: "realm-secret" } }),
  AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL }),
};

/** A configured, complete agent-id Entra leg for that agent client. */
const ENTRA_LEG = {
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }),
  ENTRA_IDENTITY_MODEL: "agent-id",
  ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: BLUEPRINT }),
};

/** Boot over `env` (and a data capability catalog, when handed one). */
const boot = (env: Readonly<Record<string, string | undefined>>, catalog: { readonly capabilityCatalog?: unknown } = {}): Promise<Boot> =>
  harness.boot({ env, ...catalog });

const legWarnings = (booted: Boot) =>
  booted.logs.filter((l) => l.level === "warn" && l.msg.includes("authority leg(s) not wired"));

describe("createHost — a configured Entra leg must declare its identity model (AS-033, FR-019)", () => {
  test("AS-033: a configured leg without ENTRA_IDENTITY_MODEL refuses to boot with an actionable error: there is no default model", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, ENTRA_IDENTITY_MODEL: undefined, ENTRA_AGENT_BLUEPRINTS: undefined });
    const error = refusalOf(booted);
    expect(error).toEqual({ kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing" }] });
    const line = formatHostError(error);
    expect(line).toContain("ENTRA_IDENTITY_MODEL");
    expect(line).toContain("agent-id");
    expect(line).toContain("app-registration");
    expectRefusedBeforeBuild(booted);
  });

  test("AS-033: an unknown identity model refuses to boot, naming the value given", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, ENTRA_IDENTITY_MODEL: "per-tenant" });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "identity-model-unknown", value: "per-tenant" }],
    });
    expect(formatHostError(error)).toContain("'per-tenant'");
    expectRefusedBeforeBuild(booted);
  });

  test("AS-033: an unbrokered host with a configured leg and no model is refused too", async () => {
    const booted = await boot({ ...ENTRA_LEG, AGENT_CLIENT_MAP: BROKERED.AGENT_CLIENT_MAP, ENTRA_IDENTITY_MODEL: undefined, ENTRA_AGENT_BLUEPRINTS: undefined });
    expect(refusalOf(booted)).toEqual({ kind: "identity-config-invalid", faults: [{ kind: "identity-model-missing" }] });
    expectRefusedBeforeBuild(booted);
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
    expect<unknown>(error).toEqual({
      kind: "identity-config-invalid",
      faults: [
        { kind: "agent-identity-missing", agentClientIds: ["fugue-agent-crm", "fugue-agent-ops"] },
        // Under agent-id each also lacks its own blueprint.
        { kind: "blueprint-missing", agentClientIds: ["fugue-agent-crm", "fugue-agent-ops"] },
      ],
    });
    const line = formatHostError(error);
    expect(line).toContain("'fugue-agent-crm'");
    expect(line).toContain("'fugue-agent-ops'");
    expect(line).not.toContain(`'${MAIL}'`);
    expectRefusedBeforeBuild(booted);
  });

  test("AS-013: under app-registration too", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      ENTRA_IDENTITY_MODEL: "app-registration",
      ENTRA_AGENT_BLUEPRINTS: undefined,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": "fugue-agent-ops" }),
    });
    expect<unknown>(refusalOf(booted)).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "agent-identity-missing", agentClientIds: ["fugue-agent-ops"] }],
    });
    expectRefusedBeforeBuild(booted);
  });

  test("NFR-011: under agent-id two agent clients sharing one blueprint refuse the boot, naming the blueprint and both", async () => {
    const OPS = "fugue-agent-ops";
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": OPS }),
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA, [OPS]: "d4c3b2a1-6f5e-4b7a-8d9c-5c4b3a2f1e0d" }),
      ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: BLUEPRINT, [OPS]: BLUEPRINT }),
    });
    const error = refusalOf(booted);
    expect<unknown>(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "blueprint-shared", entraClientId: BLUEPRINT, agentClientIds: [MAIL, OPS] }],
    });
    const line = formatHostError(error);
    expect(line).toContain(BLUEPRINT);
    expect(line).toContain(`'${MAIL}'`);
    expect(line).toContain(`'${OPS}'`);
    expectRefusedBeforeBuild(booted);
  });

  test("AS-013: every offender of a misconfigured leg is named in one refusal, not the first", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      ENTRA_IDENTITY_MODEL: undefined,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": "fugue-agent-ops" }),
    });
    const error = refusalOf(booted);
    expect<unknown>(error).toEqual({
      kind: "identity-config-invalid",
      faults: [{ kind: "identity-model-missing" }, { kind: "agent-identity-missing", agentClientIds: ["fugue-agent-ops"] }],
    });
    expectRefusedBeforeBuild(booted);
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
    expectRefusedBeforeBuild(booted);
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
    for (const key of ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES", "ENTRA_IDENTITY_MODEL", "ENTRA_AGENT_BLUEPRINTS"]) {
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
    expectRefusedBeforeBuild(booted);
  });

  test("a refused capability catalog stops a boot whose identity topology is sound", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG }, { capabilityCatalog: null });
    expect(refusalOf(booted).kind).toBe("capability-catalog-invalid");
    expectRefusedBeforeBuild(booted);
  });
});

// ── CAPABILITY_AUTHORITY (ADR-0108) ──────────────────────────────────────────

/** The delegation leg, complete. */
const DELEGATION_LEG = {
  DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(7)).toString("base64") } }),
  DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
  DELEGATED_SCOPE: "access_agent",
};

const MAIL_DELEGATED = JSON.stringify({ [MAIL_CAPABILITY]: { authority: "delegated", permissions: ["Mail.Send"] } });

describe("createHost — CAPABILITY_AUTHORITY changes how a capability is authorized, at boot (ADR-0108)", () => {
  test.each([
    ["the delegation leg is dark", {}, "DELEGATED_CUSTODY_KEYS, DELEGATED_CLIENT_APPS, DELEGATED_SCOPE"],
    ["DELEGATED_SCOPE is unset to stop delegation", { ...DELEGATION_LEG, DELEGATED_SCOPE: undefined }, "DELEGATED_SCOPE"],
    ["ENTRA_AGENT_IDENTITIES is unset (the kill switch)", { ...DELEGATION_LEG, ENTRA_AGENT_IDENTITIES: undefined }, "ENTRA_AGENT_IDENTITIES"],
    ["ENTRA_TENANT_ID is unset (the kill switch)", { ...DELEGATION_LEG, ENTRA_TENANT_ID: undefined }, "ENTRA_TENANT_ID"],
  ])("ADR-0133: a capability marked delegated while %s boots with one warning, and the manifest still says delegated and unconfigured", async (_case, change, missing) => {
    const booted = await harness.boot({
      env: { ...BROKERED, ...ENTRA_LEG, ...change, CAPABILITY_AUTHORITY: MAIL_DELEGATED },
      loader: mailDagLoader().loader,
    });
    expect(booted.result.ok).toBe(true);
    const warnings = booted.logs.filter((l) => l.level === "warn" && l.msg.includes("this host does not delegate"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain(`CAPABILITY_AUTHORITY marks ${MAIL_CAPABILITY} delegated`);
    expect(warnings[0]?.msg).toContain(`(set ${missing} to delegate)`);

    const res = await getAsAdmin(booted, `/dags/${MAIL_DAG}/manifest`);
    expect(res.status).toBe(200);
    const manifest: unknown = await res.json();
    // Still delegated: a capability never falls back to the agent's own authority.
    expect(manifest).toMatchObject({
      authority: {
        capabilities: [{ capability: MAIL_CAPABILITY, mode: "delegated" }],
        delegatedHeader: { kind: "delegation-unconfigured" },
      },
    });
  });

  test("an override the catalog cannot take refuses to boot as capability-catalog-invalid, before the identity topology", async () => {
    const booted = await boot({
      ...BROKERED,
      ...ENTRA_LEG,
      ENTRA_IDENTITY_MODEL: undefined,
      CAPABILITY_AUTHORITY: JSON.stringify({ "msgraph:files.read": { authority: "app" }, [MAIL_CAPABILITY]: { authority: "app", resource: "dynamics" } }),
    });
    expect(refusalOf(booted)).toEqual({
      kind: "capability-catalog-invalid",
      faults: [
        { kind: "override-uncatalogued", capability: "msgraph:files.read" },
        { kind: "override-field-forbidden", capability: MAIL_CAPABILITY },
      ],
    });
    expectRefusedBeforeBuild(booted);
  });

  test("an app override needs no delegation: the host boots", async () => {
    const booted = await boot({ ...BROKERED, ...ENTRA_LEG, CAPABILITY_AUTHORITY: JSON.stringify({ [MAIL_CAPABILITY]: { authority: "app" } }) });
    expect(booted.result.ok).toBe(true);
    expect(existsSync(booted.socket)).toBe(true);
  });

  test("an unbrokered host boots, warning that it ignores CAPABILITY_AUTHORITY, even when it marks a capability delegated", async () => {
    const booted = await boot({ CAPABILITY_AUTHORITY: MAIL_DELEGATED });
    expect(booted.result.ok).toBe(true);
    const ignored = booted.logs.filter((l) => l.level === "warn" && l.msg.includes("ignoring CAPABILITY_AUTHORITY"));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]?.msg).not.toContain("Mail.Send");
  });

  test("a delegating host boots with the override, and the manifest publishes the capability delegated with its permissions", async () => {
    const booted = await harness.boot({
      env: { ...BROKERED, ...ENTRA_LEG, ...DELEGATION_LEG, CAPABILITY_AUTHORITY: MAIL_DELEGATED },
      loader: mailDagLoader().loader,
    });
    expect(booted.result.ok).toBe(true);
    const res = await getAsAdmin(booted, `/dags/${MAIL_DAG}/manifest`);
    expect(res.status).toBe(200);
    const manifest: unknown = await res.json();
    expect(manifest).toMatchObject({
      authority: {
        kind: "brokered",
        capabilities: [{ capability: MAIL_CAPABILITY, mode: "delegated", permissions: ["Mail.Send"] }],
        delegatedHeader: { kind: "required", header: "X-Fugue-Delegated-Authorization" },
      },
    });
  });
});
