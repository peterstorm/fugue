/**
 * Tests for `src/file/checkpointer.ts` — atomic writes (FR-029), managed-path
 * containment, and hostile-boundary validation (FR-016).
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createFileCheckpointer } from "../file/checkpointer.js";
import { META_RECORD_NODE_ID } from "../file/checkpointer-codec.js";
import { META_FILE, keyDigest } from "../file/layout.js";
import { FRAMEWORK_VERSION } from "../checkpoint/fingerprint.js";
import type { Checkpointer, NodeState } from "../checkpoint/checkpointer.js";
import { D, N, R } from "./_id-helpers.js";
import { __resetFrameworkLogger } from "../logger.js";
import {
  corruptAddressValues,
  createTempDirectoryTracker,
  hostileDagId,
  hostileRunId,
  META,
  node,
  nodesDirOf,
  writeRawNode,
} from "./_file-checkpointer-fixtures.js";

const { freshDirectory, cleanup } = createTempDirectoryTracker();
afterEach(() => {
  __resetFrameworkLogger();
});
afterAll(cleanup);

// ---------------------------------------------------------------------------
// FR-029 — atomicity
// ---------------------------------------------------------------------------

describe("FileCheckpointer — atomic writes (FR-029)", () => {
  it("leaves no .tmp litter and exactly one file per address after repeated saves", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-at"), META());
    for (const value of [1, 2, 3]) {
      expect((await cp.saveNode(R("run-at"), node("n1", value))).ok).toBe(true);
    }

    expect(readdirSync(nodesDirOf(directory, "run-at"))).toEqual([`${keyDigest("n1")}.json`]);
    const result = await cp.load(R("run-at"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.nodes["n1"]!.output).toBe(3);
  });

  it("a reader never observes .tmp.<token> crash litter — only the committed entry", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-crash"), META());
    await cp.saveNode(R("run-crash"), node("n1", "committed"));
    // Exactly what a crash between write and rename leaves behind.
    writeRawNode(directory, "run-crash", `${keyDigest("n1")}.json.tmp.999999`, "half-written{");

    const result = await cp.load(R("run-crash"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.nodes["n1"]!.output).toBe("committed");
    // Always present, empty when nothing was dropped (round-23 tda-3).
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([]);
  });

  it("a failed commit returns cache-error(saveNode) and leaves no partial entry", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-fail"), META());
    // Squat the target path with a non-empty directory: the tmp write
    // succeeds, the rename commit cannot, so the write must fail closed.
    const squat = join(nodesDirOf(directory, "run-fail"), `${keyDigest("n1")}.json`);
    mkdirSync(squat, { recursive: true });
    writeFileSync(join(squat, "occupant"), "x");

    const result = await cp.saveNode(R("run-fail"), node("n1", 1));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("cache-error");
    if (result.error.kind !== "cache-error") throw new Error("unreachable");
    expect(result.error.operation).toBe("saveNode");
    // Cleanup ran: no `.tmp.<unique-token>` remains for a commit that never happened.
    expect(readdirSync(nodesDirOf(directory, "run-fail")).filter((f) => f.includes(".tmp."))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Managed-path containment — symlinked run/nodes descendants fail closed
// ---------------------------------------------------------------------------

describe("FileCheckpointer — canonical descendant containment", () => {
  it("rejects a symlinked run directory on setMeta, saveNode, and load without outside I/O", async () => {
    const base = freshDirectory();
    const outside = freshDirectory();
    symlinkSync(outside, join(base, "run-link"), "dir");
    const cp = createFileCheckpointer(base);

    const meta = await cp.setMeta(R("run-link"), META());
    expect(meta).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "setMeta" } });
    const saved = await cp.saveNode(R("run-link"), node("n1", 1));
    expect(saved).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "saveNode" } });
    const loaded = await cp.load(R("run-link"));
    expect(loaded).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "load" } });

    expect(readdirSync(outside)).toEqual([]);
  });

  it("rejects a symlinked nodes directory on save and load without outside I/O", async () => {
    const base = freshDirectory();
    const outside = freshDirectory();
    const cp = createFileCheckpointer(base);
    expect((await cp.setMeta(R("run-nodes-link"), META())).ok).toBe(true);
    symlinkSync(outside, nodesDirOf(base, "run-nodes-link"), "dir");

    const saved = await cp.saveNode(R("run-nodes-link"), node("n1", 1));
    expect(saved).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "saveNode" } });
    const loaded = await cp.load(R("run-nodes-link"));
    expect(loaded).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "load" } });

    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(outside, `${keyDigest("n1")}.json`))).toBe(false);
  });

  it("rejects a symlinked meta file instead of reading external checkpoint bytes", async () => {
    const base = freshDirectory();
    const outside = freshDirectory();
    const runDirectory = join(base, "run-meta-link");
    mkdirSync(runDirectory);
    const externalMeta = join(outside, META_FILE);
    writeFileSync(externalMeta, JSON.stringify({
      dagId: "external",
      startedAt: "2025-01-01T00:00:00.000Z",
      nodeCount: 0,
      createdAt: new Date().toISOString(),
      frameworkVersion: FRAMEWORK_VERSION,
    }));
    symlinkSync(externalMeta, join(runDirectory, META_FILE), "file");

    const loaded = await createFileCheckpointer(base).load(R("run-meta-link"));
    expect(loaded).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "load" } });
  });

  it("rejects a symlinked nodes/<digest>.json entry on load — typed cache-error(load), never a drop or corrupt verdict", async () => {
    // End-to-end pin through the load shell (the helper-level symlink
    // rejection is unit-tested in file-verified-directory.test.ts): a node
    // entry that is a symlink to external bytes must fail the whole load
    // with the typed operation error — the caller sees a failed read,
    // never a silently dropped entry or a false corruption verdict.
    const base = freshDirectory();
    const outside = freshDirectory();
    const runId = "run-node-file-link";
    const cp = createFileCheckpointer(base);
    expect((await cp.setMeta(R(runId), META())).ok).toBe(true);
    expect((await cp.saveNode(R(runId), node("n1", 1))).ok).toBe(true);

    const nodesDir = nodesDirOf(base, runId);
    const entryName = `${keyDigest("n1")}.json`;
    const externalNode = join(outside, entryName);
    writeFileSync(externalNode, JSON.stringify({
      nodeId: "n1",
      output: "external",
      completedAt: "2025-01-01T00:00:00.000Z",
    }));
    rmSync(join(nodesDir, entryName));
    symlinkSync(externalNode, join(nodesDir, entryName), "file");

    const loaded = await cp.load(R(runId));
    expect(loaded).toMatchObject({ ok: false, error: { kind: "cache-error", operation: "load" } });
  });
});

// ---------------------------------------------------------------------------
// FR-016 — hostile identifiers fail closed
// ---------------------------------------------------------------------------

describe("FileCheckpointer — boundary validation (FR-016)", () => {
  const HOSTILE_IDS: readonly string[] = [
    "..",
    "../escape",
    "../../etc/passwd",
    "a/b",
    "a\\b",
    "",
    ".",
    "a@b", // the composite separator is outside the ID charset
    "a b",
    "a\u0000b",
    "a\tb",
    "a\nb",
    // Trailing newline: `$` in JS is strict end-of-input (no Perl/Python
    // "before a final newline" leniency), and this pins that it stays so.
    "ab\n",
    "x".repeat(129), // one past the ID_PATTERN length ceiling
  ];

  it("rejects every hostile runId on setMeta without creating anything", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    for (const hostile of HOSTILE_IDS) {
      const result = await cp.setMeta(hostileRunId(hostile), META());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(hostile)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      // Required legacy fields use grammar-valid INTERNAL locations; the raw
      // rejected value is diagnostic-only and is never branded as itself.
      expect(String(result.error.runId)).toBe("checkpoint_invalid_run");
      expect(result.error.invalidRunId).toBe(hostile);
      expect(result.error.nodeId).toBe(META_RECORD_NODE_ID);
      expect(result.error.invalidNodeId).toBeUndefined();
    }
    expect(readdirSync(directory)).toEqual([]);
    expect(existsSync(join(directory, "..", "escape"))).toBe(false);
  });

  it("rejects every hostile runId on saveNode without creating anything", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    for (const hostile of HOSTILE_IDS) {
      const result = await cp.saveNode(hostileRunId(hostile), node("n1", 1));
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(hostile)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(String(result.error.runId)).toBe("checkpoint_invalid_run");
      expect(result.error.invalidRunId).toBe(hostile);
      expect(String(result.error.nodeId)).toBe("n1");
      expect(result.error.invalidNodeId).toBeUndefined();
    }
    expect(readdirSync(directory)).toEqual([]);
  });

  it("rejects every hostile state.nodeId on saveNode without creating anything", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-h"), META());
    for (const hostile of HOSTILE_IDS) {
      const result = await cp.saveNode(R("run-h"), node(hostile, 1));
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(hostile)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(String(result.error.runId)).toBe("run-h");
      expect(result.error.invalidRunId).toBeUndefined();
      expect(String(result.error.nodeId)).toBe("checkpoint_invalid_node");
      expect(result.error.invalidNodeId).toBe(hostile);
    }
    expect(existsSync(nodesDirOf(directory, "run-h"))).toBe(false);
    expect(existsSync(join(directory, "run-h", "..", "..", "etc"))).toBe(false);
  });

  it("uses state.nodeId as the sole address and rejects it when hostile", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-h2"), META());
    const result = await cp.saveNode(R("run-h2"), node("../escape", 1));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-write-failed");
    expect(existsSync(nodesDirOf(directory, "run-h2"))).toBe(false);
  });

  it("rejects a hostile composite namespace", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-h3"), META());
    for (const hostile of HOSTILE_IDS) {
      const result = await cp.saveNode(R("run-h3"), node("n1", 1), { namespace: hostile, index: 0 });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(hostile)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
    }
    expect(existsSync(nodesDirOf(directory, "run-h3"))).toBe(false);
  });

  it("rejects out-of-range index and attempt values", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-h4"), META());
    const badNumbers = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, -0.5];
    for (const bad of badNumbers) {
      const byIndex = await cp.saveNode(R("run-h4"), node("n1", 1), { index: bad });
      expect(byIndex.ok).toBe(false);
      const byAttempt = await cp.saveNode(R("run-h4"), node("n1", 1), { attempt: bad });
      expect(byAttempt.ok).toBe(false);
    }
  });

  // Round-9 A2 (pr-test-analyzer-1) — hostile-HOOK totality at the port seams.
  // `isNonNegativeSafeInteger` is the ONE shared rule, and its typeof-first
  // ordering is what keeps the ToNumber comparison (`value >= 0`) off hostile
  // values. A re-ordered guard would trap on a throwing hook: `parseSaveNodeBoundary`
  // runs OUTSIDE saveNode's try/catch, so that trap would reject RAW across the
  // port (FR-040); `serializeMeta` (setMeta) sits inside the typed boundary, so
  // its regression would at best smuggle the hostile's own error text into the
  // diagnostic. Both seams must reject with the rule's OWN wording ("non-negative
  // safe integer"), never the hostile's "exploded" text.
  const throwingValueOf = { valueOf: () => { throw new Error("valueOf exploded"); } };
  it("rejects a throwing-hook composite index/attempt on saveNode (typed, never a raw rejection)", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-h5"), META());
    for (const opts of [{ index: throwingValueOf }, { attempt: throwingValueOf }]) {
      const result = await cp.saveNode(R("run-h5"), node("n1", 1), opts as never);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a rejection");
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(result.error.message).toContain("non-negative safe integer");
      expect(result.error.message).not.toContain("exploded");
    }
    expect(existsSync(nodesDirOf(directory, "run-h5"))).toBe(false);
  });

  it("rejects a throwing-hook nodeCount on setMeta (typed, never a raw rejection)", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    const result = await cp.setMeta(R("run-h6"), META({ nodeCount: throwingValueOf as never }));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-write-failed");
    if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
    expect(result.error.message).toContain("nodeCount must be a non-negative safe integer");
    expect(result.error.message).not.toContain("exploded");
    expect(existsSync(join(directory, "run-h6"))).toBe(false);
  });

  it("parses the complete hostile SaveNodeOpts runtime matrix before any write", async () => {
    class OptionsInstance {
      readonly index = 1;
    }

    const inheritedOptions = Object.create({ index: 1 }) as unknown;
    const symbolOptions = { [Symbol("unsupported")]: true };
    const unreadablePrototype = new Proxy({}, {
      getPrototypeOf: () => {
        throw new Error("prototype unavailable");
      },
    });
    const unreadableKeys = new Proxy({}, {
      ownKeys: () => {
        throw new Error("keys unavailable");
      },
    });
    const hostileOptions: readonly unknown[] = [
      null,
      false,
      true,
      0,
      1,
      "",
      "options",
      1n,
      Symbol("options"),
      () => ({ index: 1 }),
      [],
      [{ index: 1 }],
      new Date(),
      new OptionsInstance(),
      inheritedOptions,
      { unknown: true },
      { namespace: "dag", index: 0, extra: true },
      symbolOptions,
      { namespace: null },
      { index: "0" },
      { attempt: {} },
      unreadablePrototype,
      unreadableKeys,
    ];

    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-hostile-opts"), META());
    expect(
      (await cp.saveNode(R("run-hostile-opts"), node("n1", "canonical"))).ok,
    ).toBe(true);
    const canonicalFile = `${keyDigest("n1")}.json`;
    const before = readFileSync(
      join(nodesDirOf(directory, "run-hostile-opts"), canonicalFile),
      "utf-8",
    );

    for (const hostile of hostileOptions) {
      const result = await cp.saveNode(
        R("run-hostile-opts"),
        node("n1", "must-not-overwrite"),
        hostile as Parameters<Checkpointer["saveNode"]>[2],
      );
      expect(result.ok, `expected rejection for ${String(hostile)}`).toBe(false);
      if (result.ok) throw new Error(`expected rejection for ${String(hostile)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      expect(
        readFileSync(join(nodesDirOf(directory, "run-hostile-opts"), canonicalFile), "utf-8"),
      ).toBe(before);
    }

    expect(readdirSync(nodesDirOf(directory, "run-hostile-opts"))).toEqual([canonicalFile]);
    const loaded = await cp.load(R("run-hostile-opts"));
    if (!loaded.ok || loaded.value === null) throw new Error("expected loaded canonical node");
    expect(loaded.value.nodes.n1!.output).toBe("canonical");
  });

  it("accepts plain null-prototype SaveNodeOpts and copies their supported shape", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-null-proto"), META());
    const opts = Object.create(null) as { namespace: string; index: number };
    opts.namespace = "nested";
    opts.index = 2;

    const saved = await cp.saveNode(R("run-null-proto"), node("n1", 1), opts);
    expect(saved.ok).toBe(true);
    const loaded = await cp.load(R("run-null-proto"));
    if (!loaded.ok || loaded.value === null) throw new Error("expected loaded node");
    expect(loaded.value.nodes["nested@n1@2@0"]!.output).toBe(1);
  });

  it("snapshots NodeState and SaveNodeOpts accessors once before validation and serialization", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-state-snapshot"), META());
    const reads = { nodeId: 0, output: 0, completedAt: 0, namespace: 0, index: 0, attempt: 0 };
    const state = Object.defineProperties({}, {
      nodeId: {
        enumerable: true,
        get: () => (++reads.nodeId === 1 ? "n1" : "different-node"),
      },
      output: {
        enumerable: true,
        get: () => (++reads.output === 1 ? { persisted: "first" } : (() => "lossy")),
      },
      completedAt: {
        enumerable: true,
        get: () => (++reads.completedAt === 1
          ? new Date("2025-04-05T06:07:08.009Z")
          : new Date("invalid")),
      },
    }) as NodeState;
    const opts = Object.defineProperties({}, {
      namespace: {
        enumerable: true,
        get: () => (++reads.namespace === 1 ? "nested" : "../escape"),
      },
      index: { enumerable: true, get: () => (++reads.index === 1 ? 2 : -1) },
      attempt: { enumerable: true, get: () => (++reads.attempt === 1 ? 3 : Number.NaN) },
    });

    const saved = await cp.saveNode(
      R("run-state-snapshot"),
      state,
      opts as Parameters<Checkpointer["saveNode"]>[2],
    );
    expect(saved.ok).toBe(true);
    expect(reads).toEqual({ nodeId: 1, output: 1, completedAt: 1, namespace: 1, index: 1, attempt: 1 });
    const loaded = await cp.load(R("run-state-snapshot"));
    if (!loaded.ok || loaded.value === null) throw new Error("expected snapshotted node");
    const stored = loaded.value.nodes["nested@n1@2@3"]!;
    expect(stored.nodeId).toBe(N("n1"));
    expect(stored.output).toEqual({ persisted: "first" });
    expect(stored.completedAt.toISOString()).toBe("2025-04-05T06:07:08.009Z");
  });

  it("materializes top-level and nested Proxy outputs from one descriptor snapshot", async () => {
    const cases: readonly {
      readonly label: string;
      readonly descriptorValue: unknown;
      readonly get: () => unknown;
      readonly expected: unknown;
    }[] = [
      {
        label: "get-function",
        descriptorValue: "descriptor-safe",
        get: () => () => "lossy",
        expected: "descriptor-safe",
      },
      {
        label: "get-undefined",
        descriptorValue: "descriptor-present",
        get: () => undefined,
        expected: "descriptor-present",
      },
      {
        label: "get-changed-primitive",
        descriptorValue: 7,
        get: () => 99,
        expected: 7,
      },
      {
        label: "descriptor-undefined",
        descriptorValue: undefined,
        get: () => "changed-from-undefined",
        expected: undefined,
      },
      {
        label: "get-throws",
        descriptorValue: "read-without-get",
        get: () => { throw new Error("get trap must never run"); },
        expected: "read-without-get",
      },
    ];

    for (const location of ["top", "nested"] as const) {
      for (const testCase of cases) {
        const directory = freshDirectory();
        const runId = `run-proxy-${location}-${testCase.label}`;
        const nodeId = `node-${location}-${testCase.label}`;
        const cp = createFileCheckpointer(directory);
        expect((await cp.setMeta(R(runId), META())).ok).toBe(true);

        let getReads = 0;
        const target = Object.defineProperty({}, "value", {
          value: "target-value",
          enumerable: true,
          configurable: true,
          writable: true,
        });
        const proxy = new Proxy(target, {
          getOwnPropertyDescriptor: (_source, key) =>
            key === "value"
              ? {
                  value: testCase.descriptorValue,
                  enumerable: true,
                  configurable: true,
                  writable: true,
                }
              : Reflect.getOwnPropertyDescriptor(target, key),
          get: (_source, key) => {
            if (key !== "value") return Reflect.get(target, key);
            getReads++;
            return testCase.get();
          },
        });
        const output = location === "top" ? proxy : { nested: proxy };

        const saved = await cp.saveNode(R(runId), node(nodeId, output));
        expect(saved.ok, `${location}/${testCase.label}`).toBe(true);
        expect(getReads, `${location}/${testCase.label} must not invoke get`).toBe(0);

        const expectedOutput = location === "top"
          ? { value: testCase.expected }
          : { nested: { value: testCase.expected } };
        const nodeFile = join(nodesDirOf(directory, runId), `${keyDigest(nodeId)}.json`);
        expect(readFileSync(nodeFile, "utf-8")).toBe(JSON.stringify({
          nodeKey: nodeId,
          nodeId,
          output: testCase.expected === undefined
            ? location === "top"
              ? { value: { __undefined__: true } }
              : { nested: { value: { __undefined__: true } } }
            : expectedOutput,
          completedAt: "2025-06-01T12:00:00.000Z",
        }));

        const loaded = await createFileCheckpointer(directory).load(R(runId));
        if (!loaded.ok || loaded.value === null) throw new Error("expected fresh load");
        expect(loaded.value.nodes[nodeId]!.output).toEqual(expectedOutput);
      }
    }
  });

  it("materializes array indices from one data-descriptor snapshot without invoking disagreeing gets", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-array-descriptor"), META());
    const target = ["target-value"];
    let indexGets = 0;
    const output = new Proxy(target, {
      getOwnPropertyDescriptor: (source, key) =>
        key === "0"
          ? {
              value: "descriptor-value",
              enumerable: true,
              configurable: true,
              writable: true,
            }
          : Reflect.getOwnPropertyDescriptor(source, key),
      get: (source, key, receiver) => {
        if (key === "0") {
          indexGets += 1;
          throw new Error("array index get trap must never run");
        }
        return Reflect.get(source, key, receiver);
      },
    });

    const saved = await cp.saveNode(
      R("run-array-descriptor"),
      node("n1", output),
    );
    expect(saved.ok).toBe(true);
    expect(indexGets).toBe(0);
    const nodeFile = join(
      nodesDirOf(directory, "run-array-descriptor"),
      `${keyDigest("n1")}.json`,
    );
    expect(readFileSync(nodeFile, "utf-8")).toBe(
      '{"nodeKey":"n1","nodeId":"n1","output":["descriptor-value"],"completedAt":"2025-06-01T12:00:00.000Z"}',
    );
  });

  it("rejects throwing or accessor array-index descriptors as typed failures without writing", async () => {
    for (const mode of ["throws", "accessor"] as const) {
      const directory = freshDirectory();
      const runId = `run-array-descriptor-${mode}`;
      const cp = createFileCheckpointer(directory);
      await cp.setMeta(R(runId), META());
      const target = ["target-value"];
      let indexGets = 0;
      const output = new Proxy(target, {
        getOwnPropertyDescriptor: (source, key) => {
          if (key !== "0") return Reflect.getOwnPropertyDescriptor(source, key);
          if (mode === "throws") throw new Error("descriptor unavailable");
          return {
            get: () => "accessor-value",
            enumerable: true,
            configurable: true,
          };
        },
        get: (source, key, receiver) => {
          if (key === "0") {
            indexGets += 1;
            return "get-looks-safe";
          }
          return Reflect.get(source, key, receiver);
        },
      });

      const saved = await cp.saveNode(R(runId), node("n1", output));
      expect(saved.ok).toBe(false);
      if (saved.ok) throw new Error("expected adversarial array rejection");
      expect(saved.error.kind).toBe("checkpoint-write-failed");
      expect(indexGets).toBe(0);
      expect(existsSync(join(nodesDirOf(directory, runId), `${keyDigest("n1")}.json`))).toBe(false);
    }
  });

  it("rejects Proxy descriptor functions and malformed missing descriptors without a node file", async () => {
    for (const location of ["top", "nested"] as const) {
      for (const malformed of ["function", "missing"] as const) {
        const directory = freshDirectory();
        const runId = `run-proxy-reject-${location}-${malformed}`;
        const nodeId = `node-${location}-${malformed}`;
        const cp = createFileCheckpointer(directory);
        expect((await cp.setMeta(R(runId), META())).ok).toBe(true);

        const target = Object.defineProperty({}, "value", {
          value: "target-value",
          enumerable: true,
          configurable: true,
          writable: true,
        });
        const proxy = new Proxy(target, {
          ownKeys: () => ["value"],
          getOwnPropertyDescriptor: () =>
            malformed === "missing"
              ? undefined
              : {
                  value: () => "descriptor-is-lossy",
                  enumerable: true,
                  configurable: true,
                  writable: true,
                },
          get: () => "get-looks-safe",
        });
        const output = location === "top" ? proxy : { nested: proxy };

        const saved = await cp.saveNode(R(runId), node(nodeId, output));
        expect(saved.ok, `${location}/${malformed}`).toBe(false);
        if (saved.ok) throw new Error("expected Proxy rejection");
        expect(saved.error.kind).toBe("checkpoint-write-failed");
        expect(existsSync(join(nodesDirOf(directory, runId), `${keyDigest(nodeId)}.json`))).toBe(false);
      }
    }
  });

  it("never returns ok when the first NodeState snapshot is malformed", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-state-invalid-first"), META());
    const cases: readonly (readonly [string, () => NodeState])[] = [
      ["output", () => {
        let reads = 0;
        return Object.defineProperty(node("n1", 1), "output", {
          enumerable: true,
          get: () => (++reads === 1 ? (() => "not serializable") : { valid: true }),
        });
      }],
      ["completedAt", () => {
        let reads = 0;
        return Object.defineProperty(node("n1", 1), "completedAt", {
          enumerable: true,
          get: () => (++reads === 1 ? new Date("invalid") : new Date()),
        });
      }],
    ];

    for (const [label, makeState] of cases) {
      const result = await cp.saveNode(R("run-state-invalid-first"), makeState());
      expect(result.ok, `${label} first snapshot must fail`).toBe(false);
      if (result.ok) throw new Error(`expected ${label} rejection`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
    }
    expect(existsSync(nodesDirOf(directory, "run-state-invalid-first"))).toBe(false);
  });

  it("maps throwing NodeState and SaveNodeOpts getters to checkpoint-write-failed", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-state-throws"), META());
    for (const field of ["nodeId", "output", "completedAt"] as const) {
      const state = node("n1", 1) as unknown as Record<string, unknown>;
      Object.defineProperty(state, field, {
        enumerable: true,
        get: () => { throw new Error(`${field} unavailable`); },
      });
      const result = await cp.saveNode(R("run-state-throws"), state as unknown as NodeState);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected ${field} getter rejection`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      if (field === "nodeId") {
        expect(result.error.nodeId).toBe(N("checkpoint_invalid_node"));
        expect(result.error.nodeId).not.toBe(META_RECORD_NODE_ID);
      }
      expect(result.error.message).toContain(`${field} unavailable`);
    }
    for (const field of ["namespace", "index", "attempt"] as const) {
      const opts = Object.defineProperty({}, field, {
        enumerable: true,
        get: () => { throw new Error(`${field} unavailable`); },
      });
      const result = await cp.saveNode(
        R("run-state-throws"),
        node("n1", 1),
        opts as Parameters<Checkpointer["saveNode"]>[2],
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected ${field} getter rejection`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(result.error.message).toContain(`${field} unavailable`);
    }
    expect(existsSync(nodesDirOf(directory, "run-state-throws"))).toBe(false);
  });

  it("rejects a hostile runId on load with a typed cache-error, never a throw", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    for (const hostile of HOSTILE_IDS) {
      const result = await cp.load(hostileRunId(hostile));
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(hostile)}`);
      expect(result.error.kind).toBe("cache-error");
    }
  });

  it("rejects an out-of-domain dagId on setMeta — the write boundary re-establishes the DagId domain (tda-1)", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    // Brand BYPASSED (the port type says DagId; the runtime trusts nothing):
    // this backend's own re-validation must refuse to persist bytes its own
    // LOAD gate (`parseRunMetaRecord` → `tryDagId`) would later reject as
    // `checkpoint-corrupt` — an ok-then-corrupt checkpoint is worse than a
    // write failure (review run.vtN26syQLu type-design-analyzer-1).
    const outOfDomain = ["tenant:dag", "", "a b", "x".repeat(129)];
    for (const raw of outOfDomain) {
      const result = await cp.setMeta(R("run-dag-domain"), META({ dagId: hostileDagId(raw) }));
      expect(result.ok, raw).toBe(false);
      if (result.ok) throw new Error(`expected a rejection for ${JSON.stringify(raw)}`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(result.error.message).toContain("DagId domain");
    }
    // Nothing was written — not even the run directory.
    expect(existsSync(join(directory, "run-dag-domain"))).toBe(false);
    // And an in-domain dagId still round-trips (no over-rejection).
    expect((await cp.setMeta(R("run-dag-domain-ok"), META({ dagId: D("customer-summary") }))).ok).toBe(true);
  });
});
