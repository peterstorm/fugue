// The readline-backed ComposeIo adapter — the terminal half of `fugue compose`.
//
//   * Ctrl-D / piped-stdin exhaustion closes the interface; a pending `ask`
//     settles as `{ kind: "closed" }` instead of hanging. One shared close
//     promise, registered up front, races every ask.
//   * A `rl.question` rejection (or, under Bun, a synchronous throw on an
//     already-closed interface) folds to `closed` only when the interface
//     actually closed; otherwise it is a real readline failure and propagates
//     rather than being misreported as a user abort.

import type { ComposeAnswer, ComposeIo } from "./compose.js";

/**
 * The slice of `node:readline/promises`' `Interface` this adapter needs.
 * `@types/node` does not declare the interface's `output` stream, so callers
 * supply it explicitly (bin/fugue.ts passes `process.stdout`).
 */
export interface ReadlineLike {
  question(query: string): Promise<string>;
  once(event: "close", listener: () => void): unknown;
  readonly output: { write(s: string): void };
}

export const readlineComposeIo = (rl: ReadlineLike): ComposeIo => {
  const closed: ComposeAnswer = { kind: "closed" };
  let isClosed = false;
  const closedToAbort: Promise<ComposeAnswer> = new Promise((resolveClosed) => {
    rl.once("close", () => {
      isClosed = true;
      resolveClosed(closed);
    });
  });
  return {
    ask: (q) => {
      // Under Bun, `rl.question` on a closed interface throws synchronously
      // (Node returns a promise that never settles).
      if (isClosed) return Promise.resolve(closed);
      let question: Promise<string>;
      try {
        question = rl.question(`${q}\n> `);
      } catch (e) {
        if (isClosed) return Promise.resolve(closed);
        throw e;
      }
      return Promise.race([
        question.then(
          (text): ComposeAnswer => ({ kind: "answer", text }),
          (e: unknown): ComposeAnswer => {
            if (isClosed) return closed;
            throw e;
          },
        ),
        closedToAbort,
      ]);
    },
    say: (m) => rl.output.write(`${m}\n`),
  };
};
