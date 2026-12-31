// `fugue snapshot` and `fugue diff` (ADR-0120). The report is a prediction, so the
// tests hold it to what then happens: the real resume, and the real LLM calls.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BEHAVIOUR_MANIFEST_VERSION } from "../../checkpoint/behaviour-manifest.js";
import { dagStampOf } from "../../checkpoint/dag-stamp.js";
import { parseDiffArgs, runDiff, runSnapshot } from "../../cli/diff.js";
import { parseSnapshot } from "../../cli/stored-version.js";
import { diffVersions, type DagVersion } from "../../cli/version-diff.js";
import { compileDagToMachine } from "../../dag-runtime/machine.js";
import { persistDagContext } from "../../dag-runtime/persistence.js";
import { runDagStatefulOutcome } from "../../dag-runtime/run-dag-stateful.js";
import type { DagMachineContextPersisted, DagPhase } from "../../dag-runtime/types.js";
import { createFileJob } from "../../file.js";
import { createLlmNode, createMapNode, DAG_INPUT, defineDagFromArray, defineLinearDag } from "../../index.js";
import { fromJson, toJson } from "../../state-machine/serialize.js";
import type { DagDef } from "../../types/dag.js";
import type { LlmClient } from "../../types/llm.js";
import type { PromptAccess } from "../../types/node.js";
import { ok } from "../../types/result.js";
import { tokensOnly } from "../../types/token-usage.js";
import { testNodeContext } from "../_context-factories.js";
import { D, R } from "../_id-helpers.js";
import { runBin } from "./_run-bin.js";
import { letters, type LettersVersion } from "./fixtures/letters.js";
import { runDag } from "../../executor/run-dag.js";

type Version = LettersVersion & { readonly prompt?: string | undefined };

/** The version `fugue snapshot` saves for a DAG file. */
const readVersionOf = async (path: string): Promise<DagVersion> => {
  const parsed = parseSnapshot(JSON.stringify(await runSnapshot(path)));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

type LlmFixture = { readonly id: string; readonly model: string };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tempDir = (): string => {
  const root = mkdtempSync(join(tmpdir(), "fugue-diff-"));
  roots.push(root);
  return root;
};

const promptOf = ({ prompt = "Polish it." }: Version): string => prompt;
const promptsOf = (version: Version): PromptAccess => ({ get: (name) => (name === "polish" ? promptOf(version) : null) });

/** Write `version` as a DAG directory, prompts included, and return its dag.ts. */
const dagFile = ({ prompt, ...version }: Version = {}): string => {
  const dir = tempDir();
  const fixture = join(__dirname, "fixtures", "letters.ts");
  writeFileSync(join(dir, "dag.ts"), `import { letters } from ${JSON.stringify(fixture)};\nexport default { dag: letters(${JSON.stringify(version)}) };\n`);
  mkdirSync(join(dir, "prompts"));
  writeFileSync(join(dir, "prompts", "polish.txt"), promptOf({ prompt }));
  return join(dir, "dag.ts");
};

const contextFor = (version: Version, over: Parameters<typeof testNodeContext>[0] = {}) => {
  const calls: string[] = [];
  const answer: LlmClient["sendStructured"] = async (req) => {
    calls.push(req.model);
    return ok({ output: { text: "done" }, rawText: "{}", ...tokensOnly(1, 1) }) as never;
  };
  const ctx = testNodeContext({
    runId: R("run-1"), dagId: D("letters"), llm: { sendStructured: answer, sendWithTools: answer as never }, prompts: promptsOf(version), ...over,
  });
  return { ctx, calls };
};

const input = { text: "hello" };
type Job = ReturnType<typeof createFileJob<DagPhase, DagMachineContextPersisted>>;
const approve = async () => ({ kind: "approve", actor: "ann" }) as const;

const run = (dag: DagDef, version: Version, job: Job, onHumanReview: () => Promise<{ kind: "pending" } | { kind: "approve"; actor: string }>) =>
  runDagStatefulOutcome(dag, input, contextFor(version).ctx, { jobLike: job, onHumanReview });

/** A run of `version` parked at its gate in `<runs>/<name>`, by the file runtime. */
const park = async (runs: string, name: string, version: Version = {}): Promise<Job> => {
  const dag = letters(version);
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) throw new Error("compile failed");
  const { initialState: state, initialContext } = compiled.value;
  const directory = join(runs, name);
  const job = createFileJob<DagPhase, DagMachineContextPersisted>({
    directory, initial: { state, context: persistDagContext(initialContext, dag, promptsOf(version)) },
  });
  const parked = await run(dag, version, job, async () => ({ kind: "pending" }));
  if (!parked.ok || parked.value.kind !== "suspended") throw new Error(`expected a parked run, got ${JSON.stringify(parked)}`);
  return job;
};

const report = async (args: { before: string; after: string; runs?: string }) => {
  const result = await runDiff({ runs: undefined, ...args });
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result;
};
const named = (changes: readonly { readonly nodeId: string; readonly field: string }[]) => changes.map(({ nodeId, field }) => `${nodeId}.${field}`);

/** Each version differs from the default one in one way. */
const VERSIONS: Readonly<Record<string, Version>> = {
  "the same": {},
  "another model": { model: "m2" },
  "another prompt": { prompt: "Polish it well." },
  "a described output": { description: "The letter" },
  "another reviewer question": { question: "Really send it?" },
  "another retry limit": { retries: 4 },
  "a stricter draft schema": { minLength: 1 },
  "no gate": { gated: false },
  "one more node": { audited: true },
  "another DAG id": { id: "mail" },
};

describe("the report is what then happens", () => {
  it.each(Object.entries(VERSIONS))("to a parked run: %s", async (_name, after) => {
    const runs = tempDir();
    const job = await park(runs, "r1");
    const diff = await report({ before: dagFile(), after: dagFile(after), runs });
    const verdict = diff.runs!.checked[0]!;
    expect(verdict).toMatchObject({ run: "r1", phase: "suspended", recognised: true, verdict: diff.parkedRun });

    const resumed = await run(letters(after), after, job, approve);
    if (resumed.ok) {
      expect(verdict.verdict).toBe("continues");
      const recorded = (job.data.context as { __behaviourChanges?: unknown }).__behaviourChanges ?? [];
      expect(verdict.changes).toEqual(recorded as typeof verdict.changes);
    } else {
      expect(resumed.error.kind).toBe("checkpoint-version-mismatch");
      expect(verdict.verdict).toBe("refused");
      expect(verdict.changes).toEqual((resumed.error as { changes?: typeof verdict.changes }).changes ?? []);
    }
    expect(diff.safe).toBe(resumed.ok);
  });

  it.each(Object.entries(VERSIONS))("to a stored LLM answer: %s", async (_name, after) => {
    const stored = new Map<string, unknown>();
    const cache = {
      get: async (key: string) => (stored.has(key) ? { hit: true as const, value: stored.get(key) } : { hit: false as const }),
      set: async (key: string, value: unknown) => { stored.set(key, value); return ok(undefined); },
    };
    const callsOf = async (version: Version): Promise<number> => {
      const { ctx, calls } = contextFor(version, { cache: cache as never });
      const done = await runDag(letters(version), input, ctx, { onHumanReview: approve, suppressRoutingWarnings: true });
      expect(done.ok).toBe(true);
      return calls.length;
    };
    expect(await callsOf({})).toBe(1);
    const diff = await report({ before: dagFile(), after: dagFile(after) });
    expect(diff.cache.missed).toHaveLength(await callsOf(after));
    expect(diff.cache.unknown).toEqual([]);
  });
});

describe("runDiff", () => {
  it("names what refuses, what is recorded, and the settings a cache entry depended on", async () => {
    const diff = await report({ before: dagFile(), after: dagFile({ gated: false, model: "m2", prompt: "Better.", description: "The letter" }) });
    expect(named(diff.changes.refused)).toEqual(["draft.gate"]);
    expect(named(diff.changes.recorded)).toEqual(["polish.llm.model", "polish.llm.prompt", "polish.llm.outputContract"]);
    expect(diff.cache).toEqual({ missed: [{ node: "polish", fields: ["model", "outputContract", "prompt"] }], unknown: [] });
    expect(diff).toMatchObject({ safe: false, parkedRun: "refused", runs: null });
  });

  it("says a prompt it cannot read is unknown, not unchanged", async () => {
    const bare = dagFile();
    rmSync(join(bare, "..", "prompts"), { recursive: true });
    const lost = await report({ before: dagFile(), after: bare });
    expect(lost.before.unresolvedPrompts).toEqual([]);
    expect(lost.after.unresolvedPrompts).toEqual(["polish"]);
    expect(lost.cache).toEqual({ missed: [], unknown: ["polish"] });

    const found = await report({ before: bare, after: dagFile() });
    expect(found.cache).toEqual({ missed: [], unknown: ["polish"] });
    // Another changed setting settles it without the prompt.
    const changed = await report({ before: bare, after: dagFile({ model: "m2" }) });
    expect(changed.cache).toEqual({ missed: [{ node: "polish", fields: ["model"] }], unknown: [] });
  });

  it("names an LLM node inside a map by both ids, and leaves out nodes only one version has", async () => {
    const mapped = (childModel: string, extra: LlmFixture[]): DagVersion => {
      const llm = ({ id, model }: LlmFixture) => createLlmNode({
        id, model, promptName: "polish", inputSchema: z.object({ text: z.string() }), outputSchema: z.object({ text: z.string() }), buildInput: () => ({}),
      });
      const Texts = z.array(z.object({ text: z.string() }));
      const map = createMapNode({
        id: "each", inputSchema: z.object({ items: Texts }), outputSchema: Texts, widthFrom: "items", maxWidth: 3,
        child: defineLinearDag({ id: "one", nodes: [llm({ id: "polish", model: childModel })] }),
        childOutputSchema: z.object({ text: z.string() }), reduce: (items: never) => ok(items),
      } as never);
      const nodes = [map, ...extra.map(llm)];
      const dag = defineDagFromArray({ id: "m", nodes: nodes as never, edges: nodes.map(({ id }) => ({ from: DAG_INPUT, to: id })) as never });
      return { dagId: "m", stamp: dagStampOf(dag, promptsOf({})) };
    };
    const diff = diffVersions(mapped("m1", [{ id: "gone", model: "m1" }]), mapped("m2", [{ id: "added", model: "m1" }]), null);
    expect(diff.cache).toEqual({ missed: [{ node: "each.polish", fields: ["model"] }], unknown: [] });
  });

  it("cannot tell for a node of which one version declares no LLM settings", async () => {
    const version = await readVersionOf(dagFile());
    const { __behaviourManifest: manifest } = version.stamp;
    const bare: DagVersion = {
      ...version,
      stamp: { ...version.stamp, __behaviourManifest: { ...manifest, nodes: manifest.nodes.map((node) => ({ ...node, llm: null })) } },
    };
    const unknown = { missed: [], unknown: ["polish"] };
    expect(diffVersions(bare, version, null).cache).toEqual(unknown);
    expect(diffVersions(version, bare, null).cache).toEqual(unknown);
    expect(diffVersions(bare, bare, null).cache).toEqual({ missed: [], unknown: [] });
  });

  it("judges each stored run by its own version, and safety by the runs alone", async () => {
    const runs = tempDir();
    await park(runs, "new", { audited: true });
    const args = { before: dagFile(), after: dagFile({ audited: true }), runs };
    expect(await report(args)).toMatchObject({ parkedRun: "refused", safe: true });

    await park(runs, "old");
    await park(runs, "older", { gated: true, minLength: 1, id: "letters-0" });
    const diff = await report(args);
    expect(diff.safe).toBe(false);
    expect(diff.runs!.checked.map(({ run: name, recognised, verdict }) => [name, recognised, verdict])).toEqual([
      ["new", true, "continues"],
      ["old", true, "refused"],
      ["older", false, "refused"],
    ]);
  });

  it("lets a run continue that is past the changed schema, as its resume does", async () => {
    const runs = tempDir();
    const [before, after]: Version[] = [{ gate: "polish" }, { gate: "polish", minLength: 1 }];
    const job = await park(runs, "past", before);
    const diff = await report({ before: dagFile(before), after: dagFile(after), runs });
    // A run that waits before `draft` was read would be refused, and none of these does.
    expect(diff).toMatchObject({ parkedRun: "refused", safe: true });
    const verdict = diff.runs!.checked[0]!;
    expect([verdict.verdict, named(verdict.changes)]).toEqual(["continues", ["draft.output"]]);

    expect((await run(letters(after), after!, job, approve)).ok).toBe(true);
    expect((job.data.context as { __behaviourChanges?: unknown }).__behaviourChanges).toEqual(verdict.changes);
  });

  it("counts a finished run, and does not judge it", async () => {
    const runs = tempDir();
    const job = await park(runs, "r1");
    await run(letters(), {}, job, approve);
    const diff = await report({ before: dagFile(), after: dagFile({ audited: true }), runs });
    expect(diff).toMatchObject({ safe: true, runs: { checked: [], finished: 1 } });
  });

  it("says what a checkpoint without a manifest, or without any stamp, was held to", async () => {
    const runs = tempDir();
    const job = await park(tempDir(), "r1");
    const { __behaviourManifest: _manifest, ...legacy } = job.data.context as unknown as Record<string, unknown>;
    const { __dagFingerprint: _fingerprint, ...unstamped } = legacy;
    for (const [name, context] of Object.entries({ legacy, unstamped })) {
      writeFileSync(join(runs, `${name}.json`), toJson({ schemaVersion: 1, data: { ...job.data, context } }));
    }
    const diff = await report({ before: dagFile(), after: dagFile({ minLength: 1 }), runs });
    expect(diff.runs!.checked).toEqual([
      { run: "legacy", phase: "suspended", recognised: true, verdict: "continues", against: "topology", changes: [] },
      { run: "unstamped", phase: "suspended", recognised: false, verdict: "continues", against: "nothing", changes: [] },
    ]);
  });

  it("reads one run's own directory", async () => {
    const runs = tempDir();
    await park(runs, "r1");
    const diff = await report({ before: dagFile(), after: dagFile(), runs: join(runs, "r1") });
    expect(diff.runs!.checked.map(({ run: name }) => name)).toEqual(["r1"]);
  });

  it("is not safe with a run it cannot read, shows what it skipped, and never repeats a checkpoint's text", async () => {
    const runs = tempDir();
    await park(runs, "r1");
    mkdirSync(join(runs, "empty"));
    writeFileSync(join(runs, "notes.txt"), "");
    symlinkSync(join(runs, "nowhere"), join(runs, "lost"));
    const checkpoint = JSON.parse(readFileSync(join(runs, "r1", "checkpoint.json"), "utf8")) as { data: { context: Record<string, unknown> } };
    delete checkpoint.data.context.waves;
    writeFileSync(join(runs, "torn.json"), "secretcustomer");
    writeFileSync(join(runs, "torn-inside.json"), JSON.stringify({ checkpoint: "secretcustomer", approvals: [] }));
    writeFileSync(join(runs, "corrupt.json"), JSON.stringify(checkpoint));
    writeFileSync(join(runs, "other.json"), JSON.stringify({ name: "secretcustomer" }));
    writeFileSync(join(runs, "machine.json"), JSON.stringify({ schemaVersion: 1, data: { state: { kind: "secretcustomer" }, context: {} } }));
    const diff = await report({ before: dagFile(), after: dagFile(), runs });
    expect(diff.safe).toBe(false);
    expect(diff.runs!.checked.map(({ run: name }) => name)).toEqual(["r1"]);
    expect(diff.runs!.ignored).toEqual(["empty", "notes.txt"]);
    expect(diff.runs!.unreadable).toEqual([
      { run: "corrupt", problem: "is not a readable DAG checkpoint: invalid context" },
      { run: "lost", problem: expect.stringContaining("ENOENT") },
      { run: "machine", problem: "is not a readable DAG checkpoint: invalid state" },
      { run: "other", problem: "is neither a file runtime checkpoint nor a host checkpoint" },
      { run: "torn-inside", problem: "holds a checkpoint that is not JSON" },
      { run: "torn", problem: "is not JSON" },
    ]);
  });

  it("calls a checkpoint corrupt wherever a resume would, naming the part and not its text", async () => {
    const runs = tempDir();
    const { state, context, transitions } = (await park(tempDir(), "r1")).data;
    const corrupt = {
      gate: { state: { kind: "suspended" }, context, transitions },
      ordinal: { state, context, transitions: -1 },
      node: { state, context: { ...context, activeNodeIds: new Set(["secret customer!"]) }, transitions },
      list: [],
    };
    for (const [name, data] of Object.entries(corrupt)) {
      writeFileSync(join(runs, `${name}.json`), toJson({ schemaVersion: 1, data }));
    }
    const diff = await report({ before: dagFile(), after: dagFile(), runs });
    expect(diff.runs!.unreadable).toEqual([
      { run: "gate", problem: "is not a readable DAG checkpoint: invalid state" },
      { run: "list", problem: "is not a readable DAG checkpoint: invalid envelope" },
      { run: "node", problem: "is not a readable DAG checkpoint: invalid context" },
      { run: "ordinal", problem: "is not a readable DAG checkpoint: invalid transitions" },
    ]);
  });

  it("is safe for an empty directory, and not for one where nothing is a run", async () => {
    const runs = tempDir();
    const versions = { before: dagFile(), after: dagFile({ minLength: 1 }) };
    expect(await report({ ...versions, runs })).toMatchObject({ parkedRun: "refused", safe: true });
    mkdirSync(join(runs, "deeper"));
    expect(await report({ ...versions, runs })).toMatchObject({ safe: false, runs: { checked: [], ignored: ["deeper"] } });
  });

  it("reports every file it cannot use at once", async () => {
    const dir = tempDir();
    const result = await runDiff({ before: join(dir, "a.json"), after: join(dir, "dag.ts"), runs: join(dir, "runs") });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      expect.stringContaining("a.json: "),
      expect.stringContaining("dag.ts: import-failed"),
      expect.stringContaining("runs: "),
    ]);
  });
});

describe("a snapshot", () => {
  const save = async (path: string): Promise<{ file: string; snapshot: object }> => {
    const file = join(tempDir(), "deployed.json");
    const snapshot = await runSnapshot(path);
    writeFileSync(file, JSON.stringify(snapshot));
    return { file, snapshot };
  };

  it("stands in for the DAG it was made from, on either side", async () => {
    const [before, after] = [dagFile(), dagFile({ model: "m2", prompt: "Better.", description: "The letter", minLength: 1 })];
    const expected = await report({ before, after });
    const [savedBefore, savedAfter] = [(await save(before)).file, (await save(after)).file];
    expect(await report({ before: savedBefore, after })).toEqual(expected);
    expect(await report({ before: savedBefore, after: savedAfter })).toEqual(expected);
  });

  it("is the same wherever the DAG is saved, so it can be committed", async () => {
    expect((await save(dagFile())).snapshot).toEqual((await save(dagFile())).snapshot);
  });

  it.each([
    ["not JSON", () => "{", "is not JSON"],
    ["the output of a failed snapshot", () => ({ ok: false, problems: ["x"] }), "is not a snapshot"],
    ["a broken fingerprint", (s: object) => ({ ...s, fingerprint: "abc" }), "is not a snapshot"],
    ["a broken manifest", (s: object) => ({ ...s, manifest: { version: BEHAVIOUR_MANIFEST_VERSION } }), `is not a version ${BEHAVIOUR_MANIFEST_VERSION} behaviour manifest`],
    ["another manifest version", (s: object) => ({ ...s, manifest: { version: 99 } }), `another manifest version than ${BEHAVIOUR_MANIFEST_VERSION}`],
  ])("is refused when it is %s", async (_name, spoil, problem) => {
    const { file, snapshot } = await save(dagFile());
    const spoiled = spoil(snapshot);
    writeFileSync(file, typeof spoiled === "string" ? spoiled : JSON.stringify(spoiled));
    const result = await runDiff({ before: file, after: dagFile(), runs: undefined });
    expect(result).toEqual({ ok: false, problems: [expect.stringContaining(problem)] });
  });
});

describe("parseDiffArgs", () => {
  it("reads two versions and the flags in any order", () => {
    expect(parseDiffArgs(["--check", "a.json", "--runs", "r", "b.ts"])).toEqual({
      ok: true, value: { before: "a.json", after: "b.ts", runs: "r", check: true },
    });
    expect(parseDiffArgs(["a", "b"])).toEqual({ ok: true, value: { before: "a", after: "b", runs: undefined, check: false } });
  });

  it("reports every mistake", () => {
    expect(parseDiffArgs(["a", "--runs"])).toEqual({ ok: false, problems: ["--runs requires a value", expect.stringContaining("needs two versions")] });
    expect(parseDiffArgs(["a", "b", "c"])).toEqual({ ok: false, problems: ["unexpected argument: c"] });
  });
});

describe("the bin", () => {
  it("prints a snapshot that diff reads, and exits 1 for an unsafe diff only with --check", async () => {
    const file = join(tempDir(), "deployed.json");
    const saved = await runBin(["snapshot", dagFile()]);
    expect(saved.exitCode).toBe(0);
    writeFileSync(file, saved.stdout);

    const [unsafe, safe] = [dagFile({ audited: true }), dagFile({ model: "m2" })];
    const [report1, gate, pass, misuse, broken, unsaved] = await Promise.all([
      runBin(["diff", file, unsafe]),
      runBin(["diff", file, unsafe, "--check"]),
      runBin(["diff", file, safe, "--check"]),
      runBin(["diff", file]),
      runBin(["diff", file, "/nowhere/dag.ts"]),
      runBin(["snapshot", "/nowhere/dag.ts"]),
    ]);
    expect([report1, gate, pass, misuse, broken, unsaved].map(({ exitCode }) => exitCode)).toEqual([0, 1, 0, 1, 1, 1]);
    expect(fromJson(gate.stdout)).toMatchObject({ ok: true, safe: false, parkedRun: "refused" });
    expect(fromJson(gate.stdout)).toEqual(fromJson(report1.stdout));
    expect(fromJson(misuse.stdout)).toMatchObject({ ok: false });
    expect(fromJson(broken.stdout)).toMatchObject({ ok: false });
    expect(fromJson(unsaved.stdout)).toMatchObject({ ok: false });
  });
});
