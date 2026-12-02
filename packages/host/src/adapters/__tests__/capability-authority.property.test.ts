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
import { dagId, nodeId, ok, runId as runIdOf, type Capability, type Result, type ScopedCapabilityHandle } from "@fuguejs/framework";
import { createCapabilityAuthority, decideAdmitted } from "../capability-authority.js";
import { createCustodyCipher } from "../custody-cipher.js";
import { createRunCustodyCell } from "../run-custody-cell.js";
import type { AgentClientId } from "../../domain/auth.js";
import {
  admittedCapabilityOf,
  brokeredNamespacesOf,
  classifyCapabilities,
  classifyCapability,
  parseCapabilityCatalog,
} from "../../domain/capability-catalog.js";
import type {
  AcquiredCredential,
  AuditPort,
  CapabilityAuthorityDeps,
  EntraIdentityRef,
  ExpiresInSec,
  FederatedAssertion,
  RunCustodyCellOf,
} from "../../domain/capability-authority-contract.js";
import type { DynamicsReadHandle, SitesReadHandle, MailSendHandle } from "../../domain/capability-scope.js";
import { custodyBindingOf, openDelegationWindow, parseCustodySeconds, transitionCustody } from "../../domain/delegated-custody.js";
import { durationOfMs, epochMsOf } from "../../domain/duration.js";
import { custodyKeyOf, establishmentOf, readCustody } from "../../domain/port/delegated-custody-store.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import { accessOf, boundAuthorityOf } from "../../domain/run-authority.js";
import type {
  BoundAuthority,
  BrokeredRunAuthority,
  CustodyKeyring,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  UserDelegatedAuthority,
} from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";
import type { LogPort } from "../../ports.js";

const T0 = 1_800_000_000_000;
const TENANT = "5e0d7f8a-9b10-4c21-8d4e-3f6c1a524b7a" as EntraTenantId;
const ROUTED_TENANT = "tenant-a" as TenantId;
const MAIL_SEND = "msgraph:mail.send";
const SITES_READ = "msgraph:sites.read";
const DYNAMICS_READ = "dynamics:read";
const DELEGATED = [SITES_READ, DYNAMICS_READ] as const;
const MODE_OF: Readonly<Record<string, "app" | "delegated">> = { [MAIL_SEND]: "app", [SITES_READ]: "delegated", [DYNAMICS_READ]: "delegated" };

const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`fixture: expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

const CATALOG = unwrap(
  parseCapabilityCatalog(Object.fromEntries(Object.entries(MODE_OF).map(([name, authority]) => [name, { authority, resource: name === DYNAMICS_READ ? "dynamics" : "graph" }]))),
);

const AGENTS = ["fugue-agent-a", "fugue-agent-b"] as AgentClientId[];
const ENTRA_ID_OF = (agent: AgentClientId): string => `e0e0e0e0-0000-4000-8000-00000000000${AGENTS.indexOf(agent)}`;
const USERS = ["0a0a0a0a-0000-4000-8000-00000000000a", "0b0b0b0b-0000-4000-8000-00000000000b"] as EntraObjectId[];

const identityFor = (agent: AgentClientId): EntraIdentityRef =>
  ({ model: "agent-id", tenant: TENANT, blueprint: "b1b1b1b1-0000-4000-8000-000000000001" as EntraClientId, identity: ENTRA_ID_OF(agent) as EntraClientId }) as EntraIdentityRef;

const WINDOW = openDelegationWindow(epochMsOf(T0), durationOfMs(86_400_000), unwrap(parseCustodySeconds(3600, 604_800)));

/** A run as the property generates it; its access is the real admission module's for the capabilities it may require. */
type RunSpec = { readonly agent: AgentClientId; readonly kind: "agent" | "user-app" | "user-delegated"; readonly user: EntraObjectId };

const accessFor = (names: readonly string[]) =>
  accessOf(unwrap(classifyCapabilities(CATALOG, names.map((capability) => ({ nodeId: nodeId("n"), capability })))));

const boundOf = (spec: RunSpec, index: number): BoundAuthority<BrokeredRunAuthority> => {
  const runId = runIdOf(`run-${index}`);
  const initiator = { realmSub: `realm-${spec.user}` as RealmSubject, entra: { oid: spec.user, tid: TENANT } };
  const app = accessFor([MAIL_SEND]);
  const delegating = accessFor([MAIL_SEND, ...DELEGATED]);
  if (app.kind !== "app" || delegating.kind !== "delegating") throw new Error("fixture: unexpected access");
  if (spec.kind === "agent") return boundAuthorityOf<BrokeredRunAuthority>({ runId, authority: { kind: "agent", agentClientId: spec.agent, access: app } });
  if (spec.kind === "user-app") return boundAuthorityOf<BrokeredRunAuthority>({ runId, authority: { kind: "user-app", agentClientId: spec.agent, initiator, access: app } });
  return boundAuthorityOf<BrokeredRunAuthority>({
    runId,
    authority: { kind: "user-delegated", agentClientId: spec.agent, initiator, access: delegating, delegation: WINDOW },
  });
};

const credentialOf = (token: string): AcquiredCredential =>
  ({ accessToken: redactSecret(token), expiresInSec: 3600 as ExpiresInSec }) as AcquiredCredential;

const silent: LogPort = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Every port but the custody cell: the app fakes resolve when the scheduler says, and count what they were asked. */
const portsOf = (
  s: fc.Scheduler,
  counts: { mint: number; app: number },
  custodyCellOf: RunCustodyCellOf,
): CapabilityAuthorityDeps => ({
  identityOf: (agent) => ok(identityFor(agent)),
  brokered: brokeredNamespacesOf(CATALOG),
  assignedScopes: () => new Set(Object.keys(MODE_OF)),
  dynamicsOrgHost: "acme.crm4.dynamics.com",
  mint: {
    mintFederationAssertion: (_agent, capability) => {
      counts.mint += 1;
      return s.schedule(Promise.resolve(ok({ token: redactSecret("realm-assertion"), capability } as FederatedAssertion)), "mint");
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
  custodyCellOf,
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
        const deps = { ...portsOf(s, counts, custodyCellOf), graph: { request: async (req: { readonly bearer: string }) => (bearers.push(req.bearer), { status: 200, json: { displayName: "site", value: [] } }) } };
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
    const keyring = { active: "k1", keys: new Map([["k1", crypto.getRandomValues(new Uint8Array(32))]]) } as unknown as CustodyKeyring;
    const cipher = createCustodyCipher(keyring);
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
        const deps = portsOf(s, counts, (b) =>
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
              mint: deps.mint,
              entra: {
                ...deps.entra,
                redeemDelegation: (_identity, _assertion, refresh, resource) => {
                  presentedRefresh.push(revealSecret(refresh));
                  return s.schedule(Promise.resolve(ok(credentialOf(`delegated|${resource}|${presentedRefresh.length}`))), "redeem");
                },
              },
              logger: silent,
              now: () => epochMsOf(T0),
            },
            b,
          ),
        );
        const minting = createCapabilityAuthority(deps).forRun(bound);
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

/** A catalog key no narrowed handle serves. */
const CALENDAR_READ = "msgraph:calendar.read";
const DECISION_NAMES = [MAIL_SEND, SITES_READ, DYNAMICS_READ, CALENDAR_READ] as const;
const DECISION_CATALOG = unwrap(
  parseCapabilityCatalog({
    [MAIL_SEND]: { authority: "app", resource: "graph" },
    [SITES_READ]: { authority: "delegated", resource: "graph" },
    [DYNAMICS_READ]: { authority: "delegated", resource: "dynamics" },
    [CALENDAR_READ]: { authority: "app", resource: "graph" },
  }),
);
const DARK_LEG = { kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] } as const;
const ORG_HOST = "acme.crm4.dynamics.com";

const admittedOf = (name: string) => {
  const cls = classifyCapability(DECISION_CATALOG, name);
  if (cls.kind !== "brokered") throw new Error(`fixture: ${name} is not a catalog key`);
  return admittedCapabilityOf(cls.scope);
};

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
