// Observer crash isolation — verifies that a throwing observer does not
// prevent a DAG run from completing successfully.

import { describe, it, expect } from "bun:test";
import type { RunId, DagId } from "../types/ids.js";
import type { RunStartEvent } from "../types/events.js";
import { dispatchEvent } from "../observer/dispatch.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import { z } from "zod";
import { ok } from "../types/result.js";
import type { NodeContext } from "../types/node.js";
import type { Observer } from "../observer/observer.js";
import { runDag } from "../executor/run-dag.js";
import { defineDag } from "../executor/define-dag.js";
import { createTransformNode } from "../nodes/transform.js";
import { DAG_INPUT } from "../types/ids.js";
import { testNodeContext } from "./_context-factories.js";

const mkCtx = (observer: Observer): NodeContext =>
  testNodeContext({
    runId: "crash-test-run" as RunId,
    dagId: "crash-test-dag" as DagId,
    observer,
  });

describe("Observer crash isolation", () => {
  it("DAG run completes despite observer throwing on every event", async () => {
    const throwingObserver: Observer = {
      observe: () => { throw new Error("observer exploded"); },
    };

    const nodeA = createTransformNode({
      id: "a",
      inputSchema: z.object({ x: z.number() }),
      outputSchema: z.number(),
      transform: (input) => ok(input.x * 2),
    });

    const dag = defineDag({
      id: "crash-dag",
      nodes: { a: nodeA },
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
    });

    const ctx = mkCtx(throwingObserver);
    const result = await runDag(dag, { x: 5 }, ctx);

    // Observer crashes must NOT prevent the run from producing a result
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe(10); // 5*2
    }
  });

  it("multi-node DAG completes with throwing observer (sequential waves)", async () => {
    const throwingObserver: Observer = {
      observe: () => { throw new Error("observer exploded"); },
    };

    // Two nodes in the same wave (no edges) — proves wave execution survives
    const nodeA = createTransformNode({
      id: "a",
      inputSchema: z.object({ x: z.number() }),
      outputSchema: z.number(),
      transform: (input) => ok(input.x * 2),
    });

    const nodeB = createTransformNode({
      id: "b",
      inputSchema: z.object({ x: z.number() }),
      outputSchema: z.number(),
      transform: (input) => ok(input.x + 100),
    });

    const dag = defineDag({
      id: "multi-crash-dag",
      nodes: { a: nodeA, b: nodeB },
      edges: [{ from: DAG_INPUT, to: "a" }, { from: DAG_INPUT, to: "b" }],
      outputNodeId: "b",
    });

    const ctx = mkCtx(throwingObserver);
    const result = await runDag(dag, { x: 4 }, ctx);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe(104); // 4 + 100
    }
  });

  it("DAG run completes when observer returns a rejecting promise", async () => {
    const asyncThrowingObserver: Observer = {
      observe: () => {
        // Return a thenable (violates void signature) — dispatchEvent should catch the rejection
        return Promise.reject(new Error("async observer exploded")) as unknown as void;
      },
    };

    const nodeA = createTransformNode({
      id: "a",
      inputSchema: z.object({ x: z.number() }),
      outputSchema: z.number(),
      transform: (input) => ok(input.x + 10),
    });

    const dag = defineDag({
      id: "async-crash-dag",
      nodes: { a: nodeA },
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
    });

    const ctx = mkCtx(asyncThrowingObserver);
    const result = await runDag(dag, { x: 3 }, ctx);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe(13);
    }
  });

  it("under OBSERVER_STRICT=1 a rejecting async observer neither rethrows nor escapes, and is logged", async () => {
    const previousStrict = process.env.OBSERVER_STRICT;
    process.env.OBSERVER_STRICT = "1";
    const logged: unknown[][] = [];
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => { logged.push(args); },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const event: RunStartEvent = {
        type: "run-start",
        runId: "strict-run" as RunId,
        dagId: "strict-dag" as DagId,
        timestamp: new Date(),
      };
      const asyncThrowingObserver: Observer = {
        observe: () => Promise.reject(new Error("async observer exploded")) as unknown as void,
      };

      expect(() => dispatchEvent(asyncThrowingObserver, event)).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(unhandled).toEqual([]);
      expect(logged).toHaveLength(1);
      expect(String(logged[0]![0])).toContain("async observe() rejected for run-start");
      expect(String(logged[0]![1])).toContain("async observer exploded");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      __resetFrameworkLogger();
      if (previousStrict === undefined) delete process.env.OBSERVER_STRICT;
      else process.env.OBSERVER_STRICT = previousStrict;
    }
  });
});
