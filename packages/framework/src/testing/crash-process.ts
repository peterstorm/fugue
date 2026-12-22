// One simulated worker process over stores that outlive it (ADR-0119). The
// process can die at any durable write; a second one over the same store resumes.

import type { DagPhase, DagMachineContextPersisted, HumanAction } from "../dag-runtime/types.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { InMemoryFreshnessIndex, type FreshnessIndex } from "../dag-runtime/freshness-check.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { InMemoryCheckpointer, type Checkpointer } from "../checkpoint/checkpointer.js";
import "../checkpoint/capability.js";
import { runDag } from "../executor/run-dag.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { recordFromNodeArray, validateDagShape } from "../shared/validate-dag.js";
import { fromJson, toJson } from "../state-machine/serialize.js";
import type { JobLike } from "../state-machine/types.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { NodeContext, NodeContextInit } from "../types/node.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { type Result, ok } from "../types/result.js";

/** Where a process died: just before or just after its `write`-th durable write, counted from 1. */
export interface CrashPoint {
  readonly when: "before" | "after";
  readonly write: number;
  /** What that write stores, e.g. `state running` or `item 2 of map 'fan'`. */
  readonly step: string;
}

export interface CrashScenario {
  readonly dag: DagDef;
  readonly input: unknown;
  /** Fakes for what the nodes require. The kit provides `checkpointer` itself. */
  readonly capabilities?: NodeContextInit["capabilities"];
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
  /** Whether the node read `ctx.idempotencyKey`. */
  readonly read: boolean;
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

type DagNode = DagDef["nodes"][number];
type CallableNode = Exclude<DagNode, { readonly kind: "map" }>;

/** The same DAG with every callable node, those of mapped children included, replaced. */
const mapNodes = (dag: DagDef, replace: (node: CallableNode, dagId: string) => DagNode): Result<DagDef, FrameworkError> => {
  const nodes: DagNode[] = [];
  for (const node of dag.nodes) {
    if (node.kind !== "map") {
      nodes.push(replace(node, dag.id));
      continue;
    }
    const child = mapNodes(node.mapping.child, replace);
    if (!child.ok) return child;
    nodes.push({ ...node, mapping: { ...node.mapping, child: child.value } });
  }
  return validateDagShape({ ...dag, nodes: recordFromNodeArray(nodes) }, dag.provenance);
};

export const createDurableStore = ({ dag: authored, input, capabilities }: CrashScenario): Result<DurableStore, FrameworkError> => {
  // Retries keep their number and lose their delays.
  const prepared = mapNodes(authored, (node) => ({ ...node, retry: { ...node.retry, backoffMs: [0] } }));
  if (!prepared.ok) return prepared;
  const dag = prepared.value;
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) return compiled;
  const context: DagMachineContextPersisted =
    persistDagContext(compiled.value.initialContext, dag, capabilities?.prompts ?? null);
  return ok({
    dag,
    job: createInMemoryJob<DagPhase, DagMachineContextPersisted>({ state: compiled.value.initialState, context }),
    checkpointer: new InMemoryCheckpointer(),
    freshnessIndex: new InMemoryFreshnessIndex(),
    calls: [],
  });
};

/**
 * Counts the durable writes of one process and kills it at the chosen one. A
 * dead process does nothing more: whatever it awaits never settles.
 */
const createLifeline = (dieAt: Omit<CrashPoint, "step"> | undefined) => {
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
        const settled = started.then(() => {}, () => {}).finally(() => inFlight.delete(settled));
        inFlight.add(settled);
        return started;
      }),
    /** Bounded, since a call may itself be waiting on a write that never settles. */
    settle: async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, SETTLE_MS); });
      await Promise.race([Promise.all(inFlight), timeout]);
      clearTimeout(timer);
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
    // As the Redis store does: plain JSON, so a Date comes back as a string.
    saveNode: (runId, state, opts) =>
      life.write(`item ${opts?.index ?? "-"} of map '${state.nodeId}'`, () =>
        store.checkpointer.saveNode(runId, { ...state, output: JSON.parse(JSON.stringify(state.output ?? null)) as unknown }, opts)),
  };
  const freshnessIndex: FreshnessIndex = {
    recordWrite: (event) => life.write(`freshness of '${event.nodeId}'`, () => store.freshnessIndex.recordWrite(event)),
    hasRecordedWrite: (identity) => store.freshnessIndex.hasRecordedWrite(identity),
    findConflict: (conditionedOn, sinceMs) => store.freshnessIndex.findConflict(conditionedOn, sinceMs),
  };
  return { jobLike, checkpointer, freshnessIndex };
};

/** Pass a node's calls through `life`, and note what it does with its key. */
const watchCalls = (life: Lifeline, calls: KeyedCall[]) => (node: CallableNode, dagId: string): DagNode => {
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

/** Start, or resume, the scenario's run in a new process over `store`. */
const start = (
  scenario: CrashScenario,
  store: DurableStore,
  dieAt?: Omit<CrashPoint, "step">,
): { readonly life: Lifeline; readonly run: Promise<Result<unknown, FrameworkError>> } => {
  const life = createLifeline(dieAt);
  const { jobLike, checkpointer, freshnessIndex } = storesOf(store, life);
  const dag = mapNodes(store.dag, watchCalls(life, store.calls));
  if (!dag.ok) return { life, run: Promise.resolve(dag) };
  const ctx = makeNodeContext({
    runId: RUN_ID,
    dagId: store.dag.id,
    logger: { warn: () => {}, error: () => {} },
    capabilities: { ...scenario.capabilities, checkpointer },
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

/** Run until `dieAt` and return where that was, or nothing when the run ended before it. */
export const killProcess = async (
  scenario: CrashScenario,
  store: DurableStore,
  dieAt: Omit<CrashPoint, "step">,
): Promise<CrashPoint | undefined> => {
  const { life, run } = start(scenario, store, dieAt);
  const at = await Promise.race([life.death, run.then(() => undefined)]);
  await life.settle();
  return at;
};
