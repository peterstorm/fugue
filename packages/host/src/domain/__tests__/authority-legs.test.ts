/**
 * Tests for the identity topology (domain/authority-legs.ts): the deployment's
 * realm, Entra and delegation configuration parsed into wired or dark legs, or
 * into every named fault (AD-3, AS-013, AS-033, FR-019, NFR-020).
 *
 * Every config here comes through the production parser (`parseHostConfig`),
 * so a leg is planned from exactly what it hands the host.
 */

import { describe, it, expect } from "bun:test";
import type { Result } from "@fuguejs/framework";
import { parseDelegatedScope } from "../delegated-scope.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog, parseCapabilityName, type CapabilityName } from "../capability-catalog.js";
import {
  brokeringOf,
  delegatedAudienceFor,
  delegationOf,
  keycloakMissingOf,
  mintLegsOf,
  planAuthorityLegs,
  unbrokeredIdentityWarning,
  undelegatedOverridesWarning,
  unwiredLegsWarning,
} from "../authority-legs.js";
import type {
  AuthorityLegs,
  EntraClientId,
  EntraDirectory,
  EntraLeg,
  IdentityConfigFault,
} from "../run-authority-contract.js";
import { agentClientIdOf as agent, entraClient, entraTenant, hostConfigOf as configOf, unwrap } from "./fixtures.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
/** Each agent client's own Agent ID blueprint. */
const MAIL_BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const OPS_BLUEPRINT = "b2e3c4d5-6f70-4829-b0c1-d2e3f4a5b6c7";
const MAIL_ENTRA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const OPS_ENTRA = "d4c3b2a1-6f5e-4b7a-8d9c-5c4b3a2f1e0d";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const MAIL = "fugue-agent-mail";
const OPS = "fugue-agent-ops";
const CREDS = JSON.stringify({ [MAIL]: { clientId: "kc-client", clientSecret: "sekret-value" } });
const KEY_MATERIAL = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: KEY_MATERIAL } });

/** Two DAGs mapped to two agent clients. */
const MAPPED = { AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": OPS }) };
const IDENTITIES = JSON.stringify({ [MAIL]: MAIL_ENTRA, [OPS]: OPS_ENTRA });
const BLUEPRINTS = JSON.stringify({ [MAIL]: MAIL_BLUEPRINT, [OPS]: OPS_BLUEPRINT });

/** A configured, complete agent-id Entra leg with no delegation keys. */
const AGENT_ID_ENV = {
  ...MAPPED,
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: IDENTITIES,
  ENTRA_IDENTITY_MODEL: "agent-id",
  ENTRA_AGENT_BLUEPRINTS: BLUEPRINTS,
};

const APP_REGISTRATION_ENV = {
  ...MAPPED,
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: IDENTITIES,
  ENTRA_IDENTITY_MODEL: "app-registration",
};

const DELEGATION_ENV = {
  DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
  DELEGATED_CLIENT_APPS: CLIENT_APP,
  DELEGATED_SCOPE: "access_agent",
};

const faultsOf = <T>(r: Result<T, readonly IdentityConfigFault[]>): readonly IdentityConfigFault[] => {
  if (r.ok) throw new Error("expected the identity configuration to be refused");
  return r.error;
};

const legsOf = (env: Readonly<Record<string, string | undefined>>, issuer: string | undefined = ISSUER): AuthorityLegs =>
  unwrap(planAuthorityLegs(configOf(env), issuer));

/** A host with no realm issuer, so no token endpoint derives from one (`legsOf(env, undefined)` takes the default issuer). */
const issuerlessLegsOf = (env: Readonly<Record<string, string | undefined>>): AuthorityLegs =>
  unwrap(planAuthorityLegs(configOf(env), undefined));

const wiredEntra = (leg: EntraLeg): Extract<EntraLeg, { kind: "wired" }> => {
  if (leg.kind !== "wired") throw new Error(`expected a wired Entra leg, got ${JSON.stringify(leg)}`);
  return leg;
};

// ── The Keycloak leg ─────────────────────────────────────────────────────────

describe("planAuthorityLegs — the Keycloak leg is wired only by its own credentials and a token endpoint", () => {
  it("no credentials → unwired with the credentials absent and the endpoint set, naming the key that would wire it", () => {
    const leg = legsOf({}).keycloak;
    expect(leg).toEqual({ kind: "unwired", credentials: "absent", endpoint: "set" });
    expect(leg.kind === "unwired" && keycloakMissingOf(leg)).toEqual(["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"]);
  });

  it("credentials present → wired with the token URL derived from the issuer (a trailing slash dropped)", () => {
    expect(legsOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }, `${ISSUER}/`).keycloak).toEqual({
      kind: "wired",
      tokenUrl: `${ISSUER}/protocol/openid-connect/token`,
      credentials: { [MAIL]: { clientId: "kc-client", clientSecret: "sekret-value" } },
    });
  });

  it("an explicit KEYCLOAK_TOKEN_URL wins over the issuer-derived one", () => {
    const leg = legsOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, KEYCLOAK_TOKEN_URL: "https://kc.internal/token" }).keycloak;
    expect(leg.kind === "wired" && leg.tokenUrl).toBe("https://kc.internal/token");
  });

  it("credentials, but no issuer and no explicit token URL → unwired naming the token URL alone, never the credentials it holds", () => {
    const legs = unwrap(planAuthorityLegs(configOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }), undefined));
    expect(legs.keycloak).toEqual({ kind: "unwired", credentials: "set", endpoint: "absent" });
    expect(legs.keycloak.kind === "unwired" && keycloakMissingOf(legs.keycloak)).toEqual(["KEYCLOAK_TOKEN_URL"]);
  });

  it("neither credentials nor an endpoint → unwired naming both keys, the credentials first", () => {
    const leg = issuerlessLegsOf({}).keycloak;
    expect(leg).toEqual({ kind: "unwired", credentials: "absent", endpoint: "absent" });
    expect(leg.kind === "unwired" && keycloakMissingOf(leg)).toEqual(["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "KEYCLOAK_TOKEN_URL"]);
  });

  it("no issuer but an explicit token URL → wired against that URL", () => {
    const leg = unwrap(
      planAuthorityLegs(configOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, KEYCLOAK_TOKEN_URL: "https://kc.internal/token" }), undefined),
    ).keycloak;
    expect(leg.kind === "wired" && leg.tokenUrl).toBe("https://kc.internal/token");
  });
});

// ── Entra presence gating (NFR-020) ──────────────────────────────────────────

describe("planAuthorityLegs — the Entra leg is configured iff ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES are both set (NFR-020)", () => {
  it("no ENTRA_* key → dark, missing both presence keys, ignoring nothing", () => {
    expect(legsOf({}).entra).toEqual({ kind: "dark", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"], ignored: [] });
  });

  it("only the tenant → dark, missing the identities, the set tenant named as ignored", () => {
    expect(legsOf({ ENTRA_TENANT_ID: TENANT }).entra).toEqual({
      kind: "dark",
      missing: ["ENTRA_AGENT_IDENTITIES"],
      ignored: ["ENTRA_TENANT_ID"],
    });
  });

  it("only the identities → dark, missing the tenant", () => {
    expect(legsOf({ ...MAPPED, ENTRA_AGENT_IDENTITIES: IDENTITIES }).entra).toEqual({
      kind: "dark",
      missing: ["ENTRA_TENANT_ID"],
      ignored: ["ENTRA_AGENT_IDENTITIES"],
    });
  });

  it("a dark leg names every other set ENTRA_* and DELEGATED_* key as ignored, and is never refused for them", () => {
    const legs = legsOf({
      ENTRA_TENANT_ID: TENANT,
      ENTRA_IDENTITY_MODEL: "no-such-model",
      ENTRA_AGENT_BLUEPRINTS: BLUEPRINTS,
      ...DELEGATION_ENV,
      DELEGATED_CUSTODY_MAX_SEC: "999999999",
    });
    expect(legs.entra).toEqual({
      kind: "dark",
      missing: ["ENTRA_AGENT_IDENTITIES"],
      ignored: [
        "ENTRA_TENANT_ID",
        "ENTRA_IDENTITY_MODEL",
        "ENTRA_AGENT_BLUEPRINTS",
        "DELEGATED_CUSTODY_KEYS",
        "DELEGATED_CLIENT_APPS",
        "DELEGATED_SCOPE",
        "DELEGATED_CUSTODY_MAX_SEC",
      ],
    });
  });
});

// ── Configured Entra legs ────────────────────────────────────────────────────

describe("planAuthorityLegs — a configured, consistent Entra leg is wired with its directory", () => {
  it("agent-id → the directory carries the tenant and every mapped agent's own blueprint and agent identity", () => {
    const leg = wiredEntra(legsOf(AGENT_ID_ENV).entra);
    const expected: EntraDirectory = {
      model: "agent-id",
      tenant: entraTenant(TENANT),
      agents: new Map([
        [agent(MAIL), { blueprint: entraClient(MAIL_BLUEPRINT), identity: entraClient(MAIL_ENTRA) }],
        [agent(OPS), { blueprint: entraClient(OPS_BLUEPRINT), identity: entraClient(OPS_ENTRA) }],
      ]),
    };
    expect(leg.directory).toEqual(expected);
  });

  it("app-registration → the directory carries no blueprint", () => {
    const leg = wiredEntra(legsOf(APP_REGISTRATION_ENV).entra);
    const expected: EntraDirectory = {
      model: "app-registration",
      tenant: entraTenant(TENANT),
      agents: new Map([[agent(MAIL), entraClient(MAIL_ENTRA)], [agent(OPS), entraClient(OPS_ENTRA)]]),
    };
    expect(leg.directory).toEqual(expected);
  });

  it("GUIDs in either case read as one lowercase identity and one lowercase blueprint", () => {
    const leg = wiredEntra(
      legsOf({
        ...AGENT_ID_ENV,
        ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA.toUpperCase(), [OPS]: OPS_ENTRA }),
        ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: MAIL_BLUEPRINT.toUpperCase(), [OPS]: OPS_BLUEPRINT }),
      }).entra,
    );
    expect(leg.directory.agents.get(agent(MAIL))).toEqual({ blueprint: entraClient(MAIL_BLUEPRINT), identity: entraClient(MAIL_ENTRA) });
  });

  it("an upper-cased blueprint is the same blueprint: two agents sharing it in different cases are still refused", () => {
    const faults = faultsOf(
      planAuthorityLegs(
        configOf({ ...AGENT_ID_ENV, ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: MAIL_BLUEPRINT.toUpperCase(), [OPS]: MAIL_BLUEPRINT }) }),
        ISSUER,
      ),
    );
    expect(faults).toEqual([{ kind: "blueprint-shared", entraClientId: MAIL_BLUEPRINT, agentClientIds: [agent(MAIL), agent(OPS)] }]);
  });

  it("no delegation key set → the delegation leg is dark naming all three keys", () => {
    expect(wiredEntra(legsOf(AGENT_ID_ENV).entra).delegation).toEqual({
      kind: "dark",
      missing: ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
    });
  });

  it("a partial delegation leg is dark naming every unset key, never defaulted (D4)", () => {
    expect(wiredEntra(legsOf({ ...AGENT_ID_ENV, DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS }).entra).delegation).toEqual({
      kind: "dark",
      missing: ["DELEGATED_CLIENT_APPS", "DELEGATED_SCOPE"],
    });
    expect(wiredEntra(legsOf({ ...AGENT_ID_ENV, DELEGATED_SCOPE: "access_agent" }).entra).delegation).toEqual({
      kind: "dark",
      missing: ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS"],
    });
  });

  it("all three delegation keys → wired with the keyring, the configured clients and scope and the default custody max", () => {
    const delegation = wiredEntra(
      legsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV, DELEGATED_CLIENT_APPS: `${CLIENT_APP},${MAIL_ENTRA}` }).entra,
    ).delegation;
    if (delegation.kind !== "wired") throw new Error("expected a wired delegation leg");
    expect<string>(delegation.keys.active.kid).toBe("k1");
    expect(delegation.keys.active.key).toEqual(new Uint8Array(32).fill(7));
    expect(delegation.keys.retired.size).toBe(0);
    expect<ReadonlySet<EntraClientId>>(delegation.clients).toEqual(new Set([CLIENT_APP, MAIL_ENTRA].map(entraClient)));
    expect(delegation.scope).toBe(unwrap(parseDelegatedScope("access_agent")));
    expect<number>(delegation.maxSec).toBe(604_800);
  });
});

// ── The custody max (FR-017) ─────────────────────────────────────────────────

describe("planAuthorityLegs — the custody max is resolved once, bounded by HITL_RUN_TTL_SEC", () => {
  const maxSecOf = (env: Readonly<Record<string, string>>): number => {
    const delegation = wiredEntra(legsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV, ...env }).entra).delegation;
    if (delegation.kind !== "wired") throw new Error("expected a wired delegation leg");
    return delegation.maxSec;
  };

  it("unset with the default HITL_RUN_TTL_SEC → 604800", () => {
    expect(maxSecOf({})).toBe(604_800);
  });

  it("unset with HITL_RUN_TTL_SEC=86400 → 86400 (the default never exceeds the run TTL)", () => {
    expect(maxSecOf({ HITL_RUN_TTL_SEC: "86400" })).toBe(86_400);
  });

  it("an explicit 3600 → 3600", () => {
    expect(maxSecOf({ DELEGATED_CUSTODY_MAX_SEC: "3600" })).toBe(3600);
  });

  it("equal to HITL_RUN_TTL_SEC is accepted", () => {
    expect(maxSecOf({ HITL_RUN_TTL_SEC: "86400", DELEGATED_CUSTODY_MAX_SEC: "86400" })).toBe(86_400);
  });

  it("HITL_RUN_TTL_SEC + 1 → custody-max-exceeds-run-ttl naming both values", () => {
    const faults = faultsOf(
      planAuthorityLegs(
        configOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV, HITL_RUN_TTL_SEC: "86400", DELEGATED_CUSTODY_MAX_SEC: "86401" }),
        ISSUER,
      ),
    );
    expect(faults).toEqual([{ kind: "custody-max-exceeds-run-ttl", maxSec: 86_401, runTtlSec: 86_400 }]);
  });

  it("an excessive max on a dark delegation leg is not refused: only a configured leg produces faults", () => {
    const legs = legsOf({ ...AGENT_ID_ENV, HITL_RUN_TTL_SEC: "86400", DELEGATED_CUSTODY_MAX_SEC: "86401" });
    expect(wiredEntra(legs.entra).delegation.kind).toBe("dark");
  });
});

// ── Refusals: every seeded misconfiguration names its offender (SC-013) ──────

describe("planAuthorityLegs — a configured Entra leg must be complete and consistent (AS-013, AS-033, FR-019)", () => {
  const refusedWith = (env: Readonly<Record<string, string | undefined>>): readonly IdentityConfigFault[] =>
    faultsOf(planAuthorityLegs(configOf(env), ISSUER));

  it("AS-033: a configured leg without ENTRA_IDENTITY_MODEL is refused: there is no default model", () => {
    expect(refusedWith({ ...AGENT_ID_ENV, ENTRA_IDENTITY_MODEL: undefined, ENTRA_AGENT_BLUEPRINTS: undefined })).toEqual([
      { kind: "identity-model-missing" },
    ]);
  });

  it("AS-033: an unknown model is refused, naming the value given", () => {
    expect(refusedWith({ ...AGENT_ID_ENV, ENTRA_IDENTITY_MODEL: "per-tenant" })).toEqual([
      { kind: "identity-model-unknown", value: "per-tenant" },
    ]);
  });

  it("agent-id without ENTRA_AGENT_BLUEPRINTS is refused blueprint-missing, naming every mapped agent client", () => {
    expect(refusedWith({ ...AGENT_ID_ENV, ENTRA_AGENT_BLUEPRINTS: undefined })).toEqual([
      { kind: "blueprint-missing", agentClientIds: [agent(MAIL), agent(OPS)] },
    ]);
  });

  it("agent-id: a mapped agent client without its own blueprint is refused blueprint-missing, naming it", () => {
    expect(refusedWith({ ...AGENT_ID_ENV, ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: MAIL_BLUEPRINT }) })).toEqual([
      { kind: "blueprint-missing", agentClientIds: [agent(OPS)] },
    ]);
  });

  it("agent-id: a blueprint for an agent client no DAG maps is refused blueprint-orphan", () => {
    const env = {
      ...AGENT_ID_ENV,
      ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: MAIL_BLUEPRINT, [OPS]: OPS_BLUEPRINT, "fugue-agent-gone": CLIENT_APP }),
    };
    expect(refusedWith(env)).toEqual([{ kind: "blueprint-orphan", agentClientIds: ["fugue-agent-gone"] }]);
  });

  it("NFR-011: one blueprint shared by two agent clients is refused blueprint-shared, naming both", () => {
    const env = { ...AGENT_ID_ENV, ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [OPS]: MAIL_BLUEPRINT, [MAIL]: MAIL_BLUEPRINT }) };
    expect(refusedWith(env)).toEqual([
      { kind: "blueprint-shared", entraClientId: MAIL_BLUEPRINT, agentClientIds: [agent(MAIL), agent(OPS)] },
    ]);
  });

  it("agent-id: identity and blueprint faults are reported together, identities first", () => {
    const env = {
      ...AGENT_ID_ENV,
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA }),
      ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [MAIL]: MAIL_BLUEPRINT, [OPS]: MAIL_BLUEPRINT }),
    };
    expect(refusedWith(env)).toEqual([
      { kind: "agent-identity-missing", agentClientIds: [agent(OPS)] },
      { kind: "blueprint-shared", entraClientId: MAIL_BLUEPRINT, agentClientIds: [agent(MAIL), agent(OPS)] },
    ]);
  });

  it("app-registration with ENTRA_AGENT_BLUEPRINTS is refused blueprint-forbidden", () => {
    expect(refusedWith({ ...APP_REGISTRATION_ENV, ENTRA_AGENT_BLUEPRINTS: BLUEPRINTS })).toEqual([
      { kind: "blueprint-forbidden", model: "app-registration" },
    ]);
  });

  it("AS-013: every mapped agent client without an Entra identity is named, not the first", () => {
    const env = {
      ...AGENT_ID_ENV,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": OPS, "z-dag": "fugue-agent-z", "a-dag": "fugue-agent-a" }),
    };
    expect(refusedWith(env)).toEqual([
      { kind: "agent-identity-missing", agentClientIds: [agent("fugue-agent-a"), agent("fugue-agent-z")] },
      // Under agent-id each also lacks its own blueprint.
      { kind: "blueprint-missing", agentClientIds: [agent("fugue-agent-a"), agent("fugue-agent-z")] },
    ]);
  });

  it("AS-013: under either model, an agent client mapped by two DAGs is named once", () => {
    const env = {
      ...APP_REGISTRATION_ENV,
      AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL, "ops-dag": OPS, "x-dag": "fugue-agent-x", "y-dag": "fugue-agent-x" }),
    };
    expect(refusedWith(env)).toEqual([{ kind: "agent-identity-missing", agentClientIds: [agent("fugue-agent-x")] }]);
  });

  it("an Entra identity for an agent client no DAG maps is refused agent-identity-orphan", () => {
    const env = { ...AGENT_ID_ENV, AGENT_CLIENT_MAP: JSON.stringify({ "mail-dag": MAIL }) };
    expect(refusedWith(env)).toEqual([
      { kind: "agent-identity-orphan", agentClientIds: [OPS] },
      { kind: "blueprint-orphan", agentClientIds: [OPS] },
    ]);
  });

  it("one Entra identity shared by two agent clients is refused agent-identity-shared, naming both", () => {
    const env = { ...AGENT_ID_ENV, ENTRA_AGENT_IDENTITIES: JSON.stringify({ [OPS]: MAIL_ENTRA, [MAIL]: MAIL_ENTRA }) };
    expect(refusedWith(env)).toEqual([
      { kind: "agent-identity-shared", entraClientId: MAIL_ENTRA, agentClientIds: [agent(MAIL), agent(OPS)] },
    ]);
  });

  it("every fault of the configuration is returned, in one list", () => {
    const env = {
      ...MAPPED,
      ENTRA_CLIENT_ID: "fugue-agents",
      ENTRA_TENANT_ID: TENANT,
      ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL]: MAIL_ENTRA, "fugue-agent-gone": MAIL_ENTRA }),
      ...DELEGATION_ENV,
      HITL_RUN_TTL_SEC: "600",
      DELEGATED_CUSTODY_MAX_SEC: "601",
    };
    expect(refusedWith(env)).toEqual([
      { kind: "removed-key", key: "ENTRA_CLIENT_ID", replacement: expect.stringContaining("ENTRA_IDENTITY_MODEL") },
      { kind: "identity-model-missing" },
      { kind: "agent-identity-missing", agentClientIds: [agent(OPS)] },
      { kind: "agent-identity-orphan", agentClientIds: ["fugue-agent-gone"] },
      { kind: "agent-identity-shared", entraClientId: MAIL_ENTRA, agentClientIds: [agent("fugue-agent-gone"), agent(MAIL)] },
      { kind: "custody-max-exceeds-run-ttl", maxSec: 601, runTtlSec: 600 },
    ]);
  });
});

describe("planAuthorityLegs — ENTRA_CLIENT_ID was removed and is refused by name in every leg state", () => {
  const removed = (env: Readonly<Record<string, string>>): readonly IdentityConfigFault[] =>
    faultsOf(planAuthorityLegs(configOf({ ...env, ENTRA_CLIENT_ID: "fugue-agents" }), ISSUER));

  it("with nothing else set (the leg would otherwise be dark)", () => {
    const [fault] = removed({});
    expect(fault).toEqual({ kind: "removed-key", key: "ENTRA_CLIENT_ID", replacement: expect.any(String) });
    if (fault?.kind !== "removed-key") throw new Error("expected removed-key");
    expect(fault.replacement).toContain("ENTRA_IDENTITY_MODEL");
    expect(fault.replacement).toContain("ENTRA_AGENT_IDENTITIES");
  });

  it("beside a partial leg", () => {
    expect(removed({ ENTRA_TENANT_ID: TENANT }).map((f) => f.kind)).toEqual(["removed-key"]);
  });

  it("beside a complete leg", () => {
    expect(removed(AGENT_ID_ENV).map((f) => f.kind)).toEqual(["removed-key"]);
  });

  it("on an unbrokered host too", () => {
    expect(faultsOf(planAuthorityLegs(configOf({ ENTRA_CLIENT_ID: "x" }), undefined))).toEqual([
      { kind: "removed-key", key: "ENTRA_CLIENT_ID", replacement: expect.any(String) },
    ]);
  });
});

// ── delegationOf ─────────────────────────────────────────────────────────────

describe("delegationOf — the one parse of whether a host delegates", () => {
  it("a dark Entra leg → unavailable, naming the Entra leg's missing keys", () => {
    expect(delegationOf(legsOf({ ENTRA_TENANT_ID: TENANT, ...DELEGATION_ENV }).entra)).toEqual({
      kind: "unavailable",
      missing: ["ENTRA_AGENT_IDENTITIES"],
    });
  });

  it("a wired Entra leg with a dark delegation leg → unavailable, naming the unset delegation keys", () => {
    expect(delegationOf(legsOf({ ...AGENT_ID_ENV, DELEGATED_SCOPE: "access_agent" }).entra)).toEqual({
      kind: "unavailable",
      missing: ["DELEGATED_CUSTODY_KEYS", "DELEGATED_CLIENT_APPS"],
    });
  });

  it("both legs wired → delegating, carrying the very directory and delegation leg it was given", () => {
    const entra = wiredEntra(legsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV }).entra);
    const delegation = delegationOf(entra);
    if (delegation.kind !== "delegating") throw new Error(`expected delegating, got ${JSON.stringify(delegation)}`);
    expect<unknown>(delegation.leg).toEqual(entra);
    expect(delegation.leg.directory).toBe(entra.directory);
    expect<unknown>(delegation.leg.delegation).toBe(entra.delegation);
  });
});

// ── delegatedAudienceFor (INV-5 owner) ───────────────────────────────────────

describe("delegatedAudienceFor — the one source of the delegated audience (INV-5)", () => {
  const directoryOf = (env: Readonly<Record<string, string>>): EntraDirectory => wiredEntra(legsOf(env).entra).directory;

  it("agent-id → each agent's own blueprint, never another agent's", () => {
    const directory = directoryOf(AGENT_ID_ENV);
    expect(delegatedAudienceFor(directory, agent(MAIL))).toEqual({ ok: true, value: entraClient(MAIL_BLUEPRINT) });
    expect(delegatedAudienceFor(directory, agent(OPS))).toEqual({ ok: true, value: entraClient(OPS_BLUEPRINT) });
  });

  it("app-registration → the agent's own app id", () => {
    const directory = directoryOf(APP_REGISTRATION_ENV);
    expect(delegatedAudienceFor(directory, agent(MAIL))).toEqual({ ok: true, value: entraClient(MAIL_ENTRA) });
    expect(delegatedAudienceFor(directory, agent(OPS))).toEqual({ ok: true, value: entraClient(OPS_ENTRA) });
  });

  it("an agent absent from the directory → Err(agent-unmapped) under both models, never a default", () => {
    for (const env of [AGENT_ID_ENV, APP_REGISTRATION_ENV]) {
      expect(delegatedAudienceFor(directoryOf(env), agent("fugue-agent-gone"))).toEqual({
        ok: false,
        error: { kind: "agent-unmapped", agentClientId: agent("fugue-agent-gone") },
      });
    }
  });
});

// ── mintLegsOf ───────────────────────────────────────────────────────────────

describe("mintLegsOf — THE dark-leg rule: wired iff both legs are", () => {
  it("both legs wired → wired, carrying both legs", () => {
    const legs = legsOf({ ...AGENT_ID_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS });
    expect<unknown>(mintLegsOf(legs)).toEqual({ kind: "wired", keycloak: legs.keycloak, entra: legs.entra });
  });

  it("both dark → dark, naming every missing key of both legs", () => {
    expect(mintLegsOf(legsOf({}))).toEqual({
      kind: "dark",
      missing: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"],
    });
  });

  it("only Keycloak dark → dark, naming its key alone", () => {
    expect(mintLegsOf(legsOf(AGENT_ID_ENV))).toEqual({ kind: "dark", missing: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
  });

  it("only Entra dark → dark, naming its missing key alone", () => {
    expect(mintLegsOf(legsOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ENTRA_TENANT_ID: TENANT }))).toEqual({
      kind: "dark",
      missing: ["ENTRA_AGENT_IDENTITIES"],
    });
  });

  it("credentials with no token endpoint → dark naming KEYCLOAK_TOKEN_URL, not the credentials that are set", () => {
    expect(mintLegsOf(issuerlessLegsOf({ ...AGENT_ID_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }))).toEqual({
      kind: "dark",
      missing: ["KEYCLOAK_TOKEN_URL"],
    });
  });
});

// ── brokeringOf (IN-21) ──────────────────────────────────────────────────────

describe("brokeringOf — the one owner of 'is this host brokering'", () => {
  const catalog = unwrap(loadCapabilityCatalog(CAPABILITY_CATALOG));

  it("no realm issuer → unbrokered, carrying no leg", () => {
    expect(brokeringOf(undefined, legsOf(AGENT_ID_ENV), catalog)).toEqual({ kind: "unbrokered" });
  });

  it("a realm issuer → brokered, carrying the catalog and the very Entra leg planned", () => {
    const legs = legsOf(AGENT_ID_ENV);
    const brokering = brokeringOf(ISSUER, legs, catalog);
    expect(brokering).toEqual({ kind: "brokered", catalog, entra: legs.entra });
    if (brokering.kind === "brokered") {
      expect(brokering.entra).toBe(legs.entra);
      expect(brokering.catalog).toBe(catalog);
    }
  });

  it("a realm issuer with a dark Entra leg → still brokered: the dark leg travels with it", () => {
    const legs = legsOf({});
    expect(brokeringOf(ISSUER, legs, catalog)).toEqual({ kind: "brokered", catalog, entra: legs.entra });
  });
});

// ── unwiredLegsWarning (NFR-020) ─────────────────────────────────────────────

describe("unwiredLegsWarning — one warning naming every dark leg by its keys, never a value (NFR-014, NFR-020)", () => {
  it("every leg wired, delegation included → no warning", () => {
    expect(
      unwiredLegsWarning(legsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS })),
    ).toBeUndefined();
  });

  it("no leg config → one warning naming both legs' keys", () => {
    const warning = unwiredLegsWarning(legsOf({}));
    expect(warning).toStartWith("capability authority leg(s) not wired");
    expect(warning).toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    expect(warning).toContain("ENTRA_TENANT_ID");
    expect(warning).toContain("ENTRA_AGENT_IDENTITIES");
  });

  it("credentials with no token endpoint → names KEYCLOAK_TOKEN_URL as the key to set, never the credentials", () => {
    const warning = unwiredLegsWarning(issuerlessLegsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }));
    expect(warning).toContain("(set KEYCLOAK_TOKEN_URL)");
    expect(warning).not.toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    expect(warning).not.toContain("sekret-value");
  });

  it("neither credentials nor an endpoint → names both Keycloak keys to set, the credentials first, and no value", () => {
    const warning = unwiredLegsWarning(issuerlessLegsOf({}));
    expect(warning).toContain("Keycloak agent mint (set KEYCLOAK_AGENT_CLIENT_CREDENTIALS, KEYCLOAK_TOKEN_URL)");
    for (const value of ["sekret-value", "kc-client", ISSUER, TENANT, KEY_MATERIAL, CLIENT_APP]) expect(warning).not.toContain(value);
  });

  it("a partial Entra leg → names the missing presence key and the ignored keys, never their values", () => {
    const warning = unwiredLegsWarning(
      legsOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ENTRA_TENANT_ID: TENANT, ENTRA_IDENTITY_MODEL: "agent-id", ...DELEGATION_ENV }),
    );
    expect(warning).toContain("ENTRA_AGENT_IDENTITIES");
    expect(warning).toContain("ENTRA_IDENTITY_MODEL");
    expect(warning).toContain("DELEGATED_CUSTODY_KEYS");
    expect(warning).not.toContain("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
    for (const value of [TENANT, KEY_MATERIAL, CLIENT_APP, "access_agent", "sekret-value"]) {
      expect(warning).not.toContain(value);
    }
  });

  it("a wired Entra leg with a dark delegation leg → names the unset delegation keys alone", () => {
    const warning = unwiredLegsWarning(
      legsOf({ ...AGENT_ID_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS }),
    );
    expect(warning).toContain("DELEGATED_CLIENT_APPS");
    expect(warning).toContain("DELEGATED_SCOPE");
    expect(warning).not.toContain("DELEGATED_CUSTODY_KEYS");
    expect(warning).not.toContain("ENTRA_TENANT_ID");
    expect(warning).not.toContain(KEY_MATERIAL);
  });
});

// ── unbrokeredIdentityWarning (NFR-020) ──────────────────────────────────────

describe("unbrokeredIdentityWarning — an unbrokered host names the identity keys it ignores, never a value (NFR-014, NFR-020)", () => {
  it("no ENTRA_* or DELEGATED_* key set → no warning, whatever else is configured", () => {
    expect(unbrokeredIdentityWarning(configOf({}))).toBeUndefined();
    expect(unbrokeredIdentityWarning(configOf({ ...MAPPED, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }))).toBeUndefined();
  });

  it("one key set → one warning naming REALM_JWT_ISSUER and that key alone", () => {
    expect(unbrokeredIdentityWarning(configOf({ ENTRA_TENANT_ID: TENANT }))).toBe(
      "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: ignoring ENTRA_TENANT_ID " +
        "(set REALM_JWT_ISSUER to use it)",
    );
  });

  it("a complete leg with delegation → names every set key in leg order, never a value or a Keycloak key", () => {
    const warning = unbrokeredIdentityWarning(
      configOf({
        ...AGENT_ID_ENV,
        ...DELEGATION_ENV,
        DELEGATED_CUSTODY_MAX_SEC: "3600",
        KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS,
      }),
    );
    expect(warning).toBe(
      "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: ignoring ENTRA_TENANT_ID, " +
        "ENTRA_AGENT_IDENTITIES, ENTRA_IDENTITY_MODEL, ENTRA_AGENT_BLUEPRINTS, DELEGATED_CUSTODY_KEYS, " +
        "DELEGATED_CLIENT_APPS, DELEGATED_SCOPE, DELEGATED_CUSTODY_MAX_SEC (set REALM_JWT_ISSUER to use them)",
    );
    for (const value of [TENANT, MAIL_BLUEPRINT, MAIL_ENTRA, KEY_MATERIAL, CLIENT_APP, "access_agent", "sekret-value"]) {
      expect(warning).not.toContain(value);
    }
  });

  it("names CAPABILITY_AUTHORITY last when it is set: only a brokered host applies it (ADR-0108)", () => {
    const authority = JSON.stringify({ "msgraph:mail.send": { authority: "delegated", permissions: ["Mail.Send"] } });
    expect(unbrokeredIdentityWarning(configOf({ CAPABILITY_AUTHORITY: authority }))).toBe(
      "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: ignoring CAPABILITY_AUTHORITY " +
        "(set REALM_JWT_ISSUER to use it)",
    );
    const warning = unbrokeredIdentityWarning(configOf({ ENTRA_TENANT_ID: TENANT, CAPABILITY_AUTHORITY: authority }));
    expect(warning).toContain("ignoring ENTRA_TENANT_ID, CAPABILITY_AUTHORITY (set REALM_JWT_ISSUER to use them)");
    expect(warning).not.toContain("Mail.Send");
  });
});

// ── undelegatedOverridesWarning (ADR-0133) ───────────────────────────────────

describe("undelegatedOverridesWarning — CAPABILITY_AUTHORITY marking delegated on a host that does not delegate is a warning, never a refused boot (ADR-0133)", () => {
  const names = (...raw: readonly string[]): readonly CapabilityName[] => raw.map((name) => unwrap(parseCapabilityName(name)));
  const DELEGATED = names("msgraph:sites.read", "msgraph:mail.send");

  it("a delegating host → no warning, whatever is marked delegated", () => {
    const legs = legsOf({ ...AGENT_ID_ENV, ...DELEGATION_ENV });
    expect(undelegatedOverridesWarning(legs.entra, DELEGATED)).toBeUndefined();
  });

  it("no capability marked delegated → no warning, on any host", () => {
    expect(undelegatedOverridesWarning(legsOf(APP_REGISTRATION_ENV).entra, [])).toBeUndefined();
    expect(undelegatedOverridesWarning(legsOf({}).entra, [])).toBeUndefined();
  });

  it("a dark delegation leg → names every capability marked delegated, what happens to new and waiting runs and every delegation key unset", () => {
    expect(undelegatedOverridesWarning(legsOf({ ...APP_REGISTRATION_ENV, DELEGATED_SCOPE: "access_agent" }).entra, DELEGATED)).toBe(
      "CAPABILITY_AUTHORITY marks msgraph:sites.read, msgraph:mail.send delegated, but this host does not delegate: " +
        "a user's new run that needs one is refused delegation-unconfigured, and a run already waiting for review " +
        "fails for good if it is approved now; neither runs as the agent itself " +
        "(set DELEGATED_CUSTODY_KEYS, DELEGATED_CLIENT_APPS to delegate)",
    );
  });

  it("a dark Entra leg (the kill switch) → names the Entra keys that would wire it, never a value", () => {
    const warning = undelegatedOverridesWarning(legsOf({ ENTRA_TENANT_ID: TENANT, ...DELEGATION_ENV }).entra, names("dynamics:read"));
    expect(warning).toContain("marks dynamics:read delegated");
    expect(warning).toContain("(set ENTRA_AGENT_IDENTITIES to delegate)");
    for (const value of [TENANT, KEY_MATERIAL, CLIENT_APP, "access_agent"]) expect(warning).not.toContain(value);
  });
});
