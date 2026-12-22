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
  type CrashSite,
  type CrashScenario,
  type DurableStore,
  type KeyedCall,
} from "./crash-process.js";

export type { CrashPoint, CrashScenario, CrashSite } from "./crash-process.js";

export type CrashFailure =
  /** The undisturbed run failed, so there was nothing to compare with. */
  | { readonly kind: "run-failed"; readonly message: string }
  /** The run ended before its crash, so `setup` does not give the same run every time. */
  | { readonly kind: "crash-missed"; readonly at: CrashSite; readonly message: string }
  /** A node call ran on for a second after the crash, so it overlapped the resumed run. */
  | { readonly kind: "call-unsettled"; readonly at: CrashPoint }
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
  /** How many crashes happened: two per durable write, less the missed ones. */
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

type Setup = () => CrashScenario | Promise<CrashScenario>;

const freshRun = async (setup: Setup): Promise<Result<{ readonly scenario: CrashScenario; readonly store: DurableStore }, string>> => {
  const scenario = await setup();
  const store = createDurableStore(scenario);
  return store.ok ? ok({ scenario, store: store.value }) : err(formatFrameworkError(store.error));
};

/** Die at `site`, resume, and judge. */
const crashOnce = async (setup: Setup, baseline: Observed, site: CrashSite): Promise<readonly CrashFailure[]> => {
  const missed = (message: string): readonly CrashFailure[] => [{ kind: "crash-missed", at: site, message }];
  const fresh = await freshRun(setup);
  if (!fresh.ok) return missed(fresh.error);
  const { scenario, store } = fresh.value;
  const end = await killProcess(scenario, store, site);
  if (end.kind === "ended") {
    return missed(end.result.ok ? "the run completed first" : formatFrameworkError(end.result.error));
  }
  const { at, settled } = end;
  const unsettled: readonly CrashFailure[] = settled ? [] : [{ kind: "call-unsettled", at }];
  const resumed = await complete(scenario, store);
  if (!resumed.ok) return [...unsettled, { kind: "resume-failed", at, message: resumed.error }];
  return [...unsettled, ...compare(baseline, resumed.value, at), ...(await checkFakes(scenario, at))];
};

const runFailed = (message: string): CrashReport => ({ crashes: 0, failures: [{ kind: "run-failed", message }] });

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
export const crashMatrix = async (setup: Setup): Promise<CrashReport> => {
  const fresh = await freshRun(setup);
  if (!fresh.ok) return runFailed(fresh.error);
  const { scenario, store } = fresh.value;
  const baseline = await complete(scenario, store);
  if (!baseline.ok) return runFailed(baseline.error);

  const { calls, writes } = baseline.value;
  const failures: CrashFailure[] = [...unusedKeys(calls), ...(await checkFakes(scenario))];
  for (let write = 1; write <= writes; write++) {
    for (const when of ["before", "after"] as const) {
      failures.push(...(await crashOnce(setup, baseline.value, { when, write })));
    }
  }
  const missed = failures.filter(({ kind }) => kind === "crash-missed").length;
  return { crashes: writes * 2 - missed, failures };
};
