/**
 * Unit tests for the capability authority (adapters/capability-authority.ts),
 * the mint path's entry point (CT-2), over plain fakes of every port: the
 * realm mint, the Entra agent authority, the run's custody cell, the Graph
 * transport, the identity resolver, the audit channel, the diagnostic logger,
 * the tracer and the clock. Runs are bound over the access the real admission
 * module builds (accessOf over the real catalog's classification).
 *
 * - the app path: the realm assertion for exactly the capability, the agent's
 *   own Entra identity, the gated audience, a handle narrowed to the operation
 * - refusals before any egress: an unassigned scope, a Dynamics capability with
 *   no org host, a catalog key no narrowed handle serves, a dark Entra leg, and
 *   an unassigned scope under a dark Entra leg (a warning, never an audit record)
 * - a throwing port or clock: infra-unreachable at the path's entry hop, one
 *   error line with the run's context and never the thrown message
 * - routing by the run's access only: an app-access run has no delegated path,
 *   a brokered-namespace name outside the access is capability-not-admitted,
 *   a not-brokered name passes through
 * - the broker never reads inv.origin; the origin is originOf(bound.authority)
 * - cache isolation across (identity, mode, oid), single flight, reuse within
 *   the credential's lifetime, a failure never cached
 * - the audit record's shape, and no credential material on any surface
 * - one custody cell per user-delegated forRun, none for an app-access run
 */

import { describe, expect, it } from "bun:test";
import {
  dagId,
  err,
  federationRejectedCause,
  type Capability,
  nodeId,
  ok,
  parseAadstsCode,
  runId as runIdOf,
  type FrameworkError,
  type InvocationOrigin,
  type Result,
  type RunId,
  type ScopedCapabilityHandle,
} from "@fuguejs/framework";
import type { FederationAuditFields } from "../broker-audit.js";
import { createCapabilityAuthority, type AcquisitionPath } from "../capability-authority.js";
import type { Equals, Pins, Refuses } from "../../domain/__tests__/fixtures/type-pins.js";
import { discloseFrameworkError } from "../../domain/framework-error-http.js";
import type { AgentClientId } from "../../domain/auth.js";
import { brokeredNamespacesOf } from "../../domain/capability-catalog.js";
import type {
  AcquiredCredential,
  AcquisitionFault,
  AppAcquisitionFault,
  AuditPort,
  CapabilityAuthority,
  EntraIdentityRef,
  FederatedAssertion,
  TransientStatus,
} from "../../domain/capability-authority-contract.js";
import type { DynamicsReadHandle, MailSendHandle, SitesReadHandle } from "../../domain/capability-scope.js";
import { epochMsOf } from "../../domain/duration.js";
import { originOf } from "../../domain/run-authority-views.js";
import type {
  AdmittedCapability,
  AuthorityMode,
  BoundAuthority,
  BrokeredRunAuthority,
} from "../../domain/run-authority-contract.js";
import {
  CALENDAR_READ,
  CATALOG,
  DYNAMICS_READ,
  MAIL_SEND,
  SITES_READ,
  T0,
  TENANT,
  agentRun as kitAgentRun,
  credentialOf,
  delegatedRun as kitDelegatedRun,
  entraIdentityOf,
  initiatorOf,
  userAppRun as kitUserAppRun,
} from "./fixtures/capability-authority-kit.js";
import { realmAssertionFor } from "./fixtures/token-request.js";
import { orgHostOf } from "../../domain/__tests__/fixtures.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const LIFETIME_SEC = 3600;
const GRAPH = "https://graph.microsoft.com";
const DYNAMICS_HOST = "acme.crm4.dynamics.com";

const AGENT = "fugue-agent-mail" as AgentClientId;
const OPS = "fugue-agent-ops" as AgentClientId;
const IDLE = "fugue-agent-idle" as AgentClientId;
const DARK = "fugue-agent-dark" as AgentClientId;

const IDENTITIES: ReadonlyMap<AgentClientId, EntraIdentityRef> = new Map([
  [AGENT, entraIdentityOf("a1a1a1a1-0000-4000-8000-000000000001")],
  [OPS, entraIdentityOf("b2b2b2b2-0000-4000-8000-000000000002")],
  [IDLE, entraIdentityOf("c3c3c3c3-0000-4000-8000-000000000003")],
]);

const ASSIGNED: ReadonlyMap<AgentClientId, readonly string[]> = new Map([
  [AGENT, [MAIL_SEND, SITES_READ, DYNAMICS_READ, CALENDAR_READ]],
  [OPS, [MAIL_SEND, SITES_READ]],
  [IDLE, []],
  [DARK, [MAIL_SEND]],
]);

const entraIdOf = (agent: AgentClientId): string => IDENTITIES.get(agent)?.identity ?? "none";

type User = { readonly sub: string; readonly oid: string };
const USER: User = { sub: "realm-user-1", oid: "0b0b0b0b-0000-4000-8000-000000000004" };
const OTHER: User = { sub: "realm-user-2", oid: "0c0c0c0c-0000-4000-8000-000000000005" };

let runSerial = 0;
const nextRunId = (): RunId => runIdOf(`run-${++runSerial}`);

const agentRun = (agent: AgentClientId, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> => kitAgentRun(nextRunId(), agent, names);

const userAppRun = (agent: AgentClientId, user: User, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> =>
  kitUserAppRun(nextRunId(), agent, initiatorOf(user.sub, user.oid), names);

const delegatedRun = (agent: AgentClientId, user: User, names: readonly string[]): BoundAuthority<BrokeredRunAuthority> =>
  kitDelegatedRun(nextRunId(), agent, initiatorOf(user.sub, user.oid), names);

// ── The world: every port a plain fake ───────────────────────────────────────

type Script = {
  mint?: (agent: AgentClientId, capability: string) => Result<FederatedAssertion, AppAcquisitionFault>;
  app?: () => Result<AcquiredCredential, AppAcquisitionFault>;
  redeem?: () => Result<AcquiredCredential, AcquisitionFault>;
};

type Calls = {
  readonly mint: { readonly agent: AgentClientId; readonly capability: string }[];
  readonly app: { readonly identity: string; readonly capability: string; readonly audience: string }[];
  readonly cells: RunId[];
  readonly redeem: { readonly runId: RunId; readonly identity: string; readonly capability: string; readonly audience: string }[];
  readonly graph: { readonly url: string; readonly bearer: string }[];
};

type Line = { readonly level: "info" | "warn" | "error"; readonly msg: string; readonly data: Record<string, unknown> | undefined };

type World = {
  readonly authority: CapabilityAuthority;
  readonly calls: Calls;
  readonly script: Script;
  readonly clock: { now: number };
  readonly auditLines: Line[];
  readonly logLines: Line[];
  readonly spans: string[];
  readonly issued: string[];
};

/** The realm assertions' signature segment: a sentinel no surface may carry. */
const ASSERTION = "sentinel-realm-assertion-7d1e";

/** The agent's realm assertion for `capability`, through inspectFederatedAssertion, its only builder, signed by the sentinel. */
const assertionOf = (capability: AdmittedCapability): FederatedAssertion => realmAssertionFor(capability, ASSERTION);

const capture = (into: Line[]) => {
  const line = (level: Line["level"]) => (msg: string, data?: Record<string, unknown>) => {
    into.push({ level, msg, data });
  };
  return { info: line("info"), warn: line("warn"), error: line("error") };
};

const createWorld = (options: { readonly dynamicsOrgHost?: string } = { dynamicsOrgHost: DYNAMICS_HOST }): World => {
  const calls: Calls = { mint: [], app: [], cells: [], redeem: [], graph: [] };
  const script: Script = {};
  const clock = { now: T0 };
  const auditLines: Line[] = [];
  const logLines: Line[] = [];
  const spans: string[] = [];
  const issued: string[] = [];
  const credential = (token: string): AcquiredCredential => {
    issued.push(token);
    return credentialOf(token, LIFETIME_SEC);
  };
  const authority = createCapabilityAuthority({
    identityOf: (agent) => {
      const identity = IDENTITIES.get(agent);
      return identity !== undefined
        ? ok(identity)
        : err({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] });
    },
    brokered: brokeredNamespacesOf(CATALOG),
    assignedScopes: (agent) => new Set(ASSIGNED.get(agent) ?? []),
    ...(options.dynamicsOrgHost !== undefined ? { dynamicsOrgHost: orgHostOf(options.dynamicsOrgHost) } : {}),
    mint: {
      mintFederationAssertion: async (agent, capability) => {
        calls.mint.push({ agent, capability: capability.name });
        return script.mint?.(agent, capability.name) ?? ok(assertionOf(capability));
      },
    },
    entra: {
      acquireApp: async (identity, assertion, resource) => {
        calls.app.push({ identity: identity.identity, capability: assertion.capability.name, audience: resource });
        return script.app?.() ?? ok(credential(`app|${identity.identity}|-|${assertion.capability.name}|${issued.length}`));
      },
      establishDelegation: async () => {
        throw new Error("the mint path never establishes delegation");
      },
      redeemDelegation: async () => {
        throw new Error("the mint path redeems only through the run's custody cell");
      },
    },
    custodyCellOf: (bound) => {
      calls.cells.push(bound.runId);
      const oid = bound.authority.initiator.entra.oid;
      return {
        redeem: async ({ identity, gated }) => {
          calls.redeem.push({ runId: bound.runId, identity: identity.identity, capability: gated.capability.name, audience: gated.audience });
          return script.redeem?.() ?? ok(credential(`obo|${identity.identity}|${oid}|${gated.capability.name}|${issued.length}`));
        },
      };
    },
    graph: {
      request: async (req) => {
        calls.graph.push({ url: req.url, bearer: req.bearer });
        return { status: 200, json: { displayName: "site", value: [] } };
      },
    },
    tracer: {
      withSpan: async (name, _type, fn) => {
        spans.push(name);
        return fn();
      },
    },
    logger: capture(logLines),
    audit: capture(auditLines) as AuditPort,
    now: () => epochMsOf(clock.now),
  });
  return { authority, calls, script, clock, auditLines, logLines, spans, issued };
};

// ── Minting through a run ────────────────────────────────────────────────────

type MintResult = Result<ScopedCapabilityHandle, FrameworkError>;

/**
 * A requirement as a DAG declares it at runtime: unparsed, so a name outside
 * the framework's capability registry reaches the broker too.
 */
const requirement = (name: string): Capability => name as Capability;

const openRun = (w: World, bound: BoundAuthority<BrokeredRunAuthority>) => {
  const minting = w.authority.forRun(bound);
  const mint = (node: string, requires: readonly string[], origin: InvocationOrigin = minting.origin): Promise<MintResult> =>
    minting.broker.mintFor({ origin, runId: bound.runId, dagId: dagId("dag-0"), nodeId: nodeId(node) }, requires.map(requirement));
  return { minting, mint };
};

const expectHandle = (minted: MintResult): ScopedCapabilityHandle => {
  if (!minted.ok) throw new Error(`expected a handle, got ${JSON.stringify(minted.error)}`);
  return minted.value;
};

const expectFailure = (minted: MintResult): FrameworkError => {
  if (minted.ok) throw new Error(`expected a failure, got ${Object.keys(minted.value).join(", ")}`);
  return minted.error;
};

type Clients = {
  readonly [MAIL_SEND]: MailSendHandle;
  readonly [SITES_READ]: SitesReadHandle;
  readonly [DYNAMICS_READ]: DynamicsReadHandle;
};

const clientOf = <C extends keyof Clients>(handle: ScopedCapabilityHandle, capability: C): Clients[C] => {
  const entry = (handle as Readonly<Record<string, { readonly clientKind: string; readonly client: unknown } | undefined>>)[capability];
  if (entry === undefined) throw new Error(`the handle carries no ${capability}`);
  expect(entry.clientKind).toBe("non-llm");
  return entry.client as Clients[C];
};

/** Runs the capability's one operation and returns the bearer it presented downstream. */
const bearerOf = async (w: World, handle: ScopedCapabilityHandle, capability: keyof Clients): Promise<string> => {
  const before = w.calls.graph.length;
  if (capability === MAIL_SEND) {
    await clientOf(handle, MAIL_SEND).sendMail({ from: "a@acme.test", to: "b@acme.test", subject: "s", body: "b" });
  } else if (capability === SITES_READ) {
    await clientOf(handle, SITES_READ).readSite("site-1");
  } else {
    await clientOf(handle, DYNAMICS_READ).read({ entity: "accounts" });
  }
  const request = w.calls.graph[before];
  if (request === undefined) throw new Error(`${capability} made no downstream request`);
  return request.bearer;
};

type Egress = { readonly mint: number; readonly app: number; readonly redeem: number; readonly graph: number };
const egressOf = (w: World): Egress => ({
  mint: w.calls.mint.length,
  app: w.calls.app.length,
  redeem: w.calls.redeem.length,
  graph: w.calls.graph.length,
});
const NO_EGRESS: Egress = { mint: 0, app: 0, redeem: 0, graph: 0 };
const egressSince = (w: World, before: Egress): Egress => {
  const now = egressOf(w);
  return { mint: now.mint - before.mint, app: now.app - before.app, redeem: now.redeem - before.redeem, graph: now.graph - before.graph };
};

const auditRecords = (w: World): readonly Record<string, unknown>[] =>
  w.auditLines.flatMap((l) => (l.data === undefined ? [] : [l.data]));

const notAdmitted = (scope: string, agent: AgentClientId): FrameworkError => ({
  kind: "authority-unavailable",
  scope,
  agentClientId: agent,
  cause: { kind: "capability-not-admitted" },
});

// ── The app path ─────────────────────────────────────────────────────────────

describe("the app path", () => {
  it("AS-001: an app capability mints the agent's realm assertion for that capability, acquires through the agent's own Entra identity for the gated audience, and narrows the handle to the operation", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    const handle = expectHandle(await mint("send", [MAIL_SEND]));
    expect(Object.keys(handle)).toEqual([MAIL_SEND]);
    expect(Object.keys(clientOf(handle, MAIL_SEND))).toEqual(["sendMail"]);
    expect(w.calls.mint).toEqual([{ agent: AGENT, capability: MAIL_SEND }]);
    expect(w.calls.app).toEqual([{ identity: entraIdOf(AGENT), capability: MAIL_SEND, audience: GRAPH }]);
    expect(await bearerOf(w, handle, MAIL_SEND)).toBe(w.issued[0] ?? "");
    expect(w.calls.redeem).toEqual([]);
  });

  it("AS-002, FR-013: an unassigned scope is refused policy-refusal before any egress, with one refusal record naming the agent's Entra identity and the mode", async () => {
    const w = createWorld();
    const bound = agentRun(IDLE, [MAIL_SEND]);
    const { mint } = openRun(w, bound);
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toEqual({ kind: "policy-refusal", scope: MAIL_SEND, agentClientId: IDLE });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(auditRecords(w)).toEqual([
      {
        runId: bound.runId,
        nodeId: "send",
        scope: MAIL_SEND,
        agentClientId: IDLE,
        entraIdentity: { model: "app-registration", tenant: TENANT, identity: entraIdOf(IDLE) },
        authority: "app",
        result: "refusal",
        reason: "scope-not-assigned",
      },
    ]);
  });

  it("FR-013: the gate decides per agent client: an assigned scope reaches the realm, the same scope unassigned to another agent does not", async () => {
    const w = createWorld();
    expect((await openRun(w, agentRun(OPS, [MAIL_SEND])).mint("send", [MAIL_SEND])).ok).toBe(true);
    expect((await openRun(w, agentRun(IDLE, [MAIL_SEND])).mint("send", [MAIL_SEND])).ok).toBe(false);
    expect(w.calls.mint.map((c) => c.agent)).toEqual([OPS]);
  });

  it("FR-042: a Dynamics capability with no DYNAMICS_ORG_HOST is refused policy-refusal with zero egress and a refusal record", async () => {
    const w = createWorld({});
    const { mint } = openRun(w, delegatedRun(AGENT, USER, [DYNAMICS_READ]));
    expect(expectFailure(await mint("crm", [DYNAMICS_READ]))).toEqual({ kind: "policy-refusal", scope: DYNAMICS_READ, agentClientId: AGENT });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(w.logLines.map((l) => [l.level, l.data?.reason])).toEqual([["warn", "dynamics-org-host-unset"]]);
  });

  it("a catalog key no narrowed handle serves is refused policy-refusal before any egress", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [CALENDAR_READ]));
    expect(expectFailure(await mint("cal", [CALENDAR_READ]))).toEqual({ kind: "policy-refusal", scope: CALENDAR_READ, agentClientId: AGENT });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(auditRecords(w)).toEqual([expect.objectContaining({ scope: CALENDAR_READ, result: "refusal", reason: "capability-without-handle" })]);
  });

  it("FR-015: a dark Entra leg fails authority-unconfigured naming the missing keys, with zero egress", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(DARK, [MAIL_SEND]));
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toEqual({
      kind: "authority-unavailable",
      scope: MAIL_SEND,
      agentClientId: DARK,
      cause: { kind: "authority-unconfigured", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] },
    });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(w.logLines.map((l) => [l.level, l.data?.scope])).toEqual([["warn", MAIL_SEND]]);
  });

  it("FR-015: a transient realm failure is infra-unreachable after one call and is never cached: the next mint acquires again", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    w.script.mint = () => err({ kind: "unreachable", hop: "realm", cause: { kind: "status", status: 503 as TransientStatus } });
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toEqual({
      kind: "infra-unreachable",
      operation: "mint",
      hop: "realm",
      message: "realm answered transient status 503",
    });
    expect(egressOf(w)).toEqual({ ...NO_EGRESS, mint: 1 });
    delete w.script.mint;
    expectHandle(await mint("send-again", [MAIL_SEND]));
    expect(egressOf(w)).toEqual({ ...NO_EGRESS, mint: 2, app: 1 });
  });

  it("AS-005, AS-003: settled faults surface as authority-unavailable with their typed cause, naming the faulting capability", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    w.script.app = () => err({ kind: "federation-rejected", reason: "subject" });
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toEqual({
      kind: "authority-unavailable",
      scope: MAIL_SEND,
      agentClientId: AGENT,
      cause: federationRejectedCause("subject"),
    });
    w.script.mint = () => err({ kind: "grant-missing", grants: [{ kind: "entra-exchange" }] });
    const failed = expectFailure(await mint("send", [MAIL_SEND]));
    expect(failed).toMatchObject({ kind: "authority-unavailable", cause: { kind: "federation-grant-missing", grants: ["entra-exchange"] } });
    expect(w.calls.app).toHaveLength(1);
  });

  it("AS-005, #73: Entra's federation rejection with AADSTS 700212 reaches the node's cause with its code, and the caller's answer omits the code", async () => {
    const w = createWorld();
    const code = parseAadstsCode(700212);
    if (code === undefined) throw new Error("fixture: 700212 is an AADSTS code");
    w.script.app = () => err({ kind: "federation-rejected", reason: "audience", aadsts: code });
    const failure = expectFailure(await openRun(w, agentRun(AGENT, [MAIL_SEND])).mint("send", [MAIL_SEND]));
    if (failure.kind !== "authority-unavailable") throw new Error(`expected authority-unavailable, got ${failure.kind}`);
    expect(failure.cause).toEqual(federationRejectedCause("audience", code));
    const disclosed = discloseFrameworkError(failure);
    expect(disclosed).toMatchObject({ kind: "client-safe", status: 502, details: { cause: { kind: "federation-rejected", reason: "audience" } } });
    expect(JSON.stringify(disclosed)).not.toContain("700212");
  });

  it("a port that throws across its boundary is infra-unreachable at the path's entry hop, logged once naming the run, node, capability, Entra identity and the thrown value's name but never its message, and never cached", async () => {
    const w = createWorld();
    const bound = agentRun(AGENT, [MAIL_SEND]);
    const { mint } = openRun(w, bound);
    w.script.app = () => {
      throw new Error(`leaked ${ASSERTION}`);
    };
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toEqual({
      kind: "infra-unreachable",
      operation: "mint",
      hop: "realm",
      message: "realm network failure",
    });
    expect(w.logLines).toEqual([
      {
        level: "error",
        msg: "capability acquisition threw across a port boundary",
        data: {
          runId: bound.runId,
          nodeId: "send",
          scope: MAIL_SEND,
          agentClientId: AGENT,
          entraIdentity: IDENTITIES.get(AGENT),
          authority: "app",
          cause: "Error",
        },
      },
    ]);
    delete w.script.app;
    expectHandle(await mint("send", [MAIL_SEND]));
    expect(w.calls.app).toHaveLength(2);
    w.script.redeem = () => {
      throw new TypeError("custody cell defect");
    };
    const delegatedBound = delegatedRun(AGENT, USER, [SITES_READ]);
    const delegated = openRun(w, delegatedBound);
    expect(expectFailure(await delegated.mint("site", [SITES_READ]))).toMatchObject({ kind: "infra-unreachable", hop: "custody-store" });
    expect(w.logLines.at(-1)?.data).toEqual({
      runId: delegatedBound.runId,
      nodeId: "site",
      scope: SITES_READ,
      agentClientId: AGENT,
      entraIdentity: IDENTITIES.get(AGENT),
      authority: "delegated",
      cause: "TypeError",
    });
    expect(w.logLines).toHaveLength(2);
    const logged = JSON.stringify(w.logLines);
    for (const message of ["leaked", ASSERTION, "custody cell defect"]) expect(logged).not.toContain(message);
  });

  it("a clock that throws is infra-unreachable at the path's entry hop, logged once by mode and the thrown value's name, and the next mint with a sound clock acquires", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    w.clock.now = Number.NaN;
    expect(expectFailure(await mint("send", [MAIL_SEND]))).toMatchObject({ kind: "infra-unreachable", hop: "realm" });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(w.logLines).toEqual([{ level: "error", msg: "capability token cell's clock threw", data: { authority: "app", cause: "RangeError" } }]);
    expect(JSON.stringify(w.logLines)).not.toContain("NaN");
    w.clock.now = T0;
    expectHandle(await mint("send", [MAIL_SEND]));
    expect(egressOf(w)).toEqual({ ...NO_EGRESS, mint: 1, app: 1 });
  });

  it("FR-013: an unassigned scope under a dark Entra leg is refused policy-refusal with zero egress, one diagnostic warning and no audit record", async () => {
    const w = createWorld();
    const bound = agentRun(DARK, [CALENDAR_READ]);
    const { mint } = openRun(w, bound);
    expect(expectFailure(await mint("cal", [CALENDAR_READ]))).toEqual({ kind: "policy-refusal", scope: CALENDAR_READ, agentClientId: DARK });
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(w.auditLines).toEqual([]);
    expect(w.spans).toEqual([]);
    expect(w.logLines).toEqual([
      {
        level: "warn",
        msg: "capability authority refused a requirement it has no federation subject to audit",
        data: { runId: bound.runId, nodeId: "cal", scope: CALENDAR_READ, reason: "scope-not-assigned" },
      },
    ]);
  });

  it("requires resolve in order and the first failure ends the resolution: a later requirement is not acquired", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(IDLE, [MAIL_SEND]));
    const before = egressOf(w);
    expectFailure(await mint("send", [MAIL_SEND, "msgraph:bogus"]));
    expect(egressSince(w, before)).toEqual(NO_EGRESS);
    expect(auditRecords(w)).toHaveLength(1);
  });
});

// ── Routing by the run's access ──────────────────────────────────────────────

describe("routing by the run's access only", () => {
  it("FR-010: an app-access run has no delegated path: a delegated capability fails capability-not-admitted with zero egress and no custody cell", async () => {
    const w = createWorld();
    for (const bound of [agentRun(AGENT, [MAIL_SEND]), userAppRun(AGENT, USER, [MAIL_SEND])]) {
      const { mint } = openRun(w, bound);
      expect(expectFailure(await mint("site", [SITES_READ]))).toEqual(notAdmitted(SITES_READ, AGENT));
    }
    expect(egressOf(w)).toEqual(NO_EGRESS);
    expect(w.calls.cells).toEqual([]);
  });

  it("FR-015: a brokered-namespace name outside the access fails capability-not-admitted naming it, not the admitted requirement before it", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    expect(expectFailure(await mint("send", [MAIL_SEND, "msgraph:bogus"]))).toEqual(notAdmitted("msgraph:bogus", AGENT));
    expect(expectFailure(await mint("crm", [DYNAMICS_READ]))).toEqual(notAdmitted(DYNAMICS_READ, AGENT));
    expect(w.logLines.filter((l) => l.data?.reason === "capability-not-admitted").map((l) => l.data?.scope)).toEqual([
      "msgraph:bogus",
      DYNAMICS_READ,
    ]);
  });

  it("a not-brokered name passes through with no handle entry and no egress; provides claims exactly the brokered-namespace names", async () => {
    const w = createWorld();
    const { minting, mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    expect(expectHandle(await mint("fetch", ["http", "mycorp:widget"]))).toEqual({});
    expect(egressOf(w)).toEqual(NO_EGRESS);
    const provides = minting.broker.provides;
    if (provides === undefined) throw new Error("the broker must declare what it provides");
    expect([MAIL_SEND, SITES_READ, "msgraph:bogus", "http", "llm", "mycorp:widget"].map((c) => provides(requirement(c)))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("FR-010: a delegated capability asks the run's custody cell for the gated audience, never the app acquisition", async () => {
    const w = createWorld();
    const bound = delegatedRun(AGENT, USER, [SITES_READ, DYNAMICS_READ]);
    const { mint } = openRun(w, bound);
    const site = expectHandle(await mint("site", [SITES_READ]));
    const crm = expectHandle(await mint("crm", [DYNAMICS_READ]));
    expect(w.calls.redeem).toEqual([
      { runId: bound.runId, identity: entraIdOf(AGENT), capability: SITES_READ, audience: GRAPH },
      { runId: bound.runId, identity: entraIdOf(AGENT), capability: DYNAMICS_READ, audience: `https://${DYNAMICS_HOST}` },
    ]);
    expect(w.calls.app).toEqual([]);
    expect(w.calls.mint).toEqual([]);
    expect(await bearerOf(w, site, SITES_READ)).toBe(w.issued[0] ?? "");
    expect(await bearerOf(w, crm, DYNAMICS_READ)).toBe(w.issued[1] ?? "");
    expect(w.calls.graph[1]?.url.startsWith(`https://${DYNAMICS_HOST}/`)).toBe(true);
  });

  it("AS-024: one node's app and delegated handles are each backed by their own credential, neither reachable through the other", async () => {
    const w = createWorld();
    const { mint } = openRun(w, delegatedRun(AGENT, USER, [MAIL_SEND, SITES_READ]));
    const handle = expectHandle(await mint("act", [MAIL_SEND, SITES_READ]));
    expect(Object.keys(handle).sort()).toEqual([MAIL_SEND, SITES_READ].sort());
    const app = await bearerOf(w, handle, MAIL_SEND);
    const delegated = await bearerOf(w, handle, SITES_READ);
    expect(app.startsWith("app|")).toBe(true);
    expect(delegated.startsWith(`obo|${entraIdOf(AGENT)}|${USER.oid}|`)).toBe(true);
    expect(await bearerOf(w, handle, MAIL_SEND)).toBe(app);
    expect(await bearerOf(w, handle, SITES_READ)).toBe(delegated);
  });

  it("AS-025: a refused delegated redeem fails reauthorization-required naming the delegated capability, with no app fallback", async () => {
    const w = createWorld();
    const { mint } = openRun(w, delegatedRun(AGENT, USER, [MAIL_SEND, SITES_READ]));
    w.script.redeem = () => err({ kind: "reauthorization-required", reason: "refused" });
    expect(expectFailure(await mint("act", [MAIL_SEND, SITES_READ]))).toEqual({
      kind: "authority-unavailable",
      scope: SITES_READ,
      agentClientId: AGENT,
      cause: { kind: "reauthorization-required", reason: "refused" },
    });
    expect(w.calls.app.map((c) => c.capability)).toEqual([MAIL_SEND]);
    const before = egressOf(w);
    expectFailure(await mint("site", [SITES_READ]));
    expect(egressSince(w, before)).toEqual({ ...NO_EGRESS, redeem: 1 });
  });
});

// ── Origin and identity come from the bound authority ────────────────────────

describe("the broker reads identity only from its bound authority", () => {
  it("AD-1: a forged inv.origin changes nothing: the realm is asked as the bound agent and the audit names the bound agent and initiator", async () => {
    const w = createWorld();
    const bound = userAppRun(AGENT, USER, [MAIL_SEND]);
    const { mint } = openRun(w, bound);
    const forged: InvocationOrigin = { kind: "user", sub: "attacker", agentClientId: OPS };
    expectHandle(await mint("send", [MAIL_SEND], forged));
    expect(w.calls.mint).toEqual([{ agent: AGENT, capability: MAIL_SEND }]);
    expect(w.calls.app.map((c) => c.identity)).toEqual([entraIdOf(AGENT)]);
    expect(auditRecords(w)).toEqual([
      expect.objectContaining({ agentClientId: AGENT, initiator: { realmSub: USER.sub, oid: USER.oid, tid: TENANT } }),
    ]);
  });

  it("the run's origin is originOf(bound.authority) for every brokered authority kind", () => {
    const w = createWorld();
    for (const bound of [agentRun(AGENT, [MAIL_SEND]), userAppRun(OPS, USER, [MAIL_SEND]), delegatedRun(AGENT, OTHER, [SITES_READ])]) {
      expect(w.authority.forRun(bound).origin).toEqual(originOf(bound.authority));
    }
    expect(w.authority.forRun(agentRun(OPS, [MAIL_SEND])).origin).toEqual({ kind: "agent", agentClientId: OPS });
  });
});

// ── Cache isolation and single flight ────────────────────────────────────────

describe("cache isolation and single flight", () => {
  it("AS-004, FR-014: two agents' credentials are issued to distinct identities, and neither's cached credential is served to the other", async () => {
    const w = createWorld();
    const first = await bearerOf(w, expectHandle(await openRun(w, agentRun(AGENT, [MAIL_SEND])).mint("send", [MAIL_SEND])), MAIL_SEND);
    const ops = await bearerOf(w, expectHandle(await openRun(w, agentRun(OPS, [MAIL_SEND])).mint("send", [MAIL_SEND])), MAIL_SEND);
    const again = await bearerOf(w, expectHandle(await openRun(w, agentRun(AGENT, [MAIL_SEND])).mint("send", [MAIL_SEND])), MAIL_SEND);
    expect(first.split("|")[1]).toBe(entraIdOf(AGENT));
    expect(ops.split("|")[1]).toBe(entraIdOf(OPS));
    expect(again).toBe(first);
    expect(w.calls.mint.map((c) => c.agent)).toEqual([AGENT, OPS]);
  });

  it("FR-014, NFR-012: concurrent cold mints of one (identity, app, capability) acquire once, and a later run reuses the boot-scoped credential", async () => {
    const w = createWorld();
    const { mint } = openRun(w, agentRun(AGENT, [MAIL_SEND]));
    const minted = await Promise.all([mint("a", [MAIL_SEND]), mint("b", [MAIL_SEND]), mint("c", [MAIL_SEND])]);
    const bearers = new Set<string>();
    for (const m of minted) bearers.add(await bearerOf(w, expectHandle(m), MAIL_SEND));
    expect(bearers.size).toBe(1);
    expect(egressOf(w)).toEqual({ mint: 1, app: 1, redeem: 0, graph: 3 });
    const before = egressOf(w);
    expectHandle(await openRun(w, userAppRun(AGENT, USER, [MAIL_SEND])).mint("send", [MAIL_SEND]));
    expect(egressSince(w, before)).toEqual(NO_EGRESS);
  });

  it("FR-014: delegated credentials are per user and per run: concurrent mints in one run redeem once, another user or another run redeems its own", async () => {
    const w = createWorld();
    const run = openRun(w, delegatedRun(AGENT, USER, [SITES_READ]));
    const [a, b] = await Promise.all([run.mint("a", [SITES_READ]), run.mint("b", [SITES_READ])]);
    const userBearer = await bearerOf(w, expectHandle(a), SITES_READ);
    expect(await bearerOf(w, expectHandle(b), SITES_READ)).toBe(userBearer);
    const other = await bearerOf(w, expectHandle(await openRun(w, delegatedRun(AGENT, OTHER, [SITES_READ])).mint("a", [SITES_READ])), SITES_READ);
    const later = await bearerOf(w, expectHandle(await openRun(w, delegatedRun(AGENT, USER, [SITES_READ])).mint("a", [SITES_READ])), SITES_READ);
    expect(w.calls.redeem).toHaveLength(3);
    expect(other.split("|")[2]).toBe(OTHER.oid);
    expect(new Set([userBearer, other, later]).size).toBe(3);
  });

  it("FR-014: one identity's app and delegated credentials for the same resource are never served across modes", async () => {
    const w = createWorld();
    const app = await bearerOf(w, expectHandle(await openRun(w, agentRun(AGENT, [MAIL_SEND])).mint("send", [MAIL_SEND])), MAIL_SEND);
    const run = openRun(w, delegatedRun(AGENT, USER, [MAIL_SEND, SITES_READ]));
    const handle = expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
    expect(await bearerOf(w, handle, MAIL_SEND)).toBe(app);
    expect(await bearerOf(w, handle, SITES_READ)).not.toBe(app);
    expect(w.calls.redeem).toHaveLength(1);
  });

  it("FR-014: a credential is reused within its lifetime and reacquired once the clock passes it", async () => {
    const w = createWorld();
    const sendOnce = async () =>
      bearerOf(w, expectHandle(await openRun(w, agentRun(AGENT, [MAIL_SEND])).mint("send", [MAIL_SEND])), MAIL_SEND);
    const first = await sendOnce();
    w.clock.now += (LIFETIME_SEC * 1000) / 2;
    expect(await sendOnce()).toBe(first);
    w.clock.now += (LIFETIME_SEC * 1000) / 2;
    expect(await sendOnce()).not.toBe(first);
    expect(w.calls.mint).toHaveLength(2);
  });
});

// ── Audit ────────────────────────────────────────────────────────────────────

describe("audit", () => {
  it("FR-021: mint, reuse and refusal records carry run, node, agent client, Entra identity, scope and mode, and the initiator exactly for a user-origin run", async () => {
    const w = createWorld();
    const user = delegatedRun(AGENT, USER, [MAIL_SEND, SITES_READ]);
    const run = openRun(w, user);
    expectHandle(await run.mint("act", [MAIL_SEND]));
    expectHandle(await run.mint("act-again", [MAIL_SEND]));
    expectHandle(await run.mint("site", [SITES_READ]));
    const agent = agentRun(OPS, [MAIL_SEND]);
    expectHandle(await openRun(w, agent).mint("send", [MAIL_SEND]));
    const entraIdentity = { model: "app-registration", tenant: TENANT, identity: entraIdOf(AGENT) };
    const subject = { runId: user.runId, agentClientId: AGENT, entraIdentity, initiator: { realmSub: USER.sub, oid: USER.oid, tid: TENANT } };
    expect(auditRecords(w)).toEqual([
      { ...subject, nodeId: "act", scope: MAIL_SEND, authority: "app", result: "mint", via: "entra-federation", acquisition: "minted" },
      { ...subject, nodeId: "act-again", scope: MAIL_SEND, authority: "app", result: "mint", via: "entra-federation", acquisition: "cache-reuse" },
      { ...subject, nodeId: "site", scope: SITES_READ, authority: "delegated", result: "mint", via: "entra-federation", acquisition: "minted" },
      {
        runId: agent.runId,
        nodeId: "send",
        scope: MAIL_SEND,
        agentClientId: OPS,
        entraIdentity: { ...entraIdentity, identity: entraIdOf(OPS) },
        authority: "app",
        result: "mint",
        via: "entra-federation",
        acquisition: "minted",
      },
    ]);
    expect(w.auditLines.map((l) => l.level)).toEqual(["info", "info", "info", "info"]);
    expect(w.spans).toEqual(Array(4).fill("capability.broker.mint"));
    expect(w.logLines).toEqual([]);
  });

  it("FR-021: an acquisition failure writes one refusal record naming the fault kind", async () => {
    const w = createWorld();
    const bound = delegatedRun(AGENT, USER, [SITES_READ]);
    w.script.redeem = () => err({ kind: "reauthorization-required", reason: "custody-expired" });
    expectFailure(await openRun(w, bound).mint("site", [SITES_READ]));
    expect(auditRecords(w)).toEqual([
      expect.objectContaining({ runId: bound.runId, nodeId: "site", scope: SITES_READ, authority: "delegated", result: "refusal", reason: "mint-failed:reauthorization-required" }),
    ]);
    expect(w.spans).toEqual(["capability.broker.refusal"]);
  });

  it("FR-022: no credential material reaches an error, an audit record, a diagnostic line, a span or the origin", async () => {
    const w = createWorld();
    const run = openRun(w, delegatedRun(AGENT, USER, [MAIL_SEND, SITES_READ]));
    const handle = expectHandle(await run.mint("act", [MAIL_SEND, SITES_READ]));
    await bearerOf(w, handle, MAIL_SEND);
    w.script.app = () => err({ kind: "federation-rejected", reason: "audience" });
    const failure = expectFailure(await openRun(w, agentRun(OPS, [MAIL_SEND])).mint("send", [MAIL_SEND]));
    const surfaces = JSON.stringify([failure, w.auditLines, w.logLines, w.spans, run.minting.origin, handle, String(handle)]);
    for (const secret of [...w.issued, ASSERTION]) expect(surfaces).not.toContain(secret);
    expect(w.issued.length).toBeGreaterThanOrEqual(2);
  });
});

// ── One custody cell per forRun ──────────────────────────────────────────────

describe("one custody cell per user-delegated forRun", () => {
  it("forRun over a user-delegated authority creates the run's one custody cell, whatever the number of delegated mints; an app-access run creates none", async () => {
    const w = createWorld();
    const bound = delegatedRun(AGENT, USER, [SITES_READ, DYNAMICS_READ]);
    const run = openRun(w, bound);
    expect(w.calls.cells).toEqual([bound.runId]);
    await Promise.all([run.mint("a", [SITES_READ]), run.mint("b", [DYNAMICS_READ]), run.mint("c", [SITES_READ])]);
    expect(w.calls.cells).toEqual([bound.runId]);
    openRun(w, agentRun(AGENT, [MAIL_SEND]));
    openRun(w, userAppRun(AGENT, USER, [MAIL_SEND]));
    const second = delegatedRun(AGENT, USER, [SITES_READ]);
    openRun(w, second);
    expect(w.calls.cells).toEqual([bound.runId, second.runId]);
  });
});

// ── The audit record's authority is its path's mode (#73) ────────────────────

type AttemptOf<M extends AuthorityMode> = ReturnType<AcquisitionPath<M>["attemptFor"]>;

/**
 * Compile-time pins (the compiler is the assertion): a path builds each
 * attempt's audit fields under its own mode and the attempt's acquisition
 * takes no fields, so a delegated path's record cannot name `app`, an app
 * path's cannot name `delegated`, and neither path passes for the other. A
 * refusal reads `fieldsFor`, which answers the mode-stamped fields alone: no
 * acquisition is reachable from it.
 */
export type AuditModePins = Pins<
  [
    Equals<ReturnType<AcquisitionPath<"delegated">["fieldsFor"]>, FederationAuditFields<"delegated">>,
    Equals<ReturnType<AcquisitionPath<"app">["fieldsFor"]>, FederationAuditFields<"app">>,
    Equals<AttemptOf<"delegated">["fields"]["authority"], "delegated">,
    Equals<AttemptOf<"app">["fields"]["authority"], "app">,
    Equals<Parameters<AttemptOf<"delegated">["acquire"]>, []>,
    Equals<Parameters<AttemptOf<"app">["acquire"]>, []>,
    Refuses<FederationAuditFields<"delegated">["authority"], "app">,
    Refuses<AcquisitionPath<"delegated">, AcquisitionPath<"app">>,
    Refuses<AcquisitionPath<"app">, AcquisitionPath<"delegated">>,
  ]
>;
