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
 * - delegationOf is delegating iff both legs are wired, else names the missing
 *   keys; a wired delegation leg carries the configured clients (non-empty) and
 *   scope, never a default, and a whole custody max 0 < s ≤ HITL_RUN_TTL_SEC;
 * - mintLegsOf is wired iff both legs are wired, and its missing set is the
 *   union of both legs' missing keys.
 *
 * Every config is generated as env strings and parsed by the production
 * parser, so the generator only produces configurations loadConfig accepts.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { parseHostConfig, type HostConfig } from "../config.js";
import { delegationOf, mintLegsOf, planAuthorityLegs } from "../authority-legs.js";
import type { IdentityConfigFault } from "../run-authority-contract.js";

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(3)).toString("base64") } });
const CREDS = JSON.stringify({ "agent-0": { clientId: "kc", clientSecret: "s" } });

const BASE_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
};

const AGENT_POOL = ["agent-0", "agent-1", "agent-2", "agent-3"] as const;
const ENTRA_POOL = [
  "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  "d4c3b2a1-6f5e-4b7a-8d9c-5c4b3a2f1e0d",
  "0f8fad5b-d9cb-469f-a165-70867728950e",
  "7c9e6679-7425-40de-944b-e07fc1f90ae7",
] as const;
const CLIENT_POOL = ["c0ffee00-1234-4abc-8def-0123456789ab", "deadbeef-0000-4000-8000-00000000beef"] as const;

type Scenario = {
  readonly keycloak: boolean;
  readonly tenant: boolean;
  readonly identities: boolean;
  readonly model: "agent-id" | "app-registration" | "bogus" | undefined;
  readonly blueprint: boolean;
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
};

const agentSet = fc.subarray([...AGENT_POOL]).map((agents) => new Set(agents) as ReadonlySet<string>);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  keycloak: fc.boolean(),
  tenant: fc.boolean(),
  identities: fc.boolean(),
  model: fc.constantFrom("agent-id" as const, "app-registration" as const, "bogus" as const, undefined),
  blueprint: fc.boolean(),
  removedClientId: fc.boolean(),
  custodyKeys: fc.boolean(),
  clients: fc.option(fc.subarray([...CLIENT_POOL], { minLength: 1 }), { nil: undefined }),
  scope: fc.option(fc.stringMatching(/^[A-Za-z0-9_.:-]{1,12}$/), { nil: undefined }),
  maxSec: fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
  runTtlSec: fc.integer({ min: 60, max: 1_000_000 }),
  mapped: agentSet,
  identityOf: fc
    .tuple(agentSet, fc.array(fc.integer({ min: 0, max: ENTRA_POOL.length - 1 }), { minLength: 4, maxLength: 4 }))
    .map(([agents, indices]) => new Map([...agents].map((a, i) => [a, indices[i] ?? 0]))),
});

const envOf = (s: Scenario): Record<string, string | undefined> => ({
  ...BASE_ENV,
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: s.keycloak ? CREDS : undefined,
  AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries([...s.mapped].map((a) => [`dag-of-${a}`, a]))),
  ENTRA_TENANT_ID: s.tenant ? TENANT : undefined,
  ENTRA_AGENT_IDENTITIES: s.identities
    ? JSON.stringify(Object.fromEntries([...s.identityOf].map(([a, i]) => [a, ENTRA_POOL[i]])))
    : undefined,
  ENTRA_IDENTITY_MODEL: s.model,
  ENTRA_BLUEPRINT_CLIENT_ID: s.blueprint ? BLUEPRINT : undefined,
  ENTRA_CLIENT_ID: s.removedClientId ? "fugue-agents" : undefined,
  DELEGATED_CUSTODY_KEYS: s.custodyKeys ? CUSTODY_KEYS : undefined,
  DELEGATED_CLIENT_APPS: s.clients?.join(","),
  DELEGATED_SCOPE: s.scope,
  DELEGATED_CUSTODY_MAX_SEC: s.maxSec === undefined ? undefined : String(s.maxSec),
  HITL_RUN_TTL_SEC: String(s.runTtlSec),
});

const configOf = (s: Scenario): HostConfig => {
  const parsed = parseHostConfig(envOf(s));
  if (!parsed.ok) throw new Error(`generator produced an unparseable config: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
};

const configured = (s: Scenario): boolean => s.tenant && s.identities;
const delegationComplete = (s: Scenario): boolean => s.custodyKeys && s.clients !== undefined && s.scope !== undefined;
const effectiveMaxSec = (s: Scenario): number => s.maxSec ?? Math.min(604_800, s.runTtlSec);
const sharedIdentities = (s: Scenario): boolean =>
  new Set(s.identityOf.values()).size < s.identityOf.size;

/** The fault kinds a scenario must be refused with, decided from the scenario alone. */
const expectedFaultKinds = (s: Scenario): Set<IdentityConfigFault["kind"]> => {
  const kinds = new Set<IdentityConfigFault["kind"]>();
  if (s.removedClientId) kinds.add("removed-key");
  if (!configured(s)) return kinds;
  if (s.model === undefined) kinds.add("identity-model-missing");
  if (s.model === "bogus") kinds.add("identity-model-unknown");
  if (s.model === "agent-id" && !s.blueprint) kinds.add("blueprint-missing");
  if (s.model === "app-registration" && s.blueprint) kinds.add("blueprint-forbidden");
  if ([...s.mapped].some((a) => !s.identityOf.has(a))) kinds.add("agent-identity-missing");
  if ([...s.identityOf.keys()].some((a) => !s.mapped.has(a))) kinds.add("agent-identity-orphan");
  if (sharedIdentities(s)) kinds.add("agent-identity-shared");
  if (delegationComplete(s) && effectiveMaxSec(s) > s.runTtlSec) kinds.add("custody-max-exceeds-run-ttl");
  return kinds;
};

const RUNS = { numRuns: 300 };

describe("planAuthorityLegs — total over key presence", () => {
  it("never throws, and is refused iff the scenario has a fault, naming every fault kind (not the first)", () => {
    fc.assert(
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

  it("every agent fault names exactly its offenders", () => {
    fc.assert(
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
        }
      }),
      RUNS,
    );
  });

  it("ENTRA_CLIENT_ID is refused in every leg state", () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf({ ...s, removedClientId: true }), ISSUER);
        expect(!planned.ok && planned.error.some((f) => f.kind === "removed-key" && f.key === "ENTRA_CLIENT_ID")).toBe(true);
      }),
      RUNS,
    );
  });

  it("an unconfigured Entra leg is dark naming exactly its missing presence keys, and never refused but for ENTRA_CLIENT_ID", () => {
    fc.assert(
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

  it("a configured, consistent leg is wired with every mapped agent in its directory under the declared model", () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (!planned.ok || !configured(s)) return;
        const entra = planned.value.entra;
        if (entra.kind !== "wired") throw new Error("a configured leg that is not refused must be wired");
        expect(entra.directory.model).toBe(s.model as never);
        expect(new Set(entra.directory.agents.keys())).toEqual(new Set(s.mapped) as never);
        for (const [agentClientId, identity] of entra.directory.agents) {
          expect(identity).toBe(ENTRA_POOL[s.identityOf.get(agentClientId) ?? -1] as never);
        }
      }),
      RUNS,
    );
  });
});

describe("delegationOf — delegating iff both legs are wired", () => {
  it("delegating iff the Entra leg and the delegation leg are wired; otherwise names the missing keys", () => {
    fc.assert(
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
        expect(new Set(leg.clients)).toEqual(new Set(s.clients) as never);
        expect(leg.scope).toBe(s.scope as never);
        expect(Number.isInteger(leg.maxSec) && leg.maxSec > 0 && leg.maxSec <= s.runTtlSec).toBe(true);
        expect(leg.maxSec).toBe(effectiveMaxSec(s) as never);
      }),
      RUNS,
    );
  });
});

describe("mintLegsOf — the dark-leg rule", () => {
  it("wired iff both legs are wired; dark names the union of both legs' missing keys", () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const planned = planAuthorityLegs(configOf(s), ISSUER);
        if (!planned.ok) return;
        const legs = planned.value;
        const mint = mintLegsOf(legs);
        const keycloakMissing = legs.keycloak.kind === "unwired" ? [legs.keycloak.missing] : [];
        const entraMissing = legs.entra.kind === "dark" ? [...legs.entra.missing] : [];
        expect(legs.keycloak.kind === "wired").toBe(s.keycloak);
        if (s.keycloak && configured(s)) {
          expect(mint).toEqual({ kind: "wired", keycloak: legs.keycloak, entra: legs.entra } as never);
        } else {
          expect(mint).toEqual({ kind: "dark", missing: [...keycloakMissing, ...entraMissing] } as never);
          expect(mint.kind === "dark" && mint.missing.length).toBeGreaterThan(0);
        }
      }),
      RUNS,
    );
  });
});
