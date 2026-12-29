/**
 * Parity of the test-side brand producers (domain/__tests__/fixtures/
 * admitted-run.ts) with their production twins (#73): given the same inputs,
 * each producer builds a value equal to what its production minter or binder
 * builds, so a suite that uses the producer holds the value production would
 * hand it, never a looser one.
 *
 *   - admittedWith (its brandAdmitted cast) ↔ createRunAuthorityAdmission's
 *     admittedRunOf, through a real admission of every plan kind: each decided
 *     one, and a pending one whose user token the real Entra verifier checked
 *     against an in-process signing key;
 *   - boundAs ↔ each of bound-authority.ts's four binders;
 *   - recordedAs ↔ run-record-codec.ts's parseRecordedMeta, through a real read of
 *     each store (the in-memory double, and the Redis store over the HITL
 *     suites' in-memory HitlRedisPort), for every authority kind.
 *
 * The plan kinds and the authority kinds are each a table keyed by the kind
 * (ADMISSIONS, AUTHORITIES), so a kind the contract adds fails to compile here
 * until it has its parity case.
 *
 * And both run stores mint RecordedRun the one way its doc states: a record
 * their shared encoding would refuse is refused by each with the same Err, and
 * the in-memory record is the parse's value, never the caller's object.
 *
 * It sits in adapters/ because the admission and the run store are the
 * production paths, and adapters/ is the layer that may import both.
 */

import { describe, expect, it } from "bun:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { match, P } from "ts-pattern";
import { dagId as dagIdOf, err, nonEmptyString, runId as runIdOf, type NodeId, type Result, type RunId } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { admittedWith, boundAs, recordedAs, UNBROKERED_AUTHORITY } from "../../domain/__tests__/fixtures/admitted-run.js";
import { canonicalTeam, parseAgentClientId } from "../../domain/auth.js";
import { brokeringOf, planAuthorityLegs } from "../../domain/authority-legs.js";
import { boundFromAdmission, boundFromEstablishment, boundFromRecord, boundFromRenewal } from "../../domain/bound-authority.js";
import { parseHostConfig } from "../../domain/config.js";
import { openDelegationWindow, renewDelegationWindow } from "../../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { parseEntraObjectId, parseEntraTenantId } from "../../domain/entra-guid.js";
import { jwksUriFor } from "../../domain/entra-user-token.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { RegisteredDag } from "../../domain/registry.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import type {
  AdmittedRun,
  BoundAuthority,
  BrokeringNow,
  DecidedPlan,
  EntraJwks,
  JwksTransport,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityPlan,
} from "../../domain/run-authority-contract.js";
import { tenantId } from "../../domain/tenant-id.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore, createRedisRunStore } from "../../hitl/adapters/run-store.js";
import { createInMemoryHitlRedis } from "../../hitl/adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import { createRunLeaseAuthority, type RunLease, type RunStorePort } from "../../hitl/ports.js";
import { tryRunTimestampMs, type QueuedRunRecord, type RunMetadataFields } from "../../hitl/types.js";
import { createEntraJwks } from "../entra-user-token-verifier.js";
import { createRunAuthorityAdmission } from "../run-authority-admission.js";
import { admittedCapabilityIn, CATALOG, MAIL_SEND, SITES_READ, T0, TENANT, unwrap } from "./fixtures/capability-authority-kit.js";
import { BARE_HOST_ENV, brokeringOver, delegationDeploymentOf, pendingPlanOf } from "./fixtures/delegation-deployment.js";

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

/** A decided admission: pass 1 (no presented token, so no pass 2) and admittedRunOf. */
const admittedDecided = async (brokering: BrokeringNow, identity: RunAuthorityIdentity): Promise<AdmittedRun> => {
  const admit = createRunAuthorityAdmission({ brokering, agentClientMap: { [REGISTERED.id]: AGENT }, jwks: NO_SIGNING_KEYS, now: () => NOW });
  return unwrap(await admit(identity, REGISTERED, { kind: "absent" }, RUN));
};

// ── A pending admission: both passes, the user token verified against Entra's keys ──

const ISSUER = "https://realm.unit.test/realms/fugue";
const BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";
const CLIENT_APP = "c0ffee00-1234-4abc-8def-0123456789ab";
const SCOPE = "access_agent";
const KID = "entra-key-parity";

/** REGISTERED's DAG id and team, its one node requiring the delegated SITES_READ: what a user token is presented for. */
const DELEGATING = {
  id: REGISTERED.id,
  team: REGISTERED.team,
  dag: { id: REGISTERED.id, nodes: [{ id: "read", kind: "fetch", requires: [SITES_READ] }], edges: [] },
} as unknown as RegisteredDag;

/** A brokered agent-id deployment with its delegation leg wired, through the production config parser. */
const DELEGATING_ENV = {
  ...BARE_HOST_ENV,
  REALM_JWT_ISSUER: ISSUER,
  KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [AGENT]: { clientId: AGENT, clientSecret: "agent-secret" } }),
  AGENT_CLIENT_MAP: JSON.stringify({ [REGISTERED.id]: AGENT }),
  ENTRA_TENANT_ID: TENANT,
  ENTRA_IDENTITY_MODEL: "agent-id",
  ENTRA_AGENT_BLUEPRINTS: JSON.stringify({ [AGENT]: BLUEPRINT }),
  ENTRA_AGENT_IDENTITIES: JSON.stringify({ [AGENT]: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" }),
  DELEGATED_CUSTODY_KEYS: JSON.stringify({ active: "k1", keys: { k1: Buffer.from(new Uint8Array(32).fill(7)).toString("base64") } }),
  DELEGATED_CLIENT_APPS: CLIENT_APP,
  DELEGATED_SCOPE: SCOPE,
};

/** Entra's signing key for the tenant: an in-process RS256 pair, the public half published under KID. */
const ENTRA_KEY = (async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { jwk: { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }, key: privateKey };
})();

/** A user token Entra would issue for the deployment's blueprint, carrying the delegated scope. */
const userToken = async (): Promise<string> => {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    tid: TENANT,
    aud: BLUEPRINT,
    azp: CLIENT_APP,
    oid: USER_OID,
    scp: `User.Read ${SCOPE}`,
    ver: "2.0",
    nbf: nowSec - 30,
    exp: nowSec + 3600,
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: KID })
    .sign((await ENTRA_KEY).key);
};

/** The production admission of a user-delegated run: pass 1 plans it, the real verifier checks the token, pass 2 decides it pending. */
const admittedPending = async (): Promise<AdmittedRun> => {
  const config = unwrap(parseHostConfig(DELEGATING_ENV), "host config");
  const legs = unwrap(planAuthorityLegs(config, config.REALM_JWT_ISSUER), "legs");
  const { jwk } = await ENTRA_KEY;
  const transport: JwksTransport = async (url) => (url === jwksUriFor(TENANT) ? { status: 200, json: { keys: [jwk] } } : { status: 404, json: {} });
  const admit = createRunAuthorityAdmission({
    brokering: brokeringOf(config.REALM_JWT_ISSUER, legs, CATALOG),
    agentClientMap: config.AGENT_CLIENT_MAP,
    jwks: createEntraJwks(transport),
    now: () => epochMsOf(Date.now()),
  });
  return unwrap(await admit(USER, DELEGATING, { kind: "present", token: redactSecret(await userToken()) }, RUN));
};

/**
 * Every plan kind with the admission production builds it by, keyed by the
 * kind: the mapped type makes the cases exhaustive, so a plan kind the
 * contract adds fails to compile here until it has its parity case.
 */
const ADMISSIONS: { readonly [K in RunAuthorityPlan["kind"]]: () => Promise<AdmittedRun> } = {
  unbrokered: () => admittedDecided({ kind: "unbrokered" }, { kind: "admin" }),
  agent: () => admittedDecided(brokeringOver(CATALOG), { kind: "admin" }),
  "user-app": () => admittedDecided(brokeringOver(CATALOG), USER),
  "user-delegated-pending": admittedPending,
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
  for (const [kind, admit] of Object.entries(ADMISSIONS)) {
    it(`the ${kind} admission: the same run id, DAG, owning team and plan give an equal AdmittedRun`, async () => {
      const run = await admit();
      expect<string>(run.plan.kind).toBe(kind);
      expect<unknown>(admittedWith(REGISTERED, RUN, run.plan)).toStrictEqual(run);
    });
  }
});

// ── boundAs ↔ the four binders ───────────────────────────────────────────────

/**
 * What boundAs builds for an admitted run, beside what its production binder
 * builds: boundFromEstablishment for a pending plan (the window opened at NOW),
 * boundFromAdmission for every decided one. Matched exhaustively on the plan.
 */
const boundPairOf = (run: AdmittedRun): readonly [BoundAuthority, BoundAuthority] =>
  match(run)
    .with({ plan: { kind: "user-delegated-pending" } }, (pending): readonly [BoundAuthority, BoundAuthority] => {
      const { agentClientId, initiator, access } = pending.plan;
      const delegation = openDelegationWindow(NOW, RUN_SPAN, CUSTODY_MAX);
      return [
        boundAs(pending.runId, { kind: "user-delegated", agentClientId, initiator, access, delegation }),
        boundFromEstablishment(pending, NOW, RUN_SPAN, CUSTODY_MAX),
      ];
    })
    .with({ plan: { kind: P.union("unbrokered", "agent", "user-app") } }, (decided): readonly [BoundAuthority, BoundAuthority] => [
      boundAs(decided.runId, decided.plan),
      boundFromAdmission(decided),
    ])
    .exhaustive();

describe("boundAs builds what each bound-authority.ts binder builds (#73)", () => {
  for (const [kind, admit] of Object.entries(ADMISSIONS)) {
    it(`the binder of a real ${kind} admission`, async () => {
      const [produced, bound] = boundPairOf(await admit());
      expect<unknown>(produced).toStrictEqual(bound);
    });
  }

  it("boundFromEstablishment and boundFromRenewal over a pending plan both admission passes built", () => {
    const { agentClientId, initiator, access } = PENDING;
    expect<unknown>(boundAs(RUN, { kind: "user-delegated", agentClientId, initiator, access, delegation: WINDOW })).toStrictEqual(ESTABLISHED);
    expect<unknown>(boundAs(RUN, { ...ESTABLISHED.authority, delegation: RENEWED })).toStrictEqual(boundFromRenewal(ESTABLISHED, RENEWED_AT, CUSTODY_MAX));
  });
});

// ── recordedAs ↔ parseRecordedMeta, through each store's read ────────────────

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

/** A run store, and how its caller takes the lease a queue worker would hold on a run. */
type StoreWorld = { readonly store: RunStorePort; readonly acquire: (runId: RunId) => Promise<RunLease> };

const PARITY_TENANT = unwrap(tenantId("tenant-parity"));
const REDIS_LEASES = createRunLeaseAuthority();
const LEASE_OWNER = "parity-owner";

/** The Redis store over a fresh in-memory HitlRedisPort; a lease is the queue worker's lock (run-queue.ts's lockKey) and its issued fence. */
const redisStore = (): StoreWorld => {
  const { redis } = createInMemoryHitlRedis();
  return {
    store: createRedisRunStore(redis, PARITY_TENANT, { ttlSec: 3600 }, REDIS_LEASES.verifier),
    acquire: async (runId) => {
      const locked = unwrap(await redis.setNx(`fugue:${PARITY_TENANT}:hitl:lock:${runId}`, LEASE_OWNER, { expiresInSec: 60 }));
      if (!locked) throw new Error(`fixture: the lock on ${runId} is already held`);
      return REDIS_LEASES.issuer.issue(runId, LEASE_OWNER, new AbortController().signal, new AbortController().signal);
    },
  };
};

/** The in-memory double with its own lease authority. */
const inMemoryStore = (): StoreWorld => {
  const leases = createInMemoryRunLeaseAuthority();
  return { store: createInMemoryRunStore(leases), acquire: async (runId) => leases.acquire(runId) };
};

/** Both run stores, keyed by name: every case of the one parse runs on each. */
const STORES: { readonly [K in "in-memory" | "redis"]: () => StoreWorld } = { "in-memory": inMemoryStore, redis: redisStore };

/**
 * Every authority kind a record can hold, keyed by the kind: the mapped type
 * makes the cases exhaustive. A decided plan is the run's authority; a
 * user-delegated one is a pending plan established.
 */
const AUTHORITIES: { readonly [K in RunAuthority["kind"]]: () => Promise<RunAuthority> } = {
  unbrokered: async () => UNBROKERED_AUTHORITY,
  agent: async () => decidedOf(await ADMISSIONS.agent()),
  "user-app": async () => decidedOf(await ADMISSIONS["user-app"]()),
  "user-delegated": async () => ESTABLISHED.authority,
};

describe("recordedAs builds what run-record-codec.ts's parseRecordedMeta mints at each store's read (#73)", () => {
  for (const [kind, authorityOf] of Object.entries(AUTHORITIES)) {
    it(`the in-memory double, the ${kind} record: getMetadata and get equal recordedAs over the same fields`, async () => {
      const store = createInMemoryRunStore(createInMemoryRunLeaseAuthority());
      const authority = await authorityOf();
      expect<string>(authority.kind).toBe(kind);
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
      const { store } = redisStore();
      const authority = await authorityOf();
      expect<string>(authority.kind).toBe(kind);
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
      expect(await redisStore().store.create(refused)).toEqual(NOT_READ_BACK);
      expect(await store.create(refused)).toEqual(NOT_READ_BACK);
      expect(unwrap(await store.get(RUN))).toBeNull();
    });
  }

  it("setStatus to a status the reader refuses (a gate node id outside the id alphabet): both stores answer the same Err, each record unchanged", async () => {
    const suspended = { kind: "suspended", nodeId: "not a node id" as NodeId, prompt: nonEmptyString("Approve?") } as const;
    const refusals = await Promise.all(
      Object.values(STORES).map(async (worldOf) => {
        const { store, acquire } = worldOf();
        unwrap(await store.create(queuedOf(RUN, UNBROKERED_AUTHORITY)));
        const lease = await acquire(RUN);
        unwrap(await store.setStatus(lease, { kind: "running" }));
        const before = unwrap(await store.get(RUN));
        expect(before?.status).toEqual({ kind: "running" });

        const refused = await store.setStatus(lease, suspended);
        expect<unknown>(unwrap(await store.get(RUN))).toStrictEqual(before);
        return refused;
      }),
    );
    expect(refusals).toEqual([NOT_READ_BACK, NOT_READ_BACK]);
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
