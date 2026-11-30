/**
 * Tests for the correlated broker audit emitter (adapters/broker-audit.ts).
 *
 * @satisfies FR-504 / SC-009 — every mint and every refusal emits a record
 *   carrying sub/azp/runId/nodeId/scope on the legacy client-credentials path;
 *   agent hops omit `sub` (no end-user subject) rather than carry an
 *   empty-string sentinel.
 * Contributes to FR-021: every record on the Entra federation path
 *   carries run, node, agent client, Entra identity, scope, authority mode and,
 *   for user-origin runs, the initiator {realmSub, oid, tid}; no record carries
 *   credential material, whatever extra properties its inputs hold.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { runId as makeRunId, nodeId as makeNodeId, ok } from "@fuguejs/framework";
import type { Capability, Invocation, Tracer } from "@fuguejs/framework";
import type { LogPort } from "../../ports.js";
import { createKeycloakBroker } from "../keycloak-broker.js";
import type { KeycloakTokenEndpoint } from "../keycloak-token-endpoint.js";
import type { EntraWifExchange } from "../entra-wif.js";
import type { GraphHttp } from "../graph-capability.js";
import type { AgentClientId } from "../../domain/auth.js";
import type { EntraIdentityRef, GatedCapability } from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { gateAdmitted } from "../../domain/capability-gate.js";
import type {
  AuthorityMode,
  CapabilityResource,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  Initiator,
  RealmSubject,
} from "../../domain/run-authority-contract.js";
import {
  createBrokerAudit,
  brokerAuditPayload,
  type BrokerAuditOutcome,
  type ClientCredentialsAuditFields,
  type FederationAuditFields,
  type FederationRunOrigin,
} from "../broker-audit.js";

const runId = makeRunId("run-001");
const nodeId = makeNodeId("node-a");

const userFields: ClientCredentialsAuditFields = {
  path: "client_credentials",
  sub: "user-abc",
  azp: "fugue-frontend",
  runId,
  nodeId,
  scope: "msgraph:mail.send",
};

const agentFields: ClientCredentialsAuditFields = {
  path: "client_credentials",
  azp: "fugue-agent-mail",
  runId,
  nodeId,
  scope: "msgraph:sites.read",
};

// ── Entra federation path fixtures ───────────────────────────────────────────

const TENANT = "11111111-1111-4111-8111-111111111111" as EntraTenantId;
const BLUEPRINT = "22222222-2222-4222-8222-222222222222" as EntraClientId;
const AGENT_ENTRA = "33333333-3333-4333-8333-333333333333" as EntraClientId;
const AGENT_CLIENT = "fugue-agent-mail" as AgentClientId;
const USER_OID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as EntraObjectId;
const USER_SUB = "realm-user-abc" as RealmSubject;

/** The wiring's resolver is the only builder; no builder is exported, so the fixtures brand directly. */
const agentIdIdentity = { model: "agent-id", tenant: TENANT, blueprint: BLUEPRINT, identity: AGENT_ENTRA } as EntraIdentityRef;
const appRegistrationIdentity = { model: "app-registration", tenant: TENANT, identity: AGENT_ENTRA } as EntraIdentityRef;

const initiator: Initiator = { realmSub: USER_SUB, entra: { oid: USER_OID, tid: TENANT } };

/**
 * A gated capability built the way the mint path builds one: a parsed catalog
 * entry, admitted, then gated against an assignment and the Dynamics org host.
 */
const gated = (name: string, resource: CapabilityResource): GatedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority: "app", resource } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  const decision = gateAdmitted(admittedCapabilityOf(scope), new Set([name]), "org.crm4.dynamics.com");
  if (decision.kind !== "gated") throw new Error(`fixture: '${name}' did not gate`);
  return decision.gated;
};

const MAIL_SEND = gated("msgraph:mail.send", "graph");
const SITES_READ = gated("msgraph:sites.read", "graph");
const CRM_READ = gated("dynamics:read", "dynamics");

const userOrigin: FederationRunOrigin = { kind: "user", initiator };
const agentOrigin: FederationRunOrigin = { kind: "agent" };

const userRunFields: FederationAuditFields = {
  path: "entra-federation",
  runId,
  nodeId,
  capability: SITES_READ,
  agentClientId: AGENT_CLIENT,
  entraIdentity: agentIdIdentity,
  authority: "delegated",
  origin: userOrigin,
};

const agentRunFields: FederationAuditFields = {
  path: "entra-federation",
  runId,
  nodeId,
  capability: MAIL_SEND,
  agentClientId: AGENT_CLIENT,
  entraIdentity: appRegistrationIdentity,
  authority: "app",
  origin: agentOrigin,
};

// Type-level: the initiator is tied to the run's origin by construction, and a
// federation record's scope is its gated capability, never a free string.
// @ts-expect-error an agent-origin run has no initiator to carry
const agentWithInitiator: FederationRunOrigin = { kind: "agent", initiator };
// @ts-expect-error a user-origin run always carries its initiator
const userWithoutInitiator: FederationRunOrigin = { kind: "user" };
// @ts-expect-error a federation record takes no free scope string beside its capability
const federationWithScope: FederationAuditFields = { ...agentRunFields, scope: "msgraph:mail.send" };
void [agentWithInitiator, userWithoutInitiator, federationWithScope];

const collectLogs = () => {
  const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
  const logger: LogPort = {
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
  return { logger, logs };
};

// A tracer that records the span names it wrapped (proves trace-correlation).
const recordingTracer = () => {
  const spans: { name: string; type: string }[] = [];
  const tracer: Tracer = {
    withSpan: async (name, type, fn) => {
      spans.push({ name, type });
      return fn();
    },
  };
  return { tracer, spans };
};

describe("brokerAuditPayload — pure field set (client-credentials path)", () => {
  it("includes all five fields for a user hop (sub present), minted via client_credentials", () => {
    const payload = brokerAuditPayload(userFields, { result: "mint", acquisition: "minted" });
    expect(payload).toEqual({
      sub: "user-abc",
      azp: "fugue-frontend",
      runId: runId as string,
      nodeId: nodeId as string,
      scope: "msgraph:mail.send",
      result: "mint",
      via: "client_credentials",
      acquisition: "minted",
    });
  });

  it("carries the acquisition witness on a cache-reuse mint (SC-008 observability)", () => {
    const payload = brokerAuditPayload(userFields, { result: "mint", acquisition: "cache-reuse" });
    expect(payload.acquisition).toBe("cache-reuse");
  });

  it("OMITS sub entirely for an agent hop (no empty-string sentinel)", () => {
    const payload = brokerAuditPayload(agentFields, { result: "refusal", reason: "scope-not-assigned" });
    expect("sub" in payload).toBe(false);
    expect(payload).toEqual({
      azp: "fugue-agent-mail",
      runId: runId as string,
      nodeId: nodeId as string,
      scope: "msgraph:sites.read",
      result: "refusal",
      reason: "scope-not-assigned",
    });
  });
});

describe("brokerAuditPayload — Entra federation path (FR-021)", () => {
  it("FR-021: a user-origin mint carries run, node, agent client, Entra identity, scope, authority mode and the flat initiator", () => {
    const payload = brokerAuditPayload(userRunFields, { result: "mint", acquisition: "minted" });
    expect(payload).toEqual({
      runId: runId as string,
      nodeId: nodeId as string,
      scope: "msgraph:sites.read",
      agentClientId: AGENT_CLIENT,
      entraIdentity: { model: "agent-id", tenant: TENANT, blueprint: BLUEPRINT, identity: AGENT_ENTRA },
      authority: "delegated",
      initiator: { realmSub: USER_SUB, oid: USER_OID, tid: TENANT },
      result: "mint",
      via: "entra-federation",
      acquisition: "minted",
    });
  });

  it("FR-021: the federation record's scope is the gated capability's catalog name, for every capability", () => {
    for (const capability of [MAIL_SEND, SITES_READ, CRM_READ]) {
      const payload = brokerAuditPayload({ ...agentRunFields, capability }, { result: "mint", acquisition: "minted" });
      expect(payload.scope).toBe(capability.capability.name);
    }
  });

  it("FR-021: an agent-origin record has no initiator key at all, and an app-registration identity has no blueprint", () => {
    const payload = brokerAuditPayload(agentRunFields, { result: "mint", acquisition: "cache-reuse" });
    expect("initiator" in payload).toBe(false);
    expect(payload.entraIdentity).toEqual({ model: "app-registration", tenant: TENANT, identity: AGENT_ENTRA });
    expect(payload).toMatchObject({ authority: "app", agentClientId: AGENT_CLIENT, via: "entra-federation", acquisition: "cache-reuse" });
  });

  it("FR-021: a refusal carries every correlation field and the reason, and no minted-via tag", () => {
    const payload = brokerAuditPayload(userRunFields, { result: "refusal", reason: "scope-not-assigned" });
    expect(payload).toEqual({
      runId: runId as string,
      nodeId: nodeId as string,
      scope: "msgraph:sites.read",
      agentClientId: AGENT_CLIENT,
      entraIdentity: { model: "agent-id", tenant: TENANT, blueprint: BLUEPRINT, identity: AGENT_ENTRA },
      authority: "delegated",
      initiator: { realmSub: USER_SUB, oid: USER_OID, tid: TENANT },
      result: "refusal",
      reason: "scope-not-assigned",
    });
  });

  it("FR-021: for any federation record the field set is exactly the audited one: correlation, subject and outcome, nothing else", () => {
    const guid = fc.uuid();
    const identityArb = fc.oneof(
      fc.tuple(guid, guid, guid).map(([tenant, blueprint, identity]) => ({ model: "agent-id", tenant, blueprint, identity }) as EntraIdentityRef),
      fc.tuple(guid, guid).map(([tenant, identity]) => ({ model: "app-registration", tenant, identity }) as EntraIdentityRef),
    );
    const originArb: fc.Arbitrary<FederationRunOrigin> = fc.oneof(
      fc.constant({ kind: "agent" } as const),
      fc.tuple(fc.string({ minLength: 1 }), guid, guid).map(
        ([realmSub, oid, tid]): FederationRunOrigin => ({
          kind: "user",
          initiator: { realmSub: realmSub as RealmSubject, entra: { oid: oid as EntraObjectId, tid: tid as EntraTenantId } },
        }),
      ),
    );
    const outcomeArb: fc.Arbitrary<BrokerAuditOutcome> = fc.oneof(
      fc.constantFrom("minted", "cache-reuse").map((acquisition) => ({ result: "mint", acquisition }) as const),
      fc.string().map((reason) => ({ result: "refusal", reason }) as const),
    );
    fc.assert(
      fc.property(
        identityArb,
        originArb,
        fc.constantFrom<AuthorityMode>("app", "delegated"),
        fc.constantFrom(MAIL_SEND, SITES_READ, CRM_READ),
        outcomeArb,
        (entraIdentity, origin, authority, capability, outcome) => {
          const fields: FederationAuditFields = {
            path: "entra-federation",
            runId,
            nodeId,
            capability,
            agentClientId: AGENT_CLIENT,
            entraIdentity,
            authority,
            origin,
          };
          const maybeInitiator = origin.kind === "user" ? origin.initiator : undefined;
          const payload = brokerAuditPayload(fields, outcome);
          const expected = [
            "runId",
            "nodeId",
            "scope",
            "agentClientId",
            "entraIdentity",
            "authority",
            ...(maybeInitiator !== undefined ? ["initiator"] : []),
            "result",
            ...(outcome.result === "mint" ? ["via", "acquisition"] : ["reason"]),
          ];
          expect(Object.keys(payload).sort()).toEqual(expected.sort());
          expect(payload.authority).toBe(authority);
          expect(payload.scope).toBe(capability.capability.name);
          expect(Object.keys(payload.entraIdentity as object).sort()).toEqual(
            entraIdentity.model === "agent-id" ? ["blueprint", "identity", "model", "tenant"] : ["identity", "model", "tenant"],
          );
          if (maybeInitiator !== undefined) {
            expect(payload.initiator).toEqual({
              realmSub: maybeInitiator.realmSub,
              oid: maybeInitiator.entra.oid,
              tid: maybeInitiator.entra.tid,
            });
          }
        },
      ),
    );
  });

  it("FR-021: no credential material reaches a record, even when its inputs structurally carry one", () => {
    const SECRET = "eyJ-SENTINEL-access-token";
    // Structural typing admits wider values than the declared fields (a non-literal
    // object is never excess-property checked); the payload must copy only the audited ones.
    const identityWithToken = { ...agentIdIdentity, accessToken: SECRET };
    const entraWithToken = { ...initiator.entra, refreshToken: SECRET };
    const initiatorWithToken = { ...initiator, userToken: SECRET, entra: entraWithToken };
    const smuggledInitiator: Initiator = initiatorWithToken;
    const originWithToken = { kind: "user" as const, initiator: smuggledInitiator, oboToken: SECRET };
    const smuggledOrigin: FederationRunOrigin = originWithToken;
    const capabilityWithToken = { ...SITES_READ, accessToken: SECRET };
    const smuggledCapability: GatedCapability = capabilityWithToken;
    const smuggledIdentity: EntraIdentityRef = identityWithToken;
    const fieldsWithToken = {
      ...userRunFields,
      entraIdentity: smuggledIdentity,
      origin: smuggledOrigin,
      capability: smuggledCapability,
      bearer: SECRET,
    };
    const smuggled: FederationAuditFields = fieldsWithToken;
    const outcomes: readonly BrokerAuditOutcome[] = [
      { result: "mint", acquisition: "minted" },
      { result: "refusal", reason: "mint-failed:infra-unreachable" },
    ];
    for (const outcome of outcomes) {
      expect(JSON.stringify(brokerAuditPayload(smuggled, outcome))).not.toContain(SECRET);
    }
    const legacyWithToken = { ...userFields, token: SECRET };
    const legacy: ClientCredentialsAuditFields = legacyWithToken;
    expect(JSON.stringify(brokerAuditPayload(legacy, { result: "mint", acquisition: "minted" }))).not.toContain(SECRET);
  });
});

// ── The legacy broker's call (keycloak-broker.ts) ────────────────────────────

/** The legacy broker over fakes at its egress edges: every mint succeeds, Graph accepts. */
const legacyBroker = (assigned: ReadonlySet<string>, logger: LogPort) => {
  const endpoint: KeycloakTokenEndpoint = {
    mintClientCredentials: async () => ok({ accessToken: "sa-token", expiresInSec: 3600 }),
  };
  const entraWif: EntraWifExchange = {
    exchange: async () => ok({ accessToken: "app-only-token", expiresInSec: 3600 }),
  };
  const graphHttp: GraphHttp = { request: async () => ({ status: 202, json: {} }) };
  return createKeycloakBroker({
    endpoint,
    entraWif,
    graphHttp,
    assignedScopes: () => assigned,
    tracer: { withSpan: async (_n, _t, fn) => fn() },
    logger,
    now: () => 0,
  });
};

const legacyInvocation = (origin: Invocation["origin"]): Invocation => ({
  origin,
  runId,
  dagId: "dag-x" as Invocation["dagId"],
  nodeId,
});

describe("the legacy broker's audit call — client-credentials path records", () => {
  it("a user-origin mint audits exactly one client_credentials record with the initiator's sub, and hands the narrowed handle", async () => {
    const { logger, logs } = collectLogs();
    const broker = legacyBroker(new Set(["msgraph:mail.send"]), logger);

    const minted = await broker.mintFor(
      legacyInvocation({ kind: "user", sub: "user-abc", agentClientId: "fugue-agent-mail" }),
      ["msgraph:mail.send" as Capability],
    );

    expect(minted.ok).toBe(true);
    if (!minted.ok) throw new Error("expected a handle");
    const entry = (minted.value as Record<string, { readonly client: Record<string, unknown> } | undefined>)["msgraph:mail.send"];
    expect(typeof entry?.client.sendMail).toBe("function");
    expect(logs.map((l) => l.data)).toEqual([
      brokerAuditPayload(
        { path: "client_credentials", sub: "user-abc", azp: "fugue-agent-mail", runId, nodeId, scope: "msgraph:mail.send" },
        { result: "mint", acquisition: "minted" },
      ),
    ]);
  });

  it("an agent-origin refusal audits exactly one client_credentials refusal record with no sub", async () => {
    const { logger, logs } = collectLogs();
    const broker = legacyBroker(new Set(), logger);

    const refused = await broker.mintFor(legacyInvocation({ kind: "agent", agentClientId: "fugue-agent-mail" }), [
      "msgraph:mail.send" as Capability,
    ]);

    expect(refused.ok).toBe(false);
    expect(logs.map((l) => l.data)).toEqual([
      brokerAuditPayload(
        { path: "client_credentials", azp: "fugue-agent-mail", runId, nodeId, scope: "msgraph:mail.send" },
        { result: "refusal", reason: "scope-not-assigned" },
      ),
    ]);
  });

  it("provides exactly the catalog keys a narrowed handle serves", () => {
    const broker = legacyBroker(new Set(), collectLogs().logger);
    expect(broker.provides?.("msgraph:mail.send" as Capability)).toBe(true);
    expect(broker.provides?.("http" as Capability)).toBe(false);
  });
});

describe("createBrokerAudit — emits over tracer + logger spine", () => {
  it("mint() writes one info record and one mint span", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.mint(userFields, "minted");

    expect(logs.length).toBe(1);
    expect(logs[0]?.level).toBe("info");
    expect(logs[0]?.data?.result).toBe("mint");
    expect(logs[0]?.data?.via).toBe("client_credentials");
    expect(logs[0]?.data?.acquisition).toBe("minted");
    expect(logs[0]?.data?.sub).toBe("user-abc");
    expect(spans).toEqual([{ name: "capability.broker.mint", type: "capability-broker" }]);
  });

  it("FR-021: a federation mint writes one info record naming the federation path and the run's subject", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.mint(userRunFields, "cache-reuse");

    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("info");
    expect(logs[0]?.data).toEqual(brokerAuditPayload(userRunFields, { result: "mint", acquisition: "cache-reuse" }));
    expect(logs[0]?.data?.via).toBe("entra-federation");
    expect(spans).toEqual([{ name: "capability.broker.mint", type: "capability-broker" }]);
  });

  it("FR-021: a federation refusal writes one warn record carrying the subject and the reason", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.refusal(agentRunFields, "capability-not-admitted");

    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("warn");
    expect(logs[0]?.data).toEqual(brokerAuditPayload(agentRunFields, { result: "refusal", reason: "capability-not-admitted" }));
    expect(spans).toEqual([{ name: "capability.broker.refusal", type: "capability-broker" }]);
  });

  it("refusal() writes one warn record and one refusal span", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.refusal(agentFields, "scope-not-assigned");

    expect(logs.length).toBe(1);
    expect(logs[0]?.level).toBe("warn");
    expect(logs[0]?.data?.result).toBe("refusal");
    expect(logs[0]?.data?.reason).toBe("scope-not-assigned");
    expect("sub" in (logs[0]?.data ?? {})).toBe(false);
    expect(spans).toEqual([{ name: "capability.broker.refusal", type: "capability-broker" }]);
  });

  // A2 — auditing never alters control flow: a throwing tracer/logger must be
  // swallowed inside the emitter so `mint`/`refusal` resolve (never reject).
  it("mint() resolves (does not reject) when the tracer throws", async () => {
    const { logger } = collectLogs();
    const throwingTracer: Tracer = {
      withSpan: async () => {
        throw new Error("tracer exploded");
      },
    };
    const audit = createBrokerAudit(throwingTracer, logger);
    // Resolving (not rejecting) is the whole contract — expect.resolves proves it.
    await expect(audit.mint(userFields, "minted")).resolves.toBeUndefined();
  });

  it("refusal() resolves and falls back to the error sink when the warn logger throws", async () => {
    const errors: { msg: string; data?: Record<string, unknown> }[] = [];
    const throwingLogger: LogPort = {
      info: () => {},
      warn: () => {
        throw new Error("logger exploded");
      },
      error: (msg, data) => errors.push({ msg, data }),
    };
    const passTracer: Tracer = { withSpan: async (_n, _t, fn) => fn() };
    const audit = createBrokerAudit(passTracer, throwingLogger);

    await expect(audit.refusal(agentFields, "scope-not-assigned")).resolves.toBeUndefined();
    // The last-resort error sink captured the failure with the payload intact.
    expect(errors.length).toBe(1);
    expect(errors[0]?.data?.scope).toBe("msgraph:sites.read");
    expect(errors[0]?.data?.auditError).toContain("logger exploded");
  });

  /** Run `act` against an audit whose tracer AND error logger both throw, returning what reached stderr. */
  const breadcrumbOf = async (act: (audit: ReturnType<typeof createBrokerAudit>) => Promise<void>): Promise<string> => {
    const chunks: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const tracer: Tracer = { withSpan: async () => { throw new Error("tracer exploded"); } };
      const logger: LogPort = {
        info: () => {},
        warn: () => {},
        error: () => { throw new Error("logger exploded"); },
      };
      await expect(act(createBrokerAudit(tracer, logger))).resolves.toBeUndefined();
      return chunks.join("");
    } finally {
      process.stderr.write = originalWrite;
    }
  };

  it("writes a direct stderr breadcrumb when both audit emission and logger fallback fail", async () => {
    const breadcrumb = await breadcrumbOf((audit) => audit.refusal(agentFields, "scope-not-assigned"));

    expect(breadcrumb).toContain("record may be lost");
    expect(breadcrumb).toContain('"scope":"msgraph:sites.read"');
    expect(breadcrumb).toContain("tracer exploded");
    expect(breadcrumb).toContain("logger exploded");
  });

  it("FR-021: the stderr breadcrumb of a lost federation record still carries the whole record, initiator included", async () => {
    const breadcrumb = await breadcrumbOf((audit) => audit.refusal(userRunFields, "capability-not-admitted"));

    expect(breadcrumb).toContain(
      JSON.stringify(brokerAuditPayload(userRunFields, { result: "refusal", reason: "capability-not-admitted" })),
    );
  });

  it("FR-021: the stderr breadcrumb of a lost federation mint names its path and acquisition", async () => {
    const breadcrumb = await breadcrumbOf((audit) => audit.mint(agentRunFields, "minted"));

    expect(breadcrumb).toContain(JSON.stringify(brokerAuditPayload(agentRunFields, { result: "mint", acquisition: "minted" })));
  });
});
