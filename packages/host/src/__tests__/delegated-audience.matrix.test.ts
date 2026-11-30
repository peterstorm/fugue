/**
 * INV-5 matrix: the delegated audience has exactly one source.
 *
 * Owner: `delegatedAudienceFor(directory, agentClientId)` in
 * `domain/authority-legs.ts`. Under the Agent ID model every mapped agent's
 * delegated Entra user token is audienced to the deployment's blueprint; under
 * the app-registration model to the agent's own app id; an agent absent from
 * the directory (a parked run can outlive a configuration change) is
 * `Err(agent-unmapped)` under either model, never a default.
 *
 * Directories are generated for both models (agent maps, blueprints, agents
 * outside the map) and built the way production builds them: env strings
 * through `parseHostConfig`, then `planAuthorityLegs`. So every row reads the
 * directory the host would boot with, never a hand-assembled one.
 *
 * Owner rows (Phase 2). The sibling entry points join in the Waves that add
 * them: the run-authority planner (pass 1's expectation), the manifest
 * handler, the run-authority wiring's delegated audience, the HITL service's
 * awaiting view and the runs handler's awaiting block.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseHostConfig } from "../domain/config.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../domain/capability-catalog.js";
import {
  brokeringOf,
  delegatedAudienceFor,
  delegationOf,
  mintLegsOf,
  planAuthorityLegs,
  unbrokeredIdentityWarning,
  unwiredLegsWarning,
} from "../domain/authority-legs.js";
import type { AgentClientId } from "../domain/auth.js";
import type { AuthorityLegs, EntraDirectory } from "../domain/run-authority-contract.js";

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const BASE_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
};
const CUSTODY_KEYS = JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(9)).toString("base64") } });
const CREDS = JSON.stringify({ "fugue-agent-0": { clientId: "kc", clientSecret: "s" } });

type Model = "agent-id" | "app-registration";

/** A deployment's directory as generated: agent client → its own Entra app id, the blueprint, and agents outside the map. */
type GeneratedDirectory = {
  readonly model: Model;
  readonly blueprint: string;
  readonly identities: ReadonlyMap<string, string>;
  readonly outsiders: readonly string[];
};

const agentIdArb = fc.stringMatching(/^fugue-agent-[a-z0-9]{1,6}$/);

const directoryArb: fc.Arbitrary<GeneratedDirectory> = fc
  .record({
    model: fc.constantFrom<Model>("agent-id", "app-registration"),
    blueprint: fc.uuid(),
    agents: fc.uniqueArray(agentIdArb, { minLength: 1, maxLength: 5 }),
    ids: fc.uniqueArray(fc.uuid(), { minLength: 5, maxLength: 5, selector: (id) => id.toLowerCase() }),
    outsiders: fc.uniqueArray(agentIdArb, { maxLength: 3 }),
  })
  .filter(({ blueprint, ids }) => !ids.some((id) => id.toLowerCase() === blueprint.toLowerCase()))
  .map(({ model, blueprint, agents, ids, outsiders }) => ({
    model,
    blueprint: blueprint.toLowerCase(),
    identities: new Map(agents.map((agent, i) => [agent, (ids[i] ?? "").toLowerCase()])),
    outsiders: outsiders.filter((o) => !agents.includes(o)),
  }));

const envOf = (d: GeneratedDirectory, extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
  ...BASE_ENV,
  AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries([...d.identities.keys()].map((a) => [`dag-of-${a}`, a]))),
  ENTRA_TENANT_ID: TENANT,
  ENTRA_AGENT_IDENTITIES: JSON.stringify(Object.fromEntries(d.identities)),
  ENTRA_IDENTITY_MODEL: d.model,
  ...(d.model === "agent-id" ? { ENTRA_BLUEPRINT_CLIENT_ID: d.blueprint } : {}),
  ...extra,
});

const legsOf = (env: Readonly<Record<string, string>>): AuthorityLegs => {
  const config = parseHostConfig(env);
  if (!config.ok) throw new Error(`generated config invalid: ${JSON.stringify(config.error)}`);
  const legs = planAuthorityLegs(config.value, ISSUER);
  if (!legs.ok) throw new Error(`generated directory refused: ${JSON.stringify(legs.error)}`);
  return legs.value;
};

const directoryOf = (legs: AuthorityLegs): EntraDirectory => {
  if (legs.entra.kind !== "wired") throw new Error("expected a wired Entra leg");
  return legs.entra.directory;
};

/** What INV-5 says the audience is, read from the generated deployment, not from the owner. */
const expectedAudience = (d: GeneratedDirectory, agent: string): string | undefined => {
  const own = d.identities.get(agent);
  if (own === undefined) return undefined;
  return d.model === "agent-id" ? d.blueprint : own;
};

const agent = (id: string): AgentClientId => id as AgentClientId;

const RUNS = { numRuns: 150 };

describe("INV-5 owner: delegatedAudienceFor over generated directories of both models", () => {
  test("every mapped agent's audience is the blueprint under agent-id and its own app id under app-registration", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const directory = directoryOf(legsOf(envOf(d)));
        expect(directory.model).toBe(d.model);
        for (const mapped of d.identities.keys()) {
          expect(delegatedAudienceFor(directory, agent(mapped))).toEqual({
            ok: true,
            value: expectedAudience(d, mapped) as never,
          });
        }
      }),
      RUNS,
    );
  });

  test("under app-registration no two mapped agents share an audience, and none is audienced to a blueprint", () => {
    fc.assert(
      fc.property(directoryArb.filter((d) => d.model === "app-registration"), (d) => {
        const directory = directoryOf(legsOf(envOf(d)));
        const audiences = [...d.identities.keys()].map((a) => {
          const answer = delegatedAudienceFor(directory, agent(a));
          if (!answer.ok) throw new Error("a mapped agent must have an audience");
          return answer.value;
        });
        expect(new Set(audiences).size).toBe(d.identities.size);
        expect(audiences).not.toContain(d.blueprint as never);
      }),
      RUNS,
    );
  });

  test("an agent outside the directory is Err(agent-unmapped) under either model, never an audience", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const directory = directoryOf(legsOf(envOf(d)));
        for (const outsider of d.outsiders) {
          expect(delegatedAudienceFor(directory, agent(outsider))).toEqual({
            ok: false,
            error: { kind: "agent-unmapped", agentClientId: agent(outsider) },
          });
        }
      }),
      RUNS,
    );
  });

  test("a parked run's agent removed by a configuration change is Err(agent-unmapped) under the new directory", () => {
    fc.assert(
      fc.property(directoryArb.filter((d) => d.identities.size > 1), (d) => {
        const [removed] = [...d.identities.keys()];
        if (removed === undefined) return;
        const before = directoryOf(legsOf(envOf(d)));
        const after = directoryOf(
          legsOf(envOf({ ...d, identities: new Map([...d.identities].filter(([a]) => a !== removed)) })),
        );
        expect(delegatedAudienceFor(before, agent(removed)).ok).toBe(true);
        expect(delegatedAudienceFor(after, agent(removed))).toEqual({
          ok: false,
          error: { kind: "agent-unmapped", agentClientId: agent(removed) },
        });
      }),
      RUNS,
    );
  });

  test("switching the model is configuration only: the same agents answer the blueprint, then their own app ids", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const agentId = directoryOf(legsOf(envOf({ ...d, model: "agent-id" })));
        const appRegistration = directoryOf(legsOf(envOf({ ...d, model: "app-registration" })));
        for (const [mapped, own] of d.identities) {
          expect(delegatedAudienceFor(agentId, agent(mapped))).toEqual({ ok: true, value: d.blueprint as never });
          expect(delegatedAudienceFor(appRegistration, agent(mapped))).toEqual({ ok: true, value: own as never });
        }
      }),
      RUNS,
    );
  });
});

describe("INV-5: the directory the owner reads is the one the boot legs carry", () => {
  const catalog = (() => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG);
    if (!loaded.ok) throw new Error("code catalog must parse");
    return loaded.value;
  })();

  test("the brokered state, the delegation leg and the mint legs all carry the very directory the owner answers from", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const legs = legsOf(envOf(d, {
          KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS,
          DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
          DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
          DELEGATED_SCOPE: "access_agent",
        }));
        const directory = directoryOf(legs);
        const brokering = brokeringOf(ISSUER, legs, catalog);
        const delegation = delegationOf(legs.entra);
        const mint = mintLegsOf(legs);
        if (brokering.kind !== "brokered" || brokering.entra.kind !== "wired") throw new Error("expected brokered over a wired leg");
        if (delegation.kind !== "delegating") throw new Error("expected delegating");
        if (mint.kind !== "wired") throw new Error("expected wired mint legs");
        for (const source of [brokering.entra.directory, delegation.leg.directory, mint.entra.directory]) {
          expect(source).toBe(directory);
        }
        for (const mapped of d.identities.keys()) {
          expect(delegatedAudienceFor(brokering.entra.directory, agent(mapped))).toEqual(
            delegatedAudienceFor(directory, agent(mapped)),
          );
        }
      }),
      { numRuns: 50 },
    );
  });

  test("the mint legs carry the directory only when the Keycloak leg is wired too: dark names every missing key", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        expect(mintLegsOf(legsOf(envOf(d)))).toEqual({ kind: "dark", missing: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
        expect(mintLegsOf(legsOf({ ...BASE_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ENTRA_TENANT_ID: TENANT }))).toEqual({
          kind: "dark",
          missing: ["ENTRA_AGENT_IDENTITIES"],
        });
        expect(mintLegsOf(legsOf(BASE_ENV))).toEqual({
          kind: "dark",
          missing: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"],
        });
      }),
      { numRuns: 20 },
    );
  });

  test("the boot warning names the dark part of the directory's legs, and nothing when every leg is wired", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const delegationKeys = {
          DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
          DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
          DELEGATED_SCOPE: "access_agent",
        };
        expect(unwiredLegsWarning(legsOf(envOf(d, { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ...delegationKeys })))).toBeUndefined();
        const delegationDark = unwiredLegsWarning(legsOf(envOf(d, { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS })));
        expect(delegationDark).toContain("DELEGATED_CUSTODY_KEYS, DELEGATED_CLIENT_APPS, DELEGATED_SCOPE");
        expect(delegationDark).not.toContain("ENTRA_");
        const entraDark = unwiredLegsWarning(legsOf({ ...BASE_ENV, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ENTRA_TENANT_ID: TENANT }));
        expect(entraDark).toContain("ENTRA_AGENT_IDENTITIES; ignoring ENTRA_TENANT_ID");
        expect(entraDark).not.toContain("DELEGATED_");
      }),
      { numRuns: 20 },
    );
  });

  test("an inconsistent deployment has no directory at all, so no agent of it has an audience", () => {
    const refusedKinds = (env: Readonly<Record<string, string>>): readonly string[] => {
      const config = parseHostConfig(env);
      if (!config.ok) throw new Error(`generated config invalid: ${JSON.stringify(config.error)}`);
      const legs = planAuthorityLegs(config.value, ISSUER);
      if (legs.ok) throw new Error("expected the deployment to be refused, not given a directory");
      return legs.error.map((fault) => fault.kind);
    };
    fc.assert(
      fc.property(directoryArb, (d) => {
        expect(refusedKinds(envOf(d, { ENTRA_IDENTITY_MODEL: "per-tenant" }))).toEqual(["identity-model-unknown"]);
        expect(refusedKinds(envOf(d, { AGENT_CLIENT_MAP: "{}" }))).toEqual(["agent-identity-orphan"]);
        expect(refusedKinds(envOf(d, { ENTRA_CLIENT_ID: "fugue-agents" }))).toEqual(["removed-key"]);
        expect(refusedKinds(envOf(d, { ENTRA_CLIENT_ID: "fugue-agents", ENTRA_IDENTITY_MODEL: "per-tenant" }))).toEqual([
          "removed-key",
          "identity-model-unknown",
        ]);
        expect(
          refusedKinds(envOf(d, {
            DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
            DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
            DELEGATED_SCOPE: "access_agent",
            HITL_RUN_TTL_SEC: "600",
            DELEGATED_CUSTODY_MAX_SEC: "601",
          })),
        ).toEqual(["custody-max-exceeds-run-ttl"]);
      }),
      { numRuns: 20 },
    );
  });

  test("an unbrokered host carries no directory to audience: its one warning names the directory's keys, never an id", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d);
        const config = parseHostConfig(env);
        if (!config.ok) throw new Error(`generated config invalid: ${JSON.stringify(config.error)}`);
        expect(brokeringOf(undefined, legsOf(env), catalog)).toEqual({ kind: "unbrokered" });
        const keys = ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES", "ENTRA_IDENTITY_MODEL"];
        const named = d.model === "agent-id" ? [...keys, "ENTRA_BLUEPRINT_CLIENT_ID"] : keys;
        expect(unbrokeredIdentityWarning(config.value)).toBe(
          "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: " +
            `ignoring ${named.join(", ")} (set REALM_JWT_ISSUER to use them)`,
        );
        const bare = parseHostConfig(BASE_ENV);
        if (!bare.ok) throw new Error("base config invalid");
        expect(unbrokeredIdentityWarning(bare.value)).toBeUndefined();
        const tenantOnly = parseHostConfig({ ...BASE_ENV, ENTRA_TENANT_ID: TENANT });
        if (!tenantOnly.ok) throw new Error("tenant-only config invalid");
        expect(unbrokeredIdentityWarning(tenantOnly.value)).toEndWith("ignoring ENTRA_TENANT_ID (set REALM_JWT_ISSUER to use it)");
      }),
      { numRuns: 20 },
    );
  });

  test("a dark Entra leg has no directory, so no audience exists: delegation is unavailable naming its keys", () => {
    const legs = legsOf({ ...BASE_ENV, ENTRA_TENANT_ID: TENANT });
    expect(legs.entra.kind).toBe("dark");
    expect(delegationOf(legs.entra)).toEqual({ kind: "unavailable", missing: ["ENTRA_AGENT_IDENTITIES"] });
  });
});
