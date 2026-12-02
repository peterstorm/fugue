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
 * Owner rows (Phase 2), then the sibling entry points in the Waves that add
 * them: the run-authority planner (here: pass 1's expectation driven through
 * pass 2, and re-authorization's shared expectation), then the manifest
 * handler, the run-authority wiring's delegated audience, the HITL service's
 * awaiting view and the runs handler's awaiting block.
 *
 * The HITL service and the runs handler read a parked run's audience only
 * through the wiring's `delegatedAudience` (hitl/service.ts's
 * reauthorizationViewOf, composed by adapters/run-composition.ts): the
 * awaiting block of a parked delegated run carries exactly the owner's answer,
 * the audience of a mapped agent or the gap of an unmapped one, and nothing
 * the record persisted; a parked run with no delegation is shown closed, with
 * no audience at all.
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
import { dagId, nodeId, noopTracer, runId } from "@fuguejs/framework";
import { Hono } from "hono";
import { composeRunAuthorityWiring, type RunAuthorityWiring } from "../adapters/run-authority-wiring.js";
import { markTeam } from "../domain/auth.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../hitl/adapters/run-store.js";
import { createHitlRunService } from "../hitl/service.js";
import { tryRunTimestampMs } from "../hitl/types.js";
import type { HostEnv } from "../http/env.js";
import { createGetRunHandler } from "../http/handlers/runs.js";
import { manifestAuthorityOf } from "../http/handlers/manifest.js";
import { createCapturingLogger, createInMemoryRedis } from "./acceptance/support/identity-fakes.js";
import type { AgentClientId } from "../domain/auth.js";
import { tenantId } from "../domain/tenant-id.js";
import { openDelegationWindow, parseCustodySeconds } from "../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import { issuerFor } from "../domain/entra-user-token.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { accessOf, admitDelegatedPresentation, boundAuthorityOf, planReauthorization, planRunAuthority, unbrokeredAccessOf } from "../domain/run-authority.js";
import { classifyCapabilities } from "../domain/capability-catalog.js";
import type {
  AgentMapping,
  AuthorityLegs,
  CapabilityCatalog,
  DelegatedHeader,
  DelegatedPresentation,
  EntraDirectory,
  EntraObjectId,
  EntraTenantId,
  IdentityTransports,
  RealmSubject,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityInput,
  VerifyDelegatedStep,
} from "../domain/run-authority-contract.js";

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

// ── Sibling rows: run-authority.ts (pass 1 builds the expectation, re-authorization shares it) ──

describe("INV-5 sibling: run-start admission verifies against the owner's audience", () => {
  const DELEGATION_KEYS = {
    DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
  };
  const CLIENT = "c0ffee00-1234-4abc-8def-0123456789ab";
  const FILES_READ = "msgraph:files.read";
  const DAG = dagId("dag-under-test");
  const NOW_SEC = 1_800_000_000;
  const NOW = epochMsOf(NOW_SEC * 1000);
  const USER_OID = "0b0b0b0b-0000-4000-8000-000000000004";
  const USER: RunAuthorityIdentity = {
    kind: "user",
    sub: "realm-user-0" as RealmSubject,
    azp: "fugue-portal",
    entra: { oid: USER_OID as EntraObjectId, tid: TENANT as EntraTenantId },
  };
  const delegatingCatalog = (() => {
    const loaded = loadCapabilityCatalog({ [FILES_READ]: { authority: "delegated", resource: "graph" } });
    if (!loaded.ok) throw new Error("delegated test catalog must parse");
    return loaded.value;
  })();

  const delegatingLegsOf = (d: GeneratedDirectory): AuthorityLegs => legsOf(envOf(d, DELEGATION_KEYS));

  const inputFor = (legs: AuthorityLegs, mapping: AgentMapping, header: DelegatedHeader): RunAuthorityInput => ({
    dagId: DAG,
    identity: USER,
    agent: mapping,
    requirements: [{ nodeId: nodeId("read"), capability: FILES_READ }],
    brokering: brokeringOf(ISSUER, legs, delegatingCatalog),
    header,
  });

  const mapped = (id: string): AgentMapping => ({ kind: "mapped", agentClientId: agent(id) });

  /** pass 1 for a mapped agent presenting a token: the verify step (or a test failure). */
  const verifyStepOf = (legs: AuthorityLegs, id: string): VerifyDelegatedStep => {
    const step = planRunAuthority(inputFor(legs, mapped(id), { kind: "present", token: redactSecret("t") }));
    if (!step.ok || step.value.kind !== "verify-delegated") throw new Error(`expected a verify step: ${JSON.stringify(step)}`);
    return step.value;
  };

  /** A claim set every check but possibly the audience accepts at NOW. */
  const presentedTo = (aud: string): DelegatedPresentation => ({
    kind: "signature-verified",
    claims: {
      ver: "2.0",
      iss: issuerFor(TENANT as EntraTenantId),
      tid: TENANT,
      aud,
      azp: CLIENT,
      oid: USER_OID,
      scp: "access_agent",
      nbf: NOW_SEC - 30,
      exp: NOW_SEC + 3600,
    },
  });

  test("for every mapped agent pass 1 expects the owner's audience; admission accepts a token audienced to it and refuses any other delegated-token-invalid{audience}", () => {
    fc.assert(
      fc.property(directoryArb, fc.uuid(), (d, stranger) => {
        const legs = delegatingLegsOf(d);
        const directory = directoryOf(legs);
        const candidates = [d.blueprint, ...d.identities.values(), stranger.toLowerCase()];
        for (const mappedAgent of d.identities.keys()) {
          const owner = delegatedAudienceFor(directory, agent(mappedAgent));
          if (!owner.ok) throw new Error("a mapped agent must have an audience");
          expect(owner.value).toBe(expectedAudience(d, mappedAgent) as never);
          const step = verifyStepOf(legs, mappedAgent);
          expect(step.expect.audience).toBe(owner.value);
          expect(admitDelegatedPresentation(step, presentedTo(owner.value), NOW).ok).toBe(true);
          for (const other of candidates.filter((c) => c !== owner.value)) {
            expect(admitDelegatedPresentation(step, presentedTo(other), NOW)).toEqual({
              ok: false,
              error: { kind: "delegated-token-invalid", reason: "audience" },
            });
          }
          expect(planRunAuthority(inputFor(legs, mapped(mappedAgent), { kind: "absent" }))).toEqual({
            ok: false,
            error: {
              kind: "delegated-token-required",
              requirements: [{ nodeId: nodeId("read"), capability: FILES_READ }],
              audience: owner.value,
            },
          });
        }
      }),
      { numRuns: 60 },
    );
  });

  test("an agent the DAG does not map, or one outside the directory, is refused agent-client-unmapped with no audience", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const legs = delegatingLegsOf(d);
        const unmapped = { ok: false, error: { kind: "agent-client-unmapped", dagId: DAG } };
        expect(planRunAuthority(inputFor(legs, { kind: "unmapped" }, { kind: "present", token: redactSecret("t") }))).toEqual(unmapped as never);
        for (const outsider of d.outsiders) {
          expect(delegatedAudienceFor(directoryOf(legs), agent(outsider)).ok).toBe(false);
          for (const header of [{ kind: "absent" }, { kind: "present", token: redactSecret("t") }] as const) {
            expect(planRunAuthority(inputFor(legs, mapped(outsider), header))).toEqual(unmapped as never);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  test("re-authorization expects exactly pass 1's audience for the recorded agent, and refuses reauthorization-agent-unmapped once the directory dropped it", () => {
    const custodyMax = parseCustodySeconds(300, 3600);
    if (!custodyMax.ok) throw new Error("custody max fixture invalid");
    fc.assert(
      fc.property(directoryArb.filter((dir) => dir.identities.size > 1), (d) => {
        const legs = delegatingLegsOf(d);
        const [recorded] = [...d.identities.keys()];
        if (recorded === undefined) return;
        const step = verifyStepOf(legs, recorded);
        const pending = admitDelegatedPresentation(step, presentedTo(step.expect.audience), NOW);
        if (!pending.ok) throw new Error(`expected a pending plan: ${JSON.stringify(pending.error)}`);
        const { agentClientId, initiator, access } = pending.value;
        const delegation = openDelegationWindow(NOW, durationOfSeconds(600), custodyMax.value);
        const bound = boundAuthorityOf({ runId: runId("parked-run"), authority: { kind: "user-delegated", agentClientId, initiator, access, delegation } });

        const again = planReauthorization(bound, USER, { kind: "present", token: redactSecret("again") }, legs, NOW);
        expect(again.ok && again.value.step.expect).toEqual(step.expect);
        expect(planReauthorization(bound, USER, { kind: "absent" }, legs, NOW)).toEqual({
          ok: false,
          error: { kind: "reauthorization-token-required", audience: step.expect.audience },
        });

        const dropped = delegatingLegsOf({ ...d, identities: new Map([...d.identities].filter(([a]) => a !== recorded)) });
        expect(planReauthorization(bound, USER, { kind: "present", token: redactSecret("again") }, dropped, NOW)).toEqual({
          ok: false,
          error: { kind: "reauthorization-agent-unmapped" },
        });
      }),
      { numRuns: 60 },
    );
  });
});

// ── Sibling rows: the manifest's published audience (http/handlers/manifest.ts) ──

describe("INV-5 sibling: the manifest tells run-starting callers the owner's audience", () => {
  const DELEGATION_KEYS: Readonly<Record<string, string>> = {
    DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
  };
  const FILES_READ = "msgraph:files.read";
  const delegatingCatalog = (() => {
    const loaded = loadCapabilityCatalog({ [FILES_READ]: { authority: "delegated", resource: "graph" } });
    if (!loaded.ok) throw new Error("delegated test catalog must parse");
    return loaded.value;
  })();
  const READ = [{ nodeId: nodeId("read"), capability: FILES_READ }];

  /** The block a host booted over `env` publishes for `dag-of-<agent>`: the boot BrokeringNow and AGENT_CLIENT_MAP, or a map naming `extra` agents. */
  const publishedHeaderOf = (env: Readonly<Record<string, string>>, owner: string, extra: Readonly<Record<string, string>> = {}) => {
    const config = parseHostConfig(env);
    if (!config.ok) throw new Error(`generated config invalid: ${JSON.stringify(config.error)}`);
    const legs = planAuthorityLegs(config.value, ISSUER);
    if (!legs.ok) throw new Error(`generated directory refused: ${JSON.stringify(legs.error)}`);
    const publication = { brokering: brokeringOf(ISSUER, legs.value, delegatingCatalog), agentClientMap: { ...config.value.AGENT_CLIENT_MAP, ...extra } };
    const block = manifestAuthorityOf(publication, dagId(`dag-of-${owner}`), READ);
    if (block.kind !== "brokered") throw new Error(`expected a brokered block: ${JSON.stringify(block)}`);
    return block.delegatedHeader;
  };

  test("for every mapped agent of either model the manifest publishes the owner's audience, with the tenant and the scope, never the client allowlist", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d, DELEGATION_KEYS);
        const directory = directoryOf(legsOf(env));
        for (const mapped of d.identities.keys()) {
          const owner = delegatedAudienceFor(directory, agent(mapped));
          if (!owner.ok) throw new Error("a mapped agent must have an audience");
          const header = publishedHeaderOf(env, mapped);
          expect(header).toEqual({
            kind: "required",
            header: "X-Fugue-Delegated-Authorization",
            tenant: TENANT as never,
            audience: { kind: "audience", audience: owner.value },
            scope: "access_agent" as never,
          });
          expect(owner.value).toBe(expectedAudience(d, mapped) as never);
          expect(JSON.stringify(header)).not.toContain(DELEGATION_KEYS.DELEGATED_CLIENT_APPS!);
        }
      }),
      { numRuns: 60 },
    );
  });

  test("an agent outside the directory (a removed one included) is published agent-unmapped, never an audience of the directory", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d, DELEGATION_KEYS);
        const directory = directoryOf(legsOf(env));
        const ids = [d.blueprint, ...d.identities.values()];
        for (const outsider of d.outsiders) {
          expect(delegatedAudienceFor(directory, agent(outsider)).ok).toBe(false);
          const header = publishedHeaderOf(env, outsider, { [`dag-of-${outsider}`]: outsider });
          expect(header).toMatchObject({ kind: "required", audience: { kind: "agent-unmapped" } });
          for (const id of ids) expect(JSON.stringify(header)).not.toContain(id);
        }
      }),
      { numRuns: 60 },
    );
  });

  test("a dark delegation leg publishes delegation-unconfigured for every agent, never an audience", () => {
    fc.assert(
      fc.property(directoryArb, fc.subarray(Object.keys(DELEGATION_KEYS), { minLength: 1 }), (d, unset) => {
        const env = envOf(d, Object.fromEntries(Object.entries(DELEGATION_KEYS).filter(([k]) => !unset.includes(k))));
        for (const mapped of d.identities.keys()) {
          expect(publishedHeaderOf(env, mapped)).toEqual({ kind: "delegation-unconfigured" });
        }
      }),
      { numRuns: 30 },
    );
  });
});

// ── Sibling rows: the run-authority wiring's delegatedAudience (adapters/run-authority-wiring.ts) ──

describe("INV-5 sibling: composeRunAuthorityWiring's delegatedAudience answers the owner's audience", () => {
  const DELEGATION_KEYS: Readonly<Record<string, string>> = {
    DELEGATED_CUSTODY_KEYS: CUSTODY_KEYS,
    DELEGATED_CLIENT_APPS: "c0ffee00-1234-4abc-8def-0123456789ab",
    DELEGATED_SCOPE: "access_agent",
  };
  const ROUTED = (() => {
    const parsed = tenantId("acme");
    if (!parsed.ok) throw new Error("routed tenant fixture invalid");
    return parsed.value;
  })();
  const catalog: CapabilityCatalog = (() => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG);
    if (!loaded.ok) throw new Error("code catalog must parse");
    return loaded.value;
  })();
  /** The audience is a configuration answer: no network edge is ever reached. */
  const unreached = async (): Promise<never> => {
    throw new Error("delegatedAudience reaches no network edge");
  };
  const transports: IdentityTransports = {
    realmToken: { post: unreached },
    entraToken: { post: unreached },
    entraJwks: unreached,
    graph: { request: unreached },
  };

  /** The wiring the host would boot with over `env`, and the legs the owner reads. */
  const wiredFrom = (env: Readonly<Record<string, string>>): { readonly wiring: RunAuthorityWiring; readonly legs: AuthorityLegs } => {
    const config = parseHostConfig({ ...env, REALM_JWT_ISSUER: ISSUER, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS });
    if (!config.ok) throw new Error(`generated config invalid: ${JSON.stringify(config.error)}`);
    const composed = composeRunAuthorityWiring({
      config: config.value,
      catalog,
      redis: createInMemoryRedis().redis,
      routedTenant: ROUTED,
      transports,
      logger: createCapturingLogger(),
      tracer: noopTracer,
      audit: createCapturingLogger(),
      now: () => epochMsOf(Date.now()),
    });
    if (!composed.ok) throw new Error(`generated deployment refused: ${JSON.stringify(composed.error)}`);
    return { wiring: composed.value, legs: legsOf({ ...env, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }) };
  };

  test("a mapped agent is {audience: owner answer} under both models; an outsider is agent-unmapped from the owner's Err", () => {
    fc.assert(
      fc.property(directoryArb, (d) => {
        const { wiring, legs } = wiredFrom(envOf(d, DELEGATION_KEYS));
        const directory = directoryOf(legs);
        for (const mapped of d.identities.keys()) {
          const owner = delegatedAudienceFor(directory, agent(mapped));
          if (!owner.ok) throw new Error("a mapped agent must have an owner audience");
          expect(wiring.delegatedAudience(agent(mapped))).toEqual({ kind: "audience", audience: owner.value });
          expect(owner.value).toBe(expectedAudience(d, mapped) as never);
        }
        for (const outsider of d.outsiders) {
          const owner = delegatedAudienceFor(directory, agent(outsider));
          if (owner.ok) throw new Error("an outsider must have no owner audience");
          expect(wiring.delegatedAudience(agent(outsider))).toEqual(owner.error);
          expect(wiring.delegatedAudience(agent(outsider))).toEqual({ kind: "agent-unmapped", agentClientId: agent(outsider) });
        }
      }),
      { numRuns: 60 },
    );
  });

  test("a dark delegation leg answers delegation-unconfigured for every agent, mapped or not, under both models", () => {
    fc.assert(
      fc.property(
        directoryArb,
        fc.subarray(Object.keys(DELEGATION_KEYS), { minLength: 1 }),
        (d, unset) => {
          const env = envOf(d, Object.fromEntries(Object.entries(DELEGATION_KEYS).filter(([k]) => !unset.includes(k))));
          const { wiring, legs } = wiredFrom(env);
          expect(delegationOf(legs.entra)).toMatchObject({ kind: "unavailable" });
          for (const any of [...d.identities.keys(), ...d.outsiders]) {
            expect(wiring.delegatedAudience(agent(any))).toEqual({ kind: "delegation-unconfigured" });
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  describe("INV-5 siblings: the HITL service and GET /runs/:runId read a parked run's audience only from the wiring", () => {
  const T = 1_900_000_000_000;
  const PARKED = { kind: "awaiting-reauthorization", nodeId: nodeId("read-sites"), capability: "msgraph:sites.read", reason: "refused" } as const;
  const DEADLINE = T + 600_000;

  /** A collaborator a status poll never reaches: any method call fails the row. */
  const unreached = <P extends object>(port: string): P =>
    new Proxy({} as P, {
      get: (_target, method) => () => {
        throw new Error(`a status poll reached ${port}.${String(method)}`);
      },
    });

  /** A delegated run of `owner`'s agent, its custody window open until DEADLINE. */
  const delegatedAuthorityOf = (owner: string): RunAuthority => {
    const sitesCatalog = loadCapabilityCatalog({ [PARKED.capability]: { authority: "delegated", resource: "graph" } });
    if (!sitesCatalog.ok) throw new Error("catalog fixture");
    const classified = classifyCapabilities(sitesCatalog.value, [{ nodeId: PARKED.nodeId, capability: PARKED.capability }]);
    if (!classified.ok) throw new Error("classification fixture");
    const access = accessOf(classified.value);
    if (access.kind !== "delegating") throw new Error("a delegating access expected");
    const custodyMax = parseCustodySeconds(600, 3600);
    if (!custodyMax.ok) throw new Error("custody max fixture");
    return {
      kind: "user-delegated",
      agentClientId: agent(owner),
      initiator: { realmSub: "realm-user-parked" as RealmSubject, entra: { oid: "0c0c0c0c-0000-4000-8000-000000000005" as EntraObjectId, tid: TENANT as EntraTenantId } },
      access,
      delegation: openDelegationWindow(epochMsOf(T), durationOfSeconds(600), custodyMax.value),
    };
  };

  /**
   * A run of `owner` parked awaiting re-authorization through the run store's
   * real LC-2 writes, served by the real service and handler, whose audience
   * source is `wiring`'s delegatedAudience as run-composition.ts passes it.
   */
  const parkedRunServed = async (owner: string, wiring: RunAuthorityWiring, authority: RunAuthority) => {
    const leases = createInMemoryRunLeaseAuthority();
    const runStore = createInMemoryRunStore(leases, () => T);
    const id = runId(`parked-${owner}`);
    const at = tryRunTimestampMs(T);
    if (!at.ok) throw new Error("timestamp fixture");
    const created = await runStore.create({
      runId: id,
      dagId: dagId(`dag-of-${owner}`),
      ownerTeam: markTeam("owners"),
      input: null,
      authority,
      status: { kind: "queued" },
      checkpoint: "{}",
      createdAtMs: at.value,
      updatedAtMs: at.value,
    });
    const lease = leases.acquire(id, "parking-worker");
    const running = await runStore.setStatus(lease, { kind: "running" });
    const parked = await runStore.setStatus(lease, PARKED);
    if (!created.ok || !running.ok || !parked.ok) throw new Error("could not park the run");
    const service = createHitlRunService({
      runStore,
      runQueue: unreached("runQueue"),
      decisions: unreached("decisions"),
      notifier: unreached("notifier"),
      executor: unreached("executor"),
      clock: () => T,
      runAuthority: unreached("runAuthority"),
      runTtl: durationOfSeconds(600),
      tenant: ROUTED,
      verifyReauthorization: unreached<{ verify: never }>("verifyReauthorization").verify,
      delegatedAudience: wiring.delegatedAudience,
    });
    const app = new Hono<HostEnv>();
    app.use("*", async (c, next) => {
      c.set("authIdentity", { kind: "admin" });
      await next();
    });
    app.get("/runs/:runId", createGetRunHandler({ hitl: service }));
    return { id, get: () => app.request(`/runs/${id}`) };
  };

  /** The open awaiting block's audience as the runs handler presents the wiring's answer. */
  const presentedAudience = (answer: ReturnType<RunAuthorityWiring["delegatedAudience"]>): unknown =>
    answer.kind === "audience" ? answer.audience : answer;

  test("for every agent of either model, mapped or not, a parked delegated run's open view names exactly the wiring's answer: the owner's audience, or its gap, and no other id of the directory", async () => {
    await fc.assert(
      fc.asyncProperty(directoryArb, async (d) => {
        const { wiring, legs } = wiredFrom(envOf(d, DELEGATION_KEYS));
        const directory = directoryOf(legs);
        for (const owner of [...d.identities.keys(), ...d.outsiders]) {
          const served = await parkedRunServed(owner, wiring, delegatedAuthorityOf(owner));
          const res = await served.get();
          expect(res.status).toBe(200);
          const text = await res.text();
          const answer = wiring.delegatedAudience(agent(owner));
          const owned = delegatedAudienceFor(directory, agent(owner));
          expect(answer).toEqual(owned.ok ? { kind: "audience", audience: owned.value } : owned.error);
          expect(JSON.parse(text)).toEqual({
            ok: true,
            data: {
              runId: served.id,
              dagId: `dag-of-${owner}`,
              status: "awaiting-reauthorization",
              reauthorization: {
                nodeId: PARKED.nodeId,
                capability: PARKED.capability,
                reason: PARKED.reason,
                until: DEADLINE,
                window: "open",
                audience: presentedAudience(answer),
                header: "X-Fugue-Delegated-Authorization",
                endpoint: `/runs/${served.id}/delegation`,
              },
            },
          });
          // The one id the view may name is the owner's answer; no other directory id appears.
          for (const directoryId of [d.blueprint, ...d.identities.values()]) {
            if (!(answer.kind === "audience" && answer.audience === directoryId)) expect(text).not.toContain(directoryId);
          }
        }
      }),
      { numRuns: 25 },
    );
  });

  test("a dark delegation leg: the open view's audience is the wiring's delegation-unconfigured gap for every agent", async () => {
    await fc.assert(
      fc.asyncProperty(directoryArb, async (d) => {
        const { wiring } = wiredFrom(envOf(d));
        for (const owner of [...d.identities.keys(), ...d.outsiders]) {
          const res = await (await parkedRunServed(owner, wiring, delegatedAuthorityOf(owner))).get();
          expect(JSON.parse(await res.text())).toMatchObject({ data: { reauthorization: { window: "open", audience: { kind: "delegation-unconfigured" } } } });
        }
      }),
      { numRuns: 10 },
    );
  });

  test("a parked run with no delegation is shown closed: no audience, header or endpoint, nothing asked of the wiring", async () => {
    const [directory] = fc.sample(directoryArb, 1);
    if (directory === undefined) throw new Error("a generated directory expected");
    const { wiring } = wiredFrom(envOf(directory, DELEGATION_KEYS));
    const asked: string[] = [];
    const counting: RunAuthorityWiring = {
      ...wiring,
      delegatedAudience: (who) => {
        asked.push(who);
        return wiring.delegatedAudience(who);
      },
    };
    const served = await parkedRunServed("agent-x", counting, { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) });
    const body: unknown = JSON.parse(await (await served.get()).text());
    expect(body).toEqual({
      ok: true,
      data: {
        runId: served.id,
        dagId: "dag-of-agent-x",
        status: "awaiting-reauthorization",
        reauthorization: { nodeId: PARKED.nodeId, capability: PARKED.capability, reason: PARKED.reason, until: T, window: "closed" },
      },
    });
    expect(asked).toEqual([]);
  });
  });
});
