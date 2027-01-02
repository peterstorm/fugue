/**
 * Tests for `src/file/checkpointer.ts` — composite addressing (ADR-0075),
 * output fidelity, and per-entry corruption handling (FR-022, FR-028).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createFileCheckpointer } from "../file/checkpointer.js";
import { keyDigest } from "../file/layout.js";
import type { Checkpointer } from "../checkpoint/checkpointer.js";
import { N, R } from "./_id-helpers.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import {
  createTempDirectoryTracker,
  corruptAddressValues,
  META,
  node,
  nodesDirOf,
  rawNodeWithOutput,
  writeRawMeta,
  writeRawNode,
} from "./_file-checkpointer-fixtures.js";

const { freshDirectory, cleanup } = createTempDirectoryTracker();
afterEach(() => {
  __resetFrameworkLogger();
});
afterAll(cleanup);

// ---------------------------------------------------------------------------
// FR-022 / ADR-0075 — composite addressing
// ---------------------------------------------------------------------------

describe("FileCheckpointer — composite addressing (FR-022, ADR-0075)", () => {
  it("stores every distinct address as a distinct entry and returns them all", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-x"), META({ nodeCount: 7 }));

    const addresses: readonly (readonly [string, Parameters<Checkpointer["saveNode"]>[2], string])[] = [
      ["n1", undefined, "n1"],
      ["n1", { index: 0 }, "dag@n1@0@0"],
      ["n1", { index: 1 }, "dag@n1@1@0"],
      ["n1", { attempt: 1 }, "dag@n1@0@1"],
      ["n1", { index: 1, attempt: 1 }, "dag@n1@1@1"],
      ["n1", { namespace: "sub", index: 0 }, "sub@n1@0@0"],
      ["n2", { index: 0 }, "dag@n2@0@0"],
    ];

    for (const [nodeId, opts, expectedKey] of addresses) {
      const saved = await cp.saveNode(R("run-x"), node(nodeId, expectedKey), opts);
      expect(saved.ok).toBe(true);
    }

    // Distinct addresses ⇒ distinct digest filenames, no collisions.
    expect(readdirSync(nodesDirOf(directory, "run-x")).sort()).toHaveLength(addresses.length);

    const result = await cp.load(R("run-x"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes).sort()).toEqual(
      addresses.map(([, , key]) => key).sort(),
    );
    for (const [nodeId, , expectedKey] of addresses) {
      // The entry is keyed by the stored nodeKey; `nodeId` inside it still
      // names the real node (ADR-0075).
      expect(result.value.nodes[expectedKey]!.output).toBe(expectedKey);
      expect(result.value.nodes[expectedKey]!.nodeId).toBe(N(nodeId));
    }
    // Always present, empty when nothing was dropped (round-23 tda-3).
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([]);
  });

  it("rejects a namespace-only save with a typed checkpoint-write-failed (index and attempt both absent)", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-fold"), META());
    await cp.saveNode(R("run-fold"), node("n1", "canonical"));

    // A namespace without index/attempt is an ambiguous composite address
    // (ADR-0075): the codec refuses to silently discard it and store under the
    // bare canonical nodeId — the file backend converts the refusal into a
    // typed error, never a raw throw.
    const result = await cp.saveNode(
      R("run-fold"),
      node("n1", "namespaced"),
      // @ts-expect-error — namespace-only is intentionally unrepresentable.
      { namespace: "other" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("checkpoint-write-failed");
      if (result.error.kind === "checkpoint-write-failed") {
        expect(result.error.message).toMatch(/without index\/attempt/);
      }
    }

    // Unaffected: only the canonical entry exists and its value is intact.
    expect(readdirSync(nodesDirOf(directory, "run-fold"))).toEqual([`${keyDigest("n1")}.json`]);
    const loaded = await cp.load(R("run-fold"));
    if (!loaded.ok || loaded.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(loaded.value.nodes)).toEqual(["n1"]);
    expect(loaded.value.nodes["n1"]!.output).toBe("canonical");
  });

  it("never collides a composite key with a canonical nodeId of the same spelling", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-collide"), META());
    // The canonical id `dag` and the composite address `dag@dag@0@0` are two
    // genuinely different addresses; `@` is outside ID_PATTERN so they can
    // never be spelled the same way.
    await cp.saveNode(R("run-collide"), node("dag", "canonical"));
    await cp.saveNode(R("run-collide"), node("dag", "composite"), { index: 0 });

    const result = await cp.load(R("run-collide"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.nodes["dag"]!.output).toBe("canonical");
    expect(result.value.nodes["dag@dag@0@0"]!.output).toBe("composite");
  });

  // `__proto__` matches ID_PATTERN (`_` is in the charset), so it is a
  // LEGAL nodeId. Building the returned map with `nodes[key] = state` would
  // hit `Object.prototype`'s `__proto__` setter and re-parent the map instead
  // of storing an entry — the node would vanish with no `corruptNodeAddresses`
  // trace, which is exactly the silent loss US2 forbids.
  it("round-trips prototype-named node ids (__proto__/constructor/prototype) as OWN entries", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-proto"), META({ nodeCount: 3 }));
    const hostileIds = ["__proto__", "constructor", "prototype"] as const;
    for (const id of hostileIds) {
      expect((await cp.saveNode(R("run-proto"), node(id, `out-${id}`))).ok).toBe(true);
    }

    const result = await cp.load(R("run-proto"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes).sort()).toEqual([...hostileIds].sort());
    for (const id of hostileIds) {
      expect(Object.hasOwn(result.value.nodes, id)).toBe(true);
      expect(result.value.nodes[id]!.output).toBe(`out-${id}`);
      expect(result.value.nodes[id]!.nodeId).toBe(N(id));
    }
    // Always present, empty when nothing was dropped (round-23 tda-3).
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([]);
    // The map itself was never re-parented by the `__proto__` entry.
    expect(Object.getPrototypeOf(result.value.nodes)).toBe(Object.prototype);
  });

  it("round-trips a composite address whose nodeId and namespace are __proto__", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-proto2"), META());
    const saved = await cp.saveNode(R("run-proto2"), node("__proto__", "composite"), {
      namespace: "__proto__",
      index: 1,
    });
    expect(saved.ok).toBe(true);

    const result = await cp.load(R("run-proto2"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes)).toEqual(["__proto__@__proto__@1@0"]);
    expect(result.value.nodes["__proto__@__proto__@1@0"]!.output).toBe("composite");
  });

  it("addresses node files by the sha256 digest of the stored nodeKey (ADR-0076)", async () => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-digest"), META());
    await cp.saveNode(R("run-digest"), node("n1", 1), { namespace: "sub", index: 2, attempt: 3 });
    expect(readdirSync(nodesDirOf(directory, "run-digest"))).toEqual([
      `${keyDigest("sub@n1@2@3")}.json`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Output fidelity
// ---------------------------------------------------------------------------

describe("FileCheckpointer — output fidelity", () => {
  it("round-trips Map/Set/Date inside a node output", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-fid"), META());
    const output = {
      map: new Map<string, number>([["a", 1]]),
      set: new Set([1, 2]),
      when: new Date("2023-07-08T09:10:11.012Z"),
      nested: [{ deep: true }],
    };
    await cp.saveNode(R("run-fid"), node("n1", output));

    const result = await cp.load(R("run-fid"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(result.value.nodes["n1"]!.output).toEqual(output);
    expect(result.value.nodes["n1"]!.completedAt.toISOString()).toBe("2025-06-01T12:00:00.000Z");
  });

  it("round-trips an undefined output without treating the entry as corrupt", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-undef"), META());
    await cp.saveNode(R("run-undef"), node("n1", undefined));

    const result = await cp.load(R("run-undef"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes)).toEqual(["n1"]);
    expect(result.value.nodes["n1"]!.output).toBeUndefined();
    // Always present, empty when nothing was dropped (round-23 tda-3).
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([]);
  });

  it("preserves distinct object-key identities even when their serialized shapes match", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-object-keys"), META());
    const first = { id: 1 };
    const second = { id: 1 };
    await cp.saveNode(
      R("run-object-keys"),
      node("n1", new Map<Readonly<{ id: number }>, string>([[first, "first"], [second, "second"]])),
    );

    const result = await cp.load(R("run-object-keys"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    const output = result.value.nodes["n1"]!.output;
    expect(output).toBeInstanceOf(Map);
    expect([...(output as Map<unknown, unknown>).entries()]).toEqual([
      [{ id: 1 }, "first"],
      [{ id: 1 }, "second"],
    ]);
  });

  it("preserves distinct Set object identities with equal serialized shapes", async () => {
    const cp = createFileCheckpointer(freshDirectory());
    await cp.setMeta(R("run-object-set"), META());
    const first = { id: 1 };
    const second = { id: 1 };
    await cp.saveNode(
      R("run-object-set"),
      node("n1", new Set<unknown>([first, second, "primitive", undefined])),
    );

    const result = await cp.load(R("run-object-set"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    const output = result.value.nodes["n1"]!.output;
    expect(output).toBeInstanceOf(Set);
    expect([...(output as Set<unknown>).values()]).toEqual([
      { id: 1 },
      { id: 1 },
      "primitive",
      undefined,
    ]);
  });
});

// ---------------------------------------------------------------------------
// FR-028 — per-entry corruption is dropped and surfaced
// ---------------------------------------------------------------------------

describe("FileCheckpointer — corrupt node entries (FR-028)", () => {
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

  const expectWarningsFor = (addresses: readonly string[]): void => {
    expect(warnings).toHaveLength(addresses.length);
    for (const address of addresses) {
      const warning = warnings.find((candidate) => candidate.includes(`address=${address}:`));
      expect(warning).toBeDefined();
      expect(warning).toContain("[FileCheckpointer] Dropping corrupt checkpoint entry");
      expect(warning).toContain("runId=run-c");
    }
  };

  const seed = async (): Promise<{ directory: string; cp: Checkpointer }> => {
    const directory = freshDirectory();
    const cp = createFileCheckpointer(directory);
    await cp.setMeta(R("run-c"), META({ nodeCount: 5 }));
    await cp.saveNode(R("run-c"), node("good", "kept"));
    return { directory, cp };
  };

  const loadCorruptOutputs = async (
    directory: string,
    cp: Checkpointer,
    outputs: readonly (readonly [string, string])[],
  ): Promise<readonly string[]> => {
    for (const [nodeKey, outputJson] of outputs) {
      writeRawNode(
        directory,
        "run-c",
        `${keyDigest(nodeKey)}.json`,
        rawNodeWithOutput(nodeKey, outputJson),
      );
    }

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes)).toEqual(["good"]);
    const addresses = outputs.map(([nodeKey]) => nodeKey);
    expect([...corruptAddressValues(result.value.corruptNodeAddresses)].sort()).toEqual([...addresses].sort());
    expectWarningsFor(addresses);
    return addresses;
  };

  it("drops a truncated entry and surfaces its FILENAME (the nodeKey is unrecoverable)", async () => {
    const { directory, cp } = await seed();
    const fileName = `${keyDigest("truncated")}.json`;
    writeRawNode(directory, "run-c", fileName, '{"nodeKey":"trunc');

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes)).toEqual(["good"]);
    expect(result.value.nodes["good"]!.output).toBe("kept");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([fileName]);
    expectWarningsFor([fileName]);
  });

  it("drops a digest-mismatched entry and surfaces its recoverable nodeKey", async () => {
    const { directory, cp } = await seed();
    const fileName = `${keyDigest("addressed-as")}.json`;
    writeRawNode(
      directory,
      "run-c",
      fileName,
      JSON.stringify({
        nodeKey: "claims-to-be",
        nodeId: "claims-to-be",
        output: 1,
        completedAt: "2025-06-01T12:00:00.000Z",
      }),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual(["claims-to-be"]);
    expect(result.value.nodes["claims-to-be"]).toBeUndefined();
    expectWarningsFor(["claims-to-be"]);
  });

  it("drops an entry with a well-formed, correctly-addressed nodeKey and surfaces the NODEKEY", async () => {
    const { directory, cp } = await seed();
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest("dag@n9@0@0")}.json`,
      JSON.stringify({
        nodeKey: "dag@n9@0@0",
        nodeId: "n9",
        output: 1,
        completedAt: "not-a-date",
      }),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual(["dag@n9@0@0"]);
    expectWarningsFor(["dag@n9@0@0"]);
  });

  it("drops Date-parseable non-canonical completedAt values, warns, and surfaces every nodeKey", async () => {
    const { directory, cp } = await seed();
    const nonCanonical = [
      ["date-only", "2025-06-01"],
      ["missing-millis", "2025-06-01T12:00:00Z"],
      ["offset", "2025-06-01T13:00:00.000+01:00"],
    ] as const;
    for (const [nodeKey, completedAt] of nonCanonical) {
      writeRawNode(
        directory,
        "run-c",
        `${keyDigest(nodeKey)}.json`,
        JSON.stringify({ nodeKey, nodeId: nodeKey, output: 1, completedAt }),
      );
    }

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    const addresses = nonCanonical.map(([nodeKey]) => nodeKey);
    expect(Object.keys(result.value.nodes)).toEqual(["good"]);
    expect([...corruptAddressValues(result.value.corruptNodeAddresses)].sort()).toEqual([...addresses].sort());
    expectWarningsFor(addresses);
    expect(
      warnings.every((warning) =>
        warning.includes("completedAt must be a canonical ISO timestamp"),
      ),
    ).toBe(true);
  });

  it("drops an entry missing its output field and surfaces the nodeKey", async () => {
    const { directory, cp } = await seed();
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest("n8")}.json`,
      JSON.stringify({ nodeKey: "n8", nodeId: "n8", completedAt: "2025-06-01T12:00:00.000Z" }),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual(["n8"]);
    expectWarningsFor(["n8"]);
  });

  it("drops a wrongly named *.json file and surfaces its recoverable nodeKey", async () => {
    const { directory, cp } = await seed();
    writeRawNode(directory, "run-c", "not-a-digest.json", JSON.stringify({ nodeKey: "x" }));

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual(["x"]);
    expectWarningsFor(["x"]);
  });

  it("drops an entry whose nodeKey and nodeId disagree", async () => {
    const { directory, cp } = await seed();
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest("dag@n1@2@0")}.json`,
      JSON.stringify({
        nodeKey: "dag@n1@2@0",
        nodeId: "n2",
        output: 1,
        completedAt: "2025-06-01T12:00:00.000Z",
      }),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual(["dag@n1@2@0"]);
    expect(result.value.nodes["dag@n1@2@0"]).toBeUndefined();
    expectWarningsFor(["dag@n1@2@0"]);
  });

  it("drops an entry whose nodeKey is a malformed composite address", async () => {
    const { directory, cp } = await seed();
    const malformed = "dag@n1@notanumber@0";
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest(malformed)}.json`,
      JSON.stringify({
        nodeKey: malformed,
        nodeId: "n1",
        output: 1,
        completedAt: "2025-06-01T12:00:00.000Z",
      }),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([`${keyDigest(malformed)}.json`]);
    expectWarningsFor([`${keyDigest(malformed)}.json`]);
  });

  it("surfaces every corrupt address at once while keeping all good entries", async () => {
    const { directory, cp } = await seed();
    await cp.saveNode(R("run-c"), node("good2", "kept2"), { index: 3 });
    writeRawNode(directory, "run-c", `${keyDigest("a")}.json`, "nope");
    writeRawNode(directory, "run-c", `${keyDigest("b")}.json`, "[]");

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes).sort()).toEqual(["dag@good2@3@0", "good"]);
    const corruptAddresses = [`${keyDigest("a")}.json`, `${keyDigest("b")}.json`];
    expect([...corruptAddressValues(result.value.corruptNodeAddresses)].sort()).toEqual(
      [...corruptAddresses].sort(),
    );
    expectWarningsFor(corruptAddresses);
  });

  it("rejects non-canonical and ambiguous serializer tags before deserialization", async () => {
    const { directory, cp } = await seed();
    const adversarialOutputs: readonly (readonly [string, string])[] = [
      ["map-extra", '{"__map__":[["kept",1]],"extra":"would-be-truncated"}'],
      ["map-wide-tuple", '{"__map__":[["key",1,"silently-ignored"]]}'],
      ["set-extra", '{"__set__":[1,2],"extra":true}'],
      ["date-noncanonical", '{"__date__":"2025-01-01"}'],
      ["undefined-extra", '{"__undefined__":true,"extra":1}'],
      ["map-malformed", '{"__map__":"not-an-array"}'],
    ];
    await loadCorruptOutputs(directory, cp, adversarialOutputs);
    expect(warnings.every((warning) => /canonical|serializer-tag|__map__/.test(warning))).toBe(true);
  });

  it("drops raw Map bytes with a duplicate primitive key instead of collapsing an entry", async () => {
    const { directory, cp } = await seed();
    const nodeKey = "duplicate-map-key";
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest(nodeKey)}.json`,
      rawNodeWithOutput(nodeKey, '{"__map__":[["same",1],["same",2]]}'),
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(Object.keys(result.value.nodes)).toEqual(["good"]);
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([nodeKey]);
    expectWarningsFor([nodeKey]);
    expect(warnings[0]).toContain("duplicates a primitive Map key");
  });

  it("rejects duplicate primitive raw Set values using SameValueZero semantics", async () => {
    const { directory, cp } = await seed();
    const adversarialSets: readonly (readonly [string, string])[] = [
      ["set-duplicate-string", '{"__set__":["same","same"]}'],
      ["set-duplicate-zero", '{"__set__":[0,-0]}'],
      ["set-duplicate-null", '{"__set__":[null,null]}'],
      ["set-duplicate-boolean", '{"__set__":[true,true]}'],
      [
        "set-duplicate-undefined",
        '{"__set__":[{"__undefined__":true},{"__undefined__":true}]}',
      ],
    ];
    await loadCorruptOutputs(directory, cp, adversarialSets);
    expect(warnings.every((warning) => warning.includes("duplicates a primitive Set value"))).toBe(true);
  });

  it("rejects pollution-filtered keys in raw output, including inside serializer tags", async () => {
    const { directory, cp } = await seed();
    const adversarialOutputs: readonly (readonly [string, string])[] = [
      ["pollution-constructor", '{"safe":1,"constructor":{"polluted":true}}'],
      ["pollution-proto", '{"__proto__":{"polluted":true}}'],
      ["pollution-in-map", '{"__map__":[["safe",{"prototype":{"polluted":true}}]]}'],
    ];
    await loadCorruptOutputs(directory, cp, adversarialOutputs);
    expect(warnings.every((warning) => warning.includes("prototype-pollution-filtered"))).toBe(true);
  });

  it("rejects a stored node envelope with unknown fields instead of truncating it", async () => {
    const { directory, cp } = await seed();
    const nodeKey = "extra-envelope-field";
    writeRawNode(
      directory,
      "run-c",
      `${keyDigest(nodeKey)}.json`,
      `{"nodeKey":"${nodeKey}","nodeId":"${nodeKey}","output":1,"completedAt":"2025-06-01T12:00:00.000Z","ignored":true}`,
    );

    const result = await cp.load(R("run-c"));
    if (!result.ok || result.value === null) throw new Error("expected a loaded run state");
    expect(corruptAddressValues(result.value.corruptNodeAddresses)).toEqual([nodeKey]);
    expectWarningsFor([nodeKey]);
    expect(warnings[0]).toContain("unknown node-envelope field");
  });

  it("returns cache-error(load) for a *.json directory/read failure without warning or dropping", async () => {
    const { directory, cp } = await seed();
    const fileName = `${keyDigest("unreadable")}.json`;
    mkdirSync(join(nodesDirOf(directory, "run-c"), fileName));

    const result = await cp.load(R("run-c"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("cache-error");
    if (result.error.kind !== "cache-error") throw new Error("unreachable");
    expect(result.error.operation).toBe("load");
    expect(result.error.message).toContain(fileName.slice(0, 60));
    expect(result.error.message).toContain("non-file entry");
    expect(warnings).toEqual([]);
  });

  it("a throwing required corrupt-node warning logger returns cache-error(load)", async () => {
    const { directory, cp } = await seed();
    const fileName = `${keyDigest("logger-failure")}.json`;
    writeRawNode(directory, "run-c", fileName, "truncated{");
    let warningAttempted = false;
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => {
        warningAttempted = true;
        throw new Error("logger unavailable");
      },
      error: () => {},
    });

    const result = await cp.load(R("run-c"));
    expect(warningAttempted).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected required-warning failure");
    expect(result.error).toMatchObject({ kind: "cache-error", operation: "load" });
    if (result.error.kind === "cache-error") {
      expect(result.error.message).toContain("failed to report dropped corrupt checkpoint entry");
      expect(result.error.message).toContain("logger unavailable");
    }
  });

  it("reports a corrupt meta as checkpoint-corrupt, not as a per-entry drop", async () => {
    const directory = freshDirectory();
    writeRawMeta(directory, "run-bad", JSON.stringify({ dagId: 7, startedAt: "x", nodeCount: 1, createdAt: "y" }));
    const result = await createFileCheckpointer(directory).load(R("run-bad"));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.error.kind).toBe("checkpoint-corrupt");
    expect(warnings).toEqual([]);
  });
});
