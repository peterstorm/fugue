import { describe, expect, test } from "bun:test";
import { isErr, isOk } from "@fuguejs/framework";
import type { FileRef } from "../index.js";
import { createCachedDocumentParser, isoUtcFromDate, localPathRef, type DocumentSource, type FileMeta } from "../index.js";

const metaFor = (id: string): FileMeta => ({
  id,
  name: id,
  sizeBytes: 1,
  lastModified: isoUtcFromDate(new Date("2027-01-01T00:00:00Z")),
});

const sourceFor = (onContent: (ref: FileRef) => Uint8Array | Promise<Uint8Array>): { source: DocumentSource; contents: FileRef[] } => {
  const contents: FileRef[] = [];
  const source: DocumentSource = {
    getMetadata: async (ref) => {
      if (ref.kind !== "localPath") throw new Error("test uses localPath refs only");
      return { ok: true as const, value: metaFor(ref.path) };
    },
    getContent: async (ref) => {
      contents.push(ref);
      return { ok: true as const, value: await onContent(ref) };
    },
  };
  return { source, contents };
};

describe("cached document parser cancellation", () => {
  test("one caller's abort cancels only its wait, never the shared in-flight read or another caller", async () => {
    let release: ((bytes: Uint8Array) => void) | undefined;
    const gate = new Promise<Uint8Array>((resolve) => { release = resolve; });
    const { source, contents } = sourceFor(() => gate);
    let parses = 0;
    const read = createCachedDocumentParser(async (bytes) => {
      parses += 1;
      return { ok: true as const, value: bytes.length };
    });

    const controller = new AbortController();
    const first = read(source, localPathRef("a.bin"), { signal: controller.signal });
    const second = read(source, localPathRef("a.bin"));
    controller.abort();
    const firstResult = await first;
    expect(isErr(firstResult)).toBe(true);
    if (!firstResult.ok) {
      expect(firstResult.error.kind).toBe("aborted");
      expect(firstResult.error.kind === "aborted" ? firstResult.error.reason : "").toBe("cached document read aborted by caller signal");
    }

    release?.(new Uint8Array(9));
    const secondResult = await second;
    expect(isOk(secondResult) && secondResult.value).toBe(9);
    expect(parses).toBe(1);
    expect(contents).toHaveLength(1);
  });

  test("a throwing parse or source violation settles as a non-retriable node-crash instead of rejecting", async () => {
    const { source } = sourceFor(() => new Uint8Array(1));
    const read = createCachedDocumentParser(async () => {
      throw new Error("parser exploded");
    });
    const r = await read(source, localPathRef("a.bin"));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("node-crash");
      expect(r.error.kind === "node-crash" ? r.error.message : "").toContain("cached document read threw: parser exploded");
    }
    const hostile: DocumentSource = {
      getMetadata: async () => {
        throw new Error("metadata exploded");
      },
      getContent: async () => {
        throw new Error("content exploded");
      },
    };
    const r2 = await read(hostile, localPathRef("b.bin"));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.kind).toBe("node-crash");
  });

  test("an already-aborted caller fails without touching the source", async () => {
    const { source, contents } = sourceFor(() => new Uint8Array(1));
    const read = createCachedDocumentParser(async () => ({ ok: true as const, value: 1 }));
    const controller = new AbortController();
    controller.abort();
    const r = await read(source, localPathRef("a.bin"), { signal: controller.signal });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("aborted");
    expect(contents).toHaveLength(0);
  });
});

describe("cached document parser bounds", () => {
  test("evicts least-recently-used entries beyond maxEntries", async () => {
    const { source, contents } = sourceFor((ref) => new Uint8Array(ref.kind === "localPath" && ref.path === "a" ? 1 : 2));
    let parses = 0;
    const read = createCachedDocumentParser(async (bytes) => {
      parses += 1;
      return { ok: true as const, value: bytes[0] ?? 0 };
    }, { maxEntries: 2 });

    await read(source, localPathRef("a"));
    await read(source, localPathRef("b"));
    await read(source, localPathRef("a")); // a becomes most-recently used
    await read(source, localPathRef("c")); // b is evicted, a stays
    expect(parses).toBe(3);
    expect(contents).toHaveLength(3);

    await read(source, localPathRef("a")); // cached
    expect(parses).toBe(3);
    await read(source, localPathRef("b")); // evicted: parses again
    expect(parses).toBe(4);
  });

  test("defaults to a bounded memo (128 entries)", async () => {
    const { source, contents } = sourceFor(() => new Uint8Array([1]));
    let parses = 0;
    const read = createCachedDocumentParser(async (bytes) => {
      parses += 1;
      return { ok: true as const, value: bytes.length };
    });

    for (let i = 0; i < 128; i += 1) await read(source, localPathRef(`f-${i}`));
    expect(parses).toBe(128);
    await read(source, localPathRef("f-128")); // evicts f-0
    expect(parses).toBe(129);
    await read(source, localPathRef("f-0")); // no longer cached
    expect(parses).toBe(130);
    expect(contents).toHaveLength(130);
  });
});
