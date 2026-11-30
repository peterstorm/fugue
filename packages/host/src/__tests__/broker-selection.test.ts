/**
 * Boot-time capability-broker selection (host.ts `selectCapabilityBroker`,
 * review C7.5).
 *
 * The seam review C1 lived in: config → broker selection, the
 * `AGENT_CLIENT_SCOPES` → `assignedScopes` closure, and the unwired
 * fail-closed endpoints. Pins:
 *   - `REALM_JWT_ISSUER` unset → NO broker (the zero-regression static path).
 *   - `REALM_JWT_ISSUER` set → live broker whose policy gate is driven by
 *     `AGENT_CLIENT_SCOPES`: an unassigned scope is refused (`policy-refusal`),
 *     an assigned scope reaches the unwired token endpoint and surfaces
 *     `infra-unreachable` — never a silent success, never `missing-capability`.
 *   - The half-wired-verifier and empty-policy states are warned at selection.
 */

import { describe, it, expect } from "bun:test";
import { runId as makeRunId, nodeId as makeNodeId, dagId as makeDagId } from "@fuguejs/framework";
import type { Capability, Invocation, Tracer } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";
import { parseHostConfig } from "../domain/config.js";
import type { HostConfig } from "../domain/config.js";
import { brokeringOf, planAuthorityLegs } from "../domain/authority-legs.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../domain/capability-catalog.js";
import { selectCapabilityBroker } from "../host.js";

const passTracer: Tracer = { withSpan: async (_n, _t, fn) => fn() };

const collectLogs = () => {
  const logs: { level: string; msg: string }[] = [];
  const logger: LogPort = {
    info: (msg) => logs.push({ level: "info", msg }),
    warn: (msg) => logs.push({ level: "warn", msg }),
    error: (msg) => logs.push({ level: "error", msg }),
  };
  return { logger, logs };
};

const baseEnv = {
  DAGS_REPO_URL: "https://github.com/org/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "test-admin-token-long-enough",
  ANTHROPIC_API_KEY: "sk-ant-test-key",
};

const configFrom = (env: Record<string, string>): HostConfig => {
  const parsed = parseHostConfig({ ...baseEnv, ...env });
  if (!parsed.ok) throw new Error(`test config invalid: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
};

const bootCatalog = loadCapabilityCatalog(CAPABILITY_CATALOG);
if (!bootCatalog.ok) throw new Error("the code catalog must parse");
const CATALOG = bootCatalog.value;

const legsFor = (config: HostConfig, issuer: string | undefined = config.REALM_JWT_ISSUER) => {
  const legs = planAuthorityLegs(config, issuer);
  if (!legs.ok) throw new Error(`test legs refused: ${JSON.stringify(legs.error)}`);
  return legs.value;
};

/** Select exactly as createHost does: the legs planned once from the config, and the one BrokeringNow built from them (IN-21). */
const select = (config: HostConfig, logger: LogPort) => {
  const legs = legsFor(config);
  const brokering = brokeringOf(config.REALM_JWT_ISSUER, legs, CATALOG);
  return selectCapabilityBroker(config, legs, brokering, { tracer: passTracer, logger }, logger);
};

const invocationFor = (agentClientId: string): Invocation => ({
  origin: { kind: "agent", agentClientId },
  runId: makeRunId("run-boot"),
  dagId: makeDagId("dag-boot"),
  nodeId: makeNodeId("node-a"),
});

describe("selectCapabilityBroker (boot wiring, C7.5)", () => {
  it("returns undefined when REALM_JWT_ISSUER is unset — no minting authority, the static path", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({});
    const broker = select(config, logger);
    expect(broker).toBeUndefined();
    expect(logs.filter((l) => l.level === "warn")).toHaveLength(0);
  });

  it("selects the live broker when REALM_JWT_ISSUER is set, with assignedScopes derived from AGENT_CLIENT_SCOPES", async () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
    });
    const broker = select(config, logger);
    expect(broker).toBeDefined();
    if (!broker) return;

    // The broker claims the scope namespace for run-start validation.
    expect(broker.provides?.("msgraph:mail.send" as Capability)).toBe(true);
    expect(broker.provides?.("http" as Capability)).toBe(false);

    // The inbound USER JWT path is wired LIVE when REALM_JWT_ISSUER is set, so
    // the host must NOT emit the old (now-removed) "inbound JWT verifier is not
    // wired / user runs not acceptable" boot warning — that claim is false and
    // would mislead operators into thinking the user path is closed.
    expect(logs.some((l) => l.msg.includes("inbound JWT verifier is not wired"))).toBe(false);
    expect(logs.some((l) => l.msg.includes("user-initiated runs are not yet acceptable"))).toBe(false);

    // The ACCURATE AD-3 per-leg warning still fires: no Keycloak/Entra creds are
    // configured here, so those capability legs remain fail-closed-unwired.
    expect(
      logs.some((l) => l.level === "warn" && l.msg.includes("capability authority leg(s) not wired")),
    ).toBe(true);

    // A scope NOT in the policy fails closed at the local gate (no egress).
    const refused = await broker.mintFor(invocationFor("dag-other"), ["msgraph:mail.send" as Capability]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("policy-refusal");

    // An ASSIGNED scope passes the gate and hits the unwired token endpoint:
    // `infra-unreachable` (retriable), never a silent success and never
    // `missing-capability` — the fail-closed-unwired contract for this wave.
    const assigned = await broker.mintFor(invocationFor("dag-mail"), ["msgraph:mail.send" as Capability]);
    expect(assigned.ok).toBe(false);
    if (!assigned.ok) expect(assigned.error.kind).toBe("infra-unreachable");
  });

  it("warns once at selection when the scope policy is empty (all mints will fail closed)", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
    });
    const broker = select(config, logger);
    expect(broker).toBeDefined();
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("empty scope policy"))).toBe(true);
  });

  it("a USER-origin invocation reaches the agent's own client_credentials mint — no subject-token resolver, no exchange (INV-1, FR-003)", async () => {
    // The live broker is selected with no subject-token wiring at all: a user hop
    // mints the agent's own assertion, so the assigned scope reaches the unwired
    // Keycloak endpoint on the client_credentials hop (never a token-exchange hop,
    // never a local refusal for a missing user proof).
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
    });
    const broker = select(config, logger);
    expect(broker).toBeDefined();
    if (!broker) return;
    expect(logs.some((l) => l.msg.includes("subject-token"))).toBe(false);
    expect(logs.some((l) => l.msg.includes("RFC 8693"))).toBe(false);

    const result = await broker.mintFor(
      {
        origin: { kind: "user", sub: "user-abc", agentClientId: "dag-mail" },
        runId: makeRunId("run-user"),
        dagId: makeDagId("dag-boot"),
        nodeId: makeNodeId("node-a"),
      },
      ["msgraph:mail.send" as Capability],
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the unwired endpoint to fail closed");
    expect(result.error.kind).toBe("infra-unreachable");
    if (result.error.kind === "infra-unreachable") {
      expect(result.error.operation).toBe("mint");
      expect(result.error.hop).toBe("client-credentials");
    }
  });

  it("warns when AGENT_CLIENT_SCOPES is configured while REALM_JWT_ISSUER is unset — the policy is inert", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
    });
    const broker = select(config, logger);
    // No broker is selected (static path) …
    expect(broker).toBeUndefined();
    // … but the operator configured a scope policy that nothing will enforce —
    // surfaced once at boot rather than silently ignored.
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("inert"))).toBe(true);
  });
});

// ── AD-3 config-presence gating (FR-011, T3): live-vs-stub per leg, one warning ─

const credsFor = (clientId: string, secret = "sekret-value") =>
  JSON.stringify({ "dag-mail": { clientId, clientSecret: secret } });

// The Entra leg's presence keys and a complete app-registration directory for
// the one agent client these tests mint for.
const VALID_TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";
const WIRED_ENTRA = {
  AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": "dag-mail" }),
  ENTRA_TENANT_ID: VALID_TENANT,
  ENTRA_AGENT_IDENTITIES: JSON.stringify({ "dag-mail": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" }),
  ENTRA_IDENTITY_MODEL: "app-registration",
};

const unwiredLegWarnings = (logs: { level: string; msg: string }[]) =>
  logs.filter((l) => l.level === "warn" && l.msg.includes("authority leg(s) not wired"));

describe("selectCapabilityBroker — AD-3 config-presence gating (FR-011/SC-001)", () => {
  it("SC-001: no security config → no broker, NO unwired-leg warning (byte-identical baseline)", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({});
    const broker = select(config, logger);
    expect(broker).toBeUndefined();
    // The unwired-leg warning is leg-specific and must NOT fire on the no-config path.
    expect(unwiredLegWarnings(logs)).toHaveLength(0);
    // And no warnings at all on the pristine baseline.
    expect(logs.filter((l) => l.level === "warn")).toHaveLength(0);
  });

  it("BOTH legs unwired (realm issuer only) → exactly ONE unwired-leg warning naming both legs", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
    });
    select(config, logger);
    const warnings = unwiredLegWarnings(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    expect(warnings[0]?.msg).toContain("ENTRA_TENANT_ID");
    expect(warnings[0]?.msg).toContain("ENTRA_AGENT_IDENTITIES");
  });

  it("NFR-020: a partial Entra leg (tenant only) is dark: the one warning names the missing presence key", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
      ENTRA_TENANT_ID: VALID_TENANT,
    });
    expect(select(config, logger)).toBeDefined();
    const warnings = unwiredLegWarnings(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("ENTRA_AGENT_IDENTITIES");
    expect(warnings[0]?.msg).not.toContain(VALID_TENANT);
  });

  it("Keycloak and Entra wired with the delegation leg dark → ONE warning naming only the delegation keys", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
      ...WIRED_ENTRA,
    });
    expect(select(config, logger)).toBeDefined();
    const warnings = unwiredLegWarnings(logs);
    expect(warnings).toHaveLength(1);
    for (const key of ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"]) expect(warnings[0]?.msg).toContain(key);
    expect(warnings[0]?.msg).not.toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    expect(warnings[0]?.msg).not.toContain("ENTRA_TENANT_ID");
  });

  it("NFR-020: complete legs with no realm issuer select no broker and warn ONCE naming every ENTRA_*/DELEGATED_* key ignored", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
      ...WIRED_ENTRA,
      DELEGATED_SCOPE: "access_agent",
    });
    expect(select(config, logger)).toBeUndefined();
    expect(unwiredLegWarnings(logs)).toHaveLength(0);
    const warnings = logs.filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe(
      "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: ignoring ENTRA_TENANT_ID, " +
        "ENTRA_AGENT_IDENTITIES, ENTRA_IDENTITY_MODEL, DELEGATED_SCOPE (set REALM_JWT_ISSUER to use them)",
    );
    expect(warnings[0]?.msg).not.toContain(VALID_TENANT);
    expect(logs.every((l) => !l.msg.includes("sekret-value"))).toBe(true);
  });

  it("an unbrokered host with an inert scope policy and an identity key warns each once", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
      ENTRA_TENANT_ID: VALID_TENANT,
    });
    expect(select(config, logger)).toBeUndefined();
    const warnings = logs.filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(2);
    expect(warnings.filter((l) => l.msg.includes("inert"))).toHaveLength(1);
    expect(warnings.filter((l) => l.msg.includes("ignoring ENTRA_TENANT_ID"))).toHaveLength(1);
  });

  it("IN-21: the broker follows the BrokeringNow it is handed, never REALM_JWT_ISSUER: unbrokered with an issuer set selects none", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
    });
    const broker = selectCapabilityBroker(config, legsFor(config), { kind: "unbrokered" }, { tracer: passTracer, logger }, logger);
    expect(broker).toBeUndefined();
    expect(unwiredLegWarnings(logs)).toHaveLength(0);
  });

  it("IN-21: brokered with no issuer in the config still selects the live broker, gating against the BrokeringNow's catalog", async () => {
    const { logger } = collectLogs();
    const issuer = "https://kc.example.com/realms/fugue-platform";
    const config = configFrom({ AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }) });
    const legs = legsFor(config, issuer);
    const broker = selectCapabilityBroker(config, legs, brokeringOf(issuer, legs, CATALOG), { tracer: passTracer, logger }, logger);
    expect(broker).toBeDefined();
    if (!broker) return;
    expect(broker.provides?.("msgraph:mail.send" as Capability)).toBe(true);
    const refused = await broker.mintFor(invocationFor("dag-other"), ["msgraph:mail.send" as Capability]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("policy-refusal");
  });

  it("Keycloak wired, Entra unwired → exactly ONE warning naming only the Entra leg", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
    });
    select(config, logger);
    const warnings = unwiredLegWarnings(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).not.toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    expect(warnings[0]?.msg).toContain("ENTRA_TENANT_ID");
    // NFR-014: the secret never leaks into a boot log.
    expect(logs.every((l) => !l.msg.includes("sekret-value"))).toBe(true);
  });

  it("every leg wired, delegation included → NO unwired-leg warning at all", () => {
    const { logger, logs } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
      ...WIRED_ENTRA,
      DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 7).toString("base64") } }),
      DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
      DELEGATED_SCOPE: "access_agent",
    });
    const broker = select(config, logger);
    expect(broker).toBeDefined();
    expect(unwiredLegWarnings(logs)).toHaveLength(0);
  });

  it("FR-012: an un-granted scope is refused at the local gate with zero egress even when both legs are LIVE", async () => {
    const { logger } = collectLogs();
    const config = configFrom({
      REALM_JWT_ISSUER: "https://kc.example.com/realms/fugue-platform",
      AGENT_CLIENT_SCOPES: JSON.stringify({ "dag-mail": ["msgraph:mail.send"] }),
      KEYCLOAK_AGENT_CLIENT_CREDENTIALS: credsFor("kc-client"),
      ...WIRED_ENTRA,
    });
    const broker = select(config, logger);
    expect(broker).toBeDefined();
    if (!broker) return;
    // dag-other has no assigned scopes → refused BEFORE any egress. No live HTTP
    // is performed because the policy gate precedes the endpoint (the live legs
    // wrap the global fetch, which would throw/hang in this network-free test —
    // a policy-refusal proves the gate ran first).
    const refused = await broker.mintFor(invocationFor("dag-other"), ["msgraph:mail.send" as Capability]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("policy-refusal");
  });
});
