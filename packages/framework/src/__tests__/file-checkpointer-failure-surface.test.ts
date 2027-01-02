/**
 * Tests for `src/file/checkpointer.ts` — the typed failure surface (FR-040):
 * nothing throws across the port boundary, and hostile inputs normalize to
 * framework errors.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFileCheckpointer } from "../file/checkpointer.js";
import { META_FILE } from "../file/layout.js";
import type { Checkpointer, NodeState, RunMeta } from "../checkpoint/checkpointer.js";
import { N, R } from "./_id-helpers.js";
import { retriabilityOf } from "../types/errors.js";
import { __resetFrameworkLogger } from "../logger.js";
import {
  createTempDirectoryTracker,
  expectFactoryFailure,
  hostileErrorCorpus,
  META,
  node,
  nodesDirOf,
  rawCanonicalMetaJson,
  writeRawMeta,
} from "./_file-checkpointer-fixtures.js";

const { freshDirectory, cleanup } = createTempDirectoryTracker();
afterEach(() => {
  __resetFrameworkLogger();
});
afterAll(cleanup);

// ---------------------------------------------------------------------------
// FR-040 — nothing throws across the port boundary
// ---------------------------------------------------------------------------

describe("FileCheckpointer — typed failure surface (FR-040)", () => {
  it("contains a hostile thrown-value corpus across metadata/state/load accessors", async () => {
    for (const [index, hostile] of hostileErrorCorpus().entries()) {
      const directory = freshDirectory();
      const cp = createFileCheckpointer(directory);

      const unreadableMeta = Object.defineProperty(META(), "dagId", {
        enumerable: true,
        get: () => { throw hostile; },
      });
      const metaResult = await cp.setMeta(R(`run-hostile-meta-${index}`), unreadableMeta);
      expect(metaResult.ok).toBe(false);
      if (metaResult.ok) throw new Error("expected typed setMeta rejection");
      expect(metaResult.error.kind).toBe("checkpoint-write-failed");

      expect((await cp.setMeta(R(`run-hostile-node-${index}`), META())).ok).toBe(true);
      const unreadableState = Object.defineProperty(node("n1", 1), "output", {
        enumerable: true,
        get: () => { throw hostile; },
      });
      const nodeResult = await cp.saveNode(
        R(`run-hostile-node-${index}`),
        unreadableState,
      );
      expect(nodeResult.ok).toBe(false);
      if (nodeResult.ok) throw new Error("expected typed saveNode rejection");
      expect(nodeResult.error.kind).toBe("checkpoint-write-failed");

      expect((await cp.setMeta(R(`run-hostile-load-${index}`), META())).ok).toBe(true);
      const unreadableLoadOpts = Object.defineProperty({}, "expectedDagFingerprint", {
        enumerable: true,
        get: () => { throw hostile; },
      });
      const loadResult = await cp.load(
        R(`run-hostile-load-${index}`),
        unreadableLoadOpts as Parameters<Checkpointer["load"]>[1],
      );
      expect(loadResult.ok).toBe(false);
      if (loadResult.ok) throw new Error("expected typed load rejection");
      expect(loadResult.error.kind).toBe("cache-error");
    }
  });

  it("contains hostile clock throws on both setMeta and load without promise rejection", async () => {
    for (const [index, hostile] of hostileErrorCorpus().entries()) {
      const directory = freshDirectory();
      const runId = `run-hostile-clock-${index}`;
      const throwingClock = createFileCheckpointer(directory, { now: () => { throw hostile; } });
      const writeResult = await throwingClock.setMeta(R(runId), META());
      expect(writeResult.ok).toBe(false);
      if (writeResult.ok) throw new Error("expected typed clock-write rejection");
      expect(writeResult.error.kind).toBe("cache-error");
      if (writeResult.error.kind !== "cache-error") throw new Error("unreachable");
      expect(writeResult.error.operation).toBe("setMeta");

      writeRawMeta(directory, runId, rawCanonicalMetaJson());
      const loadResult = await throwingClock.load(R(runId));
      expect(loadResult.ok).toBe(false);
      if (loadResult.ok) throw new Error("expected typed clock-load rejection");
      expect(loadResult.error.kind).toBe("cache-error");
      if (loadResult.error.kind !== "cache-error") throw new Error("unreachable");
      expect(loadResult.error.operation).toBe("load");

      // A throwing injected clock is deterministic — every retry of the same
      // operation reproduces it, so both rejections are pinned permanent
      // (retriabilityOf fast-fails instead of burning the retry budget).
      expect(writeResult.error.failureClass).toBe("permanent");
      expect(retriabilityOf(writeResult.error)).toBe("non-retriable");
      expect(loadResult.error.failureClass).toBe("permanent");
      expect(retriabilityOf(loadResult.error)).toBe("non-retriable");
    }
  });

  it("non-finite clock timestamps on setMeta and load are permanent cache-errors", async () => {
    const directory = freshDirectory();
    const runId = "run-nan-clock";
    const nanClock = createFileCheckpointer(directory, { now: () => Number.NaN });

    const writeResult = await nanClock.setMeta(R(runId), META());
    expect(writeResult.ok).toBe(false);
    if (writeResult.ok) throw new Error("expected typed rejection");
    expect(writeResult.error.kind).toBe("cache-error");
    if (writeResult.error.kind !== "cache-error") throw new Error("unreachable");
    expect(writeResult.error.operation).toBe("setMeta");
    expect(writeResult.error.failureClass).toBe("permanent");
    expect(retriabilityOf(writeResult.error)).toBe("non-retriable");

    writeRawMeta(directory, runId, rawCanonicalMetaJson());
    const loadResult = await nanClock.load(R(runId));
    expect(loadResult.ok).toBe(false);
    if (loadResult.ok) throw new Error("expected typed rejection");
    expect(loadResult.error.kind).toBe("cache-error");
    if (loadResult.error.kind !== "cache-error") throw new Error("unreachable");
    expect(loadResult.error.operation).toBe("load");
    expect(loadResult.error.failureClass).toBe("permanent");
    expect(retriabilityOf(loadResult.error)).toBe("non-retriable");
  });

  it("validates the directory eagerly with typed cache-error(createFileCheckpointer)", () => {
    const invalidDirectories: readonly unknown[] = [
      undefined,
      null,
      false,
      0,
      () => "directory",
      {},
      [],
      "",
      "bad\u0000path",
    ];
    for (const invalid of invalidDirectories) {
      expectFactoryFailure(
        () => createFileCheckpointer(
          invalid as Parameters<typeof createFileCheckpointer>[0],
        ),
        /directory must be a non-empty NUL-free string/,
      );
    }
  });

  it("validates factory options eagerly while correctly omitted options still work", async () => {
    const omitted = createFileCheckpointer(freshDirectory());
    const empty = createFileCheckpointer(freshDirectory(), {});
    expect((await omitted.setMeta(R("run-config-a"), META())).ok).toBe(true);
    expect((await empty.setMeta(R("run-config-b"), META())).ok).toBe(true);

    class OptionsInstance {}
    for (const malformed of [null, false, 0, "options", [], new OptionsInstance()]) {
      expectFactoryFailure(
        () => createFileCheckpointer(
          freshDirectory(),
          malformed as unknown as Parameters<typeof createFileCheckpointer>[1],
        ),
        /options must be a plain object/,
      );
    }
    for (const invalidNow of [null, 0, "now", {}, []]) {
      expectFactoryFailure(
        () => createFileCheckpointer(
          freshDirectory(),
          { now: invalidNow } as unknown as Parameters<typeof createFileCheckpointer>[1],
        ),
        /options\.now must be a function/,
      );
    }
  });

  it("rejects a misspelled own factory option instead of silently falling back to Date.now", () => {
    const construct = () => createFileCheckpointer(
      freshDirectory(),
      { nwo: () => 0 } as unknown as Parameters<typeof createFileCheckpointer>[1],
    );

    expectFactoryFailure(construct, /unsupported own key "nwo"; supported key is now/);
  });

  it("treats an own `now` key whose captured value is undefined as omission — the documented grammar edge (Date.now default)", async () => {
    // `{ now: undefined }` produces a data descriptor with `value ===
    // undefined` — the same state the parser cannot distinguish from
    // omission. The documented grammar maps it to the Date.now default,
    // NOT to the non-function rejection (which targets present non-functions).
    const directory = freshDirectory();
    const cp = createFileCheckpointer(
      directory,
      { now: undefined } as unknown as Parameters<typeof createFileCheckpointer>[1],
    );
    expect((await cp.setMeta(R("run-config-undefined-now"), META())).ok).toBe(true);
    const stored = JSON.parse(
      readFileSync(join(directory, "run-config-undefined-now", META_FILE), "utf-8"),
    );
    // Date.now was used (a recent wall-clock stamp), not a frozen clock.
    expect(Math.abs(Date.parse(stored.createdAt) - Date.now())).toBeLessThan(5_000);
  });

  it("rejects symbol and non-enumerable unsupported own factory options", () => {
    const symbolKey = Symbol("clock-typo");
    const withSymbol = { [symbolKey]: () => 0 };
    const withHiddenTypo = Object.defineProperty({}, "nwo", {
      value: () => 0,
      enumerable: false,
    });

    for (const malformed of [withSymbol, withHiddenTypo]) {
      const construct = () => createFileCheckpointer(
        freshDirectory(),
        malformed as Parameters<typeof createFileCheckpointer>[1],
      );
      expectFactoryFailure(construct, /unsupported own key/);
    }
  });

  it("snapshots factory option reflection and the now accessor exactly once", async () => {
    let prototypeInspections = 0;
    let ownKeyInspections = 0;
    let descriptorInspections = 0;
    let accessorReads = 0;
    const configuredNow = Date.parse("2025-04-05T06:07:08.009Z");
    const target = Object.defineProperty({}, "now", {
      enumerable: false,
      get: () => {
        accessorReads += 1;
        return () => configuredNow;
      },
    });
    const options = new Proxy(target, {
      getPrototypeOf: (source) => {
        prototypeInspections += 1;
        return Reflect.getPrototypeOf(source);
      },
      ownKeys: (source) => {
        ownKeyInspections += 1;
        return Reflect.ownKeys(source);
      },
      getOwnPropertyDescriptor: (source, key) => {
        descriptorInspections += 1;
        return Reflect.getOwnPropertyDescriptor(source, key);
      },
    });

    const directory = freshDirectory();
    const cp = createFileCheckpointer(
      directory,
      options as Parameters<typeof createFileCheckpointer>[1],
    );
    expect({ prototypeInspections, ownKeyInspections, descriptorInspections, accessorReads }).toEqual({
      prototypeInspections: 1,
      ownKeyInspections: 1,
      descriptorInspections: 1,
      accessorReads: 1,
    });
    expect((await cp.setMeta(R("run-config-snapshot"), META())).ok).toBe(true);
    const stored = JSON.parse(
      readFileSync(join(directory, "run-config-snapshot", META_FILE), "utf-8"),
    );
    expect(stored.createdAt).toBe("2025-04-05T06:07:08.009Z");
  });

  it("fails clearly at factory time when an own options.now accessor cannot be read", () => {
    const unreadable = Object.defineProperty({}, "now", {
      enumerable: true,
      get: () => { throw new Error("configuration unavailable"); },
    });
    expectFactoryFailure(
      () => createFileCheckpointer(
        freshDirectory(),
        unreadable as Parameters<typeof createFileCheckpointer>[1],
      ),
      /could not read options\.now: configuration unavailable/,
    );
  });

  it("normalizes hostile factory option reflection traps to typed cache-error", () => {
    const cases: readonly (readonly [object, RegExp])[] = [
      [
        new Proxy({}, {
          getPrototypeOf: () => { throw new Error("prototype unavailable"); },
        }),
        /could not inspect options object: prototype unavailable/,
      ],
      [
        new Proxy({}, {
          ownKeys: () => { throw new Error("keys unavailable"); },
        }),
        /could not inspect options own keys: keys unavailable/,
      ],
      [
        new Proxy({ now: () => 0 }, {
          getOwnPropertyDescriptor: () => { throw new Error("descriptor unavailable"); },
        }),
        /could not inspect options\.now descriptor: descriptor unavailable/,
      ],
    ];

    for (const [uninspectable, expectedMessage] of cases) {
      const construct = () => createFileCheckpointer(
        freshDirectory(),
        uninspectable as Parameters<typeof createFileCheckpointer>[1],
      );
      expectFactoryFailure(construct, expectedMessage);
    }
  });

  it("normalizes revoked factory options to typed cache-error without raw leakage", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const construct = () => createFileCheckpointer(
      freshDirectory(),
      revoked.proxy as Parameters<typeof createFileCheckpointer>[1],
    );

    expectFactoryFailure(construct, /could not inspect options object/);
  });

  it("rejects meta whose startedAt is not a valid Date", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    // Deliberately bypasses the type so the RUNTIME boundary is exercised —
    // this is exactly the bypassed-brand case the validator exists for.
    const badMeta = { dagId: "d", startedAt: new Date("nope"), nodeCount: 1 } as unknown as RunMeta;
    const result = await cp.setMeta(R("run-e1"), badMeta);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-write-failed");
  });

  it("rejects malformed metadata fields before writing", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    const invalidMetas: readonly RunMeta[] = [
      META({ nodeCount: -1 }),
      META({ nodeCount: 1.5 }),
      META({ nodeCount: Number.NaN }),
      META({ subject: 7 as unknown as string }),
      META({ dagFingerprint: false as unknown as string }),
      META({ frameworkVersion: 2 as unknown as string }),
    ];
    for (const meta of invalidMetas) {
      const result = await cp.setMeta(R("run-e2"), meta);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a rejection");
      expect(result.error.kind).toBe("checkpoint-write-failed");
    }
  });

  it("rejects a node state that is not an object, and one with an invalid completedAt", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-e3"), META());
    // Same rationale as above: the port type forbids these, the boundary must
    // still refuse them rather than throw.
    const notAnObject = await cp.saveNode(R("run-e3"), null as unknown as NodeState);
    expect(notAnObject.ok).toBe(false);
    const badDate = await cp.saveNode(R("run-e3"), {
      nodeId: N("n1"),
      output: 1,
      completedAt: new Date("nope"),
    });
    expect(badDate.ok).toBe(false);
    if (badDate.ok) throw new Error("expected a rejection");
    expect(badDate.error.kind).toBe("checkpoint-write-failed");
  });

  it("rejects every non-lossless output class with checkpoint-write-failed and no bytes", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-e4"), META());

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    let accessorReads = 0;
    const accessor = Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => { accessorReads++; return "must-not-run"; },
    });
    class UnsupportedOutput {
      readonly value = 1;
    }
    let tooDeep: unknown = "leaf";
    for (let depth = 0; depth < 513; depth++) tooDeep = { next: tooDeep };

    const cases: readonly (readonly [string, unknown])[] = [
      ["cycle", circular],
      ["function", () => "not JSON"],
      ["symbol", Symbol("not JSON")],
      ["bigint", 1n],
      ["NaN", { nested: Number.NaN }],
      ["infinity", { nested: Number.POSITIVE_INFINITY }],
      ["accessor", accessor],
      ["class instance", new UnsupportedOutput()],
      ["unsupported prototype", /regexp/],
      ["sparse array", new Array(1)],
      ["invalid date", new Date("invalid")],
      ["excessive depth", tooDeep],
    ];
    for (const [label, output] of cases) {
      const result = await cp.saveNode(R("run-e4"), node("n1", output));
      expect(result.ok, label).toBe(false);
      if (result.ok) throw new Error(`expected ${label} rejection`);
      expect(result.error.kind).toBe("checkpoint-write-failed");
    }
    expect(accessorReads).toBe(0);
    expect(existsSync(nodesDirOf(directory, "run-e4"))).toBe(false);
  });

  it("rejects malformed or unreadable options without throwing", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-opts"), META({ dagFingerprint: "fp" }));

    const nullSaveOpts = await cp.saveNode(
      R("run-opts"),
      node("n1", 1),
      null as unknown as Parameters<Checkpointer["saveNode"]>[2],
    );
    expect(nullSaveOpts.ok).toBe(false);
    if (nullSaveOpts.ok) throw new Error("expected a rejection");
    expect(nullSaveOpts.error.kind).toBe("checkpoint-write-failed");

    const throwingOpts = new Proxy(
      { expectedDagFingerprint: "fp" },
      {
        get: () => {
          throw new Error("unreadable options");
        },
      },
    ) as Parameters<Checkpointer["load"]>[1];
    const load = await cp.load(R("run-opts"), throwingOpts);
    expect(load.ok).toBe(false);
    if (load.ok) throw new Error("expected a rejection");
    expect(load.error.kind).toBe("cache-error");
  });

  it("maps setMeta filesystem failures to cache-error(setMeta)", async () => {
    const directory = freshDirectory();
    writeFileSync(join(directory, "run-e5"), "not a directory");
    const result = await createFileCheckpointer(directory).setMeta(R("run-e5"), META());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("cache-error");
    if (result.error.kind !== "cache-error") throw new Error("unreachable");
    expect(result.error.operation).toBe("setMeta");
  });

  it("maps a run path squatting with a regular file to typed cache-error(load) — never clean ok(null)", async () => {
    // round-14 A3: the US2 contract says UNKNOWN runs (absent path) read as a
    // clean `null`; a run path OCCUPIED by a regular file is a filesystem
    // conflict, not an unknown run — `verifyDirectory` throws its
    // non-directory verdict and the load boundary must carry it as a typed
    // `cache-error(load)`, never masquerade it as "no checkpoint".
    const directory = freshDirectory();
    writeFileSync(join(directory, "run-squat"), "not a directory");
    const result = await createFileCheckpointer(directory).load(R("run-squat"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("cache-error");
    if (result.error.kind !== "cache-error") throw new Error("unreachable");
    expect(result.error.operation).toBe("load");
    expect(result.error.message).toContain("run-squat");
  });

  it("reports an unreadable meta.json as a typed cache-error(load)", async () => {
    const directory = freshDirectory();
    // A directory where meta.json belongs: readable path, unreadable file.
    mkdirSync(join(directory, "run-e6", META_FILE), { recursive: true });
    const result = await createFileCheckpointer(directory).load(R("run-e6"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("cache-error");
    if (result.error.kind !== "cache-error") throw new Error("unreachable");
    expect(result.error.operation).toBe("load");
  });

  it("maps throwing clocks to typed cache errors on write and load", async () => {
    const directory = freshDirectory();
    const failingClock = createFileCheckpointer(directory, {
      now: () => {
        throw new Error("clock unavailable");
      },
    });
    const write = await failingClock.setMeta(R("run-clock"), META());
    expect(write.ok).toBe(false);
    if (write.ok || write.error.kind !== "cache-error") throw new Error("expected cache-error");
    expect(write.error.operation).toBe("setMeta");

    writeRawMeta(
      directory,
      "run-clock",
      rawCanonicalMetaJson({ startedAt: new Date().toISOString() }),
    );
    const load = await failingClock.load(R("run-clock"));
    expect(load.ok).toBe(false);
    if (load.ok || load.error.kind !== "cache-error") throw new Error("expected cache-error");
    expect(load.error.operation).toBe("load");

    // The non-finite clock is NOT re-probed here: the dedicated
    // "non-finite clock timestamps on setMeta and load are permanent
    // cache-errors" test above covers it more thoroughly (both operations, plus
    // failureClass/retriability). This test is about a clock that THROWS.
  });

  it("maps finite Date-unrepresentable clock values to cache-error", async () => {
    const beyondDateRange = 8_640_000_000_000_001;
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory, { now: () => beyondDateRange });

    const write = await cp.setMeta(R("run-clock-range"), META());
    expect(write.ok).toBe(false);
    if (write.ok || write.error.kind !== "cache-error") throw new Error("expected cache-error");
    expect(write.error.operation).toBe("setMeta");
    expect(write.error.message).toContain("non-representable timestamp");
    expect(existsSync(join(directory, "run-clock-range"))).toBe(false);

    writeRawMeta(
      directory,
      "run-clock-range",
      rawCanonicalMetaJson({ startedAt: new Date().toISOString() }),
    );
    const load = await cp.load(R("run-clock-range"));
    expect(load.ok).toBe(false);
    if (load.ok || load.error.kind !== "cache-error") throw new Error("expected cache-error");
    expect(load.error.operation).toBe("load");
    expect(load.error.message).toContain("non-representable timestamp");
  });
});
