/**
 * Tests for the correlated broker audit emitter (adapters/broker-audit.ts).
 *
 * Contributes to FR-021: every record, each on the Entra federation path,
 *   carries run, node, agent client, Entra identity, scope, authority mode and,
 *   for user-origin runs, the initiator {realmSub, oid, tid}; no record carries
 *   credential material, whatever extra properties its inputs hold.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { runId as makeRunId, nodeId as makeNodeId } from "@fuguejs/framework";
import type { Tracer } from "@fuguejs/framework";
import type { LogPort } from "../../ports.js";
import type { AgentClientId } from "../../domain/auth.js";
import type { EntraIdentityRef, GatedCapability } from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { gateAdmitted } from "../../domain/capability-gate.js";
import { orgHostOf } from "../../domain/__tests__/fixtures.js";
import { classifyTokenEndpointError } from "../../domain/token-endpoint-error.js";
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
  type BrokerRefusalReason,
  type FederationAuditFields,
  type FederationRunOrigin,
  mintFailedReasonOf,
  mintFailedRefusalOf,
} from "../broker-audit.js";

const runId = makeRunId("run-001");
const nodeId = makeNodeId("node-a");

/** Every refusal reason the capability authority can audit: the closed BrokerRefusalReason set. */
const REFUSAL_REASONS: readonly BrokerRefusalReason[] = [
  "scope-not-assigned",
  "dynamics-org-host-unset",
  "capability-without-handle",
  "mint-failed:grant-missing",
  "mint-failed:unconfigured",
  "mint-failed:federation-rejected",
  "mint-failed:reauthorization-required",
  "mint-failed:unreachable",
];

/**
 * Entra's answer refusing the client with these AADSTS codes, as the classifier
 * reads it: federation-rejected{unknown}, the first code riding along. The one
 * way a test obtains an AadstsCode, so no fixture brands one.
 */
const entraClientRefusal = (errorCodes: readonly number[]) =>
  classifyTokenEndpointError({
    hop: "entra",
    grant: "on-behalf-of",
    failure: { kind: "status", status: 401, error: "invalid_client", errorCodes },
  });

/** AADSTS7000215, an invalid client secret: an Entra rejection whose reason is `unknown`, told apart only by its code. */
const INVALID_CLIENT_SECRET = entraClientRefusal([7000215]);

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
  const decision = gateAdmitted(admittedCapabilityOf(scope), new Set([name]), orgHostOf("org.crm4.dynamics.com"));
  if (decision.kind !== "gated") throw new Error(`fixture: '${name}' did not gate`);
  return decision.gated;
};

const MAIL_SEND = gated("msgraph:mail.send", "graph");
const SITES_READ = gated("msgraph:sites.read", "graph");
const CRM_READ = gated("dynamics:read", "dynamics");

const userOrigin: FederationRunOrigin = { kind: "user", initiator };
const agentOrigin: FederationRunOrigin = { kind: "agent" };

const userRunFields: FederationAuditFields = {
  runId,
  nodeId,
  capability: SITES_READ,
  agentClientId: AGENT_CLIENT,
  entraIdentity: agentIdIdentity,
  authority: "delegated",
  origin: userOrigin,
};

const agentRunFields: FederationAuditFields = {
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
// @ts-expect-error every record is on the one federation path: there is no path to name
const federationWithPath: FederationAuditFields = { ...agentRunFields, path: "client_credentials" };
// @ts-expect-error no record has the retired client-credentials subject (sub/azp)
const federationWithAzp: FederationAuditFields = { ...agentRunFields, azp: "fugue-agent-mail" };
void [agentWithInitiator, userWithoutInitiator, federationWithScope, federationWithPath, federationWithAzp];

const collectLogs = () => {
  const logs: { level: string; msg: string; data?: Record<string, unknown> | undefined }[] = [];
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

  it("FR-021: for any federation record the field set is exactly the audited one: correlation, subject and outcome, nothing else", async () => {
    const guid = fc.uuid();
    const identityArb = fc.oneof(
      fc.tuple(guid, guid, guid).map(([tenant, blueprint, identity]) => (({
        model: "agent-id",
        tenant,
        blueprint,
        identity
      }) as EntraIdentityRef)),
      fc.tuple(guid, guid).map(([tenant, identity]) => (({
        model: "app-registration",
        tenant,
        identity
      }) as EntraIdentityRef)),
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
      fc.constantFrom("minted", "cache-reuse").map((acquisition) => (({
        result: "mint",
        acquisition
      }) as const)),
      fc.constantFrom<BrokerRefusalReason>(...REFUSAL_REASONS).map((reason) => (({
        result: "refusal",
        reason
      }) as const)),
      // An Entra rejection, with or without AADSTS codes: the first one rides its refusal.
      fc
        .array(fc.integer({ min: 1, max: 9_999_999 }), { maxLength: 3 })
        .map((codes): BrokerAuditOutcome => ({ result: "refusal", ...mintFailedRefusalOf(entraClientRefusal(codes)) })),
    );
    await fc.assert(
      fc.property(
        identityArb,
        originArb,
        fc.constantFrom<AuthorityMode>("app", "delegated"),
        fc.constantFrom(MAIL_SEND, SITES_READ, CRM_READ),
        outcomeArb,
        (entraIdentity, origin, authority, capability, outcome) => {
          const fields: FederationAuditFields = {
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
            ...("aadsts" in outcome && outcome.aadsts !== undefined ? ["aadsts"] : []),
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
      { result: "refusal", reason: "mint-failed:unreachable" },
    ];
    for (const outcome of outcomes) {
      expect(JSON.stringify(brokerAuditPayload(smuggled, outcome))).not.toContain(SECRET);
    }
  });
});

describe("createBrokerAudit — emits over tracer + logger spine", () => {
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

  it("a failed acquisition Entra rejected writes one warn record carrying its AADSTS code, so an operator can tell an invalid client secret from a refused federated credential", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.failedAcquisition(agentRunFields, INVALID_CLIENT_SECRET);

    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("warn");
    expect(logs[0]?.data).toMatchObject({ result: "refusal", reason: "mint-failed:federation-rejected", aadsts: 7000215 });
    expect(spans).toEqual([{ name: "capability.broker.refusal", type: "capability-broker" }]);
  });

  it("a failed acquisition with no AADSTS code behind it writes a record with no aadsts key at all", async () => {
    const { logger, logs } = collectLogs();
    const audit = createBrokerAudit(recordingTracer().tracer, logger);

    await audit.failedAcquisition(agentRunFields, entraClientRefusal([]));
    await audit.failedAcquisition(agentRunFields, { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } });

    expect(logs.map((l) => l.data?.reason)).toEqual(["mint-failed:federation-rejected", "mint-failed:unreachable"]);
    for (const line of logs) expect(line.data !== undefined && "aadsts" in line.data).toBe(false);
  });

  it("FR-021: a federation refusal writes one warn record carrying the subject and the reason", async () => {
    const { logger, logs } = collectLogs();
    const { tracer, spans } = recordingTracer();
    const audit = createBrokerAudit(tracer, logger);

    await audit.refusal(agentRunFields, "capability-without-handle");

    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("warn");
    expect(logs[0]?.data).toEqual(brokerAuditPayload(agentRunFields, { result: "refusal", reason: "capability-without-handle" }));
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
    await expect(audit.mint(userRunFields, "minted")).resolves.toBeUndefined();
  });

  it("refusal() resolves and falls back to the error sink when the warn logger throws", async () => {
    const errors: { msg: string; data?: Record<string, unknown> | undefined }[] = [];
    const throwingLogger: LogPort = {
      info: () => {},
      warn: () => {
        throw new Error("logger exploded");
      },
      error: (msg, data) => errors.push({ msg, data }),
    };
    const passTracer: Tracer = { withSpan: async (_n, _t, fn) => fn() };
    const audit = createBrokerAudit(passTracer, throwingLogger);

    await expect(audit.refusal(agentRunFields, "scope-not-assigned")).resolves.toBeUndefined();
    // The last-resort error sink captured the failure with the payload intact.
    expect(errors.length).toBe(1);
    expect(errors[0]?.data?.scope).toBe("msgraph:mail.send");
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
    const breadcrumb = await breadcrumbOf((audit) => audit.refusal(agentRunFields, "scope-not-assigned"));

    expect(breadcrumb).toContain("record may be lost");
    expect(breadcrumb).toContain('"scope":"msgraph:mail.send"');
    expect(breadcrumb).toContain("tracer exploded");
    expect(breadcrumb).toContain("logger exploded");
  });

  it("FR-021: the stderr breadcrumb of a lost federation record still carries the whole record, initiator and AADSTS code included", async () => {
    const breadcrumb = await breadcrumbOf((audit) => audit.failedAcquisition(userRunFields, INVALID_CLIENT_SECRET));

    expect(breadcrumb).toContain(
      JSON.stringify(
        brokerAuditPayload(userRunFields, { result: "refusal", ...mintFailedRefusalOf(INVALID_CLIENT_SECRET) }),
      ),
    );
    expect(breadcrumb).toContain('"aadsts":7000215');
  });

  it("FR-021: the stderr breadcrumb of a lost federation mint names its path and acquisition", async () => {
    const breadcrumb = await breadcrumbOf((audit) => audit.mint(agentRunFields, "minted"));

    expect(breadcrumb).toContain(JSON.stringify(brokerAuditPayload(agentRunFields, { result: "mint", acquisition: "minted" })));
  });
});

describe("mintFailedReasonOf — a failed acquisition's refusal reason names the fault's kind, never its fields", () => {
  it.each([
    [{ kind: "unreachable", hop: "realm", cause: { kind: "network" } }, "mint-failed:unreachable"],
    [{ kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] }, "mint-failed:unconfigured"],
    [{ kind: "reauthorization-required", reason: "refused" }, "mint-failed:reauthorization-required"],
  ] as const)("%p → %s", (fault, reason) => {
    expect(mintFailedReasonOf(fault)).toBe(reason);
    expect(REFUSAL_REASONS).toContain(reason);
  });
});

describe("mintFailedRefusalOf — a failed acquisition's refusal: the fault's kind and, for an Entra rejection, its AADSTS code", () => {
  it("an Entra rejection keeps the code the classifier carried: digits only, never the description", () => {
    expect<unknown>(mintFailedRefusalOf(INVALID_CLIENT_SECRET)).toEqual({ reason: "mint-failed:federation-rejected", aadsts: 7000215 });
  });

  it("an Entra rejection with no code, and every other fault, is its reason alone", () => {
    const faults = [
      entraClientRefusal([]),
      { kind: "unreachable", hop: "realm", cause: { kind: "network" } },
      { kind: "reauthorization-required", reason: "refused" },
    ] as const;
    for (const fault of faults) {
      expect<unknown>(mintFailedRefusalOf(fault)).toEqual({ reason: mintFailedReasonOf(fault) });
    }
  });

  it("for every fault, the refusal's reason is mintFailedReasonOf's", async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 9_999_999 }), { maxLength: 3 }), (codes) => {
        const fault = entraClientRefusal(codes);
        const refusal = mintFailedRefusalOf(fault);
        expect(refusal.reason).toBe(mintFailedReasonOf(fault));
        expect("aadsts" in refusal ? refusal.aadsts : undefined).toBe(fault.kind === "federation-rejected" ? fault.aadsts : undefined);
      }),
    );
  });
});
