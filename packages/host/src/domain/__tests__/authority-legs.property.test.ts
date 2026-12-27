/**
 * Property tests for the identity topology (domain/authority-legs.ts), per
 * Component Design › Identity Topology's presence gating:
 *
 * - total over every combination of key presence: planAuthorityLegs never
 *   throws, and answers either the legs or every fault;
 * - the Entra leg is wired iff ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES are
 *   both set and the configuration is complete and consistent; a dark leg names
 *   exactly its missing presence keys and every other set key as ignored;
 * - a refusal names every offender, not the first; ENTRA_CLIENT_ID is always
 *   refused;
 * - under agent-id a wired directory gives every mapped agent its own
 *   blueprint: no blueprint is ever held by two agents (NFR-011);
 * - delegationOf is delegating iff both legs are wired, else names the missing
 *   keys; a wired delegation leg carries the configured clients (non-empty) and
 *   scope, never a default, and a whole custody max 0 < s ≤ HITL_RUN_TTL_SEC;
 * - mintLegsOf is wired iff both legs are wired, and its missing set is the
 *   union of both legs' missing keys.
 * - planEntraDirectory, over the keys agent onboarding parses (ADR-0109),
 *   answers the directory the host wires, and refuses exactly the directory
 *   faults the host's boot refuses, so onboarding and the host never read two
 *   directories from one configuration.
 *
 * Every config is generated as env strings and parsed by the production
 * parser, so the generator only produces configurations loadConfig accepts.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { parseOnboardingConfig, type HostConfig } from "../config.js";
import { delegationOf, keycloakMissingOf, mintLegsOf, planAuthorityLegs, planEntraDirectory } from "../authority-legs.js";
import type { IdentityConfigFault } from "../run-authority-contract.js";
import { hostConfigOf, unwrap } from "./fixtures.js";

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(3)).toString("base64") } });
const CREDS = JSON.stringify({ "agent-0": { clientId: "kc", clientSecret: "s" } });

const AGENT_POOL = ["agent-0", "agent-1", "agent-2", "agent-3"] as const;
const ENTRA_POOL = [
  "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  "d4c3b2a1-6f5e-4b7a-8d9c-5c4b3a2f1e0d",
  "0f8fad5b-d9cb-469f-a165-70867728950e",
  "7c9e6679-7425-40de-944b-e07fc1f90ae7",
] as const;
const BLUEPRINT_POOL = [
  "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6",
  "b2e3c4d5-6f70-4829-b0c1-d2e3f4a5b6c7",
  "b3e4c5d6-7081-4930-a1d2-e3f4a5b6c7d8",
  "b4e5c6d7-8192-4a41-b2e3-f4a5b6c7d8e9",
] as const;
const CLIENT_POOL = ["c0ffee00-1234-4abc-8def-0123456789ab", "deadbeef-0000-4000-8000-00000000beef"] as const;

type Scenario = {
  readonly keycloak: boolean;
  readonly tenant: boolean;
  readonly identities: boolean;
  readonly model: "agent-id" | "app-registration" | "bogus" | undefined;
  readonly removedClientId: boolean;
  readonly custodyKeys: boolean;
  readonly clients: readonly string[] | undefined;
  readonly scope: string | undefined;
  readonly maxSec: number | undefined;
  readonly runTtlSec: number;
  /** The agent clients AGENT_CLIENT_MAP maps (each by its own DAG). */
  readonly mapped: ReadonlySet<string>;
  /** Agent client → index into ENTRA_POOL; equal indices share an identity. */
  readonly identityOf: ReadonlyMap<string, number>;
  /** ENTRA_AGENT_BLUEPRINTS, absent when unset: agent client → index into BLUEPRINT_POOL; equal indices share a blueprint. */
  readonly blueprintOf: ReadonlyMap<string, number> | undefined;
};

const agentSet = fc.subarray([...AGENT_POOL]).map((agents) => new Set(agents) as ReadonlySet<string>);

/** Some agent clients, each holding an index into a pool of POOL_SIZE ids; indices may repeat (a shared id). */
const agentIndexMap = (poolSize: number): fc.Arbitrary<ReadonlyMap<string, number>> =>
  fc
    .tuple(agentSet, fc.array(fc.integer({ min: 0, max: poolSize - 1 }), { minLength: 4, maxLength: 4 }))
    .map(([agents, indices]) => new Map([...agents].map((a, i) => [a, indices[i] ?? 0])));

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  keycloak: fc.boolean(),
  tenant: fc.boolean(),
  identities: fc.boolean(),
  model: fc.constantFrom("agent-id" as const, "app-registration" as const, "bogus" as const, undefined),
  removedClientId: fc.boolean(),
  custodyKeys: fc.boolean(),
  clients: fc.option(fc.subarray([...CLIENT_POOL], { minLength: 1 }), { nil: undefined }),
  scope: fc.option(fc.stringMatching(/^[A-Za-z0-9_.:-]{1,12}$/), { nil: undefined }),
  maxSec: fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
  runTtlSec: fc.integer({ min: 60, max: 1_000_000 }),
  mapped: agentSet,
  identityOf: agentIndexMap(ENTRA_POOL.length),
  blueprintOf: fc.option(agentIndexMap(BLUEPRINT_POOL.length), { nil: undefined }),
});

/** The scenario's leg keys, laid over the fixtures' minimal valid env by configOf. */
const envOf = (s: Scenario): Record<string, string | undefined> => ({
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: s.keycloak ? CREDS : undefined,
  AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries([...s.mapped].map((a) => [`dag-of-${a}`, a]))),
  ENTRA_TENANT_ID: s.tenant ? TENANT : undefined,
  ENTRA_AGENT_IDENTITIES: s.identities
    ? JSON.stringify(Object.fromEntries([...s.identityOf].map(([a, i]) => [a, ENTRA_POOL[i]])))
    : undefined,
  ENTRA_IDENTITY_MODEL: s.model,
  ENTRA_AGENT_BLUEPRINTS:
    s.blueprintOf === undefined
      ? undefined
      : JSON.stringify(Object.fromEntries([...s.blueprintOf].map(([a, i]) => [a, BLUEPRINT_POOL[i]]))),
  ENTRA_CLIENT_ID: s.removedClientId ? "fugue-agents" : undefined,
  DELEGATED_CUSTODY_KEYS: s.custodyKeys ? CUSTODY_KEYS : undefined,
  DELEGATED_CLIENT_APPS: s.clients?.join(","),
  DELEGATED_SCOPE: s.scope,
  DELEGATED_CUSTODY_MAX_SEC: s.maxSec === undefined ? undefined : String(s.maxSec),
  HITL_RUN_TTL_SEC: String(s.runTtlSec),
});

/** The scenario's config through the production parser: a refusal means the generator produced a config loadConfig rejects. */
const configOf = (s: Scenario): HostConfig => hostConfigOf(envOf(s));

const configured = (s: Scenario): boolean => s.tenant && s.identities;
const delegationComplete = (s: Scenario): boolean => s.custodyKeys && s.clients !== undefined && s.scope !== undefined;
const effectiveMaxSec = (s: Scenario): number => s.maxSec ?? Math.min(604_800, s.runTtlSec);
const shares = (ids: ReadonlyMap<string, number>): boolean => new Set(ids.values()).size < ids.size;
/** Under agent-id an unset ENTRA_AGENT_BLUEPRINTS holds no blueprint for anyone. */
const blueprintsOf = (s: Scenario): ReadonlyMap<string, number> => s.blueprintOf ?? new Map();

/** The fault kinds a scenario must be refused with, decided from the scenario alone. */
const expectedFaultKinds = (s: Scenario): Set<IdentityConfigFault["kind"]> => {
  const kinds = new Set<IdentityConfigFault["kind"]>();
  if (s.removedClientId) kinds.add("removed-key");
  if (!configured(s)) return kinds;
  if (s.model === undefined) kinds.add("identity-model-missing");
  if (s.model === "bogus") kinds.add("identity-model-unknown");
  if (s.model === "app-registration" && s.blueprintOf !== undefined) kinds.add("blueprint-forbidden");
  if (s.model === "agent-id") {
    const blueprints = blueprintsOf(s);
    if ([...s.mapped].some((a) => !blueprints.has(a))) kinds.add("blueprint-missing");
    if ([...blueprints.keys()].some((a) => !s.mapped.has(a))) kinds.add("blueprint-orphan");
    if (shares(blueprints)) kinds.add("blueprint-shared");
  }
  if ([...s.mapped].some((a) => !s.identityOf.has(a))) kinds.add("agent-identity-missing");
  if ([...s.identityOf.keys()].some((a) => !s.mapped.has(a))) kinds.add("agent-identity-orphan");
  if (shares(s.identityOf)) kinds.add("agent-identity-shared");
  if (delegationComplete(s) && effectiveMaxSec(s) > s.runTtlSec) kinds.add("custody-max-exceeds-run-ttl");
  return kinds;
};

const RUNS = { numRuns: 300 };

describe("planAuthorityLegs — total over key presence", () => {
  it("never throws, and is refused iff the scenario has a fault, naming every fault kind (not the first)", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        const expected = expectedFaultKinds(s);
        if (expected.size === 0) {
          expect(planned.ok).toBe(true);
        } else {
          if (planned.ok) throw new Error(`expected refusal for ${[...expected].join(", ")}`);
          expect(new Set(planned.error.map((f) => f.kind))).toEqual(new Set(expected));
        }
      }),
      RUNS,
    );
  });

  it("every agent fault names exactly its offenders", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (planned.ok) return;
        for (const fault of planned.error) {
          if (fault.kind === "agent-identity-missing") {
            expect(new Set<string>(fault.agentClientIds)).toEqual(new Set([...s.mapped].filter((a) => !s.identityOf.has(a))));
          }
          if (fault.kind === "agent-identity-orphan") {
            expect(new Set(fault.agentClientIds)).toEqual(new Set([...s.identityOf.keys()].filter((a) => !s.mapped.has(a))));
          }
          if (fault.kind === "agent-identity-shared") {
            const sharers = [...s.identityOf].filter(([, i]) => ENTRA_POOL[i] === fault.entraClientId).map(([a]) => a);
            expect(sharers.length).toBeGreaterThan(1);
            expect(new Set<string>(fault.agentClientIds)).toEqual(new Set(sharers));
          }
          if (fault.kind === "blueprint-missing") {
            expect(new Set<string>(fault.agentClientIds)).toEqual(new Set([...s.mapped].filter((a) => !blueprintsOf(s).has(a))));
          }
          if (fault.kind === "blueprint-orphan") {
            expect(new Set(fault.agentClientIds)).toEqual(new Set([...blueprintsOf(s).keys()].filter((a) => !s.mapped.has(a))));
          }
          if (fault.kind === "blueprint-shared") {
            const sharers = [...blueprintsOf(s)].filter(([, i]) => BLUEPRINT_POOL[i] === fault.entraClientId).map(([a]) => a);
            expect(sharers.length).toBeGreaterThan(1);
            expect(new Set<string>(fault.agentClientIds)).toEqual(new Set(sharers));
          }
        }
      }),
      RUNS,
    );
  });

  it("ENTRA_CLIENT_ID is refused in every leg state", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf({ ...s, removedClientId: true }), ISSUER);
        expect(!planned.ok && planned.error.some((f) => f.kind === "removed-key" && f.key === "ENTRA_CLIENT_ID")).toBe(true);
      }),
      RUNS,
    );
  });

  it("an unconfigured Entra leg is dark naming exactly its missing presence keys, and never refused but for ENTRA_CLIENT_ID", async () => {
    await fc.assert(
      fc.property(scenarioArb.filter((s) => !configured(s)), (s) => {
        const planned = planAuthorityLegs(configOf({ ...s, removedClientId: false }), ISSUER);
        if (!planned.ok) throw new Error(`a dark leg was refused: ${JSON.stringify(planned.error)}`);
        const entra = planned.value.entra;
        if (entra.kind !== "dark") throw new Error("expected a dark Entra leg");
        expect<readonly string[]>(entra.missing).toEqual([
          ...(s.tenant ? [] : ["ENTRA_TENANT_ID" as const]),
          ...(s.identities ? [] : ["ENTRA_AGENT_IDENTITIES" as const]),
        ]);
        const setKeys = Object.entries(envOf(s))
          .filter(([key, value]) => value !== undefined && /^(ENTRA_|DELEGATED_)/.test(key) && key !== "ENTRA_CLIENT_ID")
          .map(([key]) => key);
        expect(new Set(entra.ignored)).toEqual(new Set(setKeys));
      }),
      RUNS,
    );
  });

  it("a configured, consistent leg is wired with every mapped agent in its directory under the declared model", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (!planned.ok || !configured(s)) return;
        const entra = planned.value.entra;
        if (entra.kind !== "wired") throw new Error("a configured leg that is not refused must be wired");
        const directory = entra.directory;
        expect<string | undefined>(directory.model).toBe(s.model);
        expect(new Set<string>(directory.agents.keys())).toEqual(new Set(s.mapped));
        if (directory.model === "app-registration") {
          for (const [agentClientId, identity] of directory.agents) {
            expect<string | undefined>(identity).toBe(ENTRA_POOL[s.identityOf.get(agentClientId) ?? -1]);
          }
          return;
        }
        for (const [agentClientId, own] of directory.agents) {
          expect<string | undefined>(own.identity).toBe(ENTRA_POOL[s.identityOf.get(agentClientId) ?? -1]);
          expect<string | undefined>(own.blueprint).toBe(BLUEPRINT_POOL[blueprintsOf(s).get(agentClientId) ?? -1]);
        }
        // NFR-011: no wired directory lets two agents reach one blueprint.
        const blueprints = [...directory.agents.values()].map((own) => own.blueprint);
        expect(new Set(blueprints).size).toBe(blueprints.length);
      }),
      RUNS,
    );
  });
});

describe("delegationOf — delegating iff both legs are wired", () => {
  it("delegating iff the Entra leg and the delegation leg are wired; otherwise names the missing keys", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (!planned.ok) return;
        const delegation = delegationOf(planned.value.entra);
        if (!configured(s)) {
          expect<unknown>(delegation).toEqual({
            kind: "unavailable",
            missing: [...(s.tenant ? [] : ["ENTRA_TENANT_ID"]), ...(s.identities ? [] : ["ENTRA_AGENT_IDENTITIES"])],
          });
          return;
        }
        if (!delegationComplete(s)) {
          expect<unknown>(delegation).toEqual({
            kind: "unavailable",
            missing: [
              ...(s.custodyKeys ? [] : ["DELEGATED_CUSTODY_KEYS"]),
              ...(s.clients !== undefined ? [] : ["DELEGATED_CLIENT_APPS"]),
              ...(s.scope !== undefined ? [] : ["DELEGATED_SCOPE"]),
            ],
          });
          return;
        }
        if (delegation.kind !== "delegating") throw new Error("expected delegating");
        const leg = delegation.leg.delegation;
        expect(leg.clients.size).toBeGreaterThan(0);
        expect(new Set<string>(leg.clients)).toEqual(new Set(s.clients));
        expect<string | undefined>(leg.scope).toBe(s.scope);
        expect(Number.isInteger(leg.maxSec) && leg.maxSec > 0 && leg.maxSec <= s.runTtlSec).toBe(true);
        expect<number>(leg.maxSec).toBe(effectiveMaxSec(s));
      }),
      RUNS,
    );
  });
});

describe("mintLegsOf — the dark-leg rule", () => {
  it("wired iff both legs are wired; dark names the union of both legs' missing keys", async () => {
    await fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (!planned.ok) return;
        const legs = planned.value;
        const mint = mintLegsOf(legs);
        const keycloakMissing = legs.keycloak.kind === "unwired" ? [...keycloakMissingOf(legs.keycloak)] : [];
        const entraMissing = legs.entra.kind === "dark" ? [...legs.entra.missing] : [];
        expect(legs.keycloak.kind === "wired").toBe(s.keycloak);
        if (s.keycloak && configured(s)) {
          expect<unknown>(mint).toEqual({ kind: "wired", keycloak: legs.keycloak, entra: legs.entra });
        } else {
          expect<unknown>(mint).toEqual({ kind: "dark", missing: [...keycloakMissing, ...entraMissing] });
          expect(mint.kind === "dark" && mint.missing.length).toBeGreaterThan(0);
        }
      }),
      RUNS,
    );
  });
});

describe("the Keycloak leg — an unwired leg states each key, and names exactly the keys that are absent (#73)", () => {
  /** One combination of what wires the leg: the credentials, an explicit token URL, and a realm issuer to derive one from. */
  type KeycloakCase = { readonly credentials: boolean; readonly tokenUrl: boolean; readonly issuer: boolean };
  const keycloakCaseArb: fc.Arbitrary<KeycloakCase> = fc.record({ credentials: fc.boolean(), tokenUrl: fc.boolean(), issuer: fc.boolean() });

  const keycloakEnvOf = (c: KeycloakCase): Record<string, string | undefined> => ({
    KEYCLOAK_AGENT_CLIENT_CREDENTIALS: c.credentials ? CREDS : undefined,
    KEYCLOAK_TOKEN_URL: c.tokenUrl ? "https://kc.internal/token" : undefined,
  });
  const keycloakLegOf = (c: KeycloakCase) =>
    unwrap(planAuthorityLegs(hostConfigOf(keycloakEnvOf(c)), c.issuer ? ISSUER : undefined)).keycloak;
  /** The case with every named key set: what an operator does on reading the warning. */
  const withKeysSet = (c: KeycloakCase, keys: readonly string[]): KeycloakCase => ({
    ...c,
    credentials: c.credentials || keys.includes("KEYCLOAK_AGENT_CLIENT_CREDENTIALS"),
    tokenUrl: c.tokenUrl || keys.includes("KEYCLOAK_TOKEN_URL"),
  });

  it("wired iff the credentials are set and a token endpoint resolves (explicit, or derived from the realm issuer)", async () => {
    await fc.assert(
      fc.property(keycloakCaseArb, (c) => {
        expect(keycloakLegOf(c).kind === "wired").toBe(c.credentials && (c.tokenUrl || c.issuer));
      }),
    );
  });

  it("an unwired leg states each key as the case has it: the credentials as given, the endpoint set iff explicit or derived", async () => {
    await fc.assert(
      fc.property(keycloakCaseArb, (c) => {
        const leg = keycloakLegOf(c);
        if (leg.kind === "wired") return;
        expect(leg.credentials).toBe(c.credentials ? "set" : "absent");
        expect(leg.endpoint).toBe(c.tokenUrl || c.issuer ? "set" : "absent");
      }),
    );
  });

  it("keycloakMissingOf never names a key that is set nor one twice, and setting the keys it names wires the leg", async () => {
    await fc.assert(
      fc.property(keycloakCaseArb, (c) => {
        const leg = keycloakLegOf(c);
        if (leg.kind === "wired") return;
        const missing = keycloakMissingOf(leg);
        const set = Object.entries(keycloakEnvOf(c)).flatMap(([key, value]) => (value === undefined ? [] : [key]));
        for (const key of missing) expect(set).not.toContain(key);
        expect(new Set(missing).size).toBe(missing.length);
        expect(keycloakLegOf(withKeysSet(c, missing)).kind).toBe("wired");
      }),
    );
  });

  it("set credentials are never named missing: their absence alone names KEYCLOAK_AGENT_CLIENT_CREDENTIALS", async () => {
    await fc.assert(
      fc.property(keycloakCaseArb, (c) => {
        const leg = keycloakLegOf(c);
        const named = leg.kind === "unwired" && keycloakMissingOf(leg).includes("KEYCLOAK_AGENT_CLIENT_CREDENTIALS");
        expect(named).toBe(!c.credentials);
      }),
    );
  });

  it("mintLegsOf's dark answer leads with exactly the Keycloak leg's missing keys", async () => {
    await fc.assert(
      fc.property(keycloakCaseArb, (c) => {
        const legs = unwrap(planAuthorityLegs(hostConfigOf(keycloakEnvOf(c)), c.issuer ? ISSUER : undefined));
        const mint = mintLegsOf(legs);
        if (mint.kind !== "dark") throw new Error("the Entra leg is dark here, so minting is dark");
        const keycloak = legs.keycloak.kind === "unwired" ? keycloakMissingOf(legs.keycloak) : [];
        expect(mint.missing.slice(0, keycloak.length)).toEqual([...keycloak]);
        expect(mint.missing.slice(keycloak.length)).toEqual(["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"]);
      }),
    );
  });
});

describe("planEntraDirectory — onboarding reads the host's directory (ADR-0109)", () => {
  /** The directory faults: what planAuthorityLegs refuses beyond the removed key and the custody bound. */
  const directoryFaultKinds = (s: Scenario) => {
    const kinds = expectedFaultKinds(s);
    kinds.delete("removed-key");
    kinds.delete("custody-max-exceeds-run-ttl");
    return kinds;
  };

  it("over the onboarding config, answers the directory the host wires, and refuses exactly its directory faults", async () => {
    await fc.assert(
      fc.property(scenarioArb.filter(configured), (s) => {
        const config = unwrap(parseOnboardingConfig(envOf(s)));
        const { ENTRA_TENANT_ID: tenant, ENTRA_AGENT_IDENTITIES: identities } = config;
        if (tenant === undefined || identities === undefined) throw new Error("a configured scenario parses both presence keys");
        const directory = planEntraDirectory(config, tenant, identities);
        const expected = directoryFaultKinds(s);
        if (expected.size > 0) {
          if (directory.ok) throw new Error(`expected refusal for ${[...expected].join(", ")}`);
          expect(new Set(directory.error.map((f) => f.kind))).toEqual(expected);
          return;
        }
        const host = planAuthorityLegs(configOf({ ...s, removedClientId: false, maxSec: undefined, runTtlSec: 604_800 }), ISSUER);
        if (!host.ok || host.value.entra.kind !== "wired") throw new Error("the host wires a fault-free configured leg");
        expect(directory).toEqual({ ok: true, value: host.value.entra.directory });
      }),
      RUNS,
    );
  });
});
