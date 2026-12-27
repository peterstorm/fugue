/**
 * INV-5 matrix: the delegated audience has exactly one source.
 *
 * Owner: `delegatedAudienceFor(directory, agentClientId)` in
 * `domain/authority-legs.ts`. Under the Agent ID model each mapped agent's
 * delegated Entra user token is audienced to that agent's own blueprint (never
 * shared, NFR-011); under the app-registration model to the agent's own app
 * id: either way no two agents share an audience. An agent absent from
 * the directory (a parked run can outlive a configuration change) is
 * `Err(agent-unmapped)` under either model, never a default.
 *
 * Directories are generated for both models (agent maps, blueprints, agents
 * outside the map) and built the way production builds them: env strings
 * through `parseHostConfig`, then `planAuthorityLegs`. So every row reads the
 * directory the host would boot with, never a hand-assembled one.
 *
 * The owner rows, then the sibling entry points: the run-authority planner
 * (here: pass 1's expectation driven through pass 2, and re-authorization's
 * shared expectation), then the manifest handler, the run-authority wiring's
 * delegated audience, the HITL service's awaiting view and the runs handler's
 * awaiting block (over fixtures/parked-run.ts's parked run).
 *
 * The HITL service and the runs handler read a parked run's audience only
 * through the wiring's `delegatedAudience` (hitl/run-view.ts's
 * reauthorizationViewOf, composed by adapters/run-composition.ts): the
 * awaiting block of a parked delegated run carries exactly the owner's answer,
 * the audience of a mapped agent (with the delegating leg's tenant and scope,
 * as the manifest publishes them) or the gap of an unmapped one (with
 * neither), and nothing the record persisted; a parked run with no delegation has no run deadline
 * and is refused as an invariant breach, with no audience at all.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { CAPABILITY_CATALOG } from "../domain/capability-catalog.js";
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
import { composeRunAuthorityWiring, type RunAuthorityWiring } from "../adapters/run-authority-wiring.js";
import { markTeam } from "../domain/auth.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../hitl/adapters/run-store.js";
import { manifestAuthorityOf } from "../domain/manifest-authority.js";
import { createCapturingLogger } from "./acceptance/support/capturing-sinks.js";
import { createInMemoryRedis } from "./acceptance/support/in-memory-redis.js";
import {
  BASE_ENV,
  catalogOf,
  configOf,
  DELEGATED_CLIENT as CLIENT,
  DELEGATED_SCOPE,
  DELEGATION_ENV as DELEGATION_KEYS,
  deploymentEnv,
  legsOf as legsUnder,
  withoutKeys,
} from "./fixtures/identity-deployment-env.js";
// Every agent client id, realm subject and Entra id here goes through its production parser (`agent` is agentOf).
import { agentOf as agent, delegatingAccessFor, entraTenantOf, initiatorOf, required } from "./fixtures/delegation-fixtures.js";
import { hitlServiceOf, parkRun, runsAppOver } from "./fixtures/parked-run.js";
import { UNBROKERED_AUTHORITY } from "./fixtures/run-authority-fakes.js";
import { tenantId } from "../domain/tenant-id.js";
import { openDelegationWindow } from "../domain/delegated-custody.js";
import { parseCustodySeconds } from "../domain/__tests__/fixtures/custody-seconds.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import { issuerFor } from "../domain/entra-user-token.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { boundAs } from "../domain/__tests__/fixtures/admitted-run.js";
import { admitDelegatedPresentation, planReauthorization, planRunAuthority } from "../domain/run-authority.js";
import type {
  AgentMapping,
  AuthorityLegs,
  CapabilityCatalog,
  DelegatedHeader,
  DelegatedPresentation,
  EntraDirectory,
  IdentityTransports,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityInput,
  VerifyDelegatedStep,
} from "../domain/run-authority-contract.js";

const ISSUER = "https://kc.example.com/realms/fugue-platform";
const TENANT = "3f6c1a52-8d4e-4b7a-9c21-5e0d7f8a9b10";
const CREDS = JSON.stringify({ "fugue-agent-0": { clientId: "kc", clientSecret: "s" } });
const FILES_READ = "msgraph:files.read";

/** The code catalog, and a catalog whose one capability is delegated. */
const CODE_CATALOG: CapabilityCatalog = catalogOf(CAPABILITY_CATALOG);
const DELEGATING_CATALOG: CapabilityCatalog = catalogOf({ [FILES_READ]: { authority: "delegated", resource: "graph", permissions: ["User.Read"] } });

type Model = "agent-id" | "app-registration";

/**
 * A deployment's directory as generated: agent client → its own Entra app id,
 * agent client → its own blueprint (written under agent-id only), and agents
 * outside the map. Every id is distinct.
 */
type GeneratedDirectory = {
  readonly model: Model;
  readonly identities: ReadonlyMap<string, string>;
  readonly blueprints: ReadonlyMap<string, string>;
  readonly outsiders: readonly string[];
};

const agentIdArb = fc.stringMatching(/^fugue-agent-[a-z0-9]{1,6}$/);

const directoryArb: fc.Arbitrary<GeneratedDirectory> = fc
  .record({
    model: fc.constantFrom<Model>("agent-id", "app-registration"),
    agents: fc.uniqueArray(agentIdArb, { minLength: 1, maxLength: 5 }),
    // Five identity ids, then five blueprint ids.
    ids: fc.uniqueArray(fc.uuid(), { minLength: 10, maxLength: 10, selector: (id) => id.toLowerCase() }),
    outsiders: fc.uniqueArray(agentIdArb, { maxLength: 3 }),
  })
  .map(({ model, agents, ids, outsiders }) => ({
    model,
    identities: new Map(agents.map((agent, i) => [agent, (ids[i] ?? "").toLowerCase()])),
    blueprints: new Map(agents.map((agent, i) => [agent, (ids[i + 5] ?? "").toLowerCase()])),
    outsiders: outsiders.filter((o) => !agents.includes(o)),
  }));

/** Every id the generated directory holds: its agent identities and its blueprints. */
const directoryIdsOf = (d: GeneratedDirectory): readonly string[] => [...d.blueprints.values(), ...d.identities.values()];

/** The generated deployment as host env: each mapped agent's DAG `dag-of-<agent>`, and the directory's Entra leg; `extra` on top. */
const envOf = (d: GeneratedDirectory, extra: Readonly<Record<string, string>> = {}): Record<string, string> =>
  deploymentEnv(
    {
      agentClientMap: Object.fromEntries([...d.identities.keys()].map((a) => [`dag-of-${a}`, a])),
      entra: {
        tenant: TENANT,
        model: d.model,
        // Each mapped agent's own blueprint: an agent dropped from the identities drops its blueprint with it.
        ...(d.model === "agent-id"
          ? { blueprints: Object.fromEntries([...d.identities.keys()].map((a) => [a, d.blueprints.get(a) ?? ""])) }
          : {}),
        agentIdentities: Object.fromEntries(d.identities),
      },
    },
    extra,
  );

/** The legs a brokered host over `env` boots with. */
const legsOf = (env: Readonly<Record<string, string>>): AuthorityLegs => legsUnder(env, ISSUER);

const directoryOf = (legs: AuthorityLegs): EntraDirectory => {
  if (legs.entra.kind !== "wired") throw new Error("expected a wired Entra leg");
  return legs.entra.directory;
};

/** What INV-5 says the audience is, read from the generated deployment, not from the owner. */
const expectedAudience = (d: GeneratedDirectory, agent: string): string | undefined => {
  const own = d.identities.get(agent);
  if (own === undefined) return undefined;
  return d.model === "agent-id" ? d.blueprints.get(agent) : own;
};

/** The owner's audience for a mapped agent; an agent the directory does not hold fails the row. */
const audienceOrThrow = (directory: EntraDirectory, id: string) => {
  const owner = delegatedAudienceFor(directory, agent(id));
  if (!owner.ok) throw new Error(`a mapped agent must have an audience: ${id}`);
  return owner.value;
};

const RUNS = { numRuns: 150 };

describe("INV-5 owner: delegatedAudienceFor over generated directories of both models", () => {
  test("every mapped agent's audience is its own blueprint under agent-id and its own app id under app-registration", async () => {
    await fc.assert(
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

  test("under either model no two mapped agents share an audience (NFR-011): a user token for one agent is never another's", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const directory = directoryOf(legsOf(envOf(d)));
        const audiences = [...d.identities.keys()].map((a) => audienceOrThrow(directory, a));
        expect(new Set(audiences).size).toBe(d.identities.size);
      }),
      RUNS,
    );
  });

  test("under app-registration no agent is audienced to a blueprint; under agent-id none to an agent identity", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const directory = directoryOf(legsOf(envOf(d)));
        const audiences = [...d.identities.keys()].map((a) => audienceOrThrow(directory, a));
        const other = d.model === "agent-id" ? [...d.identities.values()] : [...d.blueprints.values()];
        for (const id of other) expect(audiences).not.toContain(id as never);
      }),
      RUNS,
    );
  });

  test("an agent outside the directory is Err(agent-unmapped) under either model, never an audience", async () => {
    await fc.assert(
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

  test("a parked run's agent removed by a configuration change is Err(agent-unmapped) under the new directory", async () => {
    await fc.assert(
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

  test("switching the model is configuration only: the same agents answer their own blueprints, then their own app ids", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const agentId = directoryOf(legsOf(envOf({ ...d, model: "agent-id" })));
        const appRegistration = directoryOf(legsOf(envOf({ ...d, model: "app-registration" })));
        for (const [mapped, own] of d.identities) {
          expect(delegatedAudienceFor(agentId, agent(mapped))).toEqual({ ok: true, value: d.blueprints.get(mapped) as never });
          expect(delegatedAudienceFor(appRegistration, agent(mapped))).toEqual({ ok: true, value: own as never });
        }
      }),
      RUNS,
    );
  });
});

describe("INV-5: the directory the owner reads is the one the boot legs carry", () => {
  test("the brokered state, the delegation leg and the mint legs all carry the very directory the owner answers from", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const legs = legsOf(envOf(d, { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ...DELEGATION_KEYS }));
        const directory = directoryOf(legs);
        const brokering = brokeringOf(ISSUER, legs, CODE_CATALOG);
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

  test("the mint legs carry the directory only when the Keycloak leg is wired too: dark names every missing key", async () => {
    await fc.assert(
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

  test("the boot warning names the dark part of the directory's legs, and nothing when every leg is wired", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        expect(unwiredLegsWarning(legsOf(envOf(d, { KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS, ...DELEGATION_KEYS })))).toBeUndefined();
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

  test("an inconsistent deployment has no directory at all, so no agent of it has an audience", async () => {
    const refusedKinds = (env: Readonly<Record<string, string>>): readonly string[] => {
      const legs = planAuthorityLegs(configOf(env), ISSUER);
      if (legs.ok) throw new Error("expected the deployment to be refused, not given a directory");
      return legs.error.map((fault) => fault.kind);
    };
    await fc.assert(
      fc.property(directoryArb, (d) => {
        expect(refusedKinds(envOf(d, { ENTRA_IDENTITY_MODEL: "per-tenant" }))).toEqual(["identity-model-unknown"]);
        // Under agent-id the unmapped agents' blueprints are orphans too.
        expect(refusedKinds(envOf(d, { AGENT_CLIENT_MAP: "{}" }))).toEqual(
          d.model === "agent-id" ? ["agent-identity-orphan", "blueprint-orphan"] : ["agent-identity-orphan"],
        );
        expect(refusedKinds(envOf(d, { ENTRA_CLIENT_ID: "fugue-agents" }))).toEqual(["removed-key"]);
        expect(refusedKinds(envOf(d, { ENTRA_CLIENT_ID: "fugue-agents", ENTRA_IDENTITY_MODEL: "per-tenant" }))).toEqual([
          "removed-key",
          "identity-model-unknown",
        ]);
        expect(
          refusedKinds(envOf(d, { ...DELEGATION_KEYS, HITL_RUN_TTL_SEC: "600", DELEGATED_CUSTODY_MAX_SEC: "601" })),
        ).toEqual(["custody-max-exceeds-run-ttl"]);
      }),
      { numRuns: 20 },
    );
  });

  test("an unbrokered host carries no directory to audience: its one warning names the directory's keys, never an id", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d);
        expect(brokeringOf(undefined, legsOf(env), CODE_CATALOG)).toEqual({ kind: "unbrokered" });
        const keys = ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES", "ENTRA_IDENTITY_MODEL"];
        const named = d.model === "agent-id" ? [...keys, "ENTRA_AGENT_BLUEPRINTS"] : keys;
        expect(unbrokeredIdentityWarning(configOf(env))).toBe(
          "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: " +
            `ignoring ${named.join(", ")} (set REALM_JWT_ISSUER to use them)`,
        );
        expect(unbrokeredIdentityWarning(configOf(BASE_ENV))).toBeUndefined();
        expect(unbrokeredIdentityWarning(configOf({ ...BASE_ENV, ENTRA_TENANT_ID: TENANT }))).toEndWith(
          "ignoring ENTRA_TENANT_ID (set REALM_JWT_ISSUER to use it)",
        );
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
  const DAG = dagId("dag-under-test");
  const NOW_SEC = 1_800_000_000;
  const NOW = epochMsOf(NOW_SEC * 1000);
  const USER_OID = "0b0b0b0b-0000-4000-8000-000000000004";
  const USER_INITIATOR = initiatorOf("realm-user-0", USER_OID, TENANT);
  const USER: RunAuthorityIdentity = { kind: "user", sub: USER_INITIATOR.realmSub, azp: "fugue-portal", entra: USER_INITIATOR.entra };
  const delegatingLegsOf = (d: GeneratedDirectory): AuthorityLegs => legsOf(envOf(d, DELEGATION_KEYS));

  const inputFor = (legs: AuthorityLegs, mapping: AgentMapping, header: DelegatedHeader): RunAuthorityInput => ({
    dagId: DAG,
    identity: USER,
    agent: mapping,
    requirements: [{ nodeId: nodeId("read"), capability: FILES_READ }],
    brokering: brokeringOf(ISSUER, legs, DELEGATING_CATALOG),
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
      iss: issuerFor(entraTenantOf(TENANT)),
      tid: TENANT,
      aud,
      azp: CLIENT,
      oid: USER_OID,
      scp: DELEGATED_SCOPE,
      nbf: NOW_SEC - 30,
      exp: NOW_SEC + 3600,
    },
  });

  test("for every mapped agent pass 1 expects the owner's audience; admission accepts a token audienced to it and refuses any other delegated-token-invalid{audience}", async () => {
    await fc.assert(
      fc.property(directoryArb, fc.uuid(), (d, stranger) => {
        const legs = delegatingLegsOf(d);
        const directory = directoryOf(legs);
        const candidates = [...directoryIdsOf(d), stranger.toLowerCase()];
        for (const mappedAgent of d.identities.keys()) {
          const owner = audienceOrThrow(directory, mappedAgent);
          expect(owner).toBe(expectedAudience(d, mappedAgent) as never);
          const step = verifyStepOf(legs, mappedAgent);
          expect(step.expect.audience).toBe(owner);
          expect(admitDelegatedPresentation(step, presentedTo(owner), NOW).ok).toBe(true);
          for (const other of candidates.filter((c) => c !== owner)) {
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
              audience: owner,
            },
          });
        }
      }),
      { numRuns: 60 },
    );
  });

  test("an agent the DAG does not map, or one outside the directory, is refused agent-client-unmapped with no audience", async () => {
    await fc.assert(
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

  test("re-authorization expects exactly pass 1's audience for the recorded agent, and refuses reauthorization-agent-unmapped once the directory dropped it", async () => {
    const custodyMax = required(parseCustodySeconds(300, 3600), "custody max");
    await fc.assert(
      fc.property(directoryArb.filter((dir) => dir.identities.size > 1), (d) => {
        const legs = delegatingLegsOf(d);
        const [recorded] = [...d.identities.keys()];
        if (recorded === undefined) return;
        const step = verifyStepOf(legs, recorded);
        const pending = admitDelegatedPresentation(step, presentedTo(step.expect.audience), NOW);
        if (!pending.ok) throw new Error(`expected a pending plan: ${JSON.stringify(pending.error)}`);
        const { agentClientId, initiator, access } = pending.value;
        const delegation = openDelegationWindow(NOW, durationOfSeconds(600), custodyMax);
        const bound = boundAs(runId("parked-run"), { kind: "user-delegated", agentClientId, initiator, access, delegation });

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
  const READ = [{ nodeId: nodeId("read"), capability: FILES_READ }];

  /** The block a host booted over `env` publishes for `dag-of-<agent>`: the boot BrokeringNow and AGENT_CLIENT_MAP, or a map naming `extra` agents. */
  const publishedHeaderOf = (env: Readonly<Record<string, string>>, owner: string, extra: Readonly<Record<string, string>> = {}) => {
    const publication = {
      brokering: brokeringOf(ISSUER, legsOf(env), DELEGATING_CATALOG),
      agentClientMap: { ...configOf(env).AGENT_CLIENT_MAP, ...extra },
    };
    const block = manifestAuthorityOf(publication, dagId(`dag-of-${owner}`), READ);
    if (block.kind !== "brokered") throw new Error(`expected a brokered block: ${JSON.stringify(block)}`);
    return block.delegatedHeader;
  };

  test("for every mapped agent of either model the manifest publishes the owner's audience, with the tenant and the scope, never the client allowlist", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d, DELEGATION_KEYS);
        const directory = directoryOf(legsOf(env));
        for (const mapped of d.identities.keys()) {
          const owner = audienceOrThrow(directory, mapped);
          const header = publishedHeaderOf(env, mapped);
          expect(header).toEqual({
            kind: "required",
            header: "X-Fugue-Delegated-Authorization",
            tenant: TENANT as never,
            audience: { kind: "audience", audience: owner },
            scope: DELEGATED_SCOPE as never,
          });
          expect(owner).toBe(expectedAudience(d, mapped) as never);
          expect(JSON.stringify(header)).not.toContain(CLIENT);
        }
      }),
      { numRuns: 60 },
    );
  });

  test("an agent outside the directory (a removed one included) is published agent-unmapped, never an audience of the directory", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const env = envOf(d, DELEGATION_KEYS);
        const directory = directoryOf(legsOf(env));
        const ids = directoryIdsOf(d);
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

  test("a dark delegation leg publishes delegation-unconfigured for every agent, never an audience", async () => {
    await fc.assert(
      fc.property(directoryArb, fc.subarray(Object.keys(DELEGATION_KEYS), { minLength: 1 }), (d, unset) => {
        const env = envOf(d, withoutKeys(DELEGATION_KEYS, unset));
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
  const ROUTED = required(tenantId("acme"), "routed tenant");
  /** The audience is a configuration answer: no network edge is ever reached. */
  const unreachedEdge = async (): Promise<never> => {
    throw new Error("delegatedAudience reaches no network edge");
  };
  const transports: IdentityTransports = {
    realmToken: { post: unreachedEdge },
    entraToken: { post: unreachedEdge },
    entraJwks: unreachedEdge,
    graph: { request: unreachedEdge },
  };

  /** The wiring the host would boot with over `env`, and the legs the owner reads. */
  const wiredFrom = (env: Readonly<Record<string, string>>): { readonly wiring: RunAuthorityWiring; readonly legs: AuthorityLegs } => {
    const composed = composeRunAuthorityWiring({
      config: configOf({ ...env, REALM_JWT_ISSUER: ISSUER, KEYCLOAK_AGENT_CLIENT_CREDENTIALS: CREDS }),
      catalog: CODE_CATALOG,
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

  /** The wiring's answer for a mapped agent: the owner's audience, with the deployment's tenant and delegated scope (the manifest's `required` values). */
  const namedAudienceOf = (owner: ReturnType<typeof audienceOrThrow>) =>
    (({
      kind: "audience",
      audience: owner,
      tenant: entraTenantOf(TENANT),
      scope: DELEGATED_SCOPE as never
    }) as const);

  test("a mapped agent is {audience: owner answer, the leg's tenant and scope} under both models; an outsider is agent-unmapped from the owner's Err", async () => {
    await fc.assert(
      fc.property(directoryArb, (d) => {
        const { wiring, legs } = wiredFrom(envOf(d, DELEGATION_KEYS));
        const directory = directoryOf(legs);
        for (const mapped of d.identities.keys()) {
          const owner = audienceOrThrow(directory, mapped);
          expect(wiring.delegatedAudience(agent(mapped))).toEqual(namedAudienceOf(owner));
          expect(owner).toBe(expectedAudience(d, mapped) as never);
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

  test("a dark delegation leg answers delegation-unconfigured for every agent, mapped or not, under both models", async () => {
    await fc.assert(
      fc.property(
        directoryArb,
        fc.subarray(Object.keys(DELEGATION_KEYS), { minLength: 1 }),
        (d, unset) => {
          const { wiring, legs } = wiredFrom(envOf(d, withoutKeys(DELEGATION_KEYS, unset)));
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

    /** A delegated run of `owner`'s agent, its custody window open until DEADLINE. */
    const delegatedAuthorityOf = (owner: string): RunAuthority => {
      const sitesCatalog = catalogOf({ [PARKED.capability]: { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] } });
      const custodyMax = required(parseCustodySeconds(600, 3600), "custody max");
      return {
        kind: "user-delegated",
        agentClientId: agent(owner),
        initiator: initiatorOf("realm-user-parked", "0c0c0c0c-0000-4000-8000-000000000005", TENANT),
        access: delegatingAccessFor(sitesCatalog, [{ nodeId: PARKED.nodeId, capability: PARKED.capability }]),
        delegation: openDelegationWindow(epochMsOf(T), durationOfSeconds(600), custodyMax),
      };
    };

    /**
     * A run of `owner` parked awaiting re-authorization through the run store's
     * real LC-2 writes, served by the real service and handler, whose audience
     * source is `wiring`'s delegatedAudience as run-composition.ts passes it.
     * A status poll reaches no other collaborator.
     */
    const parkedRunServed = async (owner: string, wiring: RunAuthorityWiring, authority: RunAuthority) => {
      const leases = createInMemoryRunLeaseAuthority();
      const runStore = createInMemoryRunStore(leases, () => T);
      const id = runId(`parked-${owner}`);
      await parkRun({
        runStore,
        create: { runId: id, dagId: dagId(`dag-of-${owner}`), ownerTeam: markTeam("owners"), authority, atMs: T },
        lease: () => leases.acquire(id, "parking-worker"),
        parked: PARKED,
      });
      const service = hitlServiceOf({
        runStore,
        clock: () => T,
        runAuthority: { delegatedAudience: wiring.delegatedAudience },
        runTtl: durationOfSeconds(600),
        tenant: ROUTED,
      });
      const app = runsAppOver(service, { kind: "admin" });
      return { id, get: () => app.request(`/runs/${id}`) };
    };

    /** The open awaiting block's audience fields as the runs handler presents the wiring's answer: a named one with its tenant and scope, a gap alone. */
    const presentedAudience = (answer: ReturnType<RunAuthorityWiring["delegatedAudience"]>): Readonly<Record<string, unknown>> =>
      answer.kind === "audience" ? { audience: answer.audience, tenant: answer.tenant, scope: answer.scope } : { audience: answer };

    test("for every agent of either model, mapped or not, a parked delegated run's open view names exactly the wiring's answer: the owner's audience, or its gap, and no other id of the directory", async () => {
      await fc.assert(
        fc.property(directoryArb, async (d) => {
          const { wiring, legs } = wiredFrom(envOf(d, DELEGATION_KEYS));
          const directory = directoryOf(legs);
          for (const owner of [...d.identities.keys(), ...d.outsiders]) {
            const served = await parkedRunServed(owner, wiring, delegatedAuthorityOf(owner));
            const res = await served.get();
            expect(res.status).toBe(200);
            const text = await res.text();
            const answer = wiring.delegatedAudience(agent(owner));
            const owned = delegatedAudienceFor(directory, agent(owner));
            expect(answer).toEqual(owned.ok ? namedAudienceOf(owned.value) : owned.error);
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
                  ...presentedAudience(answer),
                  header: "X-Fugue-Delegated-Authorization",
                  endpoint: `/runs/${served.id}/delegation`,
                },
              },
            });
            // The one id the view may name is the owner's answer; no other directory id appears.
            for (const directoryId of directoryIdsOf(d)) {
              if (!(answer.kind === "audience" && answer.audience === directoryId)) expect(text).not.toContain(directoryId);
            }
          }
        }),
        { numRuns: 25 },
      );
    });

    test("a dark delegation leg: the open view's audience is the wiring's delegation-unconfigured gap for every agent", async () => {
      await fc.assert(
        fc.property(directoryArb, async (d) => {
          const { wiring } = wiredFrom(envOf(d));
          for (const owner of [...d.identities.keys(), ...d.outsiders]) {
            const res = await (await parkedRunServed(owner, wiring, delegatedAuthorityOf(owner))).get();
            const body: unknown = JSON.parse(await res.text());
            expect(body).toMatchObject({ data: { reauthorization: { window: "open", audience: { kind: "delegation-unconfigured" } } } });
            // A gap names no tenant or scope: the host states them exactly when it names the audience.
            expect(body).not.toMatchObject({ data: { reauthorization: { tenant: expect.anything() } } });
            expect(body).not.toMatchObject({ data: { reauthorization: { scope: expect.anything() } } });
          }
        }),
        { numRuns: 10 },
      );
    });

    test("a parked run with no delegation has no run deadline to show: the poll refuses it as an invariant breach, no audience, header or endpoint, nothing asked of the wiring", async () => {
      const [directory] = await fc.sample(directoryArb, {
        numRuns: 1
      });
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
      const served = await parkedRunServed("agent-x", counting, UNBROKERED_AUTHORITY);
      const res = await served.get();
      expect(res.status).toBe(500);
      const text = await res.text();
      const body: unknown = JSON.parse(text);
      // One disclosure path (discloseHostError): the breach answers the generic server-fault message; its detail is logged, never disclosed.
      expect(body).toEqual({
        ok: false,
        error: "internal-invariant-violated",
        message: "An unexpected error occurred",
        runId: served.id,
      });
      expect(text).not.toContain("delegated authority");
      expect(asked).toEqual([]);
    });
  });
});
