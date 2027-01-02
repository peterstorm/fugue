/**
 * Tests for `src/file/checkpointer.ts` — metadata, load-gate precedence, and
 * the full shared `checkpointerSuite` (spec FR-024..FR-027, SC-001, US2).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createFileCheckpointer } from "../file/checkpointer.js";
import { META_RECORD_NODE_ID } from "../file/checkpointer-codec.js";
import {
  createFileCheckpointer as barrelCreateFileCheckpointer,
  META_RECORD_NODE_ID as barrelMetaRecordNodeId,
} from "../file.js";
import { META_FILE, NODES_DIR, keyDigest } from "../file/layout.js";
import { FRAMEWORK_VERSION } from "../checkpoint/fingerprint.js";
import { TTL_SECONDS, evaluateCheckpointLoadGates } from "../checkpoint/checkpointer.js";
import { ok, err } from "../types/result.js";
import type { Checkpointer, NodeState, RunMeta } from "../checkpoint/checkpointer.js";
import { checkpointerSuite } from "./_checkpointer-suite.js";
import { D, N, R } from "./_id-helpers.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import {
  createTempDirectoryTracker,
  corruptAddressValues,
  META,
  node,
  nodesDirOf,
  writeRawMeta,
  writeRawNode,
} from "./_file-checkpointer-fixtures.js";

const { freshDirectory, cleanup } = createTempDirectoryTracker();
afterEach(() => {
  __resetFrameworkLogger();
});
afterAll(cleanup);

// ---------------------------------------------------------------------------
// SC-001 — the ENTIRE shared suite, zero carve-outs
// ---------------------------------------------------------------------------

// `factory` runs first in the suite's `beforeEach`, so every test gets a
// pristine directory and the raw callbacks below address that same directory.
let suiteDirectory = "";

checkpointerSuite(
  "FileCheckpointer",
  () => {
    suiteDirectory = freshDirectory();
    return createFileCheckpointer(suiteDirectory);
  },
  {
    // Caller-supplied frameworkVersion wins over the FR-024 default stamp —
    // the public API is enough to construct a stale-version payload.
    setStaleVersion: async (cp, runId, { startedAt, nodeCount }) => {
      const result = await cp.setMeta(R(runId), {
        dagId: D("d"),
        startedAt,
        nodeCount,
        frameworkVersion: "1",
      });
      expect(result.ok).toBe(true);
    },
    // `setMeta` always stamps a version, so the "written before the field
    // existed" payload must bypass it — raw bytes, exactly like the Redis
    // suite's `redis.set`.
    setMissingVersion: async (_cp, runId, { startedAt, nodeCount }) => {
      writeRawMeta(
        suiteDirectory,
        runId,
        JSON.stringify({
          dagId: "d",
          startedAt: startedAt.toISOString(),
          nodeCount,
          createdAt: new Date().toISOString(),
        }),
      );
    },
    setExpired: async (_cp, runId, { startedAt, nodeCount, expiredAt }) => {
      writeRawMeta(
        suiteDirectory,
        runId,
        JSON.stringify({
          dagId: "d",
          startedAt: startedAt.toISOString(),
          nodeCount,
          createdAt: expiredAt.toISOString(),
          frameworkVersion: FRAMEWORK_VERSION,
        }),
      );
    },
    // The file backend persists BYTES, so the corrupt-meta case is mandatory
    // here — unlike in-memory, it is a representable durable state.
    setCorrupt: async (_cp, runId) => {
      writeRawMeta(suiteDirectory, runId, "{ not valid json");
    },
    setCorruptNode: async (_cp, runId, nodeId) => {
      writeRawNode(
        suiteDirectory,
        runId,
        `${keyDigest(nodeId)}.json`,
        JSON.stringify({
          nodeKey: nodeId,
          nodeId,
          output: null,
          completedAt: "not-a-date",
        }),
      );
      return { corruptAddress: { kind: "node-key" as const, nodeKey: nodeId } };
    },
  },
);

// ---------------------------------------------------------------------------
// Pure load-gate decision — the ONE shared encoding (round-22 atl-1). Direct
// unit tests on `evaluateCheckpointLoadGates`: gate ORDER (framework →
// fingerprint → TTL), precedence (a hostile clock never masks a version
// mismatch), and verdict construction — no storage, no adapter.
// ---------------------------------------------------------------------------


describe("evaluateCheckpointLoadGates — the one shared load-gate encoding", () => {
  const fresh = { runId: R("gates-run"), frameworkVersion: FRAMEWORK_VERSION, dagFingerprint: "fp-1", createdAt: new Date(1_000) };
  const healthyClock = () => ok(1_000 + TTL_SECONDS * 1000 - 1); // inside TTL

  it("order: framework-version mismatch wins over fingerprint and TTL", () => {
    const gates = evaluateCheckpointLoadGates(
      { ...fresh, frameworkVersion: "0.0.0-old", dagFingerprint: "fp-1", expectedDagFingerprint: "fp-1", createdAt: new Date(1_000) },
      healthyClock,
    );
    expect(gates.ok).toBe(false);
    if (gates.ok) return;
    expect(gates.error.kind).toBe("checkpoint-version-mismatch");
    if (gates.error.kind === "checkpoint-version-mismatch") {
      expect(gates.error.expected).toBe(FRAMEWORK_VERSION);
      expect(gates.error.actual).toBe("0.0.0-old");
    }
  });

  it("order: fingerprint mismatch wins over TTL even when expired", () => {
    const gates = evaluateCheckpointLoadGates(
      { ...fresh, expectedDagFingerprint: "fp-2", createdAt: new Date(1_000) },
      () => ok(1_000 + TTL_SECONDS * 1000 + 1), // past TTL
    );
    expect(gates.ok).toBe(false);
    if (gates.ok) return;
    expect(gates.error.kind).toBe("checkpoint-version-mismatch");
    if (gates.error.kind === "checkpoint-version-mismatch") {
      expect(gates.error.expected).toBe("fp-2");
      expect(gates.error.actual).toBe("fp-1");
    }
  });

  it("the version gates evaluate BEFORE the clock read (hostile clock never masks a version mismatch)", () => {
    let clockReads = 0;
    const gates = evaluateCheckpointLoadGates(
      { ...fresh, frameworkVersion: "0.0.0-old", expectedDagFingerprint: undefined },
      () => { clockReads++; throw new Error("clock boom"); },
    );
    expect(gates.ok).toBe(false);
    if (gates.ok) return;
    expect(gates.error.kind).toBe("checkpoint-version-mismatch");
    expect(clockReads).toBe(0); // the clock thunk was never called
  });

  it("matches fingerprint and TTL: ok when gates pass; expired past TTL", () => {
    const fresh = { runId: R("gates-run"), frameworkVersion: FRAMEWORK_VERSION, dagFingerprint: "fp-1", createdAt: new Date(1_000) };
    expect(evaluateCheckpointLoadGates({ ...fresh, expectedDagFingerprint: "fp-1" }, healthyClock)).toEqual(ok("ok"));
    expect(evaluateCheckpointLoadGates({ ...fresh, expectedDagFingerprint: undefined }, healthyClock)).toEqual(ok("ok"));
    const expired = evaluateCheckpointLoadGates(
      { ...fresh, expectedDagFingerprint: undefined },
      () => ok(1_000 + TTL_SECONDS * 1000 + 1),
    );
    expect(expired.ok).toBe(false);
    if (expired.ok) return;
    expect(expired.error.kind).toBe("checkpoint-expired");
  });

  it("propagates a typed clock rejection unchanged (hostile-clock seam)", () => {
    const gates = evaluateCheckpointLoadGates(
      { ...fresh, expectedDagFingerprint: undefined },
      () => err({ kind: "cache-error", operation: "load", message: "clock failed" }),
    );
    expect(gates.ok).toBe(false);
    if (gates.ok) return;
    expect(gates.error.kind).toBe("cache-error");
    if (gates.error.kind === "cache-error") {
      expect(gates.error.operation).toBe("load");
    }
  });
});

// ---------------------------------------------------------------------------
// Barrel surface (FR-042)
// ---------------------------------------------------------------------------

describe("FileCheckpointer — subpath barrel", () => {
  it("exports the factory and grammar-valid metadata diagnostic location", () => {
    expect(barrelCreateFileCheckpointer).toBe(createFileCheckpointer);
    expect(barrelMetaRecordNodeId).toBe(META_RECORD_NODE_ID);
    expect(String(META_RECORD_NODE_ID)).toBe("checkpoint_meta");
  });
});

// ---------------------------------------------------------------------------
// US2 — unknown run ⇒ clean null
// ---------------------------------------------------------------------------

describe("FileCheckpointer — unknown run", () => {
  it("load of a run that was never written returns ok(null)", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    const result = await cp.load(R("never-existed"));
    expect(result).toEqual({ ok: true, value: null });
  });

  it("load of a run directory with no meta.json returns ok(null), not an error", async () => {
    const directory = freshDirectory();
    // A run directory (and even node entries) with no committed meta is the
    // shape a crash between mkdir and the meta commit leaves behind.
    writeRawNode(directory, "half-born", `${keyDigest("n1")}.json`, "{}");
    const result = await createFileCheckpointer(directory).load(R("half-born"));
    expect(result).toEqual({ ok: true, value: null });
  });

  it("load after setMeta on a DIFFERENT run still returns null for the unknown one", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-a"), META());
    const result = await cp.load(R("run-b"));
    expect(result).toEqual({ ok: true, value: null });
  });

  it("meta with no nodes/ directory loads with an empty nodes map and no corruptNodeAddresses", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-empty"), META({ nodeCount: 4 }));
    const result = await cp.load(R("run-empty"));
    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.nodes).toEqual({});
    // Always present, empty when nothing was dropped (round-23 tda-3).
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([]);
    expect(result.value.meta.nodeCount).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// FR-024 — framework version stamping, and full meta round-trip
// ---------------------------------------------------------------------------

describe("FileCheckpointer — metadata", () => {
  it("stamps FRAMEWORK_VERSION when the caller supplies none (FR-024)", async () => {
    const directory = freshDirectory();
    await createFileCheckpointer(directory).setMeta(R("run-v"), META());
    const stored = JSON.parse(readFileSync(join(directory, "run-v", META_FILE), "utf-8"));
    expect(stored.frameworkVersion).toBe(FRAMEWORK_VERSION);
  });

  it("round-trips subject and dagFingerprint", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(
      R("run-s"),
      META({ subject: "tenant-42", dagFingerprint: "fp-1", startedAt: new Date("2024-03-04T05:06:07.008Z") }),
    );
    const result = await cp.load(R("run-s"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.meta.subject).toBe("tenant-42");
    expect(result.value.meta.dagFingerprint).toBe("fp-1");
    expect(result.value.meta.startedAt.toISOString()).toBe("2024-03-04T05:06:07.008Z");
  });

  it("rejects parseable but non-canonical startedAt/createdAt spellings", async () => {
    const canonical = {
      dagId: "d",
      startedAt: "2025-01-01T00:00:00.000Z",
      nodeCount: 1,
      createdAt: "2025-01-01T00:00:00.000Z",
      frameworkVersion: FRAMEWORK_VERSION,
    };
    const nonCanonical = [
      "2025-01-01",
      "2025-01-01T00:00:00Z",
      "2025-01-01T01:00:00.000+01:00",
    ] as const;

    for (const field of ["startedAt", "createdAt"] as const) {
      for (const [index, timestamp] of nonCanonical.entries()) {
        const directory = freshDirectory();
        const runId = `run-noncanonical-${field}-${index}`;
        writeRawMeta(directory, runId, JSON.stringify({ ...canonical, [field]: timestamp }));
        const result = await createFileCheckpointer(directory).load(R(runId));
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("expected non-canonical metadata rejection");
        expect(result.error.kind).toBe("checkpoint-corrupt");
        if (result.error.kind !== "checkpoint-corrupt") throw new Error("unreachable");
        expect(result.error.message).toContain(`${field} must be a canonical ISO timestamp`);
      }
    }
  });

  it("strictly parses known metadata fields while permitting unknown additive fields", async () => {
    const directory = freshDirectory();
    writeRawMeta(directory, "run-additive-meta", JSON.stringify({
      dagId: "d",
      startedAt: "2025-01-01T00:00:00.000Z",
      nodeCount: 2,
      createdAt: new Date().toISOString(),
      frameworkVersion: FRAMEWORK_VERSION,
      futureSchemaVersion: 2,
      futureMetadata: { nested: true },
    }));

    const result = await createFileCheckpointer(directory).load(R("run-additive-meta"));
    if (!result.ok || result.value === null) throw new Error("expected additive metadata to load");
    expect(result.value.meta).toEqual({
      dagId: D("d"),
      startedAt: new Date("2025-01-01T00:00:00.000Z"),
      nodeCount: 2,
      frameworkVersion: FRAMEWORK_VERSION,
    });
  });

  it("setMeta is idempotent-by-overwrite — the last committed meta wins", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-o"), META({ nodeCount: 1 }));
    await cp.setMeta(R("run-o"), META({ nodeCount: 9 }));
    const result = await cp.load(R("run-o"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.meta.nodeCount).toBe(9);
    expect(readdirSync(join(directory, "run-o"))).toEqual([META_FILE]);
  });

  it("snapshots every required and optional metadata accessor exactly once before validation", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    const reads: Record<string, number> = {
      dagId: 0,
      startedAt: 0,
      nodeCount: 0,
      subject: 0,
      dagFingerprint: 0,
      frameworkVersion: 0,
    };
    const firstThen = <T>(field: string, first: T, later: unknown) => () => {
      reads[field]! += 1;
      return reads[field] === 1 ? first : later;
    };
    const meta = Object.defineProperties({}, {
      dagId: { enumerable: true, get: firstThen("dagId", "dag-snapshot", 7) },
      startedAt: {
        enumerable: true,
        get: firstThen("startedAt", new Date("2025-02-03T04:05:06.007Z"), new Date("invalid")),
      },
      nodeCount: { enumerable: true, get: firstThen("nodeCount", 3, -1) },
      subject: { enumerable: true, get: firstThen("subject", "subject-first", false) },
      dagFingerprint: {
        enumerable: true,
        get: firstThen("dagFingerprint", "fingerprint-first", null),
      },
      frameworkVersion: {
        enumerable: true,
        get: firstThen("frameworkVersion", FRAMEWORK_VERSION, 99),
      },
    }) as RunMeta;

    const saved = await cp.setMeta(R("run-meta-snapshot"), meta);
    expect(saved.ok).toBe(true);
    expect(reads).toEqual({
      dagId: 1,
      startedAt: 1,
      nodeCount: 1,
      subject: 1,
      dagFingerprint: 1,
      frameworkVersion: 1,
    });
    const stored = JSON.parse(
      readFileSync(join(directory, "run-meta-snapshot", META_FILE), "utf-8"),
    );
    expect(stored).toMatchObject({
      dagId: "dag-snapshot",
      startedAt: "2025-02-03T04:05:06.007Z",
      nodeCount: 3,
      subject: "subject-first",
      dagFingerprint: "fingerprint-first",
      frameworkVersion: FRAMEWORK_VERSION,
    });
  });

  it("maps a throwing getter for every metadata field to checkpoint-write-failed without bytes", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    const fields = [
      "dagId",
      "startedAt",
      "nodeCount",
      "subject",
      "dagFingerprint",
      "frameworkVersion",
    ] as const;

    for (const [index, field] of fields.entries()) {
      const meta = {
        ...META({
          subject: "subject",
          dagFingerprint: "fingerprint",
          frameworkVersion: FRAMEWORK_VERSION,
        }),
      } as Record<string, unknown>;
      Object.defineProperty(meta, field, {
        enumerable: true,
        get: () => { throw new Error(`${field} unavailable`); },
      });
      const runId = `run-meta-throw-${index}`;
      const result = await cp.setMeta(R(runId), meta as unknown as RunMeta);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected ${field} getter rejection`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind !== "checkpoint-write-failed") throw new Error("unreachable");
      expect(result.error.message).toContain(`${field} unavailable`);
      expect(existsSync(join(directory, runId))).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// FR-026 — opt-in DAG fingerprint gate
// ---------------------------------------------------------------------------

describe("FileCheckpointer — expectedDagFingerprint (FR-026)", () => {
  const withFingerprint = async (fingerprint?: string): Promise<Checkpointer> => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-f"), META(fingerprint !== undefined ? { dagFingerprint: fingerprint } : {}));
    return cp;
  };

  it("accepts a matching fingerprint", async () => {
    const cp = await withFingerprint("fp-1");
    const result = await cp.load(R("run-f"), { expectedDagFingerprint: "fp-1" });
    expect(result.ok).toBe(true);
  });

  it("rejects a DIFFERENT stored fingerprint with checkpoint-version-mismatch", async () => {
    const cp = await withFingerprint("fp-1");
    const result = await cp.load(R("run-f"), { expectedDagFingerprint: "fp-2" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-version-mismatch");
    if (result.error.kind !== "checkpoint-version-mismatch") throw new Error("unreachable");
    expect(result.error.expected).toBe("fp-2");
    expect(result.error.actual).toBe("fp-1");
  });

  it("rejects an ABSENT stored fingerprint with checkpoint-version-mismatch", async () => {
    const cp = await withFingerprint(undefined);
    const result = await cp.load(R("run-f"), { expectedDagFingerprint: "fp-2" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-version-mismatch");
    if (result.error.kind !== "checkpoint-version-mismatch") throw new Error("unreachable");
    expect(result.error.actual).toBeUndefined();
  });

  it("runs no check at all when the caller omits the option", async () => {
    const cp = await withFingerprint("fp-1");
    const result = await cp.load(R("run-f"));
    expect(result.ok).toBe(true);
  });

  it("strictly rejects every unsupported runtime load-options shape as cache-error(load)", async () => {
    class OptionsInstance {
      readonly expectedDagFingerprint = "fp-1";
    }
    const inherited = Object.create({ expectedDagFingerprint: "fp-1" });
    const throwingPrototype = new Proxy({}, {
      getPrototypeOf: () => { throw new Error("prototype unavailable"); },
    });
    const throwingKeys = new Proxy({}, {
      ownKeys: () => { throw new Error("keys unavailable"); },
    });
    const throwingFingerprint = Object.defineProperty({}, "expectedDagFingerprint", {
      enumerable: true,
      get: () => { throw new Error("fingerprint unavailable"); },
    });
    const hostile: readonly unknown[] = [
      null,
      false,
      true,
      0,
      1,
      "options",
      1n,
      Symbol("options"),
      () => ({}),
      [],
      ["fp-1"],
      new Date(),
      /fp-1/,
      new OptionsInstance(),
      inherited,
      { unsupported: true },
      { expectedDagFingerprint: "fp-1", extra: true },
      { [Symbol("fingerprint")]: "fp-1" },
      { expectedDagFingerprint: null },
      { expectedDagFingerprint: 1 },
      throwingPrototype,
      throwingKeys,
      throwingFingerprint,
    ];
    const cp = await withFingerprint("fp-1");

    for (const option of hostile) {
      const result = await cp.load(
        R("run-f"),
        option as Parameters<Checkpointer["load"]>[1],
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected hostile load options to be rejected");
      expect(result.error.kind).toBe("cache-error");
      if (result.error.kind !== "cache-error") throw new Error("unreachable");
      expect(result.error.operation).toBe("load");
    }
  });

  it("snapshots an own fingerprint getter once and accepts null-prototype load options", async () => {
    const cp = await withFingerprint("fp-1");
    let reads = 0;
    const stateful = Object.defineProperty({}, "expectedDagFingerprint", {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? "fp-1" : "wrong-after-snapshot";
      },
    });
    const matched = await cp.load(
      R("run-f"),
      stateful as Parameters<Checkpointer["load"]>[1],
    );
    expect(matched.ok).toBe(true);
    expect(reads).toBe(1);

    const nullPrototype = Object.create(null) as { expectedDagFingerprint?: string };
    nullPrototype.expectedDagFingerprint = "fp-1";
    expect((await cp.load(R("run-f"), nullPrototype)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FR-027 — lazy 24h expiry through the injected clock
// ---------------------------------------------------------------------------

describe("FileCheckpointer — lazy TTL (FR-027)", () => {
  const atBoundary = async (offsetMs: number) => {
    let nowMs = Date.parse("2025-01-01T00:00:00Z");
    const cp = createFileCheckpointer(freshDirectory(), { now: () => nowMs });
    await cp.setMeta(R("run-t"), META());
    nowMs += offsetMs;
    return cp.load(R("run-t"));
  };

  it("accepts a checkpoint exactly at the TTL boundary", async () => {
    const result = await atBoundary(TTL_SECONDS * 1000);
    expect(result.ok).toBe(true);
  });

  it("rejects one millisecond past the TTL with checkpoint-expired", async () => {
    const result = await atBoundary(TTL_SECONDS * 1000 + 1);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-expired");
    if (result.error.kind !== "checkpoint-expired") throw new Error("unreachable");
    expect(result.error.expiredAt).toBe("2025-01-01T00:00:00.000Z");
  });

  it("evaluates expiry lazily — the bytes stay on disk and a rewound clock loads them again", async () => {
    let nowMs = Date.parse("2025-01-01T00:00:00Z");
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory, { now: () => nowMs });
    await cp.setMeta(R("run-l"), META());
    await cp.saveNode(R("run-l"), node("n1", 1));

    nowMs += TTL_SECONDS * 1000 + 1;
    const expired = await cp.load(R("run-l"));
    expect(expired.ok).toBe(false);

    // No sweeper, no physical GC: the durable state is untouched, so the same
    // directory read at an in-window instant still serves the checkpoint.
    expect(existsSync(join(directory, "run-l", META_FILE))).toBe(true);
    expect(readdirSync(nodesDirOf(directory, "run-l"))).toHaveLength(1);
    nowMs = Date.parse("2025-01-01T01:00:00Z");
    const alive = await cp.load(R("run-l"));
    expect(alive.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// FR-025..FR-028 — overlapping failure precedence
// ---------------------------------------------------------------------------

describe("FileCheckpointer — load failure precedence", () => {
  const nowMs = Date.parse("2025-01-03T00:00:00.000Z");
  const warnings: string[] = [];

  beforeEach(() => {
    warnings.length = 0;
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: (message) => {
        warnings.push(message);
      },
      error: () => {},
    });
  });

  const seedOverlappingFailures = (
    directory: string,
    metaOverrides: Readonly<Record<string, unknown>>,
  ): void => {
    writeRawMeta(
      directory,
      "run-order",
      JSON.stringify({
        dagId: "d",
        startedAt: "2025-01-01T00:00:00.000Z",
        nodeCount: 1,
        createdAt: "2025-01-01T00:00:00.000Z",
        frameworkVersion: FRAMEWORK_VERSION,
        dagFingerprint: "expected-fingerprint",
        ...metaOverrides,
      }),
    );
    writeRawNode(
      directory,
      "run-order",
      `${keyDigest("corrupt-node")}.json`,
      "truncated{",
    );
  };

  const load = (directory: string) =>
    createFileCheckpointer(directory, { now: () => nowMs }).load(R("run-order"), {
      expectedDagFingerprint: "expected-fingerprint",
    });

  it("meta shape wins over version, fingerprint, TTL, and corrupt nodes", async () => {
    const directory = freshDirectory();
    seedOverlappingFailures(directory, {
      nodeCount: "not-a-number",
      frameworkVersion: "stale",
      dagFingerprint: "wrong",
    });
    const result = await load(directory);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-corrupt");
    expect(warnings).toEqual([]);
  });

  it("framework version wins over fingerprint, TTL, and corrupt nodes", async () => {
    const directory = freshDirectory();
    seedOverlappingFailures(directory, {
      frameworkVersion: "stale",
      dagFingerprint: "wrong",
    });
    const result = await load(directory);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-version-mismatch");
    if (result.error.kind !== "checkpoint-version-mismatch") throw new Error("unreachable");
    expect(result.error.expected).toBe(FRAMEWORK_VERSION);
    expect(result.error.actual).toBe("stale");
    expect(warnings).toEqual([]);
  });

  it("expected fingerprint wins over TTL and corrupt nodes", async () => {
    const directory = freshDirectory();
    seedOverlappingFailures(directory, { dagFingerprint: "wrong" });
    const result = await load(directory);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-version-mismatch");
    if (result.error.kind !== "checkpoint-version-mismatch") throw new Error("unreachable");
    expect(result.error.expected).toBe("expected-fingerprint");
    expect(result.error.actual).toBe("wrong");
    expect(warnings).toEqual([]);
  });

  it("TTL wins over corrupt nodes", async () => {
    const directory = freshDirectory();
    seedOverlappingFailures(directory, {});
    const result = await load(directory);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-expired");
    expect(warnings).toEqual([]);
  });

  it("nodes are evaluated only after meta shape, version, fingerprint, and TTL pass", async () => {
    const directory = freshDirectory();
    seedOverlappingFailures(directory, { createdAt: new Date(nowMs).toISOString() });
    const result = await load(directory);
    if (!result.ok || result.value === null) throw new Error("expected a loaded checkpoint");
    expect(result.value.nodes).toEqual({});
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([`${keyDigest("corrupt-node")}.json`]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Dropping corrupt checkpoint entry");
    expect(warnings[0]).toContain(`address=${keyDigest("corrupt-node")}.json`);
  });

  it("a non-ENOENT nodes/ listing failure (readdir EACCES) fails typed cache-error(load) naming the directory", async () => {
    // Runs as root (e.g. containers): permission bits are not enforced, so
    // chmod cannot manufacture an EACCES — the sibling EACCES tests in the
    // journal suite follow the same skip convention.
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const directory = freshDirectory();
    const checkpointer = createFileCheckpointer(directory, { now: () => nowMs });
    const meta: RunMeta = {
      dagId: D("dag-1"),
      startedAt: new Date(nowMs),
      nodeCount: 0,
    };
    const setResult = await checkpointer.setMeta(R("run-order"), meta);
    if (!setResult.ok) throw new Error("expected setMeta to succeed");
    // A saved node materializes `nodes/` (setMeta alone leaves it absent).
    const nodeState: NodeState = {
      nodeId: N("n1"),
      output: { kept: true },
      completedAt: new Date(nowMs),
    };
    const saveResult = await checkpointer.saveNode(R("run-order"), nodeState);
    if (!saveResult.ok) throw new Error("expected saveNode to succeed");
    const nodesDir = join(directory, R("run-order"), NODES_DIR);
    chmodSync(nodesDir, 0o000); // rwx stripped — readdirSync fails EACCES even for the owner
    try {
      const result = await checkpointer.load(R("run-order"));
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a typed failure");
      expect(result.error.kind).toBe("cache-error");
      if (result.error.kind !== "cache-error") throw new Error("unreachable");
      expect(result.error.operation).toBe("load");
      expect(result.error.message).toContain(nodesDir);
      expect(result.error.message).toMatch(/EACCES|permission denied/i);
      expect(warnings).toEqual([]);
    } finally {
      chmodSync(nodesDir, 0o700); // restore so afterEach cleanup can rm
    }
  });
});
