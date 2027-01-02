// One simulated worker process over stores that outlive it (ADR-0119). The
// process can die at any durable write; a second one over the same store resumes.

import type { DagPhase, DagMachineContextPersisted, HumanAction } from "../dag-runtime/types.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { InMemoryFreshnessIndex, type FreshnessIndex } from "../dag-runtime/freshness-check.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import type { Checkpointer } from "../checkpoint/checkpointer.js";
import "../checkpoint/capability.js";
import { runDag } from "../executor/run-dag.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { fromJson, toJson } from "../state-machine/serialize.js";
import type { JobLike } from "../state-machine/types.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { AnyToolDef, LlmClient, SendWithToolsRequest } from "../types/llm.js";
import type { Logger, NodeContext, NodeContextInit } from "../types/node.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { type Result, ok } from "../types/result.js";
import { inMemoryCheckpointer, replaceNodes, type DagNode } from "./dag-under-test.js";

/** Where to kill a process: just before or just after its `write`-th durable write, counted from 1. */
export interface CrashSite {
  readonly when: "before" | "after";
  readonly write: number;
}

/** Where a process died. */
export interface CrashPoint extends CrashSite {
  /** What that write stores, e.g. `state running` or `item 2 of map 'fan'`. */
  readonly step: string;
}

export interface CrashScenario {
  readonly dag: DagDef;
  readonly input: unknown;
  /** Fakes for what the nodes require. The kit provides `checkpointer` itself. */
  readonly capabilities?: Omit<NonNullable<NodeContextInit["capabilities"]>, "checkpointer">;
  /** Receives what the runtime and the nodes log. Silent by default. */
  readonly logger?: Logger;
  /** The reviewer. Asked again when the process dies before the answer is saved. */
  readonly onHumanReview?: (req: {
    readonly nodeId: NodeId;
    readonly output: unknown;
    readonly prompt: NonEmptyString;
  }) => HumanAction | Promise<HumanAction>;
  /**
   * Checks the fakes once the run has completed, e.g. that one charge was made.
   * Throw, as `expect` does, when something is wrong.
   */
  readonly check?: () => void | Promise<void>;
}

/** One time a node that declares an idempotency key ran. */
export interface KeyedCall {
  /** The node, and the map item it ran for; equal for a run and its repeat. */
  readonly node: string;
  readonly key: string;
  /** Whether the node has read `ctx.idempotencyKey` yet; copying the context counts. */
  read: boolean;
}

/** What a dead process leaves behind. */
export interface DurableStore {
  readonly dag: DagDef;
  readonly job: JobLike<DagPhase, unknown, DagMachineContextPersisted>;
  readonly checkpointer: Checkpointer;
  readonly freshnessIndex: FreshnessIndex;
  /** Every keyed call of every process over this store. Observed, not stored. */
  readonly calls: KeyedCall[];
}

const RUN_ID = "crash-matrix";

/** How long a dying process waits for the node calls it had already started. */
const SETTLE_MS = 1_000;

const never = <T>(): Promise<T> => new Promise<T>(() => {});

/** A value as it comes back from a store that keeps JSON with tagged dates, maps and sets. */
const revived = <T>(value: T): T => fromJson(toJson(value)) as T;

export const createDurableStore = ({ dag: authored, input, capabilities }: CrashScenario): Result<DurableStore, FrameworkError> => {
  // Retries keep their number and lose their delays.
  const prepared = replaceNodes(authored, (node) => ({ ...node, retry: { ...node.retry, backoffMs: [0] } }));
  if (!prepared.ok) return prepared;
  const dag = prepared.value;
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) return compiled;
  const context: DagMachineContextPersisted =
    persistDagContext(compiled.value.initialContext, dag, capabilities?.prompts ?? null);
  return ok({
    dag,
    job: createInMemoryJob<DagPhase, DagMachineContextPersisted>({ state: compiled.value.initialState, context }),
    checkpointer: inMemoryCheckpointer(),
    freshnessIndex: new InMemoryFreshnessIndex(),
    calls: [],
  });
};

/**
 * Counts the durable writes of one process and kills it at the chosen one. A
 * dead process makes no further write or node call, and one it awaits never
 * settles. Reads are not stopped, so a new port method that writes or acts must
 * go through here.
 */
const createLifeline = (dieAt: CrashSite | undefined) => {
  let writes = 0;
  let dead = false;
  const inFlight = new Set<Promise<unknown>>();
  let announce: (at: CrashPoint) => void = () => {};
  const death = new Promise<CrashPoint>((resolve) => { announce = resolve; });
  const die = (at: CrashPoint): void => { dead = true; announce(at); };
  const unlessDead = async <T>(work: () => Promise<T>): Promise<T> => {
    if (dead) return never();
    const value = await work();
    return dead ? never() : value;
  };

  return {
    death,
    writes: (): number => writes,
    write: <T>(step: string, perform: () => Promise<T>): Promise<T> =>
      unlessDead(async () => {
        const point = { write: ++writes, step };
        const dying = dieAt?.write === point.write;
        if (dying && dieAt.when === "before") {
          die({ when: "before", ...point });
          return never<T>();
        }
        const value = await perform();
        if (dying) die({ when: "after", ...point });
        return value;
      }),
    /** A node call. One that has started still has its effect when the process dies meanwhile. */
    call: <T>(work: () => Promise<T>): Promise<T> =>
      unlessDead(() => {
        const started = work();
        const settled = started
          .then(() => undefined, (reason: unknown) => { void reason; })
          .finally(() => inFlight.delete(settled));
        inFlight.add(settled);
        return started;
      }),
    /** Whether every call that had started ended in time. */
    settle: async (): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), SETTLE_MS); });
      const settled = await Promise.race([Promise.all(inFlight).then(() => true), timeout]);
      clearTimeout(timer);
      return settled;
    },
  };
};

type Lifeline = ReturnType<typeof createLifeline>;

/** The stores as one process sees them: reads are revived, writes can kill it. */
const storesOf = (store: DurableStore, life: Lifeline) => {
  const jobLike: DurableStore["job"] = {
    get data() { return revived(store.job.data); },
    updateData: (data) => life.write(`state ${data.state.kind}`, () => store.job.updateData(revived(data))),
    updateProgress: async () => {},
    appendEvent: (event, dedupKey) => life.write("event", () => store.job.appendEvent(event, dedupKey)),
  };
  const checkpointer: Checkpointer = {
    load: (runId, opts) => store.checkpointer.load(runId, opts),
    setMeta: (runId, meta) => life.write("map start", () => store.checkpointer.setMeta(runId, meta)),
    saveNode: (runId, state, opts) =>
      life.write(`item ${opts?.index ?? "-"} of map '${state.nodeId}'`, () => store.checkpointer.saveNode(runId, state, opts)),
  };
  const freshnessIndex: FreshnessIndex = {
    recordWrite: (event) => life.write(`freshness of '${event.nodeId}'`, () => store.freshnessIndex.recordWrite(event)),
    hasRecordedWrite: (identity) => store.freshnessIndex.hasRecordedWrite(identity),
    findConflict: (conditionedOn, sinceMs) => store.freshnessIndex.findConflict(conditionedOn, sinceMs),
  };
  return { jobLike, checkpointer, freshnessIndex };
};

/** Pass a node's calls through `life`, and note what it does with its key. */
const watchCalls = (life: Lifeline, calls: KeyedCall[]) => (node: DagNode, dagId: string): DagNode => {
  if (node.kind === "map") return node;
  const run = node.run as (input: unknown, ctx: NodeContext) => Promise<Result<unknown, FrameworkError>>;
  const watchedRun = (input: unknown, ctx: NodeContext & { readonly idempotencyKey?: string }) =>
    life.call(async () => {
      const key = ctx.idempotencyKey;
      if (key === undefined) return run(input, ctx);
      const call = { node: nodeLabel(dagId, node.id, ctx.idempotencyNamespace), key, read: false };
      calls.push(call);
      return run(input, Object.defineProperty({ ...ctx }, "idempotencyKey", {
        enumerable: true,
        get: () => { call.read = true; return key; },
      }));
    });
  return { ...node, run: watchedRun };
};

/** The kit sets no namespace, so one that is there names the map item. */
const nodeLabel = (dagId: string, id: string, item: string | undefined): string =>
  item === undefined ? `${dagId}/${id}` : `${dagId}/${id} for map item ${item}`;

/** A tool call's context as the observer reads it: only the key is observed. */
type ObservedToolContext = { readonly idempotencyKey?: string | undefined };

/** Pass a tool's call through `life`, and note whether it reads its scoped key. */
const watchTool = (
  tool: AnyToolDef,
  dagId: string,
  nodeId: NodeId,
  namespace: string | undefined,
  life: Lifeline,
  calls: KeyedCall[],
): AnyToolDef => {
  const originalRun = tool.run as (input: unknown, ctx: ObservedToolContext) => Promise<unknown>;
  const run = async (input: unknown, toolCtx: ObservedToolContext): Promise<unknown> => {
    const key = toolCtx.idempotencyKey;
    if (key === undefined) return originalRun.call(tool, input, toolCtx);
    return life.call(async () => {
      const call = {
        node: `${nodeLabel(dagId, nodeId, namespace)} tool '${tool.name}'`,
        key,
        read: false,
      };
      calls.push(call);
      const observed = new Proxy(toolCtx as object, {
        get: (target, property, receiver) => {
          if (property === "idempotencyKey") call.read = true;
          return Reflect.get(target, property, receiver);
        },
      }) as ObservedToolContext;
      return originalRun.call(tool, input, observed);
    });
  };
  // Preserve the tool's prototype (a class tool's getters and `this`) and its
  // own descriptors while replacing only `run`.
  const wrapped: AnyToolDef = Object.create(
    Object.getPrototypeOf(tool),
    Object.getOwnPropertyDescriptors(tool),
  );
  Object.defineProperty(wrapped, "run", {
    value: run,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return wrapped;
};

/** Wrap the request's tools so a tool's idempotency key is watched like a node's. */
const watchToolRequest = <O>(
  req: SendWithToolsRequest<O>,
  dagId: string,
  namespace: string | undefined,
  life: Lifeline,
  calls: KeyedCall[],
): SendWithToolsRequest<O> => ({
  ...req,
  tools: req.tools.map((tool) => watchTool(tool, dagId, req.nodeId, namespace, life, calls)),
});

/** Wrap the LLM client in a scenario so its tool calls are observed. */
const watchLlm = (
  llm: LlmClient,
  dagId: string,
  life: Lifeline,
  calls: KeyedCall[],
): LlmClient => ({
  ...(llm.provider === undefined ? {} : { provider: llm.provider }),
  sendStructured: (req) => llm.sendStructured(req),
  sendWithTools: (req, ctx) => llm.sendWithTools(
    watchToolRequest(req, dagId, ctx.idempotencyNamespace, life, calls),
    ctx,
  ),
});

/** Start, or resume, the scenario's run in a new process over `store`. */
const start = (
  scenario: CrashScenario,
  store: DurableStore,
  dieAt?: CrashSite,
): { readonly life: Lifeline; readonly run: Promise<Result<unknown, FrameworkError>> } => {
  const life = createLifeline(dieAt);
  const { jobLike, checkpointer, freshnessIndex } = storesOf(store, life);
  const dag = replaceNodes(store.dag, watchCalls(life, store.calls));
  if (!dag.ok) return { life, run: Promise.resolve(dag) };
  const baseCapabilities = scenario.capabilities;
  const llm = baseCapabilities?.llm;
  const observedLlm = llm === undefined || llm === null
    ? undefined
    : watchLlm(llm, store.dag.id, life, store.calls);
  const ctx = makeNodeContext({
    runId: RUN_ID,
    dagId: store.dag.id,
    logger: scenario.logger ?? { warn: () => {}, error: () => {} },
    capabilities: {
      ...baseCapabilities,
      checkpointer,
      ...(observedLlm === undefined ? {} : { llm: observedLlm }),
    },
  });
  const review = scenario.onHumanReview;
  const run = runDag<unknown, unknown>(dag.value, scenario.input, ctx, {
    jobLike,
    freshnessIndex,
    ...(review !== undefined ? { onHumanReview: async (req) => review(req) } : {}),
  });
  return { life, run };
};

/** Run to the end, from wherever `store` left off. */
export const runProcess = async (
  scenario: CrashScenario,
  store: DurableStore,
): Promise<{ readonly result: Result<unknown, FrameworkError>; readonly writes: number }> => {
  const { life, run } = start(scenario, store);
  return { result: await run, writes: life.writes() };
};

export type KilledProcess =
  /** `settled` is false when a node call was still running a second later. */
  | { readonly kind: "died"; readonly at: CrashPoint; readonly settled: boolean }
  /** The run ended before it got to `dieAt`. */
  | { readonly kind: "ended"; readonly result: Result<unknown, FrameworkError> };

/** Run until `dieAt`, and let the node calls that had started end. */
export const killProcess = async (
  scenario: CrashScenario,
  store: DurableStore,
  dieAt: CrashSite,
): Promise<KilledProcess> => {
  const { life, run } = start(scenario, store, dieAt);
  return Promise.race([
    life.death.then(async (at): Promise<KilledProcess> => ({ kind: "died", at, settled: await life.settle() })),
    run.then((result): KilledProcess => ({ kind: "ended", result })),
  ]);
};
