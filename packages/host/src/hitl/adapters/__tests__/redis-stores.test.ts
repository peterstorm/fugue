// redis-stores.test.ts — RunStore + DecisionStore Redis adapters (ADR-0060),
// driven by an in-memory RedisPort fake (no Redis), the run store's half of
// the re-authorization commit (getRunVersioned, markReauthorized) included.

import { describe, it, expect } from "bun:test";
import { custodyKeyringOf } from "../../../adapters/__tests__/fixtures/custody-keyring.js";
import {
  CUSTODY_REAUTHORIZATION_REASONS,
  nonEmptyString,
  ok,
  err,
  REAUTHORIZATION_REASONS,
  CLAIMS_CHALLENGE_MAX_LENGTH,
} from "@fuguejs/framework";
import { warningLogger } from "../bot/__tests__/fixtures/review-cards.js";
import type { Result, RunId, NodeId, DagId } from "@fuguejs/framework";
import type { HitlRedisPort, LogPort } from "../../../ports.js";
import type { HostError } from "../../../domain/host-error.js";
import { markTeam } from "../../../domain/auth.js";
import { tenantId } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import { parseReviewOpening, tryRunTimestampMs } from "../../types.js";
import type { ApprovalRecord, DecidedAction, HitlDecision, QueuedRunRecord, ReviewOpening, RunRecord, RunTimestampMs, TeamsActivityId } from "../../types.js";
import { approvalRecordOf } from "../../decision.js";
import { epochMsOf, durationOfSeconds } from "../../../domain/duration.js";
import type {
  BoundAuthority,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthority,
  UserDelegatedAuthority,
} from "../../../domain/run-authority-contract.js";
import type { AgentClientId } from "../../../domain/auth.js";
import type { ReauthorizedRecord, Reestablished } from "../../../domain/delegated-custody-contract.js";
import type { ExpiringBytes } from "../../../domain/port/delegated-custody-store.js";
import { encodeCustody } from "../../../domain/port/delegated-custody-store.js";
import {
  custodyBindingOf,
  custodyTtlSecOf,
  openDelegationWindow,
  parseDelegationWindow,
  parseReestablished,
  transitionCustody,
} from "../../../domain/delegated-custody.js";
import { boundFromRenewal } from "../../../domain/bound-authority.js";
import { parseCustodySeconds } from "../../../domain/__tests__/fixtures/custody-seconds.js";
import { recordedAs } from "../../../domain/__tests__/fixtures/admitted-run.js";
import { redactSecret } from "../../../domain/redacted-secret.js";
import { CA_CLAIMS, CA_CLAIMS_TEXT } from "../../../domain/__tests__/fixtures/claims-challenge.js";
import { createCustodyCipher } from "../../../adapters/custody-cipher.js";
import { serializeRunAuthority } from "../../../domain/run-authority-wire.js";
import { unbrokeredAccessOf } from "../../../domain/run-access.js";
import type { RunStatusUpdate, WorkerStatusUpdate } from "../../run-status.js";
import {
  createInMemoryRunLeaseAuthority,
  createInMemoryRunStore,
  inMemoryReauthorizationCommit,
  createRedisRunStore as createRedisRunStoreAdapter,
} from "../run-store.js";
import { createRedisDecisionStore } from "../decision-store.js";
import { createRunLeaseAuthority } from "../../ports.js";
import type { RunLease, RunStorePort } from "../../ports.js";
import { delegatedAccessOf } from "../../__tests__/fixtures/delegated-access.js";
import { createInMemoryHitlRedis } from "./fixtures/in-memory-hitl-redis.js";
import type { WriteExpiry } from "./fixtures/in-memory-hitl-redis.js";
import { createRedisConnectivity, requireHitlRedisPort } from "../../../adapters/redis-connectivity.js";

/** Build a `TenantId` for a test from a known-good literal via the canonical constructor. */
const mkTenant = (s: string): TenantId => {
  const r = tenantId(s);
  if (!r.ok) throw new Error(`test tenant id "${s}" is invalid (kind: ${r.error.kind})`);
  return r.value;
};

/** The Ok value a row's setup depends on; an Err fails the row naming it. */
const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(`expected Ok, got ${JSON.stringify(result.error)}`);
  return result.value;
};

// Bound tenant used by the bulk of the suite. A second tenant exercises the
// cross-tenant isolation invariant (SC-001) at the HITL durable-store layer.
const TENANT = mkTenant("tenant-a");
const OTHER_TENANT = mkTenant("tenant-b");
const leaseAuthority = createRunLeaseAuthority();
const createRedisRunStore = (
  redis: HitlRedisPort,
  tenant: TenantId,
  config: {
    readonly ttlSec: number;
    readonly now?: () => number;
    readonly newExecutionToken?: () => string;
  },
  logger?: LogPort,
): ReturnType<typeof createRedisRunStoreAdapter> =>
  createRedisRunStoreAdapter(redis, tenant, config, leaseAuthority.verifier, logger);

/**
 * The suite's in-memory Redis recording the expiry each key-creating write
 * landed with, keyed by key: guarded writes in `setOpts`, setNx and
 * setNxIfPresent in `setNxOpts`. The store layer must pass
 * `{ expiresInSec: ttlSec }` on every key-creating write so a crash never leaves
 * a TTL-less key (mirrors the lock assertion in run-queue.test.ts).
 */
type RecordingRedis = HitlRedisPort & {
  readonly setOpts: Map<string, WriteExpiry>;
  readonly setNxOpts: Map<string, WriteExpiry>;
};
const fakeRedis = (): RecordingRedis => {
  const setOpts = new Map<string, WriteExpiry>();
  const setNxOpts = new Map<string, WriteExpiry>();
  const { redis } = createInMemoryHitlRedis({
    onWrite: ({ command, key, opts }) => (command === "setAllIfValues" ? setOpts : setNxOpts).set(key, opts),
  });
  return { ...redis, setOpts, setNxOpts };
};

// The suite's in-memory Redis for the torn/corrupt-state branches: `seed` writes
// a raw value at an exact key, bypassing the adapter's own serialization.
const seedableRedis = (): { redis: HitlRedisPort; seed: (k: string, v: string) => void; keys: ReadonlyMap<string, string> } => {
  const { redis, kv } = createInMemoryHitlRedis();
  return { redis, seed: (k, v) => kv.set(k, v), keys: kv };
};

const timestamp = (value: number): RunTimestampMs => {
  const parsed = tryRunTimestampMs(value);
  if (!parsed.ok) throw new Error(`invalid test timestamp: ${parsed.error}`);
  return parsed.value;
};

const acquireLease = async (
  redis: HitlRedisPort,
  runId: RunId,
  tenant: TenantId = TENANT,
  ownerToken = "test-owner",
): Promise<RunLease> => {
  const acquired = await redis.setNx(`fugue:${tenant}:hitl:lock:${runId}`, ownerToken, { expiresInSec: 60 });
  if (!acquired.ok || !acquired.value) throw new Error(`failed to acquire test lease for ${runId}`);
  return leaseAuthority.issuer.issue(runId, ownerToken, new AbortController().signal, new AbortController().signal);
};

const saveCheckpoint = async (
  store: Pick<RunStorePort, "beginExecution" | "saveCheckpoint">,
  lease: RunLease,
  checkpoint: string,
): ReturnType<RunStorePort["saveCheckpoint"]> => {
  const fence = await store.beginExecution(lease, 30_000);
  return fence.ok ? store.saveCheckpoint(lease, fence.value, { checkpoint, approvals: [] }) : fence;
};

/** The whole decision a resolvePending stores (FR-028): the admin's HTTP decision of `action`. */
const decided = (action: DecidedAction): HitlDecision => ({
  channel: "http",
  approver: { kind: "admin" },
  action,
  decidedAtMs: epochMsOf(1_700_000_000_000),
});

/** One run's approvals, one per channel, as the checkpoint envelope holds them. */
const HTTP_APPROVAL: ApprovalRecord = approvalRecordOf("review" as NodeId, decided({ kind: "reroute", targetNodeId: "draft" as NodeId }));
const TEAMS_APPROVAL: ApprovalRecord = approvalRecordOf("review" as NodeId, {
  channel: "teams",
  approver: { kind: "teams-user", aadObjectId: "11111111-2222-3333-4444-555555555555" as EntraObjectId },
  teamsActivityId: "activity-1" as TeamsActivityId,
  action: { kind: "approve" },
  decidedAtMs: epochMsOf(1_700_000_000_001),
});

/** The admin's run on an unbrokered host: the authority every record here carries unless a row varies it. */
const UNBROKERED: RunAuthority = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) };
/** Its wire form, as a hand-seeded run-meta document carries it. */
const UNBROKERED_WIRE = serializeRunAuthority(UNBROKERED);

const record = (overrides: Partial<QueuedRunRecord> = {}): QueuedRunRecord => ({
  runId: "run-1" as RunId,
  dagId: "dag-1" as DagId,
  ownerTeam: markTeam("sales"),
  input: { x: 1 },
  authority: UNBROKERED,
  status: { kind: "queued" },
  checkpoint: '{"state":{"kind":"pending"}}',
  createdAtMs: timestamp(100),
  updatedAtMs: timestamp(100),
  ...overrides,
});

describe("RunTimestampMs", () => {
  it("accepts only non-negative safe integer epoch milliseconds", () => {
    expect(tryRunTimestampMs(0).ok).toBe(true);
    expect(tryRunTimestampMs(Number.MAX_SAFE_INTEGER).ok).toBe(true);
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity]) {
      expect(tryRunTimestampMs(invalid).ok, String(invalid)).toBe(false);
    }
  });
});

// LC-2's machine itself is proven in hitl/__tests__/run-status.property.test.ts;
// these rows prove both run stores route every worker status write through it
// and persist its two re-authorization states. A worker parks a run awaiting
// re-authorization; only markReauthorized (the fenced commit below) marks it
// reauthorized, and the worker then resumes it.
const AWAITING = {
  kind: "awaiting-reauthorization",
  nodeId: "read-sites" as NodeId,
  capability: "msgraph:sites.read",
  reason: "custody-expired",
} as const satisfies WorkerStatusUpdate;
const REAUTHORIZED = { kind: "reauthorized", nodeId: "read-sites" as NodeId } as const satisfies RunStatusUpdate;

/**
 * A persisted run-meta document, as a hand-edited or older writer left it: a
 * queued unbrokered run, but for the fields a row overrides.
 */
const seededRun = (overrides: Readonly<Record<string, unknown>> = {}): string => JSON.stringify({
  runId: "run-1", dagId: "d", ownerTeam: "sales", input: {}, authority: UNBROKERED_WIRE,
  status: { kind: "queued" }, createdAtMs: 1, updatedAtMs: 1, ...overrides,
});

describe("LC-2 re-authorization states — both run stores", () => {
  const stores: readonly { readonly name: string; readonly open: () => Promise<{ store: RunStorePort; lease: RunLease }> }[] = [
    {
      name: "InMemoryRunStore",
      open: async () => {
        const leases = createInMemoryRunLeaseAuthority();
        const store = createInMemoryRunStore(leases, () => 200);
        await store.create(record());
        return { store, lease: leases.acquire("run-1" as RunId, "owner") };
      },
    },
    {
      name: "RedisRunStore",
      open: async () => {
        const { redis } = setBackedRedis();
        const store = createRedisRunStore(redis, TENANT, { ttlSec: 3600, now: () => 200 });
        await store.create(record());
        return { store, lease: await acquireLease(redis, "run-1" as RunId) };
      },
    },
  ];

  for (const { name, open } of stores) {
    it(`${name}: a running run parks awaiting-reauthorization{node, capability, reason}, still an active run`, async () => {
      const { store, lease } = await open();
      expect(await store.setStatus(lease, { kind: "running" })).toEqual(ok(undefined));
      expect(await store.setStatus(lease, AWAITING)).toEqual(ok(undefined));
      const parked = await store.getMetadata("run-1" as RunId);
      expect(parked.ok && parked.value?.status).toEqual(AWAITING);
      expect(parked.ok && parked.value?.updatedAtMs).toBe(timestamp(200));
      expect(await store.countActiveRuns()).toEqual(ok(1));
    });

    it(`${name}: a parked run fails from awaiting-reauthorization and leaves the active index`, async () => {
      const { store, lease } = await open();
      await store.setStatus(lease, { kind: "running" });
      await store.setStatus(lease, AWAITING);
      const failed = { kind: "failed", error: { kind: "aborted", reason: "window closed" } } as const;
      expect(await store.setStatus(lease, failed)).toEqual(ok(undefined));
      expect(await store.countActiveRuns()).toEqual(ok(0));
    });

    it(`${name}: an undeclared LC-2 write is refused internal-invariant-violated naming both kinds, the status unchanged`, async () => {
      const { store, lease } = await open();
      const refused = await store.setStatus(lease, AWAITING); // queued → awaiting-reauthorization
      expect(refused).toEqual(err({
        kind: "internal-invariant-violated",
        message: "invalid run 'run-1' lifecycle update: cannot transition 'queued' run directly to 'awaiting-reauthorization'",
        context: {},
      }));
      await store.setStatus(lease, { kind: "running" });
      await store.setStatus(lease, AWAITING);
      const resumed = await store.setStatus(lease, { kind: "running" }); // awaiting → running is not LC-2's
      expect(resumed.ok).toBe(false);
      const metadata = await store.getMetadata("run-1" as RunId);
      expect(metadata.ok && metadata.value?.status).toEqual(AWAITING);
    });
  }

  it("LC-2: no worker update names reauthorized: setStatus's type excludes it, so only markReauthorized writes it", () => {
    type WorkerReauthorized = Extract<Parameters<RunStorePort["setStatus"]>[1], { readonly kind: "reauthorized" }>;
    const excluded: [WorkerReauthorized] extends [never] ? true : false = true;
    expect(excluded).toBe(true);
  });

  it("RedisRunStore: a persisted awaiting-reauthorization status with an unknown reason or no node, or a reauthorized one with an invalid node, is corrupt", async () => {
    for (const status of [
      { ...AWAITING, reason: "bored" },
      { kind: "awaiting-reauthorization", capability: "msgraph:sites.read", reason: "refused" },
      { kind: "reauthorized", nodeId: "not a node id" },
    ]) {
      const { redis, seed } = seedableRedis();
      seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status }));
      const result = await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }).getMetadata("run-1" as RunId);
      expect(result.ok, JSON.stringify(status)).toBe(false);
    }
  });

  it("RedisRunStore: every re-authorization reason, and a reauthorized status, parse back as written", async () => {
    const statuses: readonly RunStatusUpdate[] = [
      ...REAUTHORIZATION_REASONS.map((reason): RunStatusUpdate => ({ ...AWAITING, reason })),
      REAUTHORIZED,
    ];
    for (const status of statuses) {
      const { redis, seed } = seedableRedis();
      seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status }));
      const result = await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }).getMetadata("run-1" as RunId);
      expect(result.ok && result.value?.status, JSON.stringify(status)).toEqual(status);
    }
  });

  it("ADR-0111: both stores park a refused run with Entra's claims challenge and read it back as written", async () => {
    const challenged = { ...AWAITING, reason: "refused", claims: CA_CLAIMS } as const satisfies WorkerStatusUpdate;
    for (const { name, open } of stores) {
      const { store, lease } = await open();
      await store.setStatus(lease, { kind: "running" });
      expect(await store.setStatus(lease, challenged), name).toEqual(ok(undefined));
      const parked = await store.getMetadata("run-1" as RunId);
      expect(parked.ok && parked.value?.status, name).toEqual(challenged);
    }
  });

  it("ADR-0111: RedisRunStore re-parses a stored challenge: Entra's spelling reads back as the parser writes it", async () => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status: { ...AWAITING, reason: "refused", claims: CA_CLAIMS_TEXT } }));
    const result = await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }).getMetadata("run-1" as RunId);
    expect(result.ok && result.value?.status).toEqual({ ...AWAITING, reason: "refused", claims: CA_CLAIMS });
  });

  it("ADR-0111: RedisRunStore refuses a stored claims value that is no challenge, and claims on a custody reason, as corrupt", async () => {
    const corrupt: readonly unknown[] = [
      { ...AWAITING, reason: "refused", claims: "not json" },
      { ...AWAITING, reason: "refused", claims: '{"access_token":{}}' },
      { ...AWAITING, reason: "refused", claims: `${CA_CLAIMS_TEXT}${" ".repeat(CLAIMS_CHALLENGE_MAX_LENGTH)}` },
      { ...AWAITING, reason: "refused", claims: 42 },
      { ...AWAITING, reason: "refused", claims: null },
      ...CUSTODY_REAUTHORIZATION_REASONS.map((reason) => ({ ...AWAITING, reason, claims: CA_CLAIMS })),
    ];
    for (const status of corrupt) {
      const { redis, seed } = seedableRedis();
      seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status }));
      const result = await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }).getMetadata("run-1" as RunId);
      expect(result.ok, JSON.stringify(status)).toBe(false);
    }
  });

  it("ADR-0111: a custody reason's parked status cannot name a claims challenge: the type refuses it", () => {
    // @ts-expect-error — only a refused park carries Entra's claims challenge.
    const custody: WorkerStatusUpdate = { ...AWAITING, reason: "custody-expired", claims: CA_CLAIMS };
    expect(custody.kind).toBe("awaiting-reauthorization");
  });
});

// FR-020 / IN-40: a run's persisted authority goes through its one serializer
// and its one parser (serializeRunAuthority / parseRunAuthority), so a
// delegated run's initiator and window survive suspension and resume. A
// record no admission could build is corrupt — never a user with an absent
// principal — and the error log names the failing part, never a value (IN-30).
describe("RedisRunStore — the persisted run authority (FR-020, IN-30, IN-40)", () => {
  const ENTRA = {
    oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f" as EntraObjectId,
    tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9" as EntraTenantId,
  };
  const INITIATOR = { realmSub: "realm-user-1" as RealmSubject, entra: ENTRA };
  const USER_RUN: RunAuthority = { kind: "unbrokered", principal: { kind: "user", initiator: INITIATOR }, access: unbrokeredAccessOf([]) };
  const SITES_READ = { nodeId: "read-sites" as NodeId, capability: "msgraph:sites.read" };
  const DELEGATED_RUN: RunAuthority = {
    kind: "user-delegated",
    agentClientId: "agent-a" as AgentClientId,
    initiator: INITIATOR,
    access: delegatedAccessOf(SITES_READ.capability, SITES_READ.nodeId),
    delegation: unwrap(parseDelegationWindow({ runDeadlineMs: 2_000_000_000_000, custodyExpiresAtMs: 1_999_999_000_000 })),
  };
  const SECRET_SUB = "realm-user-secret-sub";

  const readAuthority = async (authority: unknown) => {
    const { redis, seed } = seedableRedis();
    const lines: { readonly level: string; readonly msg: string; readonly data: unknown }[] = [];
    const logger: LogPort = {
      info: (msg, data) => void lines.push({ level: "info", msg, data }),
      warn: (msg, data) => void lines.push({ level: "warn", msg, data }),
      error: (msg, data) => void lines.push({ level: "error", msg, data }),
    };
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ authority }));
    const metadata = await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }, logger).getMetadata("run-1" as RunId);
    return { read: metadata.ok ? { ok: true as const, authority: metadata.value?.authority } : { ok: false as const }, lines };
  };

  it.each([
    ["an unbrokered user run", USER_RUN],
    ["a delegated run with its window", DELEGATED_RUN],
    ["the admin's unbrokered run", UNBROKERED],
  ])("%s reads back with its authority unchanged, written in its one wire form", async (_label, authority) => {
    const { redis } = seedableRedis();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 3600 });
    expect((await store.create(record({ authority }))).ok).toBe(true);
    const read = await store.get("run-1" as RunId);
    expect(read.ok && read.value?.authority).toEqual(authority);
    const raw = await redis.get("fugue:tenant-a:hitl:run:run-1");
    expect(raw.ok && raw.value !== null ? JSON.parse(raw.value).authority : undefined).toEqual(serializeRunAuthority(authority));
  });

  it("an upper-case GUID written by another writer parses to its canonical lowercase spelling", async () => {
    const wire = serializeRunAuthority(USER_RUN);
    const { read } = await readAuthority({ ...wire, principal: { kind: "user", initiator: { ...INITIATOR, entra: { oid: ENTRA.oid.toUpperCase(), tid: ENTRA.tid.toUpperCase() } } } });
    expect(read).toEqual({ ok: true, authority: USER_RUN });
  });

  const userWire = serializeRunAuthority({ ...USER_RUN, principal: { kind: "user", initiator: { ...INITIATOR, realmSub: SECRET_SUB as RealmSubject } } });
  const delegatedWire = serializeRunAuthority(DELEGATED_RUN) as Record<string, unknown>;
  it.each([
    ["no Entra principal", { ...userWire, principal: { kind: "user", initiator: { realmSub: SECRET_SUB } } }, "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold"],
    ["a non-GUID oid", { ...userWire, principal: { kind: "user", initiator: { realmSub: SECRET_SUB, entra: { ...ENTRA, oid: "not-a-guid" } } } }, "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold"],
    ["an unknown kind", { ...userWire, kind: "superuser" }, "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold"],
    ["a malformed access", { ...userWire, access: { kind: "app", app: "nope", passThrough: [SECRET_SUB] } }, "authority.access: malformed admitted access"],
    ["a custody expiry past the run deadline", { ...delegatedWire, initiator: { realmSub: SECRET_SUB, entra: ENTRA }, delegation: { runDeadlineMs: 1_000, custodyExpiresAtMs: 2_000 } }, "authority.delegation: malformed window, or custody expiry past the run deadline"],
    ["not an object", SECRET_SUB, "authority: not an object"],
  ])("IN-30: a persisted authority with %s is corrupt, its one error line naming the failing part and no value", async (_label, authority, part) => {
    const { read, lines } = await readAuthority(authority);
    expect(read).toEqual({ ok: false });
    expect(lines.filter(({ level }) => level === "error")).toHaveLength(1);
    expect(JSON.stringify(lines)).toContain(`authority-corrupt at ${part}`);
    expect(JSON.stringify(lines)).not.toContain(SECRET_SUB);
  });
});

// The store proves every record it writes reads back, through its own reader,
// as exactly the record written (encodeReadable): a record its reader would
// refuse or alter is an internal-invariant-violated Err, and nothing is written.
describe("RedisRunStore — a record its own reader would refuse or alter is never written", () => {
  const RUN_KEY = "fugue:tenant-a:hitl:run:run-1";
  const CKPT_KEY = "fugue:tenant-a:hitl:ckpt:run-1";
  const notReadBack = (subject: string): Result<never, HostError> =>
    err({ kind: "internal-invariant-violated", message: `${subject} does not read back as written`, context: {} });

  it("create refuses a run carrying a field the reader strips: no run, checkpoint or active-index key written", async () => {
    const { redis, kv, sets } = setBackedRedis();
    const smuggled = { ...record(), smuggled: "the reader drops this" };

    expect(await createRedisRunStore(redis, TENANT, { ttlSec: 3600 }).create(smuggled)).toEqual(notReadBack("run metadata"));
    expect([...kv.keys()]).toEqual([]);
    expect(sets.get("fugue:tenant-a:hitl:active")?.size ?? 0).toBe(0);
  });

  it("setStatus refuses a status the reader rejects (a gate node id outside the id alphabet): the record at rest unchanged", async () => {
    const { redis, kv } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 3600 });
    unwrap(await store.create(record()));
    const lease = await acquireLease(redis, "run-1" as RunId);
    unwrap(await store.setStatus(lease, { kind: "running" }));
    const before = kv.get(RUN_KEY);

    const suspended = { kind: "suspended", nodeId: "not a node id" as NodeId, prompt: nonEmptyString("Approve?") } as const;
    expect(await store.setStatus(lease, suspended)).toEqual(notReadBack("run metadata"));
    expect(kv.get(RUN_KEY)).toBe(before);
  });

  it("saveCheckpoint refuses an approval the reader rejects (a gate node id outside the id alphabet): the checkpoint at rest unchanged", async () => {
    const { redis, kv } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 3600 });
    unwrap(await store.create(record()));
    const lease = await acquireLease(redis, "run-1" as RunId);
    const fence = unwrap(await store.beginExecution(lease, 30_000));
    const before = kv.get(CKPT_KEY);

    const corrupt: ApprovalRecord = { ...HTTP_APPROVAL, nodeId: "not a node id" as NodeId };
    expect(await store.saveCheckpoint(lease, fence, { checkpoint: "{}", approvals: [corrupt] })).toEqual(notReadBack("checkpoint envelope"));
    expect(kv.get(CKPT_KEY)).toBe(before);
  });
});

// AD-13, INV-7, INV-8, IN-12, IN-23: getRunVersioned reads the bytes the fenced
// commit is guarded on; markReauthorized parses them, reads the clock once,
// plans the reauthorized record and hands it with the custody to the one
// setAllIfValues, or writes nothing.
describe("RedisRunStore — getRunVersioned and markReauthorized: the run store's half of the fenced commit", () => {
  const ESTABLISHED_AT = 1_950_000_000_000;
  const RECORD_TTL_SEC = 604_800;
  const runKeyOf = (runId: string) => `fugue:${TENANT}:hitl:run:${runId}`;
  const custodyKeyOfRun = (runId: string) => `fugue:${TENANT}:authority:custody:${runId}`;
  const cipher = createCustodyCipher(custodyKeyringOf());
  const MAX = (() => {
    const parsed = parseCustodySeconds(300, RECORD_TTL_SEC);
    if (!parsed.ok) throw new Error("custody max fixture");
    return parsed.value;
  })();

  const delegatedAuthority = (): BoundAuthority<UserDelegatedAuthority>["authority"] => ({
    kind: "user-delegated",
    agentClientId: "agent-a" as AgentClientId,
    initiator: { realmSub: "realm-user-1" as RealmSubject, entra: { oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f" as EntraObjectId, tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9" as EntraTenantId } },
    access: delegatedAccessOf(AWAITING.capability, AWAITING.nodeId),
    delegation: openDelegationWindow(epochMsOf(ESTABLISHED_AT), durationOfSeconds(600), MAX),
  });

  /** Test-only: what reestablishDelegation hands the commit, for `bound` re-authorized at `nowMs`. */
  const reestablishedAt = async (bound: BoundAuthority<UserDelegatedAuthority>, nowMs: number): Promise<Reestablished> => {
    const renewed = boundFromRenewal(bound, epochMsOf(nowMs), MAX);
    const sealed = await cipher.seal(custodyBindingOf(renewed), redactSecret("sentinel-reestablished-refresh"));
    const held = transitionCustody({ kind: "absent" }, { kind: "reestablish", sealed, nowMs: epochMsOf(nowMs), cap: MAX });
    if (!held.ok) throw new Error(`reestablish refused: ${held.error.kind}`);
    return { bound: renewed, held: held.value } as Reestablished;
  };

  /** Test-only, INV-8: `reestablished` with its run deadline moved 1 ms later, which no reestablishDelegation produces. */
  const withMovedDeadline = (reestablished: Reestablished): Reestablished => {
    const { authority } = reestablished.bound;
    const delegation = { ...authority.delegation, runDeadlineMs: authority.delegation.runDeadlineMs + 1 };
    return { ...reestablished, bound: { ...reestablished.bound, authority: { ...authority, delegation } } } as Reestablished;
  };

  /** A run store opened over a clock, and how its worker acquires a run's lease. */
  type OpenedStore<S extends RunStorePort> = { readonly store: S; readonly leaseOf: (runId: RunId) => Promise<RunLease> };

  /**
   * The one definition of a parked run both stores' rows share: a delegated
   * run created in the store `open` returns, leased by its worker, moved to
   * running and then to `status` (awaiting re-authorization by default), under
   * a settable clock that counts its reads.
   */
  const parkedIn = async <S extends RunStorePort>(open: (now: () => number) => OpenedStore<S>, status: WorkerStatusUpdate) => {
    let now = ESTABLISHED_AT;
    let clockReads = 0;
    const { store, leaseOf } = open(() => { clockReads += 1; return now; });
    const authority = delegatedAuthority();
    const bound = { runId: "run-1" as RunId, authority } as BoundAuthority<UserDelegatedAuthority>;
    unwrap(await store.create(record({ authority })));
    const lease = await leaseOf("run-1" as RunId);
    unwrap(await store.setStatus(lease, { kind: "running" }));
    if (status.kind !== "running") unwrap(await store.setStatus(lease, status));
    return {
      store,
      bound,
      lease,
      moveTo: (ms: number) => { now = ms; },
      clockReads: () => clockReads,
      versioned: async () => {
        const read = unwrap(await store.getRunVersioned("run-1" as RunId));
        if (read === undefined) throw new Error("record missing");
        return read;
      },
    };
  };

  /** The parked run in the Redis run store, recording each commit's keys and reading its record at rest. */
  const parkedRun = async (status: WorkerStatusUpdate = AWAITING) => {
    const redis = fakeRedis();
    const commits: (readonly string[])[] = [];
    const port: HitlRedisPort = {
      ...redis,
      setAllIfValues: async (guards, writes) => {
        commits.push(writes.map((write) => write.key));
        return redis.setAllIfValues(guards, writes);
      },
    };
    const run = await parkedIn((now) => ({
      store: createRedisRunStore(port, TENANT, { ttlSec: RECORD_TTL_SEC, now }),
      leaseOf: (runId) => acquireLease(port, runId),
    }), status);
    // The setup writes running and status; the rows below count only the commit under test.
    commits.length = 0;
    return { ...run, redis, commits, atRest: async () => unwrap(await redis.get(runKeyOf("run-1"))) };
  };

  it("getRunVersioned answers the parsed record and the exact bytes at rest it was parsed from; an absent run is undefined", async () => {
    const run = await parkedRun();
    const { record: read, version } = await run.versioned();
    expect(read.status).toEqual(AWAITING);
    expect([version.runId, version.key, version.raw]).toEqual(["run-1" as RunId, runKeyOf("run-1"), unwrap(await run.redis.get(runKeyOf("run-1"))) ?? ""]);
    expect(await run.store.getRunVersioned("run-absent" as RunId)).toEqual(ok(undefined));
  });

  it("marks an awaiting run reauthorized under the re-established authority, its deadline kept, with the custody in ONE setAllIfValues, the clock read once", async () => {
    const run = await parkedRun();
    const { version } = await run.versioned();
    run.moveTo(ESTABLISHED_AT + 120_000);
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 120_000);
    const readsBefore = run.clockReads();

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("marked"));

    expect(run.clockReads() - readsBefore).toBe(1);
    expect(run.commits).toEqual([[runKeyOf("run-1"), custodyKeyOfRun("run-1")]]);
    const read = unwrap(await run.store.getMetadata("run-1" as RunId));
    expect(read?.status).toEqual(REAUTHORIZED);
    expect(read?.authority).toEqual(reestablished.bound.authority);
    expect(read?.updatedAtMs).toBe(timestamp(ESTABLISHED_AT + 120_000));
    expect(read?.authority.kind === "user-delegated" && read.authority.delegation.runDeadlineMs).toBe(run.bound.authority.delegation.runDeadlineMs);
    expect(run.redis.setOpts.get(runKeyOf("run-1"))).toEqual({ expiresInSec: RECORD_TTL_SEC });
    expect(run.redis.setOpts.get(custodyKeyOfRun("run-1"))).toEqual({
      expiresInSec: custodyTtlSecOf(reestablished.held.sealed.binding.expiresAtMs, epochMsOf(ESTABLISHED_AT + 120_000)),
    });
    expect(unwrap(await run.redis.get(custodyKeyOfRun("run-1")))).not.toContain("sentinel-reestablished-refresh");
  });

  it("a record changed since its read is not-current: nothing written", async () => {
    const run = await parkedRun();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    unwrap(await run.redis.setIfValue(runKeyOf("run-1"), version.raw, runKeyOf("run-1"), `${version.raw} `, { expiresInSec: 60 }));
    const before = await run.atRest();

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("not-current"));
    expect(await run.atRest()).toBe(before);
    expect(unwrap(await run.redis.get(custodyKeyOfRun("run-1")))).toBeNull();
  });

  it.each<[string, WorkerStatusUpdate]>([
    ["running", { kind: "running" }],
    ["suspended at its gate", { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("Approve?") }],
  ])("a version read of a run %s is not-current, an Ok answer, before any write", async (_label, status) => {
    const run = await parkedRun(status);
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    const before = await run.atRest();

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("not-current"));
    expect(run.commits).toEqual([]);
    expect(await run.atRest()).toBe(before);
  });

  it("INV-8: a Reestablished whose deadline moved is refused as a defect before any write", async () => {
    const run = await parkedRun();
    const { version } = await run.versioned();
    const moved = withMovedDeadline(await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000));

    const answered = await run.store.markReauthorized(version, moved);

    expect(answered.ok ? undefined : answered.error.kind).toBe("internal-invariant-violated");
    expect(run.commits).toEqual([]);
  });

  it("custody sealed under another binding than the re-established authority's never reaches the store: parseReestablished, the brand's one builder, refuses it", async () => {
    // The Reestablished brand proves the binding (one owner, parseReestablished),
    // so markReauthorized does not re-check it: the mismatch is refused where it is parsed.
    const run = await parkedRun();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    const stale = await reestablishedAt(run.bound, ESTABLISHED_AT + 30_000);

    expect(parseReestablished(reestablished.bound, stale.held)).toEqual(err({ kind: "custody-binding-mismatch" }));
    expect(parseReestablished(reestablished.bound, reestablished.held).ok).toBe(true);
    expect(run.commits).toEqual([]);
  });

  it("IN-13: under one second of the re-established custody left at the store's clock read is window-closed, an Ok answer, zero keys written", async () => {
    const run = await parkedRun();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    run.moveTo(reestablished.held.sealed.binding.expiresAtMs - 999);
    const before = await run.atRest();

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("window-closed"));
    expect(run.commits).toEqual([]);
    expect(await run.atRest()).toBe(before);
    expect(unwrap(await run.redis.get(custodyKeyOfRun("run-1")))).toBeNull();
  });

  it("a version naming another key than the run's is a defect, never committed", async () => {
    const run = await parkedRun();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    const foreign = { ...version, key: `fugue:${OTHER_TENANT}:hitl:run:run-1` } as typeof version;

    const answered = await run.store.markReauthorized(foreign, reestablished);

    expect(answered.ok ? undefined : answered.error.kind).toBe("internal-invariant-violated");
    expect(run.commits).toEqual([]);
  });

  /** The same parked run in the in-memory run store. */
  const parkedInMemory = (status: WorkerStatusUpdate = AWAITING) =>
    parkedIn((now) => {
      const leases = createInMemoryRunLeaseAuthority();
      return { store: createInMemoryRunStore(leases, now), leaseOf: async (runId) => leases.acquire(runId, "worker") };
    }, status);

  it.each([
    ["RedisRunStore", () => parkedRun()],
    ["InMemoryRunStore", () => parkedInMemory()],
  ])("LC-2 / %s: a run markReauthorized marked is reauthorized, and its worker resumes it running", async (_name, park) => {
    const run = await park();
    const { version } = await run.versioned();
    run.moveTo(ESTABLISHED_AT + 60_000);
    expect(await run.store.markReauthorized(version, await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000))).toEqual(ok("marked"));
    expect(unwrap(await run.store.get("run-1" as RunId))?.status).toEqual(REAUTHORIZED);

    expect(await run.store.setStatus(run.lease, { kind: "running" })).toEqual(ok(undefined));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.status).toEqual({ kind: "running" });
  });

  it.each([
    ["RedisRunStore", () => parkedRun(), RECORD_TTL_SEC],
    ["InMemoryRunStore", () => parkedInMemory(), 604_800],
  ])("INV-7 / %s: custody that would outlive the record is refused as a defect, nothing written", async (_name, park, recordTtlSec) => {
    const run = await park();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    // A store clock behind the establishment's: more custody left than the record is kept for.
    run.moveTo(reestablished.held.sealed.binding.expiresAtMs - (recordTtlSec + 1) * 1_000);

    const answered = await run.store.markReauthorized(version, reestablished);

    expect(answered.ok ? undefined : answered.error).toMatchObject({
      kind: "internal-invariant-violated",
      message: "the re-authorization commit refused: custody-outlives-record",
    });
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.status).toEqual(AWAITING);
  });

  it("the in-memory run store never holds a record it cannot encode (a bigint input): create answers the Redis store's encoder Err, so no version of it can reach markReauthorized", async () => {
    const store = createInMemoryRunStore(createInMemoryRunLeaseAuthority(), () => ESTABLISHED_AT);
    const unencodable = record({ authority: delegatedAuthority(), input: { unencodable: 1n } });

    const refused = await store.create(unencodable);

    expect(refused).toEqual(await createRedisRunStore(fakeRedis(), TENANT, { ttlSec: RECORD_TTL_SEC }).create(unencodable));
    expect(refused.ok ? undefined : refused.error).toEqual({
      kind: "internal-invariant-violated",
      message: expect.stringContaining("run metadata is not losslessly serializable"),
      context: {},
    });
    expect(await store.getRunVersioned("run-1" as RunId)).toEqual(ok(undefined));
  });

  it("the in-memory run store honours the same commit: the record marked reauthorized under the re-established authority, its deadline kept, and its custody committed with it", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    run.moveTo(ESTABLISHED_AT + 120_000);
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 120_000);

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("marked"));

    const read = unwrap(await run.store.getMetadata("run-1" as RunId));
    expect(read?.status).toEqual(REAUTHORIZED);
    expect(read?.authority).toEqual(reestablished.bound.authority);
    expect(read?.updatedAtMs).toBe(timestamp(ESTABLISHED_AT + 120_000));
    expect(read?.authority.kind === "user-delegated" && read.authority.delegation.runDeadlineMs).toBe(run.bound.authority.delegation.runDeadlineMs);
    expect(run.store._custody.get("run-1")).toEqual({
      value: encodeCustody(reestablished.held),
      expiresInSec: custodyTtlSecOf(reestablished.held.sealed.binding.expiresAtMs, epochMsOf(ESTABLISHED_AT + 120_000)),
    });
  });

  /** The in-memory commit called on its own, as createReauthorizationCommit is over Redis, holding `runs`. */
  const committingInMemory = async (runs: Map<string, RunRecord>, nowMs: (reestablished: Reestablished) => number) => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    const custody = new Map<string, ExpiringBytes>();
    const next = { version, value: version.raw, ttlSec: RECORD_TTL_SEC } as ReauthorizedRecord;
    const answered = await inMemoryReauthorizationCommit({ runs, custody })(next, reestablished, epochMsOf(nowMs(reestablished)));
    return { answered, custody };
  };

  it("the in-memory commit refuses a closed window itself, whatever its caller planned", async () => {
    const { answered, custody } = await committingInMemory(new Map(), ({ held }) => held.sealed.binding.expiresAtMs - 999);
    expect(answered).toEqual(err({ kind: "window-closed" }));
    expect(custody.size).toBe(0);
  });

  it("the in-memory commit of a run no longer held is not-current, nothing written", async () => {
    const runs = new Map<string, RunRecord>();
    const { answered, custody } = await committingInMemory(runs, () => ESTABLISHED_AT + 60_000);
    expect(answered).toEqual(ok("not-current"));
    expect([runs.size, custody.size]).toEqual([0, 0]);
  });

  it("the in-memory run store refuses to create a run it already holds, as the Redis store does", async () => {
    const run = await parkedInMemory();
    expect(await run.store.create(record())).toEqual(err({ kind: "internal-invariant-violated", message: "run 'run-1' already exists", context: {} }));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.status).toEqual(AWAITING);
  });

  it("the in-memory run store: a held record that no longer encodes is the store failing, never a lost race", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const held = run.store._runs as Map<string, RunRecord>;
    const stored = held.get("run-1");
    if (stored === undefined) throw new Error("the run is not held");
    held.set("run-1", { ...stored, input: { unencodable: 1n } });

    const answered = await run.store.markReauthorized(version, await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000));

    expect(answered.ok ? undefined : answered.error).toEqual({
      kind: "internal-invariant-violated",
      message: expect.stringContaining("run metadata is not losslessly serializable"),
      context: {},
    });
    expect(run.store._custody.size).toBe(0);
  });

  it("the in-memory run store: a version a concurrent commit already superseded is not-current, nothing written", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const first = await reestablishedAt(run.bound, ESTABLISHED_AT + 30_000);
    const second = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    expect(await run.store.markReauthorized(version, first)).toEqual(ok("marked"));
    const before = unwrap(await run.store.getMetadata("run-1" as RunId));

    expect(await run.store.markReauthorized(version, second)).toEqual(ok("not-current"));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))).toEqual(before);
    expect(run.store._custody.get("run-1")?.value).toBe(encodeCustody(first.held));
  });

  it.each<[string, WorkerStatusUpdate]>([
    ["running", { kind: "running" }],
    ["suspended at its gate", { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("Approve?") }],
  ])("the in-memory run store: a version read of a run %s is not-current, nothing written", async (_label, status) => {
    const run = await parkedInMemory(status);
    const { version } = await run.versioned();
    const before = unwrap(await run.store.getMetadata("run-1" as RunId));

    expect(await run.store.markReauthorized(version, await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000))).toEqual(ok("not-current"));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))).toEqual(before);
    expect(run.store._custody.size).toBe(0);
  });

  it("the in-memory run store: of two concurrent marks of one version exactly one commits, record and custody both its own", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const rivals = [await reestablishedAt(run.bound, ESTABLISHED_AT + 30_000), await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000)];

    const answers = await Promise.all(rivals.map((rival) => run.store.markReauthorized(version, rival)));

    const winners = rivals.filter((_, i) => { const answer = answers[i]; return answer?.ok === true && answer.value === "marked"; });
    expect(winners).toHaveLength(1);
    expect(answers).toContainEqual(ok("not-current"));
    expect(run.store._custody.get("run-1")?.value).toBe(encodeCustody(winners[0]!.held));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.authority).toEqual(winners[0]!.bound.authority);
  });

  it("the in-memory run store: under one second of the re-established custody left is window-closed, nothing written", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    run.moveTo(reestablished.held.sealed.binding.expiresAtMs - 999);

    expect(await run.store.markReauthorized(version, reestablished)).toEqual(ok("window-closed"));
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.status).toEqual(AWAITING);
    expect(run.store._custody.size).toBe(0);
  });

  it("the in-memory run store: INV-8, a moved deadline, and a version naming another key are defects, never committed", async () => {
    const run = await parkedInMemory();
    const { version } = await run.versioned();
    const reestablished = await reestablishedAt(run.bound, ESTABLISHED_AT + 60_000);
    const moved = withMovedDeadline(reestablished);
    const foreign = { ...version, key: runKeyOf("run-1") } as typeof version;

    for (const answered of [await run.store.markReauthorized(version, moved), await run.store.markReauthorized(foreign, reestablished)]) {
      expect(answered.ok ? undefined : answered.error.kind).toBe("internal-invariant-violated");
    }
    expect(unwrap(await run.store.getMetadata("run-1" as RunId))?.status).toEqual(AWAITING);
    expect(run.store._custody.size).toBe(0);
  });
});

describe("InMemoryRunStore — lease parity", () => {
  it("rejects still-live stale-owner writes after a successor acquires the run", async () => {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => 200);
    const run = record();
    await store.create(run);
    const stale = leases.acquire(run.runId, "stale-owner");
    const successor = leases.acquire(run.runId, "successor-owner");
    expect((await store.setStatus(successor, { kind: "running" })).ok).toBe(true);

    expect(await saveCheckpoint(store, stale, "stale-checkpoint")).toEqual(
      err({ kind: "run-lease-lost", runId: run.runId }),
    );
    expect(await store.setStatus(stale, { kind: "completed", output: "stale" })).toEqual(
      err({ kind: "run-lease-lost", runId: run.runId }),
    );
    expect((await store.setStatus(successor, { kind: "completed", output: "successor" })).ok).toBe(true);

    const persisted = await store.get(run.runId);
    expect(persisted.ok && persisted.value?.checkpoint).toBe(run.checkpoint);
    expect(persisted.ok && persisted.value?.status).toEqual({ kind: "completed", output: "successor" });
  });

  it("an owned lease over a run the store does not hold is run-not-found, and no status is written", async () => {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => 200);
    const absent = "run-absent" as RunId;

    expect(await store.setStatus(leases.acquire(absent), { kind: "running" })).toEqual(err({ kind: "run-not-found", runId: absent }));
    expect(store._runs.has(absent)).toBe(false);
    expect(store._active.has(absent)).toBe(false);
  });
});

describe("InMemoryRunStore — execution deadline fence", () => {
  it("refuses to arm a fence whose deadline leaves the safe timestamp domain, so no checkpoint can commit under it", async () => {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => Number.MAX_SAFE_INTEGER - 1);
    const run = record();
    await store.create(run);

    const fence = await store.beginExecution(leases.acquire(run.runId), 2);

    expect(fence.ok).toBe(false);
    if (!fence.ok) expect(fence.error).toMatchObject({ kind: "internal-invariant-violated", message: "HITL execution deadline exceeds the safe timestamp domain" });
  });

  it("rejects a checkpoint whose execution generation expires before commit", async () => {
    let now = 100;
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => now);
    const run = record();
    await store.create(run);
    const lease = leases.acquire(run.runId);
    const fence = await store.beginExecution(lease, 5);
    if (!fence.ok) throw new Error("failed to arm execution fence");

    now = 106;
    expect(await store.saveCheckpoint(lease, fence.value, { checkpoint: "late-checkpoint", approvals: [] })).toEqual(
      err({ kind: "run-lease-lost", runId: run.runId }),
    );
    const persisted = await store.get(run.runId);
    expect(persisted.ok && persisted.value?.checkpoint).toBe(run.checkpoint);
  });
});

describe("InMemoryRunStore — active-index parity", () => {
  it("count and list both self-heal a leaked terminal member", async () => {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => 200);
    const run = record();
    await store.create(run);
    const lease = leases.acquire(run.runId);
    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "completed", output: "done" });
    (store._active as Set<string>).add(run.runId); // model a stale persisted index member

    expect(await store.countActiveRuns()).toEqual(ok(0));
    expect(await store.listActiveRunIds()).toEqual(ok([]));
    expect(store._active.has(run.runId)).toBe(false);
  });
});

describe("RedisRunStore", () => {
  const cfg = { ttlSec: 3600 };

  it("create then get round-trips the full record", async () => {
    const store = createRedisRunStore(fakeRedis(), TENANT, cfg);
    const r = record();
    expect((await store.create(r)).ok).toBe(true);

    const got = await store.get(r.runId);
    expect(got.ok).toBe(true);
    // A created run holds no approvals yet (FR-028).
    if (got.ok) expect(got.value).toEqual(recordedAs({ ...r, approvals: [] }));
  });

  it("create applies the configured TTL to both the meta (SET NX EX) and checkpoint keys", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 4242 });
    const r = record();
    await store.create(r);
    // Meta is created atomically WITH its TTL (never a TTL-less key on a crash).
    expect(redis.setNxOpts.get("fugue:tenant-a:hitl:run:run-1")).toEqual({ expiresInSec: 4242 });
    // The checkpoint is also create-once with TTL, so a duplicate publication
    // attempt cannot overwrite an existing run before metadata NX rejects it.
    expect(redis.setNxOpts.get("fugue:tenant-a:hitl:ckpt:run-1")).toEqual({ expiresInSec: 4242 });
  });

  it("rejects a run input containing a literal reserved serializer tag without publishing metadata", async () => {
    const store = createRedisRunStore(fakeRedis(), TENANT, cfg);
    const run = record({ input: { __date__: "2026-08-22T18:30:00.000Z" } });

    const created = await store.create(run);

    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.error.kind).toBe("internal-invariant-violated");
    expect(await store.get(run.runId)).toEqual(ok(null));
  });

  it("rejects a completed output containing a literal reserved serializer tag without changing status", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const run = record();
    await store.create(run);
    const lease = await acquireLease(redis, run.runId);

    const settled = await store.setStatus(lease, {
      kind: "completed",
      output: { __undefined__: true },
    });

    expect(settled.ok).toBe(false);
    if (!settled.ok) expect(settled.error.kind).toBe("internal-invariant-violated");
    const persisted = await store.get(run.runId);
    expect(persisted.ok && persisted.value?.status).toEqual({ kind: "queued" });
  });

  it("completed output round-trips Map, Set, and Date without adapter drift", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const run = record();
    await store.create(run);
    const lease = await acquireLease(redis, run.runId);
    const output = {
      byNode: new Map([["review", new Set(["approved", "audited"])]]),
      completedAt: new Date("2026-08-22T18:30:00.000Z"),
    };

    expect((await store.setStatus(lease, { kind: "running" })).ok).toBe(true);
    expect((await store.setStatus(lease, { kind: "completed", output })).ok).toBe(true);
    const persisted = await store.get(run.runId);

    expect(persisted.ok && persisted.value?.status).toEqual({ kind: "completed", output });
  });

  it("saveCheckpoint and setStatus re-apply the TTL (sliding expiry, never a TTL-less write)", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 7 });
    const r = record();
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);

    await saveCheckpoint(store, lease, '{"state":{"kind":"suspended"}}');
    expect(redis.setOpts.get("fugue:tenant-a:hitl:ckpt:run-1")).toEqual({ expiresInSec: 7 });

    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "completed", output: 1 });
    expect(redis.setOpts.get("fugue:tenant-a:hitl:run:run-1")).toEqual({ expiresInSec: 7 });
  });

  it("AS-043: the checkpoint key holds the {checkpoint, approvals} envelope, and get reads both back", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const r = record();
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);
    const approvals = [TEAMS_APPROVAL, HTTP_APPROVAL];
    const fence = await store.beginExecution(lease, 30_000);
    if (!fence.ok) throw new Error("failed to arm execution fence");

    expect(await store.saveCheckpoint(lease, fence.value, { checkpoint: "past-the-gate", approvals })).toEqual(ok(undefined));

    const stored = await redis.get("fugue:tenant-a:hitl:ckpt:run-1");
    expect(stored.ok && JSON.parse(stored.value ?? "null")).toMatchObject({ checkpoint: "past-the-gate" });
    const got = await store.get(r.runId);
    expect(got.ok && got.value && { checkpoint: got.value.checkpoint, approvals: got.value.approvals }).toEqual({ checkpoint: "past-the-gate", approvals });
  });

  it("AS-043: a checkpoint write that lost its lease writes neither the checkpoint nor its approvals", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const r = record();
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);
    const fence = await store.beginExecution(lease, 30_000);
    if (!fence.ok) throw new Error("failed to arm execution fence");
    await redis.del(`fugue:tenant-a:hitl:lock:${r.runId}`);

    expect(await store.saveCheckpoint(lease, fence.value, { checkpoint: "lost", approvals: [HTTP_APPROVAL] })).toEqual(
      err({ kind: "run-lease-lost", runId: r.runId }),
    );
    const got = await store.get(r.runId);
    expect(got.ok && got.value && { checkpoint: got.value.checkpoint, approvals: got.value.approvals }).toEqual({ checkpoint: r.checkpoint, approvals: [] });
  });

  it.each([
    ["an approval missing its approver", { checkpoint: "c", approvals: [{ channel: "http", nodeId: "review", action: "approve", decidedAtMs: 1 }] }],
    ["a Teams approval missing its activity id", { checkpoint: "c", approvals: [{ channel: "teams", approver: { kind: "teams-user", aadObjectId: "11111111-2222-3333-4444-555555555555" }, nodeId: "review", action: "approve", decidedAtMs: 1 }] }],
    ["an unknown envelope field", { checkpoint: "c", approvals: [], extra: true }],
    ["approvals that are not a list", { checkpoint: "c", approvals: {} }],
  ])("AS-043: a stored envelope with %s is corrupt, never read as the run's approvals", async (_label, envelope) => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", seededRun());
    seed("fugue:tenant-a:hitl:ckpt:run-1", JSON.stringify(envelope));
    const store = createRedisRunStore(redis, TENANT, cfg);

    const got = await store.get("run-1" as RunId);

    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("internal-invariant-violated");
  });

  it("arms the Redis execution generation with the slice TTL and rejects checkpoint commit after expiry", async () => {
    let now = 100;
    let executionExpiresAt: number | null = null;
    const base = fakeRedis();
    const redis: HitlRedisPort = {
      ...base,
      async setIfValue(guard, expected, key, value, opts) {
        const result = await base.setIfValue(guard, expected, key, value, opts);
        if (result.ok && result.value && key.includes(":hitl:exec:") && opts.expiresInMs !== undefined) {
          executionExpiresAt = now + opts.expiresInMs;
        }
        return result;
      },
      async setAllIfValues(guards, writes) {
        const executionGuarded = guards.some((guard) => guard.key.includes(":hitl:exec:"));
        if (executionGuarded && executionExpiresAt !== null && now >= executionExpiresAt) {
          return ok(false);
        }
        return base.setAllIfValues(guards, writes);
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);
    const run = record();
    await store.create(run);
    const lease = await acquireLease(redis, run.runId);

    const fence = await store.beginExecution(lease, 5);
    if (!fence.ok) throw new Error("failed to arm Redis execution fence");
    expect(base.setOpts.get("fugue:tenant-a:hitl:exec:run-1")).toEqual({ expiresInMs: 5 });

    now = 105;
    expect(await store.saveCheckpoint(lease, fence.value, { checkpoint: "late-checkpoint", approvals: [] })).toEqual(
      err({ kind: "run-lease-lost", runId: run.runId }),
    );
    const persisted = await store.get(run.runId);
    expect(persisted.ok && persisted.value?.checkpoint).toBe(run.checkpoint);
  });

  it("contains a throwing execution-token source inside the typed Result boundary", async () => {
    const redis = fakeRedis();
    const hostile = Object.create(null);
    const store = createRedisRunStore(redis, TENANT, {
      ...cfg,
      newExecutionToken: () => { throw hostile; },
    });
    const lease = await acquireLease(redis, record().runId);

    const result = await store.beginExecution(lease, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      if (result.error.kind === "internal-invariant-violated") {
        expect(result.error.message).toContain("execution token source threw");
        expect(typeof result.error.message).toBe("string");
      }
    }
  });

  it("rejects checkpoint and terminal writes from an expired owner after a successor acquires", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const r = record();
    await store.create(r);
    const stale = await acquireLease(redis, r.runId, TENANT, "stale-owner");
    await store.setStatus(stale, { kind: "running" });
    expect(await redis.setIfValue(
      `fugue:${TENANT}:hitl:lock:${r.runId}`,
      "stale-owner",
      `fugue:${TENANT}:hitl:lock:${r.runId}`,
      "successor-owner",
      { expiresInSec: 60 },
    )).toEqual(ok(true));

    const checkpoint = await saveCheckpoint(store, stale, '{"state":{"kind":"succeeded"}}');
    const terminal = await store.setStatus(stale, { kind: "completed", output: "stale" });

    expect(checkpoint).toEqual(err({ kind: "run-lease-lost", runId: r.runId }));
    expect(terminal).toEqual(err({ kind: "run-lease-lost", runId: r.runId }));
    const unchanged = await store.get(r.runId);
    expect(unchanged.ok && unchanged.value?.checkpoint).toBe(r.checkpoint);
    expect(unchanged.ok && unchanged.value?.status.kind).toBe("running");
  });

  it("create is single-shot (duplicate run id errs)", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ checkpoint: "original" }));
    const dup = await store.create(record({ checkpoint: "replacement" }));
    expect(dup.ok).toBe(false);
    const original = await store.get("run-1" as RunId);
    expect(original.ok && original.value?.checkpoint).toBe("original");
  });

  it("get returns null for an unknown run", async () => {
    const store = createRedisRunStore(fakeRedis(), TENANT, cfg);
    const got = await store.get("nope" as RunId);
    expect(got.ok && got.value).toBe(null);
  });

  it("getMetadata for a run with neither metadata nor a checkpoint is Ok(null), not a corrupt record", async () => {
    const store = createRedisRunStore(fakeRedis(), TENANT, cfg);
    expect(await store.getMetadata("nope" as RunId)).toEqual(ok(null));
  });

  it("setStatus surfaces the Redis failure of the guarded metadata write as that error, never as success", async () => {
    const base = fakeRedis();
    const outage = { kind: "redis-unavailable", operation: "SET-ALL-IF-VALUES" } as const;
    const redis: HitlRedisPort = { ...base, async setAllIfValues() { return err(outage); } };
    const store = createRedisRunStore(redis, TENANT, cfg);
    const r = record();
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);

    expect(await store.setStatus(lease, { kind: "running" })).toEqual(err(outage));
    const unchanged = await store.get(r.runId);
    expect(unchanged.ok && unchanged.value?.status).toEqual({ kind: "queued" });
  });

  it("saveCheckpoint refuses a fence armed for another run, even one sharing its execution token", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, { ...cfg, newExecutionToken: () => "shared-token" });
    const one = record();
    const two = record({ runId: "run-2" as RunId });
    await store.create(one);
    await store.create(two);
    const leaseOne = await acquireLease(redis, one.runId);
    const leaseTwo = await acquireLease(redis, two.runId);
    const fenceOne = await store.beginExecution(leaseOne, 30_000);
    const fenceTwo = await store.beginExecution(leaseTwo, 30_000);
    if (!fenceOne.ok || !fenceTwo.ok) throw new Error("failed to arm Redis execution fences");

    expect(await store.saveCheckpoint(leaseOne, fenceTwo.value, { checkpoint: "cross-run-checkpoint", approvals: [] })).toEqual(
      err({ kind: "run-lease-lost", runId: one.runId }),
    );
    const persisted = await store.get(one.runId);
    expect(persisted.ok && persisted.value?.checkpoint).toBe(one.checkpoint);
  });

  it("saveCheckpoint updates only the checkpoint; setStatus only the status", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const r = record();
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);

    await saveCheckpoint(store, lease, '{"state":{"kind":"suspended"}}');
    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("ok?") });

    const got = await store.get(r.runId);
    if (!got.ok || !got.value) throw new Error("expected record");
    expect(got.value.checkpoint).toBe('{"state":{"kind":"suspended"}}');
    expect(got.value.status.kind).toBe("suspended");
    // Unchanged fields survive.
    expect(got.value.dagId).toBe("dag-1" as DagId);
  });

  it("setStatus bumps updatedAtMs from the injected clock; createdAtMs is preserved", async () => {
    let t = 500;
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, { ...cfg, now: () => t });
    const r = record(); // createdAtMs/updatedAtMs = 100
    await store.create(r);
    const lease = await acquireLease(redis, r.runId);
    await store.setStatus(lease, { kind: "running" });
    t = 999;
    await store.setStatus(lease, { kind: "completed", output: 1 });
    const got = await store.get(r.runId);
    if (!got.ok || !got.value) throw new Error("expected record");
    expect(got.value.updatedAtMs).toBe(timestamp(999));
    expect(got.value.createdAtMs).toBe(timestamp(100));
  });

  it("contains a throwing status clock inside the typed Result boundary", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, {
      ...cfg,
      now: () => { throw Object.create(null); },
    });
    const run = record();
    await store.create(run);
    const lease = await acquireLease(redis, run.runId);

    const result = await store.setStatus(lease, { kind: "running" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      if (result.error.kind === "internal-invariant-violated") {
        expect(result.error.message).toContain("clock threw");
        expect(typeof result.error.message).toBe("string");
      }
    }
  });

  it("setStatus on an unknown run errs run-not-found", async () => {
    const redis = fakeRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const lease = await acquireLease(redis, "ghost" as RunId);
    const res = await store.setStatus(lease, { kind: "completed", output: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("run-not-found");
  });

  it("propagates a Redis failure on get", async () => {
    const broken: HitlRedisPort = { ...fakeRedis(), async get() { return err({ kind: "redis-unavailable", operation: "GET" }); } };
    const store = createRedisRunStore(broken, TENANT, cfg);
    const res = await store.get("run-1" as RunId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
  });

  it("propagates a Redis failure on the checkpoint read after the metadata read, as that exact error", async () => {
    const base = fakeRedis();
    const outage: HostError = { kind: "redis-unavailable", operation: "GET checkpoint" };
    const store = createRedisRunStore(
      { ...base, async get(key) { return key.includes(":hitl:ckpt:") ? err(outage) : base.get(key); } },
      TENANT,
      cfg,
    );
    unwrap(await store.create(record()));

    expect(await store.get("run-1" as RunId)).toEqual(err(outage));
  });

  it("create propagates a Redis failure on its existence read, preparing nothing (never answered as an existing run)", async () => {
    const base = fakeRedis();
    const outage: HostError = { kind: "redis-unavailable", operation: "GET" };
    const store = createRedisRunStore({ ...base, async get() { return err(outage); } }, TENANT, cfg);
    expect(await store.create(record())).toEqual(err(outage));
    expect(base.setNxOpts.size).toBe(0);
  });

  it("a status write under a lease this store's authority never issued is lease-lost, attempting no guarded write", async () => {
    const redis = fakeRedis();
    const guardedWrites: string[] = [];
    const store = createRedisRunStore({
      ...redis,
      async setIfValue(guard, expected, key, value, opts) {
        guardedWrites.push(key);
        return redis.setIfValue(guard, expected, key, value, opts);
      },
    }, TENANT, cfg);
    const r = record();
    await store.create(r);
    await redis.setNx(`fugue:${TENANT}:hitl:lock:${r.runId}`, "foreign-owner", { expiresInSec: 60 });
    const foreign = createRunLeaseAuthority().issuer.issue(r.runId, "foreign-owner", new AbortController().signal, new AbortController().signal);
    expect(await store.setStatus(foreign, { kind: "running" })).toEqual(err({ kind: "run-lease-lost", runId: r.runId }));
    expect(guardedWrites).toEqual([]);
    const unchanged = await store.get(r.runId);
    expect(unchanged.ok && unchanged.value?.status.kind).toBe("queued");
  });

  it("errs internal-invariant-violated on a torn execution record (metadata but no checkpoint)", async () => {
    const { redis, seed } = seedableRedis();
    // Seed only the meta key (e.g. the checkpoint key TTL-expired first).
    seed("fugue:tenant-a:hitl:run:run-1", seededRun());
    const store = createRedisRunStore(redis, TENANT, cfg);
    const res = await store.get("run-1" as RunId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("internal-invariant-violated");
  });

  it("reads terminal lifecycle metadata after checkpoint expiry", async () => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status: { kind: "completed", output: { answer: 42 } }, updatedAtMs: 2 }));
    const store = createRedisRunStore(redis, TENANT, cfg);

    const metadata = await store.getMetadata("run-1" as RunId);

    expect(metadata.ok && metadata.value?.status).toEqual({
      kind: "completed",
      output: { answer: 42 },
    });
    expect((await store.get("run-1" as RunId)).ok).toBe(false);
  });

  it("errs internal-invariant-violated on corrupt (non-JSON) metadata", async () => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", "{not json");
    const store = createRedisRunStore(redis, TENANT, cfg);
    const res = await store.get("run-1" as RunId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("internal-invariant-violated");
  });

  it("errs internal-invariant-violated on corrupt metadata even when its checkpoint is intact, never reading a record past it", async () => {
    const { redis, seed } = seedableRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    unwrap(await store.create(record()));
    seed("fugue:tenant-a:hitl:run:run-1", "{not json");

    const res = await store.get("run-1" as RunId);

    expect(res.ok ? "ok" : res.error.kind).toBe("internal-invariant-violated");
    expect(JSON.stringify(res)).not.toContain("no checkpoint");
  });

  it("rejects malformed stored checkpoint bytes with a guarded corruption diagnostic", async () => {
    const { redis, seed } = seedableRedis();
    const diagnostics: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
    seed("fugue:tenant-a:hitl:run:run-1", seededRun());
    seed("fugue:tenant-a:hitl:ckpt:run-1", "{not-json");
    const store = createRedisRunStore(redis, TENANT, cfg, {
      info() {},
      warn() {},
      error(message, data) { diagnostics.push({ message, data }); },
    });

    const result = await store.get("run-1" as RunId);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("internal-invariant-violated");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("corrupt stored checkpoint");
    expect(diagnostics[0]?.data).toMatchObject({ runId: "run-1" });
  });

  it("rejects failed metadata whose FrameworkError is missing required fields", async () => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status: { kind: "failed", error: { kind: "node-crash" } } }));
    const store = createRedisRunStore(redis, TENANT, cfg);

    const result = await store.get("run-1" as RunId);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("internal-invariant-violated");
  });

  it("rejects a persisted suspended status with an empty prompt", async () => {
    const { redis, seed } = seedableRedis();
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status: { kind: "suspended", nodeId: "review", prompt: "   " } }));
    const store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.get("run-1" as RunId)).ok).toBe(false);
  });

  it("rejects persisted negative or fractional run timestamps", async () => {
    for (const invalidTimestamp of [-1, 1.5]) {
      const { redis, seed } = seedableRedis();
      seed("fugue:tenant-a:hitl:run:run-1", seededRun({ createdAtMs: invalidTimestamp }));
      const store = createRedisRunStore(redis, TENANT, cfg);

      const result = await store.getMetadata("run-1" as RunId);

      expect(result.ok, String(invalidTimestamp)).toBe(false);
    }
  });

  it("errs internal-invariant-violated on structurally-invalid metadata (valid JSON, bad shape)", async () => {
    const { redis, seed } = seedableRedis();
    // Parses as JSON but the status discriminant is unknown — must be rejected
    // (parse-don't-validate) rather than flowing in to drive an exhaustive match.
    seed("fugue:tenant-a:hitl:run:run-1", seededRun({ status: { kind: "teleported" } }));
    const store = createRedisRunStore(redis, TENANT, cfg);
    const res = await store.get("run-1" as RunId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("internal-invariant-violated");
  });
});

describe("RedisDecisionStore", () => {
  const cfg = { ttlSec: 3600 };
  const runId = "run-1" as RunId;
  const nodeId = "review" as NodeId;
  const approve = decided({ kind: "approve" });

  it("persists notification delivery so successful re-parks are deduplicated", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const first = await store.preparePending(runId, nodeId);
    expect(first.ok && first.value.kind).toBe("notification-required");
    if (!first.ok) return;
    // A delivery failure leaves the same durable state retriable.
    expect(await store.preparePending(runId, nodeId)).toEqual(first);
    expect(await store.markNotified(runId, nodeId, first.value.opening)).toEqual(ok(true));
    const second = await store.preparePending(runId, nodeId);
    expect(second).toEqual(ok({ kind: "notified", opening: first.value.opening }));
  });

  it("answers the opening a gate is in, delivered or not, and none before it opens or once it is closed", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    expect(await store.getOpening(runId, nodeId)).toEqual(ok(null));
    const opened = await store.preparePending(runId, nodeId);
    if (!opened.ok) throw new Error("the gate opens");
    const { opening } = opened.value;
    expect(await store.getOpening(runId, nodeId)).toEqual(ok(opening));
    await store.markNotified(runId, nodeId, opening);
    expect(await store.getOpening(runId, nodeId)).toEqual(ok(opening));
    await store.close(runId, nodeId);
    expect(await store.getOpening(runId, nodeId)).toEqual(ok(null));
  });

  it.each(["", "opening-1", "notified:", "notification-required:"])("a pending marker that names no opening (%j) is an error to every reader", async (marker) => {
    const { redis, seed } = seedableRedis();
    seed(`fugue:tenant-a:hitl:pending:${runId}\x1f${nodeId}`, marker);
    const store = createRedisDecisionStore(redis, TENANT, cfg);
    expect(await store.getOpening(runId, nodeId)).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
    expect(await store.preparePending(runId, nodeId)).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
  });

  it("an opening that Redis cannot answer is an error, not a closed gate", async () => {
    const redis: HitlRedisPort = { ...fakeRedis(), get: async () => err({ kind: "redis-unavailable", operation: "GET" }) };
    expect(await createRedisDecisionStore(redis, TENANT, cfg).getOpening(runId, nodeId)).toEqual(err({ kind: "redis-unavailable", operation: "GET" }));
  });

  it("a decision that names an opening is written at that one alone, whether or not its review was marked delivered", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const open = async (): Promise<ReviewOpening> => {
      const pending = await store.preparePending(runId, nodeId);
      if (!pending.ok || pending.value.kind !== "notification-required") throw new Error("the gate opens");
      return pending.value.opening;
    };
    const first = await open();
    await store.clear(runId, nodeId);
    const second = await open();
    expect(second).not.toBe(first);
    expect(await store.resolvePending(runId, nodeId, approve, first)).toEqual(ok({ kind: "not-pending" }));
    expect(await store.resolvePending(runId, nodeId, approve, second)).toEqual(ok({ kind: "accepted" }));

    await store.clear(runId, nodeId);
    const third = await open();
    await store.markNotified(runId, nodeId, third);
    expect(await store.resolvePending(runId, nodeId, approve, second)).toEqual(ok({ kind: "not-pending" }));
    expect(await store.getDecision(runId, nodeId)).toEqual(ok(null));
    expect(await store.resolvePending(runId, nodeId, approve, third)).toEqual(ok({ kind: "accepted" }));
  });

  it("preparePending applies the configured TTL to the pending marker (SET NX EX)", async () => {
    const redis = fakeRedis();
    const store = createRedisDecisionStore(redis, TENANT, { ttlSec: 9001 });
    await store.preparePending(runId, nodeId);
    // Pending marker can never exist without an expiry (crash-safe).
    expect(redis.setNxOpts.get(`fugue:tenant-a:hitl:pending:${runId}\x1f${nodeId}`)).toEqual({ expiresInSec: 9001 });
  });

  it("resolvePending atomically creates the decision with TTL and preserves the first writer", async () => {
    const redis = fakeRedis();
    const store = createRedisDecisionStore(redis, TENANT, { ttlSec: 1234 });
    await store.preparePending(runId, nodeId);

    const [first, second] = await Promise.all([
      store.resolvePending(runId, nodeId, approve),
      store.resolvePending(runId, nodeId, decided({ kind: "reject", reason: "too late" })),
    ]);

    expect(first).toEqual(ok({ kind: "accepted" }));
    // The loser reads back the whole stored decision, approver included.
    expect(second).toEqual(ok({ kind: "already-resolved", stored: approve }));
    expect(redis.setNxOpts.get(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`)).toEqual({ expiresInSec: 1234 });
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok && got.value).toEqual(approve);
  });

  it("AS-043: the decision key holds the whole decision, approver and time included, in its one conditional create", async () => {
    const redis = fakeRedis();
    const store = createRedisDecisionStore(redis, TENANT, cfg);
    await store.preparePending(runId, nodeId);

    await store.resolvePending(runId, nodeId, approve);

    const raw = await redis.get(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`);
    expect(raw.ok && JSON.parse(raw.value ?? "null")).toEqual({ channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: 1_700_000_000_000 });
  });

  it.each([
    ["an action with no approver (the pre-FR-028 shape)", { kind: "approve" }],
    ["a Teams decision with no activity id", { channel: "teams", approver: { kind: "teams-user", aadObjectId: "11111111-2222-3333-4444-555555555555" }, action: { kind: "approve" }, decidedAtMs: 1 }],
    ["an HTTP decision naming a Teams approver", { channel: "http", approver: { kind: "teams-user", aadObjectId: "11111111-2222-3333-4444-555555555555" }, action: { kind: "approve" }, decidedAtMs: 1 }],
    ["a negative decision time", { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: -1 }],
  ])("AS-043: a stored decision that is %s is corrupt, never delivered", async (_label, stored) => {
    const { redis, seed } = seedableRedis();
    seed(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`, JSON.stringify(stored));
    const got = await createRedisDecisionStore(redis, TENANT, cfg).getDecision(runId, nodeId);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("internal-invariant-violated");
  });

  it("losslessly round-trips approve-with-edit output with Map and undefined", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const action: DecidedAction = {
      kind: "approve-with-edit",
      newOutput: { values: new Map([["review", new Set(["ok"])]]), optional: undefined },
    };
    await store.preparePending(runId, nodeId);

    expect(await store.resolvePending(runId, nodeId, decided(action))).toEqual(ok({ kind: "accepted" }));
    expect(await store.getDecision(runId, nodeId)).toEqual(ok(decided(action)));
  });

  it("rejects a non-lossless approve-with-edit without throwing or publishing", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    await store.preparePending(runId, nodeId);

    const resolved = await store.resolvePending(runId, nodeId, decided({
      kind: "approve-with-edit",
      newOutput: { score: Number.NaN },
    }));

    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error.kind).toBe("internal-invariant-violated");
    expect(await store.getDecision(runId, nodeId)).toEqual(ok(null));
  });

  it("getDecision returns null when none recorded", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok && got.value).toBe(null);
  });

  describe("review text (ADR-0148)", () => {
    const otherOpening = unwrap(parseReviewOpening("another-opening"));
    const open = async (store: ReturnType<typeof createRedisDecisionStore>) => {
      const pending = await store.preparePending(runId, nodeId);
      if (!pending.ok) throw new Error("the gate opens");
      return pending.value.opening;
    };

    it("round-trips the text for its opening alone, and is absent before any is stored", async () => {
      const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
      const opening = await open(store);
      expect(await store.getReviewText?.(runId, nodeId, opening)).toEqual(ok(null));
      expect(await store.putReviewText?.(runId, nodeId, opening, "Readable review\nline two")).toEqual(ok(undefined));
      expect(await store.getReviewText?.(runId, nodeId, opening)).toEqual(ok("Readable review\nline two"));
      expect(await store.getReviewText?.(runId, nodeId, otherOpening)).toEqual(ok(null));
    });

    it("applies the configured TTL to the review text key (guarded write with EX)", async () => {
      const redis = fakeRedis();
      const store = createRedisDecisionStore(redis, TENANT, { ttlSec: 9001 });
      const opening = await open(store);
      await store.putReviewText?.(runId, nodeId, opening, "Text");
      expect(redis.setOpts.get(`fugue:tenant-a:hitl:reviewtext:${runId}\x1f${nodeId}`)).toEqual({ expiresInSec: 9001 });
    });

    it("writes only while its opening's pending marker stands, then close removes it", async () => {
      const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
      const opening = await open(store);
      expect(await store.putReviewText?.(runId, nodeId, opening, "Text")).toEqual(ok(undefined));
      await store.markNotified(runId, nodeId, opening);
      expect(await store.putReviewText?.(runId, nodeId, opening, "Changed")).toEqual(err({
        kind: "internal-invariant-violated",
        message: `review text store lost its opening for '${runId}/${nodeId}'`,
        context: { runId, nodeId },
      }));
      expect(await store.getReviewText?.(runId, nodeId, opening)).toEqual(ok("Text"));
      await store.close(runId, nodeId);
      expect(await store.getReviewText?.(runId, nodeId, opening)).toEqual(ok(null));
    });

    it.each([["non-JSON", "{not json"], ["invalid shape", JSON.stringify({ opening: "opening-1", text: 42 })], ["blank opening", JSON.stringify({ opening: "", text: "x" })]]) (
      "errs internal-invariant-violated on corrupt review text (%s)",
      async (_label, raw) => {
        const { redis, seed } = seedableRedis();
        seed(`fugue:tenant-a:hitl:reviewtext:${runId}\x1f${nodeId}`, raw);
        const store = createRedisDecisionStore(redis, TENANT, cfg);
        const got = await store.getReviewText?.(runId, nodeId, otherOpening);
        expect(got).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
      },
    );

    it("propagates a Redis failure on get or put as that error", async () => {
      const down: HostError = { kind: "redis-unavailable", operation: "REVIEWTEXT" };
      const base = fakeRedis();
      const store = createRedisDecisionStore({ ...base, async get() { return err(down); }, async setIfValue() { return err(down); } }, TENANT, cfg);
      const opening = await open(createRedisDecisionStore(base, TENANT, cfg));
      expect(await store.getReviewText?.(runId, nodeId, opening)).toEqual(err(down));
      expect(await store.putReviewText?.(runId, nodeId, opening, "Text")).toEqual(err(down));
    });
  });

  it("clear atomically removes the pending marker, review text and decision", async () => {
    const base = fakeRedis();
    const deleteCalls: string[][] = [];
    const redis: HitlRedisPort = {
      ...base,
      async del(key, ...additionalKeys) {
        deleteCalls.push([key, ...additionalKeys]);
        return base.del(key, ...additionalKeys);
      },
    };
    const store = createRedisDecisionStore(redis, TENANT, cfg);
    const opened = await store.preparePending(runId, nodeId);
    if (!opened.ok) throw new Error("the gate opens");
    const put = store.putReviewText;
    if (put === undefined) throw new Error("the decision store keeps review text");
    unwrap(await put(runId, nodeId, opened.value.opening, "Review me"));
    await store.resolvePending(runId, nodeId, approve);
    await store.clear(runId, nodeId);

    expect(deleteCalls).toEqual([[
      `fugue:tenant-a:hitl:pending:${runId}\x1f${nodeId}`,
      `fugue:tenant-a:hitl:reviewtext:${runId}\x1f${nodeId}`,
      `fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`,
    ]]);
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok && got.value).toBe(null);
    // preparePending is fresh again after clear.
    const remark = await store.preparePending(runId, nodeId);
    expect(remark.ok && remark.value.kind).toBe("notification-required");
  });

  it("round-trips a reroute action with fields", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const reroute: DecidedAction = { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo" };
    await store.preparePending(runId, nodeId);
    await store.resolvePending(runId, nodeId, decided(reroute));
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok && got.value).toEqual(decided(reroute));
  });

  it("errs internal-invariant-violated on a corrupt (non-JSON) stored decision", async () => {
    const { redis, seed } = seedableRedis();
    // decision key = fugue:tenant-a:hitl:decision:<runId>␟<nodeId> (US separator).
    seed(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`, "{not json");
    const store = createRedisDecisionStore(redis, TENANT, cfg);
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("internal-invariant-violated");
  });

  it("errs internal-invariant-violated on a structurally-invalid decision (valid JSON, bad shape)", async () => {
    const { redis, seed } = seedableRedis();
    // A `reject` missing its required `reason` parses as JSON but is not a valid
    // HumanAction — never resume a run on a malformed decision.
    seed(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`, JSON.stringify({ kind: "reject" }));
    const store = createRedisDecisionStore(redis, TENANT, cfg);
    const got = await store.getDecision(runId, nodeId);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("internal-invariant-violated");
  });

  it("a throwing corruption logger cannot escape the typed decision error", async () => {
    const logger: LogPort = {
      info() {},
      warn() {},
      error() { throw new Error("logger transport failed"); },
    };
    const malformed = seedableRedis();
    malformed.seed(`fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`, "{not json");
    const invalid = seedableRedis();
    invalid.seed(
      `fugue:tenant-a:hitl:decision:${runId}\x1f${nodeId}`,
      JSON.stringify({ kind: "reject" }),
    );

    const malformedResult = await createRedisDecisionStore(malformed.redis, TENANT, cfg, logger)
      .getDecision(runId, nodeId);
    const invalidResult = await createRedisDecisionStore(invalid.redis, TENANT, cfg, logger)
      .getDecision(runId, nodeId);

    expect(malformedResult.ok).toBe(false);
    expect(invalidResult.ok).toBe(false);
    if (!malformedResult.ok) expect(malformedResult.error.kind).toBe("internal-invariant-violated");
    if (!invalidResult.ok) expect(invalidResult.error.kind).toBe("internal-invariant-violated");
  });

  it("resolvePending returns not-pending before a park and after clear", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    expect(await store.resolvePending(runId, nodeId, approve)).toEqual(ok({ kind: "not-pending" }));
    await store.preparePending(runId, nodeId);
    expect(await store.resolvePending(runId, nodeId, approve)).toEqual(ok({ kind: "accepted" }));
    await store.clear(runId, nodeId);
    expect(await store.resolvePending(runId, nodeId, approve)).toEqual(ok({ kind: "not-pending" }));
  });

  it("close refuses every later decision and says whether one came first, again on a repeat, keeping it for the resume (ADR-0137)", async () => {
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    await store.preparePending(runId, nodeId);
    expect(await store.close(runId, nodeId)).toEqual(ok("undecided"));
    expect(await store.resolvePending(runId, nodeId, approve)).toEqual(ok({ kind: "not-pending" }));
    expect(await store.close(runId, nodeId)).toEqual(ok("undecided"));

    await store.preparePending(runId, nodeId);
    await store.resolvePending(runId, nodeId, approve);
    for (let repeat = 0; repeat < 2; repeat += 1) expect(await store.close(runId, nodeId)).toEqual(ok("decided"));
    expect(await store.getDecision(runId, nodeId)).toEqual(ok(approve));
  });

  it("close answers neither way when the marker cannot be removed or the decision cannot be read, and a repeat gives the answer", async () => {
    const down: HostError = { kind: "redis-unavailable", operation: "test" };
    for (const broken of [{ del: async () => err(down) }, { get: async () => err(down) }]) {
      const redis = fakeRedis();
      const store = createRedisDecisionStore(redis, TENANT, cfg);
      await store.preparePending(runId, nodeId);
      await store.resolvePending(runId, nodeId, approve);
      expect(await createRedisDecisionStore({ ...redis, ...broken }, TENANT, cfg).close(runId, nodeId)).toEqual(err(down));
      expect(await store.close(runId, nodeId)).toEqual(ok("decided"));
    }
  });

  it("a decision landing while the gate closes is either accepted and found, or refused and absent", async () => {
    // Between the marker's removal and the read of the decision, and just before the removal.
    for (const when of ["before", "between"] as const) {
      const redis = fakeRedis();
      const store = createRedisDecisionStore(redis, TENANT, cfg);
      await store.preparePending(runId, nodeId);
      let attempt: Awaited<ReturnType<typeof store.resolvePending>> | undefined;
      const racing = createRedisDecisionStore({
        ...redis,
        del: async (...keys) => {
          if (when === "before") attempt = await store.resolvePending(runId, nodeId, approve);
          const deleted = await redis.del(...keys);
          if (when === "between") attempt = await store.resolvePending(runId, nodeId, approve);
          return deleted;
        },
      }, TENANT, cfg);
      expect(await racing.close(runId, nodeId)).toEqual(ok(when === "before" ? "decided" : "undecided"));
      expect(attempt).toEqual(ok({ kind: when === "before" ? "accepted" : "not-pending" }));
    }
  });

  it("composite keys are injective — `:` in an id cannot alias a different gate", async () => {
    // With a `:` separator these two gates would collide (both → "...a:b:c");
    // the unit-separator key keeps them distinct.
    const store = createRedisDecisionStore(fakeRedis(), TENANT, cfg);
    const gateA = { runId: "a:b" as RunId, nodeId: "c" as NodeId };
    const gateB = { runId: "a" as RunId, nodeId: "b:c" as NodeId };
    await store.preparePending(gateA.runId, gateA.nodeId);
    await store.preparePending(gateB.runId, gateB.nodeId);
    await store.resolvePending(gateA.runId, gateA.nodeId, decided({ kind: "approve" }));
    await store.resolvePending(gateB.runId, gateB.nodeId, decided({ kind: "reject", reason: "no" }));

    const a = await store.getDecision(gateA.runId, gateA.nodeId);
    const b = await store.getDecision(gateB.runId, gateB.nodeId);
    expect(a.ok && a.value).toEqual(decided({ kind: "approve" }));
    expect(b.ok && b.value).toEqual(decided({ kind: "reject", reason: "no" }));
  });
});

// ── Cross-tenant isolation (SECURITY: AD-4 / FR-013 / SC-001) ────────────────
//
// Two stores bound to DIFFERENT tenants over ONE shared in-memory Redis fake.
// SC-001 ("zero bytes of another tenant's cache/checkpoint data") at the HITL
// layer: a store bound to tenant A can never read/write a run/checkpoint/
// decision/pending key written by a store bound to tenant B, even when both use
// the SAME runId/nodeId. The keyspace is the enforcement seam the per-tenant
// Redis ACL (`~fugue:<tenant>:*`) relies on.

/** A shared in-memory Redis exposing its key map so a test can prove no overlap. */
const sharedRedis = (): HitlRedisPort & { readonly _keys: ReadonlyMap<string, string> } => {
  const { redis, keys } = seedableRedis();
  return { ...redis, _keys: keys };
};

describe("HITL stores — cross-tenant isolation (SECURITY: AD-4 / FR-013 / SC-001)", () => {
  const cfg = { ttlSec: 3600 };

  it("two run stores over one Redis never collide and cannot read each other's run/checkpoint", async () => {
    const redis = sharedRedis();
    const a = createRedisRunStore(redis, TENANT, cfg);
    const b = createRedisRunStore(redis, OTHER_TENANT, cfg);

    // SAME runId in both tenants — only the tenant prefix keeps them disjoint.
    const recA = record({ checkpoint: '{"state":{"kind":"A"}}', input: { who: "a" } });
    const recB = record({ checkpoint: '{"state":{"kind":"B"}}', input: { who: "b" } });
    expect((await a.create(recA)).ok).toBe(true);
    // No collision: create-once is per-tenant, so B's create of the SAME runId
    // succeeds rather than colliding with A's run.
    expect((await b.create(recB)).ok).toBe(true);

    // Each store reads back ONLY its own tenant's record — never the other's.
    const gotA = await a.get(recA.runId);
    const gotB = await b.get(recB.runId);
    if (!gotA.ok || !gotA.value) throw new Error("expected A");
    if (!gotB.ok || !gotB.value) throw new Error("expected B");
    expect(gotA.value.checkpoint).toBe('{"state":{"kind":"A"}}');
    expect(gotA.value.input).toEqual({ who: "a" });
    expect(gotB.value.checkpoint).toBe('{"state":{"kind":"B"}}');
    expect(gotB.value.input).toEqual({ who: "b" });

    // A mutation in one tenant is invisible to the other.
    const leaseA = await acquireLease(redis, recA.runId, TENANT);
    await saveCheckpoint(a, leaseA, '{"state":{"kind":"A-edited"}}');
    const stillB = await b.get(recB.runId);
    expect(stillB.ok && stillB.value?.checkpoint).toBe('{"state":{"kind":"B"}}');

    // Every persisted key is under its OWN tenant prefix — no shared bytes.
    const keys = [...redis._keys.keys()];
    const aKeys = keys.filter((k) => k.startsWith("fugue:tenant-a:hitl:"));
    const bKeys = keys.filter((k) => k.startsWith("fugue:tenant-b:hitl:"));
    expect(aKeys.length).toBeGreaterThan(0);
    expect(bKeys.length).toBeGreaterThan(0);
    // No key escapes a tenant prefix, and the two sets are disjoint.
    expect(keys.every((k) => k.startsWith("fugue:tenant-a:hitl:") || k.startsWith("fugue:tenant-b:hitl:"))).toBe(true);
    expect(aKeys.some((k) => bKeys.includes(k))).toBe(false);
  });

  it("two decision stores over one Redis never collide on the same (runId, nodeId)", async () => {
    const redis = sharedRedis();
    const a = createRedisDecisionStore(redis, TENANT, cfg);
    const b = createRedisDecisionStore(redis, OTHER_TENANT, cfg);
    const runId = "run-1" as RunId;
    const nodeId = "review" as NodeId;

    // SAME gate id in both tenants. Pending state is per-tenant, so B's gate
    // cannot be deduplicated against A's matching ids.
    const aFirst = await a.preparePending(runId, nodeId);
    expect(aFirst.ok && aFirst.value.kind).toBe("notification-required");
    if (!aFirst.ok) return;
    expect(await a.markNotified(runId, nodeId, aFirst.value.opening)).toEqual(ok(true));
    expect(await a.preparePending(runId, nodeId)).toEqual(ok({ kind: "notified", opening: aFirst.value.opening }));
    const bMark = await b.preparePending(runId, nodeId);
    expect(bMark.ok && bMark.value.kind).toBe("notification-required");

    await a.resolvePending(runId, nodeId, decided({ kind: "approve" }));
    await b.resolvePending(runId, nodeId, decided({ kind: "reject", reason: "b-only" }));

    // Each store reads ONLY its own tenant's decision.
    const gotA = await a.getDecision(runId, nodeId);
    const gotB = await b.getDecision(runId, nodeId);
    expect(gotA.ok && gotA.value).toEqual(decided({ kind: "approve" }));
    expect(gotB.ok && gotB.value).toEqual(decided({ kind: "reject", reason: "b-only" }));

    // Snapshot the keyspace while BOTH tenants have keys: disjoint and each fully
    // under its own tenant prefix — no shared bytes (SC-001).
    const before = [...redis._keys.keys()];
    expect(before.every((k) => k.startsWith("fugue:tenant-a:hitl:") || k.startsWith("fugue:tenant-b:hitl:"))).toBe(true);
    expect(before.some((k) => k.startsWith("fugue:tenant-a:hitl:"))).toBe(true);
    expect(before.some((k) => k.startsWith("fugue:tenant-b:hitl:"))).toBe(true);

    // Clearing one tenant's gate leaves the other's pending marker + decision intact.
    await a.clear(runId, nodeId);
    const aGone = await a.getDecision(runId, nodeId);
    const bStill = await b.getDecision(runId, nodeId);
    const bStillPending = await b.preparePending(runId, nodeId);
    expect(aGone.ok && aGone.value).toBe(null);
    expect(bStill.ok && bStill.value).toEqual(decided({ kind: "reject", reason: "b-only" }));
    expect(bStillPending.ok && bStillPending.value.kind).toBe("notification-required");

    // A's clear deleted ONLY A's keys; every surviving key is tenant B's.
    const after = [...redis._keys.keys()];
    expect(after.some((k) => k.startsWith("fugue:tenant-a:hitl:"))).toBe(false);
    expect(after.every((k) => k.startsWith("fugue:tenant-b:hitl:"))).toBe(true);
    expect(after.length).toBeGreaterThan(0);
  });
});

// ── Active-run index + countActiveRuns (ADR-0074) ────────────────────────────
//
// The in-memory Redis with its string and set keys exposed, so the real
// `createRedisRunStore` exercises SADD-on-create / SREM-on-terminal / the
// self-healing `sMembers`-based count — proving `maxQueuedRuns` can be enforced
// without `scan` (denied by the per-tenant ACL, ADR-0067).
const setBackedRedis = () => {
  const { redis, kv, sets } = createInMemoryHitlRedis();
  // expireRunKey simulates a TTL-expired / hard-deleted run record while leaving
  // a stale entry in the active SET — the leak the self-heal must prune.
  return {
    redis,
    kv,
    sets,
    expireRunKey: (tenant: string, runId: string) => kv.delete(`fugue:${tenant}:hitl:run:${runId}`),
    expireCheckpointKey: (tenant: string, runId: string) => kv.delete(`fugue:${tenant}:hitl:ckpt:${runId}`),
  };
};

describe("RedisRunStore — active-run index (ADR-0074)", () => {
  const cfg = { ttlSec: 3600 };

  it("publishes metadata last: checkpoint failure leaves no visible run or index intent", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx(key, value, opts) {
        if (key.includes(":hitl:ckpt:")) return err({ kind: "redis-unavailable", operation: "checkpoint" });
        return base.redis.setNx(key, value, opts);
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.create(record())).ok).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:run:run-1")).toBe(false);
    expect(base.sets.get("fugue:tenant-a:hitl:active")?.has("run-1") ?? false).toBe(false);
  });

  it("compensates an index failure by removing the prepared checkpoint", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async sAdd() { return err({ kind: "redis-unavailable", operation: "active index" }); },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.create(record())).ok).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:ckpt:run-1")).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:run:run-1")).toBe(false);
  });

  it("a throwing compensation logger cannot replace the original create failure", async () => {
    const base = setBackedRedis();
    const original: HostError = { kind: "redis-unavailable", operation: "active index" };
    const redis: HitlRedisPort = {
      ...base.redis,
      async sAdd() { return err(original); },
      async sRem() { return err({ kind: "redis-unavailable", operation: "compensate index" }); },
      async compareAndDelete() { return err({ kind: "redis-unavailable", operation: "compensate checkpoint" }); },
    };
    const logger: LogPort = {
      info() {},
      warn() { throw new Error("logger transport failed"); },
      error() {},
    };
    const store = createRedisRunStore(redis, TENANT, cfg, logger);

    const result = await store.create(record());

    expect(result).toEqual(err(original));
  });

  it("a concurrent active-index sweep cannot prune an in-flight metadata publication", async () => {
    const base = setBackedRedis();
    let store!: ReturnType<typeof createRedisRunStore>;
    let observedDuringPublication: readonly RunId[] | undefined;
    const redis: HitlRedisPort = {
      ...base.redis,
      async sAdd(key, member) {
        const added = await base.redis.sAdd(key, member);
        const during = await store.listActiveRunIds();
        if (!during.ok) throw new Error("unexpected active-index read failure");
        observedDuringPublication = during.value;
        return added;
      },
    };
    store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.create(record())).ok).toBe(true);
    expect(observedDuringPublication).toEqual([]); // unpublished is not runnable
    expect(await store.listActiveRunIds()).toEqual(ok(["run-1" as RunId]));
  });

  it("compensates an ambiguously committed metadata publication after write-then-error", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx(key, value, opts) {
        if (!key.includes(":hitl:run:")) return base.redis.setNx(key, value, opts);
        const committed = await base.redis.setNx(key, value, opts);
        if (!committed.ok || !committed.value) return committed;
        return err({ kind: "redis-unavailable", operation: "metadata response lost" });
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.create(record())).ok).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:run:run-1")).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:ckpt:run-1")).toBe(false);
    expect(base.sets.get("fugue:tenant-a:hitl:active")?.has("run-1") ?? false).toBe(false);
  });

  it("acknowledges publication uncertainty when committed metadata cannot be removed", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx(key, value, opts) {
        if (!key.includes(":hitl:run:")) return base.redis.setNx(key, value, opts);
        const committed = await base.redis.setNx(key, value, opts);
        if (!committed.ok || !committed.value) return committed;
        return err({ kind: "redis-unavailable", operation: "metadata response lost" });
      },
      async sRem() { return err({ kind: "redis-unavailable", operation: "compensate index" }); },
      async compareAndDelete() {
        return err({ kind: "redis-unavailable", operation: "compensation unavailable" });
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);

    const created = await store.create(record());

    expect(created).toEqual(ok({ kind: "publication-uncertain" }));
    expect((await store.get("run-1" as RunId)).ok).toBe(true);
    expect(await store.listActiveRunIds()).toEqual(ok(["run-1" as RunId]));
  });

  it("keeps an accepted run discoverable when metadata never committed and compensation is unavailable", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx(key, value, opts) {
        if (key.includes(":hitl:run:")) {
          return err({ kind: "redis-unavailable", operation: "metadata publish before commit" });
        }
        return base.redis.setNx(key, value, opts);
      },
      async compareAndDelete(key, expected) {
        if (key.includes(":hitl:run:")) {
          return err({ kind: "redis-unavailable", operation: "metadata compensation" });
        }
        return base.redis.compareAndDelete(key, expected);
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);
    const expected = record();

    const created = await store.create(expected);

    expect(created).toEqual(ok({ kind: "publication-uncertain" }));
    expect(base.kv.has("fugue:tenant-a:hitl:run:run-1")).toBe(false);
    expect(await store.get(expected.runId)).toEqual(ok(recordedAs({ ...expected, approvals: [] })));
    expect(await store.getMetadata(expected.runId)).toEqual(ok(recordedAs({
      runId: expected.runId,
      dagId: expected.dagId,
      ownerTeam: expected.ownerTeam,
      input: expected.input,
      authority: expected.authority,
      status: expected.status,
      createdAtMs: expected.createdAtMs,
      updatedAtMs: expected.updatedAtMs,
    })));
    expect(await store.listActiveRunIds()).toEqual(ok([expected.runId]));
  });

  it("compensates metadata publication failure without consuming a quota slot", async () => {
    const base = setBackedRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx(key, value, opts) {
        if (key.includes(":hitl:run:")) return err({ kind: "redis-unavailable", operation: "metadata publish" });
        return base.redis.setNx(key, value, opts);
      },
    };
    const store = createRedisRunStore(redis, TENANT, cfg);

    expect((await store.create(record())).ok).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:ckpt:run-1")).toBe(false);
    expect(base.kv.has("fugue:tenant-a:hitl:run:run-1")).toBe(false);
    expect((await store.listActiveRunIds())).toEqual(ok([]));
    expect(base.sets.get("fugue:tenant-a:hitl:active")?.has("run-1") ?? false).toBe(false);
  });

  it("a well-formed checkpoint-only remnant is held, and each scan warns naming the run and the remnant's kind", async () => {
    const { redis, kv, sets } = setBackedRedis();
    const warnings: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
    const logger: LogPort = { info() {}, warn(message, data) { warnings.push({ message, data }); }, error() {} };
    const store = createRedisRunStore(redis, TENANT, cfg, logger);
    for (const runId of ["prepared", "enveloped", "live"]) await store.create(record({ runId: runId as RunId }));
    // Metadata gone: one remnant keeps its prepared create, the other a slice's checkpoint envelope.
    kv.delete("fugue:tenant-a:hitl:run:prepared");
    kv.delete("fugue:tenant-a:hitl:run:enveloped");
    kv.set("fugue:tenant-a:hitl:ckpt:enveloped", JSON.stringify({ checkpoint: "{}", approvals: [] }));

    expect(await store.countActiveRuns()).toEqual(ok(3));
    expect(await store.listActiveRunIds()).toEqual(ok(["live" as RunId]));
    expect(sets.get("fugue:tenant-a:hitl:active")?.has("prepared")).toBe(true);
    const remnant = { message: "hitl: active-run index scan: checkpoint-only remnant holds a slot (count may over-report)" };
    expect(warnings).toEqual([
      { ...remnant, data: { runId: "prepared", remnant: "prepared-create" } },
      { ...remnant, data: { runId: "enveloped", remnant: "checkpoint-envelope" } },
      { ...remnant, data: { runId: "prepared", remnant: "prepared-create" } },
      { ...remnant, data: { runId: "enveloped", remnant: "checkpoint-envelope" } },
    ]);
  });

  it("a corrupt checkpoint-only remnant is held, its corruption logged: it never fails the index scan", async () => {
    const { redis, kv, sets } = setBackedRedis();
    const diagnostics: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
    const logger: LogPort = {
      info() {},
      warn() {},
      error(message, data) { diagnostics.push({ message, data }); },
    };
    const store = createRedisRunStore(redis, TENANT, cfg, logger);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    kv.delete("fugue:tenant-a:hitl:run:r1");
    kv.set("fugue:tenant-a:hitl:ckpt:r1", "{not-json");

    // Held: it keeps its slot in the count, but is never listed as runnable.
    expect(await store.countActiveRuns()).toEqual(ok(2));
    expect(await store.listActiveRunIds()).toEqual(ok(["r2" as RunId]));
    expect(sets.get("fugue:tenant-a:hitl:active")?.has("r1")).toBe(true);
    // One corruption diagnostic per scan, naming the run.
    expect(diagnostics).toHaveLength(2);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).toContain("corrupt stored checkpoint");
      expect(diagnostic.data).toMatchObject({ runId: "r1" });
    }
  });

  it("create joins the active index; countActiveRuns reflects it", async () => {
    const { redis } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    const c0 = await store.countActiveRuns();
    expect(c0.ok && c0.value).toBe(0);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    const c = await store.countActiveRuns();
    expect(c.ok && c.value).toBe(2);
    expect(await store.listActiveRunIds()).toEqual(ok(["r1" as RunId, "r2" as RunId]));
  });

  it("a terminal status (completed/failed) leaves the index; a non-terminal status does not", async () => {
    const { redis } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    await store.create(record({ runId: "r3" as RunId }));
    const l1 = await acquireLease(redis, "r1" as RunId);
    const l2 = await acquireLease(redis, "r2" as RunId);
    const l3 = await acquireLease(redis, "r3" as RunId);
    await store.setStatus(l1, { kind: "running" });
    await store.setStatus(l2, { kind: "running" });
    await store.setStatus(l3, { kind: "running" });

    // suspended is NON-terminal — still occupies a slot.
    await store.setStatus(l1, { kind: "suspended", nodeId: "g" as NodeId, prompt: nonEmptyString("p") });
    const cSusp = await store.countActiveRuns();
    expect(cSusp.ok && cSusp.value).toBe(3);

    await store.setStatus(l2, { kind: "completed", output: 1 });
    await store.setStatus(l3, { kind: "failed", error: { kind: "node-crash", retriability: "retriable", nodeId: "n" as NodeId, message: "x" } });
    const c = await store.countActiveRuns();
    expect(c.ok && c.value).toBe(1); // only the suspended r1 remains
  });

  it("an unparseable run-meta (corrupt JSON) is counted live with exactly one bounded warn (round-20 fix pin)", async () => {
    const { redis, kv } = setBackedRedis();
    const warns: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const logger: LogPort = {
      info() {},
      warn(msg, fields) {
        warns.push({ msg, fields: fields ?? {} });
      },
      error() {},
    };
    const store = createRedisRunStore(redis, TENANT, cfg, logger);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    // Corrupt r1's meta bytes directly (torn write / out-of-band mutation).
    kv.set("fugue:tenant-a:hitl:run:r1", "not-json{{{");

    const c = await store.countActiveRuns();
    // The corrupt entry is treated as LIVE — a conservative over-count,
    // never an under-count that would free a slot on unreadable evidence.
    expect(c.ok && c.value).toBe(2);
    // Exactly one bounded warn naming the corrupt key + parse error.
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("unparseable run meta treated as live");
    expect(warns[0]?.fields.runId).toBe("r1");
    // The corrupt key is NOT pruned — the corruption keeps a trail.
    expect(kv.has("fugue:tenant-a:hitl:run:r1")).toBe(true);
  });

  it("enumerates a valid run id whose published metadata is corrupt", async () => {
    const { redis, kv } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    kv.set("fugue:tenant-a:hitl:run:r1", "not-json{{{");

    const active = await store.listActiveRunIds();

    expect(active).toEqual(ok(["r1" as RunId, "r2" as RunId]));
  });

  it("re-settling a terminal run is idempotent — the count never goes negative or drifts", async () => {
    const { redis } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ runId: "r1" as RunId }));
    const lease = await acquireLease(redis, "r1" as RunId);
    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "completed", output: 1 });
    await store.setStatus(lease, { kind: "completed", output: 1 }); // duplicate settle
    const c = await store.countActiveRuns();
    expect(c.ok && c.value).toBe(0);
  });

  it("rejects terminal resurrection and cross-terminal rewrites without index drift", async () => {
    const { redis } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ runId: "r1" as RunId }));
    const lease = await acquireLease(redis, "r1" as RunId);
    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "completed", output: 1 });

    const resurrected = await store.setStatus(lease, { kind: "running" });
    const rewritten = await store.setStatus(lease, {
      kind: "failed",
      error: { kind: "aborted", reason: "rewrite" },
    });

    expect(resurrected.ok).toBe(false);
    expect(rewritten.ok).toBe(false);
    const metadata = await store.getMetadata("r1" as RunId);
    expect(metadata.ok && metadata.value?.status).toEqual({ kind: "completed", output: 1 });
    expect(await store.countActiveRuns()).toEqual(ok(0));
  });

  it("self-heals a leaked index member whose run record expired (TTL) — pruned and excluded", async () => {
    const { redis, expireRunKey, expireCheckpointKey, sets } = setBackedRedis();
    const { logger, warnings } = warningLogger();
    const store = createRedisRunStore(redis, TENANT, cfg, logger);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    // r1's run record TTLs out but its id is still in the active SET (the leak).
    expireRunKey("tenant-a", "r1");
    expireCheckpointKey("tenant-a", "r1");
    const c = await store.countActiveRuns();
    expect(c.ok && c.value).toBe(1); // only r2 is backed by a live record
    // The stale member was pruned from the SET (not merely skipped).
    expect([...(sets.get("fugue:tenant-a:hitl:active") ?? [])]).toEqual(["r2"]);
    // Nothing else will ever say that r1 was lost.
    expect(warnings).toEqual([{ message: expect.stringContaining("an unfinished run's record is gone"), data: { runId: "r1" as RunId } }]);
  });

  it("self-heals a TERMINAL-but-indexed member whose settle-time sRem failed — pruned and excluded", async () => {
    // CONTRAST with the meta-absent case above: here the run is settled (terminal)
    // and its run-meta key is still PRESENT (status completed). The settle-time
    // `sRem` failed (a transient Redis blip after the terminal meta write), so r1
    // remains in the active SET. The missing-meta prune cannot catch this (the meta
    // key exists), so without pruning on the persisted terminal status r1 would leak
    // a `maxQueuedRuns` slot for up to the run TTL.
    const { redis, sets } = setBackedRedis();
    const store = createRedisRunStore(redis, TENANT, cfg);
    await store.create(record({ runId: "r1" as RunId }));
    await store.create(record({ runId: "r2" as RunId }));
    const lease = await acquireLease(redis, "r1" as RunId);

    // Settle r1: writes the terminal meta AND issues the `sRem` (which lands here).
    await store.setStatus(lease, { kind: "running" });
    await store.setStatus(lease, { kind: "completed", output: 1 });
    // Model the leak: the settle-time `sRem` having NO-OPped — re-add r1 to the
    // active SET while its terminal meta key is still PRESENT in `kv`.
    await redis.sAdd("fugue:tenant-a:hitl:active", "r1");
    // Precondition: the leaked terminal member is in the SET.
    expect([...(sets.get("fugue:tenant-a:hitl:active") ?? [])].sort()).toEqual(["r1", "r2"]);

    const c = await store.countActiveRuns();
    expect(c.ok && c.value).toBe(1); // r1 is terminal → excluded; only r2 is live
    // The terminal member was pruned from the SET (not merely skipped).
    expect([...(sets.get("fugue:tenant-a:hitl:active") ?? [])]).toEqual(["r2"]);
  });

  it("the active index is tenant-scoped — one tenant's count never sees another's runs (SC-001)", async () => {
    const { redis } = setBackedRedis();
    const a = createRedisRunStore(redis, TENANT, cfg);
    const b = createRedisRunStore(redis, OTHER_TENANT, cfg);
    await a.create(record({ runId: "r1" as RunId }));
    await b.create(record({ runId: "r2" as RunId }));
    await b.create(record({ runId: "r3" as RunId }));
    const ca = await a.countActiveRuns();
    const cb = await b.countActiveRuns();
    expect(ca.ok && ca.value).toBe(1);
    expect(cb.ok && cb.value).toBe(2);
  });
});

// ── The active-run index over a live Redis ───────────────────────────────────

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)("RedisRunStore — active-run index over a live Redis (ADR-0074)", () => {
  it("a corrupt checkpoint-only remnant is held, its corruption logged: countActiveRuns and listActiveRunIds still answer", async () => {
    if (liveRedisUrl === undefined) throw new Error("REDIS_URL unset");
    const connected = await createRedisConnectivity(liveRedisUrl);
    if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
    const { redis, disconnect } = connected.value;
    const liveTenant = mkTenant(`remnant-${crypto.randomUUID()}`);
    const keys = (runId: string): readonly string[] =>
      ["run", "ckpt", "exec", "lease"].map((part) => `fugue:${liveTenant}:hitl:${part}:${runId}`);
    const diagnostics: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
    const logger: LogPort = { info() {}, warn() {}, error(message, data) { diagnostics.push({ message, data }); } };
    try {
      const store = createRedisRunStore(requireHitlRedisPort(redis), liveTenant, { ttlSec: 60 }, logger);
      expect((await store.create(record({ runId: "corrupt" as RunId }))).ok).toBe(true);
      expect((await store.create(record({ runId: "intact" as RunId }))).ok).toBe(true);
      // The metadata gone and the checkpoint left as bytes that decode as nothing.
      expect(await redis.del(`fugue:${liveTenant}:hitl:run:corrupt`)).toEqual(ok(1));
      expect((await redis.set(`fugue:${liveTenant}:hitl:ckpt:corrupt`, "{not-json", { expiresInSec: 60 })).ok).toBe(true);

      expect(await store.countActiveRuns()).toEqual(ok(2));
      expect(await store.listActiveRunIds()).toEqual(ok(["intact" as RunId]));
      expect(await redis.sMembers(`fugue:${liveTenant}:hitl:active`)).toEqual(ok(expect.arrayContaining(["corrupt", "intact"])));
      expect(diagnostics.map(({ message, data }) => ({ corrupt: message.includes("corrupt stored checkpoint"), runId: data?.["runId"] }))).toEqual([
        { corrupt: true, runId: "corrupt" },
        { corrupt: true, runId: "corrupt" },
      ]);
    } finally {
      await redis.del(`fugue:${liveTenant}:hitl:active`, ...keys("corrupt"), ...keys("intact"));
      await disconnect();
    }
  });
});
