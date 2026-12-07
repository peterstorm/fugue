/**
 * The one scripted TokenEndpointTransport every token-endpoint adapter test
 * posts through: it records each request (its URL and its decoded form) and
 * answers with the scripted steps in order, the last one repeating.
 *
 * `calls()` reads a snapshot of the requests recorded so far: a list a test
 * has read never grows under it as later requests arrive.
 *
 * A step is an answer, or a thunk run when its request arrives: a rejection
 * (`rejecting`), a request that never settles (`hanging`), or any side effect
 * a test needs at that instant (aborting the caller's signal, say).
 *
 * `lawlessTransport` is the out-of-contract twin: its post does whatever the
 * thunk does, typed or not, for tests of a body or a throw the type forbids.
 */

import type { TokenEndpointTransport } from "../../../domain/run-authority-contract.js";

export type EndpointAnswer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;

/** One request as it left the adapter: the URL and the form body, decoded. */
export type Posted = { readonly url: string; readonly form: Readonly<Record<string, string>> };

/** A transport, and the snapshot of every request it has recorded so far. */
export type RecordingTransport = { readonly http: TokenEndpointTransport; readonly calls: () => readonly Posted[] };

export type ScriptedStep = EndpointAnswer | (() => Promise<EndpointAnswer>);

/** The request log both transports keep: `record` answers how many requests have arrived, this one included. */
const requestLog = () => {
  const recorded: Posted[] = [];
  return {
    record: (url: string, body: string): number => recorded.push({ url, form: Object.fromEntries(new URLSearchParams(body)) }),
    calls: (): readonly Posted[] => [...recorded],
  };
};

/** A recording transport answering with `steps` in order, the last one repeating. */
export const scriptedTransport = (...steps: readonly ScriptedStep[]): RecordingTransport => {
  const { record, calls } = requestLog();
  const http: TokenEndpointTransport = {
    post: async (url, body) => {
      const arrived = record(url, body);
      const next = steps[Math.min(arrived - 1, steps.length - 1)];
      if (next === undefined) throw new Error("fixture: no scripted response");
      return typeof next === "function" ? next() : next;
    },
  };
  return { http, calls };
};

/** A step whose request rejects with `error`. */
export const rejecting =
  (error: unknown): ScriptedStep =>
  () =>
    Promise.reject(error);

/** A step whose request never settles: only the caller's signal ends it. */
export const hanging: ScriptedStep = () => new Promise<EndpointAnswer>(() => undefined);

/** A transport that breaks its own contract, recording each request: `post` does whatever `answer` does. */
export const lawlessTransport = (answer: () => unknown): RecordingTransport => {
  const { record, calls } = requestLog();
  const http: TokenEndpointTransport = {
    post: (url, body) => {
      record(url, body);
      return answer() as Promise<EndpointAnswer>;
    },
  };
  return { http, calls };
};

/** A caller's signal that never aborts. */
export const liveSignal = (): AbortSignal => new AbortController().signal;
