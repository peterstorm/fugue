/**
 * Dedicated tests for tool-use-loop.ts — provider-agnostic iteration control.
 * Tests: deadline enforcement, iteration limits, abort propagation, token
 * accumulation, final-answer parsing, schema validation failures.
 */

import { describe, test, expect } from "bun:test";
import { tokensOnly } from "../types/token-usage.js";
import { toolUseLoop, type ToolLoopProvider } from "../llm/tool-use-loop.js";
import { toolName } from "../llm/tools.js";
import { z } from "zod";
import { ok, err } from "../types/result.js";
import { N } from "./_id-helpers.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { NodeContext } from "../types/node.js";
import { stubLlmClient } from "./_llm-mocks.js";
import { setFrameworkLogger, __resetFrameworkLogger } from "../logger.js";
import { withToolLoopTurnMeter, type ToolLoopTurnMeter } from "../llm/tool-turn-meter.js";

const schema = z.object({ answer: z.string() });

const makeCtx = () =>
  makeNodeContext({ runId: "test-run", dagId: "test-dag", llm: stubLlmClient });

/** Create a simple provider that returns a final answer on the first call. */
const immediateProvider = (text: string): ToolLoopProvider => ({
  call: async () => ok({ toolCalls: [], textContent: text, ...tokensOnly(10, 20) }),
  appendToolResults: () => {},
});

/** Provider that calls tools for N turns then returns a final answer. */
const multiTurnProvider = (turns: number, finalText: string): ToolLoopProvider => {
  let callCount = 0;
  return {
    call: async () => {
      callCount++;
      if (callCount > turns) {
        return ok({ toolCalls: [], textContent: finalText, ...tokensOnly(5, 10) });
      }
      return ok({
        toolCalls: [{ id: `call-${callCount}`, name: "test_tool", input: {} }],
        textContent: undefined,
        ...tokensOnly(10, 15),
      });
    },
    appendToolResults: () => {},
  };
};

/** Provider that always returns tool calls (never a final answer). */
const infiniteToolProvider = (): ToolLoopProvider => ({
  call: async () =>
    ok({
      toolCalls: [{ id: "call-loop", name: "tool", input: {} }],
      textContent: undefined,
      ...tokensOnly(5, 5),
    }),
  appendToolResults: () => {},
});

/** Provider that returns an error on a specific turn. */
const errorOnTurn = (errorTurn: number): ToolLoopProvider => {
  let callCount = 0;
  return {
    call: async () => {
      callCount++;
      if (callCount === errorTurn) {
        return err({ kind: "transient", nodeId: N("test"), message: "rate limit" });
      }
      return ok({ toolCalls: [], textContent: '{"answer":"ok"}', ...tokensOnly(5, 5) });
    },
    appendToolResults: () => {},
  };
};

const someTool = {
  name: toolName("tool"), description: "t", inputSchema: z.object({}), outputSchema: z.string(), sideEffects: { kind: "none" as const }, run: async () => ok("r"),
};

const fiveTurns = { nodeId: N("n1"), model: "m", schema, tools: [someTool], maxIterations: 5 };

describe("toolUseLoop", () => {
  test("hostile tool-name validation failures remain typed", async () => {
    const hostile = {
      get message(): never { throw new Error("message getter escaped"); },
      [Symbol.toPrimitive](): never { throw new Error("coercion escaped"); },
    };
    const tools = [{
      get name(): never { throw hostile; },
    }] as never;

    const result = await toolUseLoop(
      immediateProvider('{"answer":"unreachable"}'),
      { nodeId: N("n1"), model: "m", schema, tools, maxIterations: 1 },
      makeCtx(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
      if (result.error.kind === "validation") expect(typeof result.error.message).toBe("string");
    }
  });

  test("immediate final answer — parses JSON and validates schema", async () => {
    const result = await toolUseLoop(
      immediateProvider('{"answer":"hello"}'),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.output).toEqual({ answer: "hello" });
      expect(result.value.tokensIn).toBe(10);
      expect(result.value.tokensOut).toBe(20);
    }
  });

  test("strips code fences from final answer", async () => {
    const result = await toolUseLoop(
      immediateProvider('```json\n{"answer":"fenced"}\n```'),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.output).toEqual({ answer: "fenced" });
  });

  test("a tool that does not say what a repeat does is refused before the model is asked", async () => {
    let asked = 0;
    const provider: ToolLoopProvider = { ...infiniteToolProvider(), call: async () => { asked++; throw new Error("asked"); } };
    const undeclared = { ...someTool, sideEffects: { kind: "writes", resource: "db" } as never };
    const result = await toolUseLoop(provider, { ...fiveTurns, tools: [undeclared] }, makeCtx());
    expect(result).toMatchObject({ ok: false, error: { kind: "validation", message: expect.stringContaining("runs twice") } });
    expect(asked).toBe(0);
  });

  test("iteration limit exhausted → non-retriable error, carrying accumulated usage", async () => {
    const result = await toolUseLoop(
      infiniteToolProvider(), // 5 in / 5 out per turn
      { ...fiveTurns, maxIterations: 3 },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("iteration limit");
        // FR-001: tokens burned across all 3 turns are attributed on the Err.
        expect(result.error.usage).toEqual({ ...tokensOnly(15, 15) });
      }
    }
  });

  test("deadline enforcement with injectable clock", async () => {
    let time = 1000;
    const nowFn = () => time;

    // Provider that advances time by 500ms each call
    const provider: ToolLoopProvider = {
      call: async () => {
        time += 500;
        return ok({
          toolCalls: [{ id: "c", name: "tool", input: {} }],
          textContent: undefined,
          ...tokensOnly(1, 1),
        });
      },
      appendToolResults: () => {},
    };

    const result = await toolUseLoop(
      provider,
      {
        ...fiveTurns,
        maxIterations: 100,
        deadlineMs: 1200, // deadline at time 2200
        now: nowFn,
      },
      makeCtx(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.message).toContain("deadline");
      }
    }
  });

  test("abort signal propagation", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await toolUseLoop(
      immediateProvider('{"answer":"x"}'),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5, signal: controller.signal },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("aborted");
  });

  test("token accumulation across multiple turns", async () => {
    const result = await toolUseLoop(
      multiTurnProvider(3, '{"answer":"done"}'),
      {
        nodeId: N("n1"),
        model: "m",
        schema,
        tools: [{ name: toolName("test_tool"), description: "t", inputSchema: z.object({}), outputSchema: z.string(), sideEffects: { kind: "none" }, run: async () => ok("result") }],
        maxIterations: 10,
      },
      makeCtx(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 3 tool turns: 10 + 10 + 10 = 30 in, 15 + 15 + 15 = 45 out
      // 1 final turn: 5 in, 10 out
      expect(result.value.tokensIn).toBe(35);
      expect(result.value.tokensOut).toBe(55);
    }
  });

  test("invalid JSON in final answer → llm-output-invalid carrying the turn's usage", async () => {
    const result = await toolUseLoop(
      immediateProvider("not json at all"),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("llm-output-invalid");
      if (result.error.kind === "llm-output-invalid") {
        expect(result.error.message).toContain("Not valid JSON");
        expect(result.error.usage).toEqual({ ...tokensOnly(10, 20) });
      }
    }
  });

  test("schema validation failure → llm-output-invalid carrying the turn's usage", async () => {
    const result = await toolUseLoop(
      immediateProvider('{"wrong_field": 123}'),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("llm-output-invalid");
      if (result.error.kind === "llm-output-invalid") {
        expect(result.error.message).toContain("Schema validation failed");
        expect(result.error.usage).toEqual({ ...tokensOnly(10, 20) });
      }
    }
  });

  test("provider returns error on first call → propagated", async () => {
    const result = await toolUseLoop(
      errorOnTurn(1),
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      // First-call error consumed no prior turns and the provider reported no
      // own usage → usage stays ABSENT (the errors.ts contract: absent means
      // "no attributable tokens" — never a stamped {0,0} second representation).
      if (result.error.kind === "transient") {
        expect(result.error.usage).toBeUndefined();
      }
    }
  });

  test("mid-loop provider error carries prior-turn accumulated usage (FR-001)", async () => {
    // Turn 1: a tool-call turn that burns 10/15. Turn 2: the provider errors,
    // itself reporting 3/4 partial usage for the in-flight turn.
    let callCount = 0;
    const provider: ToolLoopProvider = {
      call: async () => {
        callCount++;
        if (callCount === 1) {
          return ok({
            toolCalls: [{ id: "c", name: "tool", input: {} }],
            textContent: undefined,
            ...tokensOnly(10, 15),
          });
        }
        return err({
          kind: "transient",
          nodeId: N("n1"),
          message: "rate limit",
          usage: { ...tokensOnly(3, 4) },
        });
      },
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(
      provider,
      fiveTurns,
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "transient") {
      // Prior turn (10/15) + the in-flight turn's own reported usage (3/4).
      expect(result.error.usage).toEqual({ ...tokensOnly(13, 19) });
    }
  });

  test("deadline-exceeded transient carries accumulated usage", async () => {
    let time = 1000;
    const nowFn = () => time;
    const provider: ToolLoopProvider = {
      call: async () => {
        time += 500;
        return ok({
          toolCalls: [{ id: "c", name: "tool", input: {} }],
          textContent: undefined,
          ...tokensOnly(7, 3),
        });
      },
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(
      provider,
      {
        nodeId: N("n1"),
        model: "m",
        schema,
        tools: [someTool],
        maxIterations: 10,
        deadlineMs: 700,
        now: nowFn,
      },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "transient") {
      // deadline=1700: turn0 (1000<1700) burns 7/3 →1500; turn1 (1500<1700)
      // burns 7/3 →2000; turn2 check 2000>=1700 trips. Two turns completed.
      expect(result.error.usage).toEqual({ ...tokensOnly(14, 6) });
    }
  });

  test("final turn with no text content → retriable error", async () => {
    const provider: ToolLoopProvider = {
      call: async () => ok({ toolCalls: [], textContent: undefined, ...tokensOnly(1, 1) }),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(
      provider,
      { nodeId: N("n1"), model: "m", schema, tools: [], maxIterations: 5 },
      makeCtx(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.message).toContain("no text content");
      }
    }
  });

  test("llm.usage-unattributed warning carries nodeId/runId/dagId correlation (A6)", async () => {
    // A `validation` error has no `usage` channel — tokens burned by prior
    // turns surface via the structured warning instead, and the warning MUST
    // carry the correlation triple so the burned tokens are joinable to a run.
    const warns: { msg: string; data: Record<string, unknown> }[] = [];
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: (msg, ...args) => warns.push({ msg, data: (args[0] ?? {}) as Record<string, unknown> }),
      error: () => {},
    });
    try {
      let calls = 0;
      const provider: ToolLoopProvider = {
        call: async () => {
          calls++;
          if (calls === 1) {
            // Turn 1 burns 10/15 across a tool-call turn.
            return ok({
              toolCalls: [{ id: "c", name: "tool", input: {} }],
              textContent: undefined,
              ...tokensOnly(10, 15),
            });
          }
          // Turn 2 fails with a kind that cannot carry usage.
          return err({ kind: "validation", nodeId: N("n1"), message: "bad tool schema" });
        },
        appendToolResults: () => {},
      };
      const result = await toolUseLoop(
        provider,
        fiveTurns,
        makeCtx(),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("validation");

      const w = warns.find((x) => x.msg === "llm.usage-unattributed");
      expect(w).toBeDefined();
      expect(w?.data.errorKind).toBe("validation");
      expect(w?.data.tokensIn).toBe(10);
      expect(w?.data.tokensOut).toBe(15);
      // The correlation triple — without these the burned tokens are unjoinable.
      expect(w?.data.nodeId).toBe("n1");
      expect(w?.data.runId).toBe("test-run");
      expect(w?.data.dagId).toBe("test-dag");
    } finally {
      __resetFrameworkLogger();
    }
  });

  test("throwing usage diagnostics preserve the original validation Result", async () => {
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => { throw new Error("logger transport failed"); },
      error: () => {},
    });
    try {
      let calls = 0;
      const provider: ToolLoopProvider = {
        call: async () => {
          calls += 1;
          return calls === 1
            ? ok({
                toolCalls: [{ id: "c", name: "tool", input: {} }],
                textContent: undefined,
                ...tokensOnly(10, 15),
              })
            : err({ kind: "validation", nodeId: N("n1"), message: "bad schema" });
        },
        appendToolResults: () => {},
      };

      const result = await toolUseLoop(
        provider,
        {
          nodeId: N("n1"),
          model: "m",
          schema,
          tools: [someTool],
          maxIterations: 3,
        },
        makeCtx(),
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("validation");
    } finally {
      __resetFrameworkLogger();
    }
  });

  test("a hostile tool-dispatch throw remains a typed non-retriable error", async () => {
    const hostile = {
      [Symbol.toPrimitive](): never { throw new Error("coercion escaped"); },
      toString(): never { throw new Error("toString escaped"); },
    };
    const base = makeCtx();
    const hostileCtx = {
      ...base,
      get llm(): never { throw hostile; },
    } as NodeContext;
    const provider: ToolLoopProvider = {
      call: async () => ok({
        toolCalls: [{ id: "c", name: "tool", input: {} }],
        textContent: undefined,
        ...tokensOnly(4, 6),
      }),
      appendToolResults: () => {},
    };

    const result = await toolUseLoop(
      provider,
      {
        nodeId: N("n1"),
        model: "m",
        schema,
        tools: [someTool],
        maxIterations: 2,
      },
      hostileCtx,
    );

    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "node-crash") {
      expect(result.error.retriability).toBe("non-retriable");
      expect(result.error.message).toContain("tool dispatch threw");
      expect(result.error.usage).toEqual({ ...tokensOnly(4, 6) });
    }
  });

  test("appendToolResults failures are typed after tool side effects", async () => {
    let providerCalls = 0;
    let toolCalls = 0;
    const provider: ToolLoopProvider = {
      call: async () => {
        providerCalls += 1;
        return ok({
          toolCalls: [{ id: "c", name: "tool", input: {} }],
          textContent: undefined,
          ...tokensOnly(7, 9),
        });
      },
      appendToolResults: () => { throw new Error("conversation serialization failed"); },
    };

    const result = await toolUseLoop(
      provider,
      {
        nodeId: N("n1"),
        model: "m",
        schema,
        tools: [{
          name: toolName("tool"),
          description: "t",
          inputSchema: z.object({}),
          outputSchema: z.string(),
          sideEffects: { kind: "none" },
          run: async () => { toolCalls += 1; return ok("r"); },
        }],
        maxIterations: 3,
      },
      makeCtx(),
    );

    expect(providerCalls).toBe(1);
    expect(toolCalls).toBe(1);
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "node-crash") {
      expect(result.error.retriability).toBe("non-retriable");
      expect(result.error.message).toContain("provider.appendToolResults threw");
      expect(result.error.usage).toEqual({ ...tokensOnly(7, 9) });
    }
  });

  test("tool dispatch throw (ctx without llm) → non-retriable node-crash carrying accumulated usage", async () => {
    // `asToolContext` (tool-dispatch.ts) throws when ctx.llm is null — the node
    // forgot `requires: ["llm"]`. The loop fences `dispatchToolCallsWithSpans`
    // in try/catch: the throw must surface as a typed err (not an escaping
    // exception), non-retriable (authoring errors are deterministic), and the
    // tokens burned producing the tool calls must still ride the error's
    // `usage` channel (FR-001).
    const provider: ToolLoopProvider = {
      call: async () =>
        ok({
          toolCalls: [{ id: "c1", name: "tool", input: {} }],
          textContent: undefined,
          ...tokensOnly(10, 15),
        }),
      appendToolResults: () => {},
    };
    // NodeContext WITHOUT llm — makeNodeContext defaults the capability to null.
    const ctxWithoutLlm = makeNodeContext({ runId: "test-run", dagId: "test-dag" });

    const result = await toolUseLoop(
      provider,
      fiveTurns,
      ctxWithoutLlm,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toContain("tool dispatch threw");
        // The turn that produced the tool calls completed before the throw —
        // its 10/15 are accumulated and attributed on the Err.
        expect(result.error.usage).toEqual({ ...tokensOnly(10, 15) });
      }
    }
  });

  test("thinking content from last turn is preserved", async () => {
    let callCount = 0;
    const provider: ToolLoopProvider = {
      call: async () => {
        callCount++;
        if (callCount === 1) {
          return ok({ toolCalls: [{ id: "c", name: "tool", input: {} }], textContent: undefined, ...tokensOnly(1, 1), thinking: "step 1" });
        }
        return ok({ toolCalls: [], textContent: '{"answer":"done"}', ...tokensOnly(1, 1), thinking: "final thought" });
      },
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(
      provider,
      fiveTurns,
      makeCtx(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.thinking).toBe("final thought");
  });

  test("thinking of an earlier turn is kept when the last turn has none", async () => {
    const turns = [
      ok({ toolCalls: [{ id: "c", name: "tool", input: {} }], textContent: undefined, ...tokensOnly(1, 1), thinking: "step 1" }),
      ok({ toolCalls: [], textContent: '{"answer":"done"}', ...tokensOnly(1, 1), thinking: undefined }),
    ];
    const provider: ToolLoopProvider = {
      call: async (turn) => turns[turn] ?? err({ kind: "aborted", reason: "signal" }),
      appendToolResults: () => {},
    };
    expect(await toolUseLoop(provider, fiveTurns, makeCtx())).toMatchObject({ ok: true, value: { thinking: "step 1" } });
  });

  test("a schema whose own code throws → node-crash that keeps the usage", async () => {
    const throwing = schema.transform((): { answer: string } => {
      throw new Error("author bug");
    });
    const result = await toolUseLoop(immediateProvider('{"answer":"x"}'), { ...fiveTurns, schema: throwing }, makeCtx());
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "node-crash", message: "Schema validation threw: author bug", usage: tokensOnly(10, 20) },
    });
  });
});

describe("toolUseLoop — per-turn usage, deadlines and the turn meter", () => {
  const toolCallTurn = (tokensIn: number, tokensOut: number) => ok({
    toolCalls: [{ id: "c", name: "tool", input: {} }],
    textContent: undefined,
    ...tokensOnly(tokensIn, tokensOut),
  });
  const finalTurn = (text: string, tokensIn: number, tokensOut: number) => ok({
    toolCalls: [],
    textContent: text,
    ...tokensOnly(tokensIn, tokensOut),
  });

  test("records each turn's own usage in turns", async () => {
    let call = 0;
    const provider: ToolLoopProvider = {
      call: async () => (++call === 1 ? toolCallTurn(10, 2) : finalTurn('{"answer":"x"}', 30, 5)),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, { ...fiveTurns, maxIterations: 3 }, makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.tokensIn).toBe(40);
      expect(result.value.tokensOut).toBe(7);
      expect(result.value.turns).toEqual([{ ...tokensOnly(10, 2) }, { ...tokensOnly(30, 5) }]);
    }
  });

  test("passes the remaining loop time to each provider turn", async () => {
    let time = 1000;
    const seen: (number | undefined)[] = [];
    let call = 0;
    const provider: ToolLoopProvider = {
      call: async (_turn, options) => {
        seen.push(options.remainingMs);
        time += 300;
        return ++call === 3 ? finalTurn('{"answer":"x"}', 1, 1) : toolCallTurn(1, 1);
      },
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, {
      ...fiveTurns,
      maxIterations: 5,
      deadlineMs: 1200,
      now: () => time,
    }, makeCtx());
    expect(result.ok).toBe(true);
    expect(seen).toEqual([1200, 900, 600]);
  });

  test("ends a tool dispatch that outlives the loop deadline, and hands the tool an aborted signal", async () => {
    let seenSignal: AbortSignal | undefined;
    const hangs = {
      name: toolName("hang"),
      description: "never settles",
      inputSchema: z.object({}),
      outputSchema: z.string(),
      sideEffects: { kind: "none" as const },
      run: async (_input: unknown, ctx: { readonly signal?: AbortSignal | undefined }): Promise<string> => {
        seenSignal = ctx.signal;
        return new Promise<string>(() => {});
      },
    };
    const provider: ToolLoopProvider = {
      call: async () => ok({
        toolCalls: [{ id: "c", name: "hang", input: {} }],
        textContent: undefined,
        ...tokensOnly(5, 5),
      }),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, {
      nodeId: N("n1"),
      model: "m",
      schema,
      tools: [hangs as never],
      maxIterations: 3,
      deadlineMs: 25,
    }, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") {
        expect(result.error.message).toBe("Total deadline of 25ms exceeded during tool dispatch");
      }
    }
    expect(seenSignal?.aborted).toBe(true);
  });

  test("settles every turn with the meter, in order, with that turn's usage", async () => {
    const calls: string[] = [];
    const settledUsages: unknown[] = [];
    const meter: ToolLoopTurnMeter = {
      admit: async (turn) => { calls.push(`admit:${turn}`); return ok(undefined); },
      settle: async (turn, outcome) => {
        calls.push(`settle:${turn}:${outcome.outcome}`);
        settledUsages.push(outcome.usage);
        return ok(undefined);
      },
    };
    const ctx = withToolLoopTurnMeter(makeCtx(), meter);
    let call = 0;
    const provider: ToolLoopProvider = {
      call: async () => (++call === 1 ? toolCallTurn(3, 4) : finalTurn('{"answer":"ok"}', 5, 6)),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, { ...fiveTurns, maxIterations: 3 }, ctx);
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["admit:0", "settle:0:success", "admit:1", "settle:1:success"]);
    expect(settledUsages).toEqual([{ ...tokensOnly(3, 4) }, { ...tokensOnly(5, 6) }]);
  });

  test("does not call the provider or settle when the meter refuses admission", async () => {
    let providerCalls = 0;
    let settles = 0;
    const meter: ToolLoopTurnMeter = {
      admit: async () => err({ kind: "transient", nodeId: N("n1"), message: "admission refused" }),
      settle: async () => { settles++; return ok(undefined); },
    };
    const provider: ToolLoopProvider = {
      call: async () => { providerCalls++; return finalTurn('{"answer":"x"}', 1, 1); },
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, fiveTurns, withToolLoopTurnMeter(makeCtx(), meter));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("transient");
      if (result.error.kind === "transient") expect(result.error.message).toBe("admission refused");
    }
    expect(providerCalls).toBe(0);
    expect(settles).toBe(0);
  });

  test("settles a failed provider turn with the error kind and the error's own usage", async () => {
    const settled: { turn: number; outcome: string; usage: unknown }[] = [];
    const meter: ToolLoopTurnMeter = {
      admit: async () => ok(undefined),
      settle: async (turn, outcome) => {
        settled.push({ turn, outcome: outcome.outcome, usage: outcome.usage });
        return ok(undefined);
      },
    };
    const provider: ToolLoopProvider = {
      call: async () => err({ kind: "transient", nodeId: N("n1"), message: "429", usage: tokensOnly(2, 3) }),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, fiveTurns, withToolLoopTurnMeter(makeCtx(), meter));
    expect(result.ok).toBe(false);
    expect(settled).toEqual([{ turn: 0, outcome: "transient", usage: tokensOnly(2, 3) }]);
  });

  test("normalizes the parsed final answer before schema validation", async () => {
    const withOptional = z.object({ answer: z.string(), note: z.string().optional() });
    const provider: ToolLoopProvider = {
      call: async () => ok({ toolCalls: [], textContent: '{"answer":"hi","note":null}', ...tokensOnly(1, 1) }),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, {
      nodeId: N("n1"),
      model: "m",
      schema: withOptional,
      tools: [],
      maxIterations: 1,
      normalizeParsed: (value: unknown) => {
        const record = value as Record<string, unknown>;
        const { note: _note, ...rest } = record;
        return rest;
      },
    }, makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.output).toEqual({ answer: "hi" });
  });

  test("a final answer that is not JSON carries all turns' accumulated usage", async () => {
    let call = 0;
    const provider: ToolLoopProvider = {
      call: async () => (++call === 1 ? toolCallTurn(7, 3) : ok({ toolCalls: [], textContent: "not json", ...tokensOnly(2, 2) })),
      appendToolResults: () => {},
    };
    const result = await toolUseLoop(provider, fiveTurns, makeCtx());
    expect(result).toMatchObject({ ok: false, error: { kind: "llm-output-invalid", usage: tokensOnly(9, 5) } });
  });
});
