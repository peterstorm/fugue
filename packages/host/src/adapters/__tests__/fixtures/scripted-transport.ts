/**
 * The one scripted TokenEndpointTransport every token-endpoint adapter test
 * posts through: it records each request (its URL and its decoded form) and
 * answers with the scripted steps in order, the last one repeating.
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

export type ScriptedStep = EndpointAnswer | (() => Promise<EndpointAnswer>);

const formOf = (body: string): Readonly<Record<string, string>> => Object.fromEntries(new URLSearchParams(body));

/** A recording transport answering with `steps` in order, the last one repeating. */
export const scriptedTransport = (...steps: readonly ScriptedStep[]): { readonly http: TokenEndpointTransport; readonly calls: readonly Posted[] } => {
  const calls: Posted[] = [];
  const http: TokenEndpointTransport = {
    post: async (url, body) => {
      calls.push({ url, form: formOf(body) });
      const next = steps[Math.min(calls.length - 1, steps.length - 1)];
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
export const lawlessTransport = (answer: () => unknown): { readonly http: TokenEndpointTransport; readonly calls: readonly Posted[] } => {
  const calls: Posted[] = [];
  const http: TokenEndpointTransport = {
    post: (url, body) => {
      calls.push({ url, form: formOf(body) });
      return answer() as Promise<EndpointAnswer>;
    },
  };
  return { http, calls };
};

/** A caller's signal that never aborts. */
export const liveSignal = (): AbortSignal => new AbortController().signal;
