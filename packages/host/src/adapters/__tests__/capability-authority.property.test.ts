/**
 * Property tests for the capability authority (adapters/capability-authority.ts)
 * under fast-check scheduled interleavings: every realm mint, Entra acquisition
 * and custody redeem resolves in an order the scheduler picks.
 *
 * - no credential is ever served across (Entra identity, authority mode, user):
 *   each handle presents a credential issued for exactly its run's identity, the
 *   capability's admitted mode and, for a delegated one, the run's initiator
 * - single flight per cell key (NFR-012): one app acquisition per (identity,
 *   capability) across every run, one delegated redeem per (run, capability)
 * - N delegated capabilities in one run, over the real custody cell and cipher:
 *   every redeem presents the same write-once refresh credential, the custody
 *   record stays byte-identical, nothing is revoked, and no plaintext
 *   credential reaches the store
 * - the pure per-requirement decision (decideAdmitted) over generated
 *   assignments, org hosts and identity outcomes: the gate before the identity,
 *   the identity before the serving handle, and an audited refusal exactly when
 *   the refusal has a federation subject
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { dagId, nodeId, ok, runId as runIdOf, type Capability, type ScopedCapabilityHandle } from "@fuguejs/framework";
import { createCapabilityAuthority, decideAdmitted } from "../capability-authority.js";
import { createCustodyCipher } from "../custody-cipher.js";
import { createRunCustodyCell } from "../run-custody-cell.js";
import type { AgentClientId } from "../../domain/auth.js";
import { brokeredNamespacesOf } from "../../domain/capability-catalog.js";
import type { AuditPort, CapabilityAuthorityDeps, EntraIdentityRef, RunCustodyCellOf } from "../../domain/capability-authority-contract.js";
import type { DynamicsReadHandle, SitesReadHandle, MailSendHandle } from "../../domain/capability-scope.js";
import { custodyBindingOf, transitionCustody } from "../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../domain/__tests__/fixtures/custody-seconds.js";
import { epochMsOf } from "../../domain/duration.js";
import { custodyKeyOf, establishmentOf, readCustody } from "../../domain/port/delegated-custody-store.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import { boundAuthorityOf } from "../../domain/bound-authority.js";
import type { BoundAuthority, BrokeredRunAuthority, UserDelegatedAuthority } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";
import type { LogPort } from "../../ports.js";
import {
  CALENDAR_READ,
  CATALOG,
  DYNAMICS_READ,
  MAIL_SEND,
  SITES_READ,
  T0,
  admittedOf,
  agentRun,
  credentialOf,
  delegatedRun,
  entraIdentityOf,
  initiatorOf,
  unwrap,
  userAppRun,
} from "./fixtures/capability-authority-kit.js";
import { custodyKeyringOf } from "./fixtures/custody-keyring.js";
import { realmAssertionFor } from "./fixtures/token-request.js";

const ROUTED_TENANT = "tenant-a" as TenantId;
const DELEGATED = [SITES_READ, DYNAMICS_READ] as const;
/** The modes the minted capabilities are admitted in: CATALOG's, for the three this property mints. */
const MODE_OF: Readonly<Record<string, "app" | "delegated">> = { [MAIL_SEND]: "app", [SITES_READ]: "delegated", [DYNAMICS_READ]: "delegated" };

const AGENTS = ["fugue-agent-a", "fugue-agent-b"] as AgentClientId[];
const ENTRA_ID_OF = (agent: AgentClientId): string => `e0e0e0e0-0000-4000-8000-00000000000${AGENTS.indexOf(agent)}`;
const USERS = ["0a0a0a0a-0000-4000-8000-00000000000a", "0b0b0b0b-0000-4000-8000-00000000000b"];

const identityFor = (agent: AgentClientId): EntraIdentityRef =>
  entraIdentityOf(ENTRA_ID_OF(agent), { kind: "agent-id", blueprint: "b1b1b1b1-0000-4000-8000-000000000001" });

/** A run as the property generates it; its access is the real admission module's for the capabilities it may require. */
type RunSpec = { readonly agent: AgentClientId; readonly kind: "agent" | "user-app" | "user-delegated"; readonly user: string };

const boundOf = (spec: RunSpec, index: number): BoundAuthority<BrokeredRunAuthority> => {
  const runId = runIdOf(`run-${index}`);
  const initiator = initiatorOf(`realm-${spec.user}`, spec.user);
  if (spec.kind === "agent") return agentRun(runId, spec.agent, [MAIL_SEND]);
  if (spec.kind === "user-app") return userAppRun(runId, spec.agent, initiator, [MAIL_SEND]);
  return delegatedRun(runId, spec.agent, initiator, [MAIL_SEND, ...DELEGATED]);
};

const silent: LogPort = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Every port but the custody cell: the app fakes resolve when the scheduler says, and count what they were asked. */
const portsOf = (s: fc.Scheduler, counts: { mint: number; app: number }): Omit<CapabilityAuthorityDeps, "custodyCellOf"> => ({
  identityOf: (agent) => ok(identityFor(agent)),
  brokered: brokeredNamespacesOf(CATALOG),
  assignedScopes: () => new Set(Object.keys(MODE_OF)),
  dynamicsOrgHost: "acme.crm4.dynamics.com",
  mint: {
    mintFederationAssertion: (_agent, capability) => {
      counts.mint += 1;
      return s.schedule(Promise.resolve(ok(realmAssertionFor(capability))), "mint");
    },
  },
  entra: {
    acquireApp: (identity, assertion) => {
      counts.app += 1;
      const token = `app|${identity.identity}|-|${assertion.capability.name}|${counts.app}`;
      return s.schedule(Promise.resolve(ok(credentialOf(token))), "acquireApp");
    },
    establishDelegation: () => Promise.reject(new Error("never on the mint path")),
    redeemDelegation: () => Promise.reject(new Error("only the custody cell redeems")),
  },
  graph: { request: async () => ({ status: 200, json: { displayName: "site", value: [] } }) },
  tracer: { withSpan: (_name, _type, fn) => fn() },
  logger: silent,
  audit: silent as AuditPort,
  now: () => epochMsOf(T0),
});

/** The bearer a handle's one operation presents downstream. */
const presented = async (handle: ScopedCapabilityHandle, capability: string, bearers: string[]): Promise<string> => {
  const before = bearers.length;
  const client = (handle as Readonly<Record<string, { readonly client: unknown }>>)[capability]?.client;
  if (capability === MAIL_SEND) await (client as MailSendHandle).sendMail({ from: "a@x.test", to: "b@x.test", subject: "s", body: "b" });
  else if (capability === SITES_READ) await (client as SitesReadHandle).readSite("site");
  else await (client as DynamicsReadHandle).read({ entity: "accounts" });
  return bearers[before] ?? "none";
};

const runSpecArb: fc.Arbitrary<RunSpec> = fc.record({
  agent: fc.constantFrom(...AGENTS),
  kind: fc.constantFrom("agent" as const, "user-app" as const, "user-delegated" as const),
  user: fc.constantFrom(...USERS),
});

const mintArb = fc.record({ run: fc.nat(), capability: fc.constantFrom(MAIL_SEND, SITES_READ, DYNAMICS_READ) });

describe("capability authority under scheduled interleavings", () => {
  it("FR-014, NFR-012: no credential is served across (identity, mode, oid), and each cell key acquires once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.array(runSpecArb, { minLength: 1, maxLength: 4 }), fc.array(mintArb, { minLength: 1, maxLength: 10 }), async (s, specs, requests) => {
        const counts = { mint: 0, app: 0 };
        let redeems = 0;
        const custodyCellOf: RunCustodyCellOf = (bound) => ({
          redeem: ({ identity, gated }) => {
            redeems += 1;
            const token = `delegated|${identity.identity}|${bound.authority.initiator.entra.oid}|${gated.capability.name}|${redeems}`;
            return s.schedule(Promise.resolve(ok(credentialOf(token))), "redeem");
          },
        });
        const bearers: string[] = [];
        const deps = { ...portsOf(s, counts), custodyCellOf, graph: { request: async (req: { readonly bearer: string }) => (bearers.push(req.bearer), { status: 200, json: { displayName: "site", value: [] } }) } };
        const authority = createCapabilityAuthority(deps);
        const runs = specs.map((spec, i) => ({ spec, minting: authority.forRun(boundOf(spec, i)) }));
        const plan = requests.map(({ run, capability }) => {
          const target = runs[run % runs.length]!;
          return { target, capability: target.spec.kind === "user-delegated" ? capability : MAIL_SEND };
        });
        const minted = Promise.all(
          plan.map(({ target, capability }, i) =>
            target.minting.broker.mintFor({ origin: target.minting.origin, runId: runIdOf("x"), dagId: dagId("d"), nodeId: nodeId(`n${i}`) }, [capability as Capability]),
          ),
        );
        const results = await s.waitFor(minted);
        for (const [i, { target, capability }] of plan.entries()) {
          const [mode, identity, oid, name] = (await presented(unwrap(results[i]!), capability, bearers)).split("|");
          expect({ mode, identity, oid, name }).toEqual({
            mode: MODE_OF[capability],
            identity: ENTRA_ID_OF(target.spec.agent),
            oid: MODE_OF[capability] === "delegated" ? target.spec.user : "-",
            name: capability,
          });
        }
        const appKeys = new Set(plan.filter((p) => p.capability === MAIL_SEND).map((p) => p.target.spec.agent));
        const delegatedKeys = new Set(plan.filter((p) => p.capability !== MAIL_SEND).map((p) => `${runs.indexOf(p.target)}|${p.capability}`));
        expect({ mint: counts.mint, app: counts.app, redeems }).toEqual({ mint: appKeys.size, app: appKeys.size, redeems: delegatedKeys.size });
      }),
      { numRuns: 150 },
    );
  });

  it("D1: N delegated capabilities in one run all present the same write-once refresh credential, and custody stays byte-identical", async () => {
    const REFRESH = "sentinel-refresh-credential-9e2b";
    const cipher = createCustodyCipher(custodyKeyringOf());
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(...DELEGATED), { minLength: 1, maxLength: 8 }), async (s, capabilities) => {
        const bound = boundOf({ agent: AGENTS[0]!, kind: "user-delegated", user: USERS[0]! }, 0);
        if (bound.authority.kind !== "user-delegated") throw new Error("fixture: expected a user-delegated run");
        const delegatedBound = boundAuthorityOf<UserDelegatedAuthority>({ runId: bound.runId, authority: bound.authority });
        const binding = custodyBindingOf(delegatedBound);
        const sealed = await cipher.seal(binding, redactSecret(REFRESH));
        const held = unwrap(transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs: epochMsOf(T0), cap: unwrap(parseCustodySeconds(3600, 604_800)) }));
        const write = unwrap(establishmentOf(ROUTED_TENANT, held, epochMsOf(T0)));
        const store = new Map([[write.key, write.value]]);
        const presentedRefresh: string[] = [];
        let revokes = 0;
        const counts = { mint: 0, app: 0 };
        const base = portsOf(s, counts);
        const custodyCellOf: RunCustodyCellOf = (b) =>
          createRunCustodyCell(
            {
              custody: {
                get: async (at) => readCustody(at, store.get(custodyKeyOf(ROUTED_TENANT, at.runId))),
                revoke: async () => {
                  revokes += 1;
                  return ok("not-current");
                },
              },
              cipher,
              mint: base.mint,
              entra: {
                ...base.entra,
                redeemDelegation: (_identity, _assertion, refresh, resource) => {
                  presentedRefresh.push(revealSecret(refresh));
                  return s.schedule(Promise.resolve(ok(credentialOf(`delegated|${resource}|${presentedRefresh.length}`))), "redeem");
                },
              },
              logger: silent,
              now: () => epochMsOf(T0),
            },
            b,
          );
        const minting = createCapabilityAuthority({ ...base, custodyCellOf }).forRun(bound);
        const minted = Promise.all(
          capabilities.map((capability, i) =>
            minting.broker.mintFor({ origin: minting.origin, runId: bound.runId, dagId: dagId("d"), nodeId: nodeId(`n${i}`) }, [capability as Capability]),
          ),
        );
        // The cipher's crypto is real I/O outside the scheduler: waitFor releases scheduled tasks until every mint settles.
        for (const result of await s.waitFor(minted)) expect(result.ok).toBe(true);
        expect(presentedRefresh.length).toBe(new Set(capabilities).size);
        expect(new Set(presentedRefresh)).toEqual(new Set([REFRESH]));
        expect([...store]).toEqual([[write.key, write.value]]);
        expect(write.value).not.toContain(REFRESH);
        expect(revokes).toBe(0);
      }),
      { numRuns: 60 },
    );
  });
});

// ── The per-requirement decision: pure, no port, no audit, no logger ─────────

const DECISION_NAMES = [MAIL_SEND, SITES_READ, DYNAMICS_READ, CALENDAR_READ] as const;
const DARK_LEG = { kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] } as const;
const ORG_HOST = "acme.crm4.dynamics.com";

/** The oracle's audience: Graph for a graph key, the org host for Dynamics, none for Dynamics without one. */
const audienceOf = (name: string, host: string | undefined): string | undefined =>
  name !== DYNAMICS_READ ? "https://graph.microsoft.com" : host === undefined ? undefined : `https://${host}`;

describe("decideAdmitted: the per-requirement decision before any egress", () => {
  const factsArb = fc.record({
    name: fc.constantFrom(...DECISION_NAMES),
    assigned: fc.subarray([...DECISION_NAMES]),
    host: fc.option(fc.constant(ORG_HOST), { nil: undefined }),
    lit: fc.boolean(),
  });

  it("FR-013, FR-015: the gate decides first, then the identity, then the serving handle; a refusal is audited exactly when it has a federation subject", () => {
    fc.assert(
      fc.property(factsArb, ({ name, assigned, host, lit }) => {
        const identity = identityFor(AGENTS[0]!);
        // The oracle builds plain objects, unbranded: compared structurally.
        const decision: unknown = decideAdmitted(admittedOf(name), {
          assigned: new Set(assigned),
          dynamicsOrgHost: host,
          identity: lit ? ok(identity) : { ok: false, error: DARK_LEG },
        });
        const audience = audienceOf(name, host);
        const subject = audience === undefined ? undefined : { identity, gated: { capability: admittedOf(name), audience } };
        const gateReason = !assigned.includes(name) ? "scope-not-assigned" : audience === undefined ? "dynamics-org-host-unset" : undefined;
        if (gateReason !== undefined) {
          expect(decision).toEqual(
            lit && subject !== undefined ? { kind: "audited-refusal", reason: gateReason, subject } : { kind: "unaudited-refusal", reason: gateReason },
          );
        } else if (!lit) {
          expect(decision).toEqual({ kind: "identity-dark", fault: DARK_LEG });
        } else if (name === CALENDAR_READ) {
          expect(decision).toEqual({ kind: "audited-refusal", reason: "capability-without-handle", subject });
        } else {
          const [provider, operation] = name.split(":");
          expect(decision).toEqual({ kind: "acquire", subject, scope: { provider, operation } });
        }
      }),
      { numRuns: 300 },
    );
  });

  it("a Dynamics capability under a dark Entra leg with no org host is the gate's unaudited refusal, never identity-dark", () => {
    expect(decideAdmitted(admittedOf(DYNAMICS_READ), { assigned: new Set([DYNAMICS_READ]), dynamicsOrgHost: undefined, identity: { ok: false, error: DARK_LEG } })).toEqual({
      kind: "unaudited-refusal",
      reason: "dynamics-org-host-unset",
    });
  });
});
