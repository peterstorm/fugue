/**
 * Parity of the test-side brand producers (domain/__tests__/fixtures/
 * admitted-run.ts) with their production twins (#73): given the same inputs,
 * each producer builds a value equal to what its production minter or binder
 * builds, so a suite that uses the producer holds the value production would
 * hand it, never a looser one.
 *
 *   - admittedWith (its brandAdmitted cast) ↔ createRunAuthorityAdmission's
 *     admittedRunOf, through a real admission of every decided plan kind;
 *   - boundAs ↔ each of bound-authority.ts's four binders;
 *   - recordedAs ↔ run-store.ts's recordedOf, through a real read of each
 *     store (the in-memory double, and the Redis store over the HITL suites'
 *     in-memory HitlRedisPort).
 *
 * And both run stores mint RecordedRun the one way its doc states: a record
 * their shared encoding would refuse is refused by each with the same Err, and
 * the in-memory record is the parse's value, never the caller's object.
 *
 * It sits in adapters/ because the admission and the run store are the
 * production paths, and adapters/ is the layer that may import both.
 */

import { describe, expect, it } from "bun:test";
import { dagId as dagIdOf, err, nonEmptyString, runId as runIdOf, type NodeId, type Result, type RunId } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { admittedWith, boundAs, recordedAs, UNBROKERED_AUTHORITY } from "../../domain/__tests__/fixtures/admitted-run.js";
import { canonicalTeam, parseAgentClientId } from "../../domain/auth.js";
import { boundFromAdmission, boundFromEstablishment, boundFromRecord, boundFromRenewal } from "../../domain/bound-authority.js";
import { openDelegationWindow, renewDelegationWindow } from "../../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { parseEntraObjectId, parseEntraTenantId } from "../../domain/entra-guid.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import type {
  AdmittedRun,
  BrokeringNow,
  DecidedPlan,
  EntraJwks,
  RunAuthority,
  RunAuthorityIdentity,
} from "../../domain/run-authority-contract.js";
import { tenantId } from "../../domain/tenant-id.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore, createRedisRunStore } from "../../hitl/adapters/run-store.js";
import { createInMemoryHitlRedis } from "../../hitl/adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import { createRunLeaseAuthority } from "../../hitl/ports.js";
import { tryRunTimestampMs, type QueuedRunRecord, type RunMetadataFields } from "../../hitl/types.js";
import { createRunAuthorityAdmission } from "../run-authority-admission.js";
import { admittedCapabilityIn, CATALOG, MAIL_SEND, SITES_READ, T0, TENANT, unwrap } from "./fixtures/capability-authority-kit.js";
import { brokeringOver, delegationDeploymentOf, pendingPlanOf } from "./fixtures/delegation-deployment.js";

const RUN = runIdOf("parity-run");
const AGENT = "fugue-agent-mail";
const USER_OID = "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d";
const NOW = epochMsOf(T0);

/** A registered DAG of one fetch node requiring the app-mode MAIL_SEND: only `id`, `team` and the nodes are read by admission. */
const REGISTERED = {
  id: dagIdOf("parity-dag"),
  team: canonicalTeam("parity-team"),
  dag: { id: dagIdOf("parity-dag"), nodes: [{ id: "send", kind: "fetch", requires: [MAIL_SEND] }], edges: [] },
} as unknown as RegisteredDag;

/** A decided admission fetches no signing key: a call here is the test's defect. */
const NO_SIGNING_KEYS: EntraJwks = async () => {
  throw new Error("fixture: a decided admission never fetches the tenant's signing keys");
};

const USER: RunAuthorityIdentity = {
  kind: "user",
  sub: unwrap(parseRealmSubject("realm-user-parity")),
  azp: "fugue-portal",
  entra: { oid: unwrap(parseEntraObjectId(USER_OID)), tid: unwrap(parseEntraTenantId(TENANT)) },
};

/** Every decided plan kind, each with the host and caller production admits it for. */
const DECIDED: readonly { readonly kind: DecidedPlan["kind"]; readonly brokering: BrokeringNow; readonly identity: RunAuthorityIdentity }[] = [
  { kind: "unbrokered", brokering: { kind: "unbrokered" }, identity: { kind: "admin" } },
  { kind: "agent", brokering: brokeringOver(CATALOG), identity: { kind: "admin" } },
  { kind: "user-app", brokering: brokeringOver(CATALOG), identity: USER },
];

/** The production admission: pass 1 (no presented token, so no pass 2) and admittedRunOf. */
const admitted = async (brokering: BrokeringNow, identity: RunAuthorityIdentity): Promise<AdmittedRun> => {
  const admit = createRunAuthorityAdmission({ brokering, agentClientMap: { [REGISTERED.id]: AGENT }, jwks: NO_SIGNING_KEYS, now: () => NOW });
  return unwrap(await admit(identity, REGISTERED, { kind: "absent" }, RUN));
};

/** A decided admission's plan: a pending one is the test's defect here. */
const decidedOf = (run: AdmittedRun): DecidedPlan => {
  if (run.plan.kind === "user-delegated-pending") throw new Error("fixture: no token was presented, so nothing is pending");
  return run.plan;
};

// ── A pending plan, established and renewed (both admission passes, in the domain) ──

const DEPLOYMENT = delegationDeploymentOf({
  tenant: TENANT,
  agent: unwrap(parseAgentClientId("fugue-agent-parity")),
  agentApp: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  maxSec: 3600,
  delegated: { [SITES_READ]: "graph" },
});
const PENDING = pendingPlanOf(DEPLOYMENT, {
  sub: "realm-user-parity",
  oid: USER_OID,
  requirements: [admittedCapabilityIn(DEPLOYMENT.catalog, SITES_READ)],
  token: "parity.user.token",
  nowMs: NOW,
});
const CUSTODY_MAX = DEPLOYMENT.leg.delegation.maxSec;
const RUN_SPAN = durationOfSeconds(600);
const RENEWED_AT = epochMsOf(T0 + 60_000);
/** The window establishment opens at NOW, and that window renewed a minute later, by the INV-8 owner. */
const WINDOW = openDelegationWindow(NOW, RUN_SPAN, CUSTODY_MAX);
const RENEWED = renewDelegationWindow(WINDOW, RENEWED_AT, CUSTODY_MAX);
/** The pending plan established at NOW by its production binder, which opens WINDOW itself. */
const ESTABLISHED = boundFromEstablishment(admittedWith(REGISTERED, RUN, PENDING), NOW, RUN_SPAN, CUSTODY_MAX);

// ── admittedWith ↔ admittedRunOf ─────────────────────────────────────────────

describe("admittedWith builds what createRunAuthorityAdmission's admittedRunOf builds (#73)", () => {
  for (const { kind, brokering, identity } of DECIDED) {
    it(`the ${kind} admission: the same run id, DAG, owning team and plan give an equal AdmittedRun`, async () => {
      const run = await admitted(brokering, identity);
      expect(run.plan.kind).toBe(kind);
      expect<unknown>(admittedWith({ id: REGISTERED.id, team: REGISTERED.team }, RUN, run.plan)).toStrictEqual(run);
    });
  }
});

// ── boundAs ↔ the four binders ───────────────────────────────────────────────

describe("boundAs builds what each bound-authority.ts binder builds (#73)", () => {
  for (const { kind, brokering, identity } of DECIDED) {
    it(`boundFromAdmission over a real admission of the ${kind} plan`, async () => {
      const run = await admitted(brokering, identity);
      const plan = decidedOf(run);
      expect<unknown>(boundAs(run.runId, plan)).toStrictEqual(boundFromAdmission(admittedWith(REGISTERED, run.runId, plan)));
    });
  }

  it("boundFromEstablishment and boundFromRenewal over a pending plan both admission passes built", () => {
    const { agentClientId, initiator, access } = PENDING;
    expect<unknown>(boundAs(RUN, { kind: "user-delegated", agentClientId, initiator, access, delegation: WINDOW })).toStrictEqual(ESTABLISHED);
    expect<unknown>(boundAs(RUN, { ...ESTABLISHED.authority, delegation: RENEWED })).toStrictEqual(boundFromRenewal(ESTABLISHED, RENEWED_AT, CUSTODY_MAX));
  });
});

// ── recordedAs ↔ recordedOf, through each store's read ───────────────────────

const queuedOf = (runId: RunId, authority: RunAuthority): QueuedRunRecord => ({
  runId,
  dagId: REGISTERED.id,
  ownerTeam: REGISTERED.team,
  input: { parity: true },
  authority,
  status: { kind: "queued" },
  checkpoint: '{"state":{"kind":"pending"}}',
  createdAtMs: unwrap(tryRunTimestampMs(100)),
  updatedAtMs: unwrap(tryRunTimestampMs(100)),
});

/** The metadata a queued record is written as: the record without its checkpoint. */
const metadataFieldsOf = ({ checkpoint: _checkpoint, ...fields }: QueuedRunRecord): RunMetadataFields => fields;

const AUTHORITIES: readonly (readonly [string, RunAuthority])[] = [
  ["unbrokered", UNBROKERED_AUTHORITY],
  ["user-delegated", ESTABLISHED.authority],
];

describe("recordedAs builds what run-store.ts's recordedOf mints at each store's read (#73)", () => {
  for (const [kind, authority] of AUTHORITIES) {
    it(`the in-memory double, the ${kind} record: getMetadata and get equal recordedAs over the same fields`, async () => {
      const store = createInMemoryRunStore(createInMemoryRunLeaseAuthority());
      const queued = queuedOf(RUN, authority);
      unwrap(await store.create(queued));
      const metadata = unwrap(await store.getMetadata(RUN));
      const record = unwrap(await store.get(RUN));
      expect<unknown>(recordedAs(metadataFieldsOf(queued))).toStrictEqual(metadata);
      expect<unknown>(recordedAs({ ...queued, approvals: [] })).toStrictEqual(record);
      if (metadata === null) throw new Error("fixture: a created run reads back");
      expect<unknown>(boundAs(metadata.runId, metadata.authority)).toStrictEqual(boundFromRecord(metadata));
    });

    it(`the Redis store, the ${kind} record parsed from the stored bytes: getMetadata equals recordedAs over the same fields`, async () => {
      const { redis } = createInMemoryHitlRedis();
      const store = createRedisRunStore(redis, unwrap(tenantId("tenant-parity")), { ttlSec: 3600 }, createRunLeaseAuthority().verifier);
      const queued = queuedOf(RUN, authority);
      unwrap(await store.create(queued));
      const metadata = unwrap(await store.getMetadata(RUN));
      if (metadata === null) throw new Error("fixture: a created run reads back");
      expect<unknown>(recordedAs(metadataFieldsOf(queued))).toEqual(metadata);
      expect(Object.keys(metadata).sort()).toEqual(Object.keys(metadataFieldsOf(queued)).sort());
      expect<unknown>(boundAs(metadata.runId, metadata.authority)).toStrictEqual(boundFromRecord(metadata));
    });
  }
});

// ── One parse mints RecordedRun on both stores ───────────────────────────────

/** The Err both stores answer a record their reader would refuse or alter. */
const NOT_READ_BACK: Result<never, HostError> = err({ kind: "internal-invariant-violated", message: "run metadata does not read back as written", context: {} });

const redisStore = () =>
  createRedisRunStore(createInMemoryHitlRedis().redis, unwrap(tenantId("tenant-parity")), { ttlSec: 3600 }, createRunLeaseAuthority().verifier);

/** Records the run metadata schema refuses or alters: each the caller's, never a store's. */
const REFUSED: readonly (readonly [string, QueuedRunRecord])[] = [
  ["a field the reader strips", { ...queuedOf(RUN, UNBROKERED_AUTHORITY), smuggled: "the reader drops this" } as QueuedRunRecord],
  [
    "a delegation window whose custody outlives the run deadline (INV-8)",
    queuedOf(RUN, { ...ESTABLISHED.authority, delegation: { ...WINDOW, custodyExpiresAtMs: epochMsOf(WINDOW.runDeadlineMs + 1) } }),
  ],
];

describe("both run stores mint RecordedRun through the one parse of the stored encoding (#73)", () => {
  for (const [label, refused] of REFUSED) {
    it(`create of a record carrying ${label}: the in-memory double answers the Redis store's Err and holds nothing`, async () => {
      const store = createInMemoryRunStore(createInMemoryRunLeaseAuthority());
      expect(await redisStore().create(refused)).toEqual(NOT_READ_BACK);
      expect(await store.create(refused)).toEqual(NOT_READ_BACK);
      expect(unwrap(await store.get(RUN))).toBeNull();
    });
  }

  it("setStatus to a status the reader refuses (a gate node id outside the id alphabet): the in-memory double refuses it, the record unchanged", async () => {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases);
    unwrap(await store.create(queuedOf(RUN, UNBROKERED_AUTHORITY)));
    const lease = leases.acquire(RUN);
    unwrap(await store.setStatus(lease, { kind: "running" }));

    const suspended = { kind: "suspended", nodeId: "not a node id" as NodeId, prompt: nonEmptyString("Approve?") } as const;
    expect(await store.setStatus(lease, suspended)).toEqual(NOT_READ_BACK);
    expect(unwrap(await store.get(RUN))?.status).toEqual({ kind: "running" });
  });

  it("the in-memory record is the parse's value, not the caller's object: its input reads back equal and unshared", async () => {
    const store = createInMemoryRunStore(createInMemoryRunLeaseAuthority());
    const queued = queuedOf(RUN, UNBROKERED_AUTHORITY);
    unwrap(await store.create(queued));
    const metadata = unwrap(await store.getMetadata(RUN));
    expect(metadata?.input).toEqual(queued.input);
    expect(metadata?.input).not.toBe(queued.input);
  });
});
