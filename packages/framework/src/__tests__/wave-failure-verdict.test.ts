// wave-failure-verdict.test.ts — the wave's park decision as a pure rule
// (AD-13, ADR 0096), tested without dispatching a single node.
//
// `waveFailureVerdict` decides, over a failed wave's failures in wave order and
// the run's park predicate, whether the wave parks or fails and at which node.
// The DAG-level behaviour through `executeWave` stays pinned in
// `dag-park-seam.test.ts`; this file pins the rule itself over every mix.

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { waveFailureVerdict, type NodeFailure, type ParkOn } from "../dag-runtime/park-verdict.js";
import { retriabilityOf, type FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { N } from "./_id-helpers.js";

/** How the predicate treats one node's failure. */
type FailureClass = "parkable" | "refused" | "throws" | "retriable";

const failureOf = (id: string, failureClass: FailureClass): NodeFailure => ({
  nodeId: N(id),
  error:
    failureClass === "retriable"
      ? { kind: "transient", nodeId: N(id), message: `transient at ${id}` }
      : { kind: "validation", nodeId: N(id), message: `hard at ${id}` },
});

/** A predicate that classifies each node's failure by its class, recording every consultation. */
const recordingGuard = (classes: ReadonlyMap<NodeId, FailureClass>) => {
  const consulted: NodeId[] = [];
  const parkOn: ParkOn<FrameworkError> = (error): error is FrameworkError => {
    const nodeId = "nodeId" in error && typeof error.nodeId === "string" ? N(error.nodeId) : N("?");
    consulted.push(nodeId);
    const failureClass = classes.get(nodeId);
    if (failureClass === "throws") throw new Error(`guard defect at ${nodeId}`);
    return failureClass === "parkable";
  };
  return { parkOn, consulted };
};

/** A non-empty wave of distinct nodes s0…sN-1, each with a failure class. */
const waveArb = fc
  .array(fc.constantFrom<FailureClass>("parkable", "refused", "throws", "retriable"), { minLength: 1, maxLength: 6 })
  .map((classes) => classes.map((failureClass, index) => ({ id: `s${index}`, failureClass })));

const nonEmpty = <T>(items: readonly T[]): readonly [T, ...T[]] => {
  const [first, ...rest] = items;
  if (first === undefined) throw new Error("the generator yields non-empty waves");
  return [first, ...rest];
};

describe("waveFailureVerdict — property over every mix of failures", () => {
  it("parks only when every failure is parkable; otherwise fails at the first hard failure, consulting the guard only up to it", async () => {
    await fc.assert(
      fc.property(waveArb, (wave) => {
        const failures = nonEmpty(wave.map(({ id, failureClass }) => failureOf(id, failureClass)));
        const { parkOn, consulted } = recordingGuard(new Map(wave.map(({ id, failureClass }) => [N(id), failureClass])));
        const ids = failures.map((failure) => failure.nodeId);

        const verdict = waveFailureVerdict(failures, parkOn);

        // Every other failed node is co-failed, in wave order.
        expect(verdict.coFailedNodeIds).toEqual(ids.filter((id) => id !== verdict.primary.nodeId));

        const firstHard = wave.findIndex(({ failureClass }) => failureClass !== "parkable" && failureClass !== "retriable");
        const firstRetriable = wave.findIndex(({ failureClass }) => failureClass === "retriable");
        if (firstHard === -1 && firstRetriable === -1) {
          expect(verdict.kind).toBe("park");
          expect(verdict.primary).toEqual(failures[0]);
          expect(consulted).toEqual(ids);
          return;
        }
        const primaryIndex = firstHard === -1 ? firstRetriable : firstHard;
        expect(verdict.kind).toBe("fail");
        expect(verdict.primary.nodeId).toBe(ids[primaryIndex]!);
        const hardClass = wave[primaryIndex]?.failureClass;
        if (hardClass === "throws") {
          expect(verdict.primary.error).toMatchObject({ kind: "node-crash", nodeId: ids[primaryIndex] });
          expect(retriabilityOf(verdict.primary.error)).toBe("non-retriable");
        } else {
          expect(verdict.primary.error).toBe(failures[primaryIndex]!.error);
        }
        // The guard sees the non-retriable failures up to and including the first hard one,
        // or every parkable failure when only retriable failures fail the wave.
        const seen = firstHard === -1
          ? wave.filter(({ failureClass }) => failureClass !== "retriable")
          : wave.slice(0, firstHard + 1).filter(({ failureClass }) => failureClass !== "retriable");
        expect(consulted).toEqual(seen.map(({ id }) => N(id)));
      }),
      { numRuns: 300 },
    );
  });
});

describe("waveFailureVerdict — examples", () => {
  it("without a predicate nothing parks: the first failure in wave order is primary", () => {
    const failures = nonEmpty([failureOf("a", "parkable"), failureOf("b", "parkable")]);
    expect(waveFailureVerdict(failures, undefined)).toEqual({
      kind: "fail",
      primary: failures[0],
      coFailedNodeIds: [N("b")],
    });
  });

  it("a single parkable failure parks with no co-failed nodes", () => {
    const failures = nonEmpty([failureOf("a", "parkable")]);
    const { parkOn } = recordingGuard(new Map([[N("a"), "parkable"]]));
    expect<unknown>(waveFailureVerdict(failures, parkOn)).toEqual({ kind: "park", primary: failures[0], coFailedNodeIds: [] });
  });

  it("a parkable failure before a hard one fails the wave at the hard one, in either order", () => {
    for (const order of [["p", "h"], ["h", "p"]] as const) {
      const failures = nonEmpty(order.map((id) => failureOf(id, id === "p" ? "parkable" : "refused")));
      const { parkOn } = recordingGuard(new Map([[N("p"), "parkable"], [N("h"), "refused"]]));
      const verdict = waveFailureVerdict(failures, parkOn);
      expect(verdict).toMatchObject({ kind: "fail", primary: { nodeId: N("h") }, coFailedNodeIds: [N("p")] });
    }
  });

  it("a throwing guard becomes a non-retriable node-crash naming the guard defect and the failure", () => {
    const failures = nonEmpty([failureOf("a", "throws")]);
    const { parkOn } = recordingGuard(new Map([[N("a"), "throws"]]));
    const verdict = waveFailureVerdict(failures, parkOn);
    expect(verdict.kind).toBe("fail");
    expect(verdict.primary.error).toMatchObject({ kind: "node-crash", nodeId: N("a"), retriability: "non-retriable" });
    const message = verdict.primary.error.kind === "node-crash" ? verdict.primary.error.message : "";
    expect(message).toContain("parkOn threw");
    expect(message).toContain("guard defect at a");
    expect(message).toContain("validation");
  });
});
