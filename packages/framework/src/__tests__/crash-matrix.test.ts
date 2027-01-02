// ADR-0119: the crash matrix passes a DAG that survives every crash and names
// what goes wrong in one that does not.

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { defineDag } from "../executor/index.js";
import { FakeLlmClient, type FakeWithToolsScript } from "../llm/fake-client.js";
import { tool, toolName } from "../llm/tools.js";
import { createFetchNode } from "../nodes/fetch.js";
import { createLlmWithToolsNode } from "../nodes/llm-with-tools.js";
import { createMapNode } from "../nodes/map.js";
import { withHumanReview } from "../nodes/human-review.js";
import { crashMatrix, createFakeHttpCapability, type CrashFailure, type CrashReport, type CrashScenario } from "../testing.js";
import type { HttpCapability } from "../types/http-capability.js";
import { createDurableStore, killProcess } from "../testing/crash-process.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import { DAG_INPUT } from "../types/ids.js";
import { err, ok } from "../types/result.js";
import { resourceName, witness, witnessValue } from "../types/witness.js";
import { N, R } from "./_id-helpers.js";
import { lookupTool } from "./_llm-mocks.js";

// A fault in the kit mostly shows as a run that never ends; a run takes milliseconds.
setDefaultTimeout(1_000);

const Invoice = z.object({ invoiceId: z.string() });
const INVOICE = { invoiceId: "inv-1" };
const PSP = resourceName("psp:charges");

/** A payment system that performs a charge once per key. */
const paymentSystem = () => {
  const charges = new Set<string>();
  return {
    charges,
    charge: (key: string, invoiceId: string) => {
      charges.add(key);
      return ok({ invoiceId });
    },
  };
};
type PaymentSystem = ReturnType<typeof paymentSystem>;

const step = (id: string) => createFetchNode({
  id, inputSchema: Invoice, outputSchema: Invoice, fetch: async (input) => ok(input),
});

const charging = (psp: PaymentSystem, options: { id?: string; key?: () => string; send?: (key: string) => string } = {}) =>
  createFetchNode({
    id: options.id ?? "charge", inputSchema: Invoice, outputSchema: Invoice,
    sideEffects: { kind: "writes", resource: PSP, idempotencyKey: options.key ?? (({ invoiceId }) => invoiceId) },
    fetch: async ({ invoiceId }, ctx) => psp.charge(options.send?.(ctx.idempotencyKey) ?? ctx.idempotencyKey, invoiceId),
  });

type Step = DagDef["nodes"][number];

const line = (nodes: readonly Step[], extra: { defaultRetryLimit?: number } = {}, id = "billing"): DagDef => defineDag({
  id,
  nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
  edges: nodes.map((node, i) => ({ from: i === 0 ? DAG_INPUT : nodes[i - 1]!.id, to: node.id })),
  outputNodeId: nodes.at(-1)!.id,
  ...extra,
});

/** A map that runs `child` for each of `count` equal invoices. */
const fanOver = (child: DagDef, count: number, childConcurrency = 1) => ({
  dag: defineDag({
    id: "payroll",
    nodes: {
      fan: createMapNode({
        id: "fan", inputSchema: z.object({ items: z.array(Invoice) }), outputSchema: z.number(), widthFrom: "items", maxWidth: 10,
        childConcurrency, child, childOutputSchema: Invoice, reduce: (results) => ok(results.length),
      }),
    },
    edges: [{ from: DAG_INPUT, to: "fan" }],
    outputNodeId: "fan",
  }),
  input: { items: Array.from({ length: count }, () => INVOICE) },
});

/** Reads a row's version and writes the next one. */
const conditionedWrite = (): CrashScenario => {
  let stored = 1;
  const row = resourceName("pg:invoices");
  const Row = z.object({ version: z.number() });
  const read = createFetchNode({
    id: "read", inputSchema: Invoice, outputSchema: Row,
    sideEffects: { kind: "reads", resource: row, extractWitness: ({ version }) => witnessValue("version", String(version)) },
    fetch: async () => ok({ version: 1 }),
  });
  const write = createFetchNode({
    id: "write", inputSchema: Row, outputSchema: Row,
    sideEffects: {
      kind: "writes", resource: row, safeToRepeat: "sets version 2",
      extractConditionedOn: ({ version }) => witness("version", row, String(version)),
      extractNewWitness: ({ version }) => witnessValue("version", String(version)),
    },
    fetch: async () => { stored = 2; return ok({ version: 2 }); },
  });
  return {
    dag: defineDag({ id: "update", nodes: { read, write }, edges: [{ from: DAG_INPUT, to: "read" }, { from: "read", to: "write" }], outputNodeId: "write" }),
    input: INVOICE,
    check: () => expect(stored).toBe(2),
  };
};

/** Die before each write in turn: where that was, and whether a map had been stored by then. */
const deathsOf = async (setup: () => CrashScenario) => {
  const deaths: { step: string; mapStored: boolean }[] = [];
  for (let write = 1; ; write++) {
    const scenario = setup();
    const store = createDurableStore(scenario);
    if (!store.ok) throw new Error(store.error.kind);
    const end = await killProcess(scenario, store.value, { when: "before", write });
    if (end.kind === "ended") return deaths;
    await Bun.sleep(1); // what a process that is not quite dead would use
    const loaded = await store.value.checkpointer.load(R("crash-matrix"));
    deaths.push({ step: end.at.step, mapStored: loaded.ok && loaded.value !== null });
  }
};

describe("a process", () => {
  it("can die at every durable write", async () => {
    const steps = async (setup: () => CrashScenario) => new Set((await deathsOf(setup)).map(({ step }) => step));
    expect([...(await steps(conditionedWrite))]).toEqual(["event", "state running", "freshness of 'write'", "state succeeded"]);
    expect([...(await steps(() => fanOver(line([step("load")], {}, "one"), 2)))]).toEqual(
      ["event", "state running", "map start", "item 0 of map 'fan'", "item 1 of map 'fan'", "state succeeded"],
    );
  });

  it("stores nothing once it is dead", async () => {
    const deaths = await deathsOf(() => {
      const { dag, input } = fanOver(line([step("load")], {}, "one"), 2);
      const [fan] = dag.nodes;
      if (fan?.kind !== "map") throw new Error("not a map");
      const both = defineDag({
        id: "two-maps",
        nodes: { left: { ...fan, id: N("left") }, right: { ...fan, id: N("right") }, join: createFetchNode({
          id: "join", inputSchema: z.object({ left: z.number(), right: z.number() }), outputSchema: z.number(),
          fetch: async ({ left, right }) => ok(left + right),
        }) },
        edges: [{ from: DAG_INPUT, to: "left" }, { from: DAG_INPUT, to: "right" }, { from: "left", to: "join" }, { from: "right", to: "join" }],
        outputNodeId: "join",
      });
      return { dag: both, input };
    });
    // The other map was about to make the same write.
    expect(deaths.find(({ step }) => step === "map start")).toEqual({ step: "map start", mapStored: false });
  });
});

const kindsOf = ({ failures }: CrashReport): readonly CrashFailure["kind"][] => [...new Set(failures.map(({ kind }) => kind))];
const first = <K extends CrashFailure["kind"]>({ failures }: CrashReport, kind: K) =>
  failures.find((failure): failure is Extract<CrashFailure, { kind: K }> => failure.kind === kind);

/** Runs `nodes` in a line and expects one charge at the end. */
const billing = (nodes: (psp: PaymentSystem) => readonly Step[]) => (): CrashScenario => {
  const psp = paymentSystem();
  return { dag: line(nodes(psp)), input: INVOICE, check: () => expect(psp.charges.size).toBe(1) };
};

describe("a DAG that survives every crash", () => {
  it("one that sends its key", async () => {
    const report = await crashMatrix(billing((psp) => [step("load"), charging(psp), step("done")]));
    expect(report.failures).toEqual([]);
    expect(report.crashes).toBeGreaterThanOrEqual(12);
  });

  it.each([1, 3])("a map whose items charge, %d at a time", async (childConcurrency) => {
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      return {
        ...fanOver(line([step("load"), charging(psp)], {}, "pay-one"), 4, childConcurrency),
        check: () => expect(psp.charges.size).toBe(4),
      };
    });
    expect(report.failures).toEqual([]);
    expect(report.crashes).toBeGreaterThan(8);
  });

  it("one with a reviewer, who is asked again when the answer was not saved", async () => {
    const asked: number[] = [];
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      const run = asked.push(0) - 1;
      return {
        dag: line([withHumanReview(step("propose"), { prompt: "Charge?" }), charging(psp)]),
        input: INVOICE,
        onHumanReview: () => { asked[run]!++; return { kind: "approve" }; },
        check: () => expect(psp.charges.size).toBe(1),
      };
    });
    expect(report.failures).toEqual([]);
    expect(asked[0]).toBe(1);
    // Again only if it died between the answer and saving it: before and after
    // the event is logged, and before the state is saved. The dead never ask.
    expect(asked.filter((times) => times === 2)).toHaveLength(3);
    expect(Math.max(...asked)).toBe(2);
  });

  it("one whose reviewer sends it back once", async () => {
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      let sentBack = false;
      return {
        dag: line([step("propose"), withHumanReview(charging(psp), { prompt: "Right?" }), step("done")]),
        input: INVOICE,
        onHumanReview: () => {
          if (sentBack) return { kind: "approve" };
          sentBack = true;
          return { kind: "reroute", targetNodeId: N("propose") };
        },
        check: () => expect(psp.charges.size).toBe(1),
      };
    });
    expect(report.failures).toEqual([]);
  });

  it("a map whose calls are in flight when the process dies: they end before it resumes", async () => {
    let overlaps = 0;
    const report = await crashMatrix(() => {
      const running = new Set<string>();
      const slow = createFetchNode({
        id: "slow", inputSchema: Invoice, outputSchema: Invoice,
        sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
        fetch: async (input, ctx) => {
          const key = ctx.idempotencyKey;
          if (running.has(key)) overlaps++;
          running.add(key);
          await Bun.sleep(running.size * 3);
          running.delete(key);
          return ok(input);
        },
      });
      return fanOver(line([slow], {}, "one"), 4, 2);
    });
    expect(report.failures).toEqual([]);
    expect(overlaps).toBe(0);
  });

  it("one that charges for a correction as well: two keys, also without a crash", async () => {
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      let corrected = false;
      const propose = createFetchNode({
        id: "propose", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async () => ok({ invoiceId: corrected ? "inv-2" : "inv-1" }),
      });
      return {
        dag: line([propose, withHumanReview(charging(psp), { prompt: "Right?" })]),
        input: INVOICE,
        onHumanReview: ({ output }) => {
          if (Invoice.parse(output).invoiceId === "inv-2") return { kind: "approve" };
          corrected = true;
          return { kind: "reroute", targetNodeId: N("propose") };
        },
        check: () => expect(psp.charges.size).toBe(2),
      };
    });
    expect(report.failures).toEqual([]);
  });

  it("one whose node calls a fake capability, and logs", async () => {
    const logged: string[] = [];
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      const post = createFetchNode({
        id: "post", inputSchema: Invoice, outputSchema: Invoice, requires: ["http"] as const,
        sideEffects: { kind: "external-call", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
        fetch: async (input, ctx) => {
          ctx.logger.warn("posting");
          return ctx.http.post("https://psp.test", input, { schema: Invoice, headers: { "Idempotency-Key": ctx.idempotencyKey } });
        },
      });
      const http: HttpCapability = {
        ...createFakeHttpCapability({}).client,
        post: async (_url, _body, { schema, headers }) => {
          psp.charge(headers?.["Idempotency-Key"] ?? "none", "inv-1");
          return ok(schema.parse(INVOICE));
        },
      };
      return {
        dag: line([post]), input: INVOICE, capabilities: { http },
        logger: { warn: (message) => { logged.push(String(message)); }, error: () => {} },
        check: () => expect([...psp.charges]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]),
      };
    });
    expect(report.failures).toEqual([]);
    expect(logged).toContain("posting");
  });

  it("a map whose items return nothing", async () => {
    const send = createFetchNode({ id: "send", inputSchema: Invoice, outputSchema: z.void(), fetch: async () => ok(undefined) });
    const fan = createMapNode({
      id: "fan", inputSchema: z.object({ items: z.array(Invoice) }), outputSchema: z.number(), widthFrom: "items", maxWidth: 5,
      child: line([send], {}, "one"), childOutputSchema: z.void(), reduce: (sent) => ok(sent.length),
    });
    const dag = defineDag({ id: "d", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
    expect((await crashMatrix(() => ({ dag, input: { items: [INVOICE, INVOICE] } }))).failures).toEqual([]);
  });

  it("one that hands a Date from node to node, which the job store keeps", async () => {
    const Due = z.object({ due: z.date() });
    const load = createFetchNode({ id: "load", inputSchema: Invoice, outputSchema: Due, fetch: async () => ok({ due: new Date(0) }) });
    const year = createFetchNode({ id: "year", inputSchema: Due, outputSchema: z.number(), fetch: async ({ due }) => ok(due.getUTCFullYear()) });
    const dag = line([load, year]);
    expect((await crashMatrix(() => ({ dag, input: INVOICE }))).failures).toEqual([]);
  });

  it("a map whose child fails once, without waiting for its backoff", async () => {
    const report = await crashMatrix(() => {
      let failed = false;
      const flaky = createFetchNode({
        id: "flaky", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async (input) => {
          if (failed) return ok(input);
          failed = true;
          return err({ kind: "node-crash", nodeId: N("flaky"), retriability: "retriable", message: "timeout" });
        },
      });
      const { dag, input } = fanOver(line([flaky], { defaultRetryLimit: 2 }, "one"), 1);
      return { dag: defineDag({ id: "d", nodes: { fan: dag.nodes[0]! }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan", defaultRetryLimit: 2 }), input };
    });
    expect(report.failures).toEqual([]);
    expect(report.crashes).toBeGreaterThan(0);
  });

  it("one that retries, without waiting for its backoff", async () => {
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      const failure: FrameworkError = { kind: "node-crash", nodeId: N("flaky"), retriability: "retriable", message: "timeout" };
      let calls = 0;
      const flaky = createFetchNode({
        id: "flaky", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async (input) => (++calls === 1 ? err(failure) : ok(input)),
      });
      return {
        dag: line([{ ...flaky, retry: { backoffMs: [60_000] } }, charging(psp)], { defaultRetryLimit: 2 }),
        input: INVOICE,
        check: () => expect(psp.charges.size).toBe(1),
      };
    });
    expect(report.failures).toEqual([]);
  });

  it("one whose write is conditioned on what it read", async () => {
    const report = await crashMatrix(conditionedWrite);
    expect(report.failures).toEqual([]);
  });

  it("any line of steps and charges, in or out of a map", async () => {
    await fc.assert(fc.property(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }), fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
      async (charges, items) => {
        const report = await crashMatrix(() => {
          const psp = paymentSystem();
          const nodes = charges.map((isCharge, i) => (isCharge ? charging(psp, { id: `n${i}` }) : step(`n${i}`)));
          const scenario = items === undefined ? { dag: line(nodes), input: INVOICE } : fanOver(line(nodes, {}, "one"), items, 2);
          return { ...scenario, check: () => expect(psp.charges.size).toBe(charges.filter(Boolean).length * (items ?? 1)) };
        });
        expect(report.failures).toEqual([]);
      },
    ), { numRuns: 25 });
  }, 5_000);
});

describe("a DAG that does not", () => {
  it("never reads its key, also when it runs a tool: the tool's own key does not count for the node", async () => {
    const report = await crashMatrix(() => {
      const look = lookupTool("look", async () => ({ found: true }));
      const charge = createFetchNode({
        id: "charge", inputSchema: Invoice, outputSchema: Invoice, requires: ["llm"] as const,
        sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
        fetch: async (_input, ctx) => {
          const answer = await ctx.llm.sendWithTools({ system: "", user: "", model: "m", tools: [look], schema: Invoice, nodeId: N("charge") }, ctx);
          return answer.ok ? ok(answer.value.output) : answer;
        },
      });
      const llm = new FakeLlmClient(new Map(), {
        withToolsScript: [{ type: "tool_use", calls: [{ id: "c", name: "look", input: { id: "1" } }] }, { type: "final", content: INVOICE }],
      });
      return { dag: line([charge]), input: INVOICE, capabilities: { llm } };
    });
    expect(first(report, "key-unused")?.node).toBe("billing/charge");
  });

  it("never reads its key: nothing can deduplicate the effect", async () => {
    const report = await crashMatrix(() => {
      let charges = 0;
      const charge = createFetchNode({
        id: "charge", inputSchema: Invoice, outputSchema: Invoice,
        sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
        fetch: async (input) => { charges++; return ok(input); },
      });
      return { dag: line([charge]), input: INVOICE, check: () => expect(charges).toBe(1) };
    });
    expect(first(report, "key-unused")?.node).toBe("billing/charge");
    // The charge was made, and the process died before that was saved.
    expect(first(report, "check-failed")?.at).toEqual({ when: "before", write: 3, step: "event" });
  });

  it("reads its key and sends another", async () => {
    let n = 0;
    const report = await crashMatrix(billing((psp) => [charging(psp, { send: () => `attempt-${n++}` })]));
    expect(kindsOf(report)).toEqual(["check-failed"]);
  });

  it("names the attempt, not the command", async () => {
    let n = 0;
    const report = await crashMatrix(billing((psp) => [charging(psp, { key: () => `attempt-${n++}` })]));
    expect(kindsOf(report)).toEqual(["key-changed", "check-failed"]);
    expect(first(report, "key-changed")).toMatchObject({ node: "billing/charge", keys: [expect.any(String), expect.any(String)] });
  });

  it("derives a key inside a map from an answer that is another one next time", async () => {
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      let n = 0;
      const ask = createFetchNode({
        id: "ask-model", inputSchema: Invoice, outputSchema: Invoice, fetch: async () => ok({ invoiceId: `guess-${n++}` }),
      });
      const confirm = createFetchNode({ id: "confirm", inputSchema: Invoice, outputSchema: Invoice, fetch: async () => ok(INVOICE) });
      return fanOver(line([ask, charging(psp), confirm], {}, "pay-one"), 1);
    });
    expect(kindsOf(report)).toEqual(["key-changed"]);
    expect(first(report, "key-changed")?.node).toContain('pay-one/charge for map item [null,"payroll","fan",0]');
  });

  it("calls an insert safe to repeat", async () => {
    const report = await crashMatrix(() => {
      const rows: string[] = [];
      const insert = createFetchNode({
        id: "insert", inputSchema: Invoice, outputSchema: Invoice,
        sideEffects: { kind: "writes", resource: PSP, safeToRepeat: "it is only a row" },
        fetch: async (input) => { rows.push(input.invoiceId); return ok(input); },
      });
      return { dag: line([insert]), input: INVOICE, check: () => expect(rows).toHaveLength(1) };
    });
    expect(kindsOf(report)).toEqual(["check-failed"]);
  });

  it("returns something else when it runs again", async () => {
    const report = await crashMatrix(() => {
      let n = 0;
      const count = createFetchNode({ id: "count", inputSchema: Invoice, outputSchema: z.number(), fetch: async () => ok(++n) });
      return { dag: defineDag({ id: "d", nodes: { count }, edges: [{ from: DAG_INPUT, to: "count" }], outputNodeId: "count" }), input: INVOICE };
    });
    expect(kindsOf(report)).toEqual(["output-changed"]);
    expect(first(report, "output-changed")).toMatchObject({ expected: 1, actual: 2 });
  });

  it("cannot read a finished map item back from JSON", async () => {
    const report = await crashMatrix(() => {
      const Paid = z.object({ at: z.date() });
      const pay = createFetchNode({ id: "pay", inputSchema: Invoice, outputSchema: Paid, fetch: async () => ok({ at: new Date(0) }) });
      const child = defineDag({ id: "one", nodes: { pay }, edges: [{ from: DAG_INPUT, to: "pay" }], outputNodeId: "pay" });
      const fan = createMapNode({
        id: "fan", inputSchema: z.object({ items: z.array(Invoice) }), outputSchema: z.number(), widthFrom: "items", maxWidth: 5,
        child, childOutputSchema: Paid, reduce: (paid) => ok(paid.length),
      });
      return {
        dag: defineDag({ id: "d", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" }),
        input: { items: [INVOICE, INVOICE] },
      };
    });
    expect(kindsOf(report)).toEqual(["resume-failed"]);
    expect(first(report, "resume-failed")?.at).toMatchObject({ when: "after", step: "item 0 of map 'fan'" });
  });

  it("fails without a crash: says so, and tries none", async () => {
    const broken = createFetchNode({
      id: "broken", inputSchema: Invoice, outputSchema: Invoice,
      fetch: async () => err({ kind: "node-crash", nodeId: N("broken"), retriability: "non-retriable", message: "no route" }),
    });
    const report = await crashMatrix(() => ({ dag: line([broken]), input: INVOICE }));
    expect(report).toEqual({ crashes: 0, failures: [{ kind: "run-failed", message: expect.stringContaining("no route") }] });
  });

  it("has a review and nobody to give it", async () => {
    const report = await crashMatrix(() => ({ dag: line([withHumanReview(step("propose"), { prompt: "Right?" })]), input: INVOICE }));
    expect(report.crashes).toBe(0);
    expect(report.failures).toEqual([{ kind: "run-failed", message: expect.stringContaining("onHumanReview") }]);
  });

  it("needed more writes undisturbed than it does now", async () => {
    let runs = 0;
    const report = await crashMatrix(() => {
      let refusals = runs++ === 0 ? 1 : 0;
      const failure: FrameworkError = { kind: "node-crash", nodeId: N("busy"), retriability: "retriable", message: "busy" };
      const busy = createFetchNode({
        id: "busy", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async (input) => (refusals-- > 0 ? err(failure) : ok(input)),
      });
      return { dag: line([busy], { defaultRetryLimit: 2 }), input: INVOICE };
    });
    expect(kindsOf(report)).toEqual(["crash-missed"]);
    expect(first(report, "crash-missed")?.message).toBe("the run completed first");
    expect(report.crashes).toBeGreaterThan(0);
  });

  it("hands on an object whose methods the job store loses", async () => {
    class Money { constructor(readonly cents: number) {} euros() { return this.cents / 100; } }
    const load = createFetchNode({ id: "load", inputSchema: Invoice, outputSchema: z.custom<Money>(() => true), fetch: async () => ok(new Money(100)) });
    const show = createFetchNode({ id: "show", inputSchema: z.custom<Money>(() => true), outputSchema: z.number(), fetch: async (money) => ok(money.euros()) });
    expect(kindsOf(await crashMatrix(() => ({ dag: line([load, show]), input: INVOICE })))).toEqual(["resume-failed"]);
  });

  it("cannot run, from the start or in one run only", async () => {
    const nodes = { a: step("a"), b: step("b"), out: step("out") };
    const base = defineDag({
      id: "cycle", nodes, outputNodeId: "out",
      edges: [{ from: DAG_INPUT, to: "out" }, { from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
    });
    // Forged past `defineDag`'s cycle rejection: the runtime still refuses it.
    const cycle: DagDef = {
      ...base,
      edges: [
        { from: DAG_INPUT, to: N("out"), kind: "unconditional" },
        { from: N("a"), to: N("b"), kind: "unconditional" },
        { from: N("b"), to: N("a"), kind: "unconditional" },
      ],
    };
    const message = expect.stringMatching(/cycl/i);
    expect(await crashMatrix(() => ({ dag: cycle, input: INVOICE }))).toEqual({ crashes: 0, failures: [{ kind: "run-failed", message }] });
    let runs = 0;
    const report = await crashMatrix(() => ({ dag: runs++ === 1 ? cycle : line([step("a")]), input: INVOICE }));
    expect(report.failures).toEqual([{ kind: "crash-missed", at: { when: "before", write: 1 }, message }]);
  });

  it("is still making a call a second after the crash", async () => {
    let runs = 0;
    const report = await crashMatrix(() => {
      // The run that dies before the first item is saved, with the second still out.
      const slow = runs++ === 7;
      let calls = 0;
      const send = createFetchNode({
        id: "send", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async (input) => { if (slow && ++calls === 2) await Bun.sleep(1_200); return ok(input); },
      });
      return fanOver(line([send], {}, "one"), 2, 2);
    });
    expect(report.failures).toEqual([{ kind: "call-unsettled", at: { when: "before", write: 4, step: "item 0 of map 'fan'" } }]);
  }, 4_000);

  it("fails in some runs only: the crash that never came is reported", async () => {
    let runs = 0;
    const report = await crashMatrix(() => {
      const broken = runs++ === 5;
      const load = createFetchNode({
        id: "load", inputSchema: Invoice, outputSchema: Invoice,
        fetch: async (input) => (broken
          ? err({ kind: "node-crash", nodeId: N("load"), retriability: "non-retriable", message: "no route" })
          : ok(input)),
      });
      return { dag: line([load]), input: INVOICE };
    });
    expect(report).toEqual({ crashes: 7, failures: [{ kind: "crash-missed", at: { when: "before", write: 3 }, message: expect.stringContaining("no route") }] });
  });

  it.each([
    ["at once", () => { throw new Error("nothing sent"); }],
    ["later", async () => { await Bun.sleep(0); throw new Error("nothing sent"); }],
  ])("whose check already fails without a crash, %s", async (_when, check) => {
    const report = await crashMatrix(() => ({ dag: line([step("load")]), input: INVOICE, check }));
    expect(report.failures[0]).toEqual({ kind: "check-failed", message: "nothing sent" });
  });
});

describe("a tool that declares an idempotency key", () => {
  const script: FakeWithToolsScript = [
    { type: "tool_use", calls: [{ id: "c1", name: "charge", input: INVOICE }] },
    { type: "final", content: INVOICE },
  ];
  const dagWith = (chargeTool: unknown): DagDef => defineDag({
    id: "invoicing",
    nodes: {
      charge: createLlmWithToolsNode({
        id: "charge",
        inputSchema: Invoice,
        outputSchema: Invoice,
        model: "m",
        tools: [chargeTool as never],
        buildUser: ({ invoiceId }) => invoiceId,
        system: "Charge the invoice.",
      }),
    },
    edges: [{ from: DAG_INPUT, to: "charge" }],
    outputNodeId: "charge",
  });
  const scenarioFor = (chargeTool: unknown, capabilities: { readonly llm: FakeLlmClient }, check?: () => void): CrashScenario => ({
    dag: dagWith(chargeTool),
    input: INVOICE,
    capabilities,
    ...(check === undefined ? {} : { check }),
  });

  it("records a class tool's read key and deduplicates its effect across crashes", async () => {
    class ChargeTool {
      readonly name = toolName("charge");
      readonly inputSchema = Invoice;
      readonly outputSchema = Invoice;
      readonly sideEffects = { kind: "writes" as const, resource: PSP, idempotencyKey: ({ invoiceId }: { invoiceId: string }) => invoiceId };
      get description(): string { return "Charge the invoice"; }
      constructor(private readonly psp: PaymentSystem) {}
      async run({ invoiceId }: { invoiceId: string }, ctx: { readonly idempotencyKey?: string }): Promise<{ invoiceId: string }> {
        this.psp.charge(ctx.idempotencyKey ?? "missing", invoiceId);
        return { invoiceId };
      }
    }
    const report = await crashMatrix(() => {
      const psp = paymentSystem();
      const chargeTool = new ChargeTool(psp);
      return scenarioFor(
        chargeTool,
        { llm: new FakeLlmClient(new Map(), { withToolsScript: script }) },
        () => expect(psp.charges.size).toBe(1),
      );
    });
    expect(report.failures).toEqual([]);
    expect(report.crashes).toBeGreaterThan(0);
  });

  it("reports a tool that never reads its key as key-unused under the node's tool name", async () => {
    const report = await crashMatrix(() => {
      const ignoring = tool({
        name: "charge",
        description: "Charge without the key",
        inputSchema: Invoice,
        outputSchema: Invoice,
        sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
        run: async ({ invoiceId }) => ({ invoiceId }),
      });
      return scenarioFor(ignoring, { llm: new FakeLlmClient(new Map(), { withToolsScript: script }) });
    });
    expect(first(report, "key-unused")?.node).toContain("tool 'charge'");
  });

  it("reports a tool whose key changes between a crash and the resume", async () => {
    const report = await crashMatrix(() => {
      let n = 0;
      const changing = tool({
        name: "charge",
        description: "Charge under a changing key",
        inputSchema: Invoice,
        outputSchema: Invoice,
        sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => `${invoiceId}-${n++}` },
        run: async ({ invoiceId }, ctx) => {
          void ctx.idempotencyKey;
          return { invoiceId };
        },
      });
      return scenarioFor(changing, { llm: new FakeLlmClient(new Map(), { withToolsScript: script }) });
    });
    const changed = first(report, "key-changed");
    expect(changed?.node).toContain("tool 'charge'");
    expect(changed?.keys).toHaveLength(2);
  });
});
