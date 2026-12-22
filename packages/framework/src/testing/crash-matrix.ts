// The crash matrix (ADR-0119): run a DAG once undisturbed, then once more for
// every durable write with the process dying there, resume, and compare.

import { formatFrameworkError } from "../types/errors.js";
import { err, ok, type Result } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { deepJsonEqual, serializeValue } from "../state-machine/serialize.js";
import {
  createDurableStore,
  killProcess,
  runProcess,
  type CrashPoint,
  type CrashScenario,
  type DurableStore,
  type KeyedCall,
} from "./crash-process.js";

export type { CrashPoint, CrashScenario } from "./crash-process.js";

export type CrashFailure =
  /** The undisturbed run failed, so there was nothing to compare with. */
  | { readonly kind: "run-failed"; readonly message: string }
  /** The resumed run failed. */
  | { readonly kind: "resume-failed"; readonly at: CrashPoint; readonly message: string }
  /** The resumed run completed with another output. */
  | { readonly kind: "output-changed"; readonly at: CrashPoint; readonly expected: unknown; readonly actual: unknown }
  /** The node ran again under another key, so its effect happened twice. */
  | { readonly kind: "key-changed"; readonly at: CrashPoint; readonly node: string; readonly keys: readonly string[] }
  /** The node declares a key and never read it, so nothing can deduplicate its effect. */
  | { readonly kind: "key-unused"; readonly node: string }
  /** The scenario's own `check` threw; without `at`, already for the undisturbed run. */
  | { readonly kind: "check-failed"; readonly at?: CrashPoint; readonly message: string };

export interface CrashReport {
  /** How many crashes were tried: two per durable write. */
  readonly crashes: number;
  /** Empty when the DAG survives every one of them. */
  readonly failures: readonly CrashFailure[];
}

/** What a completed run shows. */
interface Observed {
  readonly output: unknown;
  readonly calls: readonly KeyedCall[];
  readonly writes: number;
}

const keysByNode = (calls: readonly KeyedCall[]): ReadonlyMap<string, ReadonlySet<string>> => {
  const keys = new Map<string, Set<string>>();
  for (const { node, key, read } of calls) {
    if (read) keys.set(node, (keys.get(node) ?? new Set()).add(key));
  }
  return keys;
};

/** Every node that used more keys than the undisturbed run did; a reroute may use several there too. */
const changedKeys = (baseline: Observed, actual: Observed, at: CrashPoint): readonly CrashFailure[] => {
  const expected = keysByNode(baseline.calls);
  return [...keysByNode(actual.calls)]
    .filter(([node, keys]) => keys.size > Math.max(1, expected.get(node)?.size ?? 0))
    .map(([node, keys]) => ({ kind: "key-changed", at, node, keys: [...keys] }));
};

const unusedKeys = (calls: readonly KeyedCall[]): readonly CrashFailure[] => {
  const used = keysByNode(calls);
  return [...new Set(calls.map(({ node }) => node))]
    .filter((node) => !used.has(node))
    .map((node) => ({ kind: "key-unused", node }));
};

const compare = (baseline: Observed, actual: Observed, at: CrashPoint): readonly CrashFailure[] => [
  ...(deepJsonEqual(serializeValue(baseline.output), serializeValue(actual.output))
    ? []
    : [{ kind: "output-changed", at, expected: baseline.output, actual: actual.output } as const]),
  ...changedKeys(baseline, actual, at),
];

const checkFakes = async ({ check }: CrashScenario, at?: CrashPoint): Promise<readonly CrashFailure[]> => {
  try {
    await check?.();
    return [];
  } catch (thrown) {
    return [{ kind: "check-failed", ...(at !== undefined ? { at } : {}), message: safeErrorMessage(thrown) }];
  }
};

/** Start or resume a run that nothing kills. */
const complete = async (scenario: CrashScenario, store: DurableStore): Promise<Result<Observed, string>> => {
  const { result, writes } = await runProcess(scenario, store);
  return result.ok
    ? ok({ output: result.value, calls: store.calls, writes })
    : err(formatFrameworkError(result.error));
};

/** Die at `dieAt`, resume, and judge. */
const crashOnce = async (
  setup: () => CrashScenario | Promise<CrashScenario>,
  baseline: Observed,
  dieAt: Omit<CrashPoint, "step">,
): Promise<readonly CrashFailure[]> => {
  const scenario = await setup();
  const store = createDurableStore(scenario);
  if (!store.ok) return [{ kind: "run-failed", message: formatFrameworkError(store.error) }];
  // A run that makes fewer writes than the undisturbed one ends before its crash;
  // what it stored must still lead to the same output.
  const at = (await killProcess(scenario, store.value, dieAt)) ?? { ...dieAt, step: "never reached" };
  const resumed = await complete(scenario, store.value);
  if (!resumed.ok) return [{ kind: "resume-failed", at, message: resumed.error }];
  return [...compare(baseline, resumed.value, at), ...(await checkFakes(scenario, at))];
};

/**
 * Kill the run before and after each of its durable writes, resume it from what
 * was saved, and report every crash the DAG does not survive.
 *
 * `setup` is called for every run and must return fresh fakes that answer the
 * same each time.
 *
 * ```ts
 * const { failures } = await crashMatrix(() => {
 *   const psp = fakePaymentSystem();
 *   return {
 *     dag, input: { invoiceId: "inv-1" }, capabilities: { http: psp.http },
 *     check: () => expect(psp.charges).toHaveLength(1),
 *   };
 * });
 * expect(failures).toEqual([]);
 * ```
 */
export const crashMatrix = async (setup: () => CrashScenario | Promise<CrashScenario>): Promise<CrashReport> => {
  const scenario = await setup();
  const store = createDurableStore(scenario);
  const baseline = store.ok ? await complete(scenario, store.value) : err(formatFrameworkError(store.error));
  if (!baseline.ok) return { crashes: 0, failures: [{ kind: "run-failed", message: baseline.error }] };

  const { calls, writes } = baseline.value;
  const failures: CrashFailure[] = [...unusedKeys(calls), ...(await checkFakes(scenario))];
  for (let write = 1; write <= writes; write++) {
    for (const when of ["before", "after"] as const) {
      failures.push(...(await crashOnce(setup, baseline.value, { when, write })));
    }
  }
  return { crashes: writes * 2, failures };
};
