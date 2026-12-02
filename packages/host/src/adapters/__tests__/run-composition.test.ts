/**
 * adapters/run-composition.ts: the per-run factories host.ts wires into its
 * two run paths, composed over the run-authority wiring.
 *
 *   - createRunContextFactory(config, sharedInfra, routedTenant) hands the
 *     bracket's authority through by identity and builds no origin.
 *   - createDagExecutor(config) mints only through mintingAuthorityOf(the
 *     bracket's AuthorizedRun): every node of a brokered run through its one
 *     handle, as its origin; an unbrokered run mints nothing.
 *   - composeHitlRunService over HitlWiringArgs.runAuthority: one
 *     establishForRecord per start, one withRecordedAuthority per slice and
 *     one endRun per ended run, all on the wiring's own lifecycle; the record
 *     stores the admitted authority under the admitted run id.
 *
 * The wiring is the production composeRunAuthorityWiring over an unbrokered
 * deployment (no realm), the in-memory Redis and inert transports; the
 * brokered rows run the real lifecycle owner with a counting capability
 * authority. Only the edges are fakes.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import {
  DAG_INPUT,
  createFetchNode,
  createInMemoryBackend,
  dagId,
  defineDag,
  err,
  gitSha,
  noopTracer,
  nodeId,
  ok,
  runId,
  tokensOnly,
  llmModelId,
  type Capability,
  type CapabilityBroker,
  type FrameworkError,
  type Invocation,
  type LlmClient,
  type LlmResponse,
  type QueueBackend,
  type Result,
  type RunId,
  type ScopedLlmMeter,
} from "@fuguejs/framework";
import type { AgentClientId, Team } from "../../domain/auth.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import type { HitlRunEnding } from "../../domain/delegated-custody-contract.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import type { HostState } from "../../domain/host-state.js";
import { freeze, type RegisteredDag } from "../../domain/registry.js";
import { accessOf, originOf } from "../../domain/run-authority.js";
import type {
  AdmittedRun,
  AuthorizedRun,
  BoundAuthority,
  BrokeredRunAuthority,
  BrokeringNow,
  CapabilityCatalog,
  EntraLeg,
  EntraObjectId,
  EntraTenantId,
  IdentityTransports,
  RawCapabilityRequirement,
  RealmSubject,
  RunAuthority,
} from "../../domain/run-authority-contract.js";
import type { DagDef } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { parseHostConfig } from "../../domain/config.js";
import type { HostError } from "../../domain/host-error.js";
import { tenantId } from "../../domain/tenant.js";
import type { HumanReviewNotifierPort } from "../../hitl/ports.js";
import type { RedisPort, SharedInfra } from "../../ports.js";
import { createInMemorySpendLedger } from "../spend-ledger-memory.js";
import { createRunAuthorityLifecycle, mintingAuthorityOf } from "../run-authority-lifecycle.js";
import { composeRunAuthorityWiring, type RunAuthorityWiring } from "../run-authority-wiring.js";
import { composeHitlRunService, createDagExecutor, createRunContextFactory } from "../run-composition.js";

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    compositionLlm: LlmClient;
  }
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const unwrap = <T, E>(r: Result<T, E>, what: string): T => {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
  return r.value;
};

const TEAM = "composition-team";
const ROUTED_TENANT = (() => {
  const parsed = tenantId("composition");
  if (!parsed.ok) throw new Error("tenant");
  return parsed.value;
})();
/** An unbrokered host: no REALM_JWT_ISSUER. */
const CONFIG = unwrap(
  parseHostConfig({
    DAGS_REPO_URL: "https://github.com/test/dags.git",
    DAGS_LOCAL_PATH: "/tmp/test-dags",
    REDIS_URL: "redis://localhost:6379",
    PORT: "8080",
    LLM_PROVIDER: "anthropic",
    ANTHROPIC_API_KEY: "test-key",
    ADMIN_TOKEN: "test-admin-token-long-enough",
  }),
  "config",
);
const meter: ScopedLlmMeter = () => err({ kind: "composition-meter" } as never);

/** A chain of `length` capability-free nodes: each dispatch under a wired broker is one mint. */
const chainDag = (length: number, id = "composition-chain") => {
  const ids = Array.from({ length }, (_, i) => `step${i}`);
  const nodes = Object.fromEntries(
    ids.map((n) => [n, createFetchNode({ id: n, inputSchema: z.number(), outputSchema: z.number(), fetch: async (x: number) => ok(x + 1) })]),
  );
  const edges = ids.map((n, i) => ({ from: i === 0 ? DAG_INPUT : (ids[i - 1] ?? DAG_INPUT), to: n }));
  return defineDag({ id, nodes, edges, outputNodeId: ids[length - 1] ?? "step0" });
};

/** Transports an unbrokered wiring never calls: any call fails the row. */
const inertTransports = (): IdentityTransports => {
  const unreached = (): never => {
    throw new Error("an unbrokered wiring makes no identity egress");
  };
  return { realmToken: { post: unreached }, entraToken: { post: unreached }, entraJwks: unreached, graph: { request: unreached } };
};

const silent = { info: () => {}, warn: () => {}, error: () => {} };

// ── The storage edge: an in-memory Redis (TTLs ignored) ──────────────────────

const memoryRedis = (): { readonly redis: RedisPort } => {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const put = (key: string, value: string): Result<true, HostError> => {
    strings.set(key, value);
    return ok(true);
  };
  const guarded = async (live: boolean, key: string, value: string): Promise<Result<boolean, HostError>> => (live ? put(key, value) : ok(false));
  const setOf = (key: string): Set<string> => {
    const existing = sets.get(key);
    if (existing !== undefined) return existing;
    const created = new Set<string>();
    sets.set(key, created);
    return created;
  };
  return {
    redis: {
      get: async (key) => ok(strings.get(key) ?? null),
      set: async (key, value) => {
        put(key, value);
        return ok("OK");
      },
      del: async (key, ...more) => ok([key, ...more].filter((k) => strings.delete(k)).length),
      scan: async () => ok({ cursor: "0", keys: [] }),
      sAdd: async (key, ...members) => {
        const set = setOf(key);
        const added = members.filter((m) => !set.has(m));
        for (const m of added) set.add(m);
        return ok(added.length);
      },
      sRem: async (key, ...members) => ok(members.filter((m) => setOf(key).delete(m)).length),
      sMembers: async (key) => ok([...setOf(key)]),
      setNx: async (key, value) => guarded(!strings.has(key), key, value),
      compareAndDelete: async (key, expected) => ok(strings.get(key) === expected && strings.delete(key)),
      compareAndExpire: async (key, expected) => ok(strings.get(key) === expected),
      setIfValue: async (guardKey, expected, key, value) => guarded(strings.get(guardKey) === expected, key, value),
      setIfValues: async (guards, key, value) => guarded(guards.every((g) => strings.get(g.key) === g.expectedValue), key, value),
      // All-or-nothing, as the port promises: every guard holds, then every write lands.
      setAllIfValues: async (guards, writes) => {
        if (!guards.every((g) => strings.get(g.key) === g.expectedValue)) return ok(false);
        for (const write of writes) put(write.key, write.value);
        return ok(true);
      },
      setNxIfPresent: async (guardKey, key, value) => {
        if (!strings.has(guardKey)) return ok("not-present" as const);
        if (strings.has(key)) return ok("exists" as const);
        put(key, value);
        return ok("created" as const);
      },
    },
  };
};

const sharedInfraOver = (redis: RedisPort): SharedInfra => ({
  redis,
  llm: {
    sendStructured: async () => err({ kind: "composition-llm" } as never),
    sendWithTools: async () => err({ kind: "composition-llm" } as never),
  },
  llmPricingModel: { kind: "request" },
  spendLedger: createInMemorySpendLedger(),
  tracer: noopTracer,
  contentFilter: null,
  prompts: null,
  logger: silent,
  capabilities: [],
});

const registeredMapDag = (dag: DagDef, team: string): RegisteredDag => ({
  id: dagId(dag.id),
  team: markTeam(team),
  dag,
  inputSchema: z.unknown(),
  route: `/dags/${dag.id}/run`,
  config: { timeout: 60_000, maxConcurrency: 1, cacheTtlMs: 120_000, checkpointTtlMs: 120_000 },
  meta: { description: "run composition", version: "1" },
  loadedAt: 1,
  sha: gitSha("abc1234"),
  status: { kind: "healthy" },
  modulePath: `/tmp/dags/${team}/${dag.id}/dag.ts`,
  prompts: new Map(),
});

/** The production wiring over an unbrokered deployment (no REALM_JWT_ISSUER). */
const unbrokeredWiring = () => {
  const memory = memoryRedis();
  const catalog = unwrap(parseCapabilityCatalog({}), "catalog");
  const wiring = unwrap(
    composeRunAuthorityWiring({
      config: CONFIG,
      catalog,
      redis: memory.redis,
      routedTenant: ROUTED_TENANT,
      transports: inertTransports(),
      logger: silent,
      tracer: noopTracer,
      audit: silent,
      now: () => epochMsOf(Date.now()),
    }),
    "composeRunAuthorityWiring",
  );
  return { memory, wiring, sharedInfra: sharedInfraOver(memory.redis) };
};

/** An unbrokered admission of `registered` by the admin, through the wiring's own admitRunAuthority. */
const admitUnbrokered = async (wiring: RunAuthorityWiring, registered: RegisteredDag, id: string): Promise<AdmittedRun> =>
  unwrap(await wiring.admitRunAuthority({ kind: "admin" }, registered, { kind: "absent" }, runId(id)), "admission");

// ── A brokered owner with a counting capability authority ────────────────────

const USERS: RawCapabilityRequirement = { nodeId: nodeId("users"), capability: "msgraph:users.read" };
const BOOT: CapabilityCatalog = unwrap(parseCapabilityCatalog({ "msgraph:users.read": { authority: "app", resource: "graph" } }), "catalog");
const BROKERING: BrokeringNow = { kind: "brokered", catalog: BOOT, entra: { kind: "dark" } as unknown as EntraLeg };
const AGENT = "agent-composition" as AgentClientId;
const INITIATOR = {
  realmSub: "realm-sub-composition" as RealmSubject,
  entra: { oid: "7c7c7c7c-0000-4000-8000-00000000007c" as EntraObjectId, tid: "7d7d7d7d-0000-4000-8000-00000000007d" as EntraTenantId },
};

type BrokeredKind = "agent" | "user-app";

const appAccess = () => {
  const access = accessOf(unwrap(classifyCapabilities(BOOT, [USERS]), "classification"));
  if (access.kind !== "app") throw new Error("app access expected");
  return access;
};

/** Test-only: an AdmittedRun as admitRunAuthority would build it for a brokered app plan. */
const admittedBrokered = (kind: BrokeredKind, id: RunId, dag: string): AdmittedRun =>
  ({
    runId: id,
    dagId: dagId(dag),
    ownerTeam: TEAM as Team,
    plan: kind === "agent" ? { kind: "agent", agentClientId: AGENT, access: appAccess() } : { kind: "user-app", agentClientId: AGENT, initiator: INITIATOR, access: appAccess() },
  }) as unknown as AdmittedRun;

type Mint = { readonly handle: number; readonly inv: Invocation; readonly requires: readonly Capability[] };

const countingOwner = () => {
  const handles: { readonly bound: BoundAuthority<BrokeredRunAuthority>; readonly broker: CapabilityBroker }[] = [];
  const mints: Mint[] = [];
  const lifecycle = createRunAuthorityLifecycle({
    establish: async () => {
      throw new Error("an app plan is never established");
    },
    reestablish: async () => {
      throw new Error("no re-authorization here");
    },
    brokering: BROKERING,
    capabilityAuthority: {
      forRun: (bound) => {
        const handle = handles.length;
        const broker: CapabilityBroker = {
          mintFor: async (inv, requires) => {
            mints.push({ handle, inv, requires });
            return ok({});
          },
        };
        handles.push({ bound, broker });
        return { broker, origin: originOf(bound.authority) };
      },
    },
    custody: { delete: async () => ok(undefined) },
    logger: silent,
    now: () => epochMsOf(Date.now()),
  });
  return { lifecycle, handles, mints };
};

const WINDOW = durationOfSeconds(60);

// ── The sync path ────────────────────────────────────────────────────────────

describe("createRunContextFactory(config, sharedInfra, routedTenant)", () => {
  test("AS-039: hands the bracket's authority through by identity and builds no origin", async () => {
    const { wiring, sharedInfra } = unbrokeredWiring();
    const registered = registeredMapDag(chainDag(1, "composition-context"), TEAM);
    const createContext = createRunContextFactory(CONFIG, sharedInfra, ROUTED_TENANT);
    const admitted = await admitUnbrokered(wiring, registered, "composition-context-run");

    const answered = await wiring.lifecycle.withEstablishedAuthority(admitted, WINDOW, async (run) => {
      const built = await createContext(registered, admitted.runId, new AbortController().signal, run.authority);
      expect(built.authority).toBe(run.authority);
      expect(Object.keys(built).sort()).toEqual(["authority", "ctx", "meterMintedLlm"]);
      expect(built.ctx.runId).toBe(admitted.runId);
      return { ending: { outcome: "completed" }, value: built.authority };
    });
    expect(answered).toEqual(ok(admitted.plan as RunAuthority));
  });

  test("an unmapped DAG builds its context: nothing at context build fails closed on the agent client map", async () => {
    const { sharedInfra } = unbrokeredWiring();
    const registered = registeredMapDag(chainDag(1, "composition-unmapped"), TEAM);
    const authority = { kind: "unbrokered", principal: { kind: "agent" }, access: { kind: "unbrokered", passThrough: new Set() } } as unknown as RunAuthority;
    const built = await createRunContextFactory(CONFIG, sharedInfra, ROUTED_TENANT)(registered, runId("composition-unmapped-run"), new AbortController().signal, authority);
    expect(built.authority).toBe(authority);
  });
});

describe("createDagExecutor(config): mints only through the bracket's handle", () => {
  test("AS-039: an unbrokered bracket runs the DAG and mints nothing", async () => {
    const { wiring, sharedInfra } = unbrokeredWiring();
    const dag = chainDag(3, "composition-unbrokered");
    const registered = registeredMapDag(dag, TEAM);
    const admitted = await admitUnbrokered(wiring, registered, "composition-unbrokered-run");

    const answered = await wiring.lifecycle.withEstablishedAuthority(admitted, WINDOW, async (run: AuthorizedRun) => {
      expect(run.kind).toBe("unbrokered");
      const built = await createRunContextFactory(CONFIG, sharedInfra, ROUTED_TENANT)(registered, admitted.runId, new AbortController().signal, run.authority);
      return { ending: { outcome: "completed" }, value: await createDagExecutor(CONFIG)<number, number>(dag, 0, built.ctx, run, built.meterMintedLlm) };
    });
    expect(answered).toEqual(ok(ok(3)));
  });

  test("AS-006: every node of a brokered (agent or user-app) bracket mints through its one handle, as originOf its authority", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<BrokeredKind>("agent", "user-app"), fc.integer({ min: 1, max: 4 }), async (kind, length) => {
        const { lifecycle, handles, mints } = countingOwner();
        const dag = chainDag(length, "composition-brokered");
        const registered = registeredMapDag(dag, TEAM);
        const id = runId(`composition-${kind}-${length}`);
        const sharedInfra = sharedInfraOver(memoryRedis().redis);

        const answered = await lifecycle.withEstablishedAuthority(admittedBrokered(kind, id, dag.id), WINDOW, async (run) => {
          const built = await createRunContextFactory(CONFIG, sharedInfra, ROUTED_TENANT)(registered, id, new AbortController().signal, run.authority);
          return { ending: { outcome: "completed" }, value: await createDagExecutor(CONFIG)<number, number>(dag, 0, built.ctx, run, meter) };
        });

        expect(answered).toEqual(ok(ok(length)));
        expect(handles).toHaveLength(1);
        expect(mints).toHaveLength(length);
        const origin = originOf(handles[0]?.bound.authority as BrokeredRunAuthority);
        // A user-app run mints the agent's own credential under the initiator's attribution (AS-006).
        expect(origin).toEqual(kind === "agent" ? { kind: "agent", agentClientId: AGENT } : { kind: "user", sub: INITIATOR.realmSub, agentClientId: AGENT });
        for (const mint of mints) {
          expect(mint.handle).toBe(0);
          expect(mint.inv.runId).toBe(id);
          expect(mint.inv.origin).toEqual(origin);
        }
        expect(new Set(mints.map(({ inv }) => inv.nodeId)).size).toBe(length);
      }),
      { numRuns: 20 },
    );
  });

  test("the minting authority it hands the kernel is mintingAuthorityOf(run, meter): the handle's broker and origin, the run's meter", async () => {
    const { lifecycle } = countingOwner();
    const id = runId("composition-meter");
    await lifecycle.withEstablishedAuthority(admittedBrokered("agent", id, "composition-meter"), WINDOW, async (run) => {
      const minting = mintingAuthorityOf(run, meter);
      expect(minting?.meterLlm).toBe(meter);
      expect(minting?.broker).toBe(run.kind === "brokered" ? run.minting.broker : undefined);
      return { ending: { outcome: "completed" }, value: undefined };
    });
  });
});

describe("createRunContextFactory + createDagExecutor: the run's spend meter reaches minted dispatch", () => {
  test("a minted LLM binding is metered by the context's meterMintedLlm: the DAG's llmBudget refuses the second call before the provider", async () => {
    let providerCalls = 0;
    const respond = async <O>(): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      providerCalls += 1;
      return ok({ output: {} as O, rawText: "", ...tokensOnly(1, 0) });
    };
    const provider: LlmClient = { sendStructured: respond, sendWithTools: respond };
    const minted: CapabilityBroker = {
      mintFor: async () =>
        ok({ compositionLlm: { clientKind: "llm", client: provider, pricingModel: { kind: "fixed", model: llmModelId("gpt-4o") }, runScopedOperations: {} } }),
      provides: (capability) => capability === "compositionLlm",
    };
    const lifecycle = createRunAuthorityLifecycle({
      establish: async () => {
        throw new Error("an app plan is never established");
      },
      reestablish: async () => {
        throw new Error("no re-authorization here");
      },
      brokering: BROKERING,
      capabilityAuthority: { forRun: (bound) => ({ broker: minted, origin: originOf(bound.authority) }) },
      custody: { delete: async () => ok(undefined) },
      logger: silent,
      now: () => epochMsOf(Date.now()),
    });
    const request = { system: "s", user: "u", model: "gpt-4o", schema: z.object({}), nodeId: nodeId("call-llm") };
    const node = createFetchNode({
      id: "call-llm",
      inputSchema: z.number(),
      outputSchema: z.number(),
      requires: ["compositionLlm"] as const,
      fetch: async (x: number, ctx) => {
        const first = await ctx.compositionLlm.sendStructured(request);
        if (!first.ok) return first;
        const second = await ctx.compositionLlm.sendStructured(request);
        return second.ok ? ok(x + 1) : second;
      },
    });
    const dag = defineDag({ id: "composition-meter-dag", nodes: { "call-llm": node }, edges: [{ from: DAG_INPUT, to: "call-llm" }], outputNodeId: "call-llm" });
    const base = registeredMapDag(dag, TEAM);
    const registered: RegisteredDag = { ...base, config: { ...base.config, llmBudget: { calls: 1 } } };
    const { sharedInfra } = unbrokeredWiring();
    const id = runId("composition-meter-run");

    const answered = await lifecycle.withEstablishedAuthority(admittedBrokered("agent", id, dag.id), WINDOW, async (run) => {
      const built = await createRunContextFactory(CONFIG, sharedInfra, ROUTED_TENANT)(registered, id, new AbortController().signal, run.authority);
      return { ending: { outcome: "failed" }, value: await createDagExecutor(CONFIG)<number, number>(dag, 0, built.ctx, run, built.meterMintedLlm) };
    });

    expect(providerCalls).toBe(1);
    const executed = unwrap(answered, "bracket");
    expect(executed.ok).toBe(false);
    if (!executed.ok) expect(executed.error.kind).toBe("llm-budget-exceeded");
  });
});

// ── The HITL path ────────────────────────────────────────────────────────────

type LifecycleCalls = { establishForRecord: number; withRecordedAuthority: number; endings: HitlRunEnding[] };

/** The wiring with its lifecycle's HITL operations counted, each delegating to the wiring's own. */
const countedWiring = (wiring: RunAuthorityWiring): { readonly wiring: RunAuthorityWiring; readonly calls: LifecycleCalls } => {
  const calls: LifecycleCalls = { establishForRecord: 0, withRecordedAuthority: 0, endings: [] };
  const { lifecycle } = wiring;
  return {
    calls,
    wiring: {
      ...wiring,
      lifecycle: {
        ...lifecycle,
        establishForRecord: (run, window, persist) => {
          calls.establishForRecord += 1;
          return lifecycle.establishForRecord(run, window, persist);
        },
        withRecordedAuthority: (bound, requirements, body) => {
          calls.withRecordedAuthority += 1;
          return lifecycle.withRecordedAuthority(bound, requirements, body);
        },
        endRun: (id, ending) => {
          calls.endings.push(ending);
          return lifecycle.endRun(id, ending);
        },
      },
    },
  };
};

const silentNotifier: HumanReviewNotifierPort = { notify: async () => ok(undefined) } as unknown as HumanReviewNotifierPort;

/** The in-memory queue backend, with a `drain` over every queue the composition created on it: an in-memory queue runs a job only when drained. */
const drainableBackend = (): { readonly backend: QueueBackend; readonly drain: () => Promise<void> } => {
  const inner = createInMemoryBackend();
  const drains: (() => Promise<void>)[] = [];
  const backend: QueueBackend = {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      drains.push(handle.drain);
      return handle;
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    close: () => inner.close(),
  };
  return {
    backend,
    drain: async () => {
      for (const drain of drains) await drain();
    },
  };
};

describe("composeHitlRunService over HitlWiringArgs.runAuthority", () => {
  test("one establishForRecord per start, one withRecordedAuthority per slice, one endRun per ended run, all on the wiring's lifecycle", async () => {
    const { wiring, sharedInfra } = unbrokeredWiring();
    const counted = countedWiring(wiring);
    const dag = chainDag(2, "composition-hitl");
    const registered = registeredMapDag(dag, TEAM);
    const hostState: HostState = { phase: "ready", registry: freeze([registered], gitSha("abc1234"), Date.now()), lastSyncAt: Date.now(), lastSyncSha: gitSha("abc1234") };
    const { backend, drain } = drainableBackend();
    const { service, runQueue } = composeHitlRunService(
      { config: CONFIG, sharedInfra, routedTenant: ROUTED_TENANT, runAuthority: counted.wiring, getHostState: () => hostState },
      backend,
      silentNotifier,
    );
    const worker = runQueue.startWorker(service.processRun, { concurrency: 1 });
    try {
      const admitted = await admitUnbrokered(wiring, registered, "composition-hitl-run");
      const started = await service.startRun(admitted, 0);
      expect(started).toEqual(ok({ runId: admitted.runId }));

      await drain();

      const view = unwrap(await service.getRun(admitted.runId), "getRun");
      expect(view?.record.status.kind).toBe("completed");
      expect(view?.record.authority).toEqual(admitted.plan as RunAuthority);
      expect(view?.record.dagId).toBe(registered.id);
      expect(view?.record.ownerTeam).toBe(registered.team);
      // The view states the principal the run acts as: an unbrokered run acts under no brokered identity.
      expect(view?.executesAs).toEqual({ kind: "unbrokered" });
      expect(counted.calls.establishForRecord).toBe(1);
      expect(counted.calls.withRecordedAuthority).toBe(1);
      expect(counted.calls.endings).toEqual([{ outcome: "completed" }]);
    } finally {
      await worker.close();
    }
  });
});

/** A LogPort that records every line it is handed, by level. */
const recordingLog = () => {
  const lines: { readonly level: string; readonly message: string; readonly context: unknown }[] = [];
  const at = (level: string) => (message: string, context?: unknown) => {
    lines.push({ level, message, context });
  };
  return { port: { info: at("info"), warn: at("warn"), error: at("error") }, lines };
};

describe("composeHitlRunService — the hitl-decision audit channel (FR-028)", () => {
  /** One approval attempt on a run no store holds: not-pending, nothing written, audited once. */
  const attemptOnUnknownRun = async (args: { readonly audit?: ReturnType<typeof recordingLog>["port"] }, logger = recordingLog()) => {
    const { wiring, memory } = unbrokeredWiring();
    const sharedInfra = { ...sharedInfraOver(memory.redis), logger: logger.port };
    const hostState: HostState = { phase: "ready", registry: freeze([], gitSha("abc1234"), Date.now()), lastSyncAt: Date.now(), lastSyncSha: gitSha("abc1234") };
    const { service } = composeHitlRunService(
      { config: CONFIG, sharedInfra, routedTenant: ROUTED_TENANT, runAuthority: wiring, getHostState: () => hostState, ...args },
      createInMemoryBackend(),
      silentNotifier,
    );
    const answered = await service.recordApproval(runId("composition-unknown-run"), {
      channel: "http",
      identity: { kind: "admin" },
      gate: { kind: "current" },
      action: { kind: "approve" },
    });
    expect(answered.ok && answered.value.outcome).toBe("not-pending");
    return logger;
  };

  const decisionAudits = (log: ReturnType<typeof recordingLog>) => log.lines.filter((line) => line.message === "hitl-decision");

  test("AS-043: every attempt's one hitl-decision record reaches the audit channel the composition was given, not the diagnostic log", async () => {
    const audit = recordingLog();
    const logger = await attemptOnUnknownRun({ audit: audit.port });
    expect(decisionAudits(audit)).toHaveLength(1);
    expect(decisionAudits(audit)[0]?.context).toMatchObject({ outcome: "not-pending", runId: "composition-unknown-run", channel: "http" });
    expect(decisionAudits(logger)).toHaveLength(0);
  });

  test("without an audit channel, the record goes to the host's log channel, where its identity audit lives", async () => {
    const logger = await attemptOnUnknownRun({});
    expect(decisionAudits(logger)).toHaveLength(1);
  });
});
