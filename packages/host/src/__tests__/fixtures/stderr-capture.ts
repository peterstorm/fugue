/**
 * Capturing stderr, for the tests that assert a diagnostic reached the host's
 * fallback channel (`logWithoutThrowing` writes to `process.stderr` when the
 * logger itself throws). The write is spied on and never called through, so a
 * test's diagnostics stay out of the run output, and the spy is restored
 * however the captured act ends.
 */

import { spyOn } from "bun:test";

const decoder = new TextDecoder();

/** A chunk as one written entry: decoded, its one trailing newline dropped. */
const entryOf = (chunk: string | Uint8Array): string => (typeof chunk === "string" ? chunk : decoder.decode(chunk)).replace(/\n$/, "");

/**
 * What `act` answered, and every write to stderr while it ran, in order: one
 * entry per write, so a fallback diagnostic is one entry even when its data
 * (a stack) spans lines. `act` may be synchronous or asynchronous; the spy
 * stays in place until it has settled.
 */
export const withStderrCaptured = async <T>(act: () => T | Promise<T>): Promise<{ readonly result: T; readonly writes: readonly string[] }> => {
  const write = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const result = await act();
    return { result, writes: write.mock.calls.map(([chunk]) => entryOf(chunk)) };
  } finally {
    write.mockRestore();
  }
};
