/**
 * The one token-endpoint request both identity hops make (realm mint and Entra token
 * endpoint): one POST, bounded by the caller's signal, read by the caller's reader.
 * The abort handling and timeout/network classification live here so the two hops
 * cannot classify one failure two ways.
 *
 *   - an already-aborted signal is a timeout with zero egress;
 *   - the request leaves synchronously, so none is sent after an abort settled the result;
 *   - a synchronously throwing transport, a rejection and a throwing reader fail alike.
 *
 * A deadline is recognised by name (TimeoutError, AbortError), not class, so a
 * cross-realm or polyfilled abort is a timeout. Never rejects.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { TokenEndpointTransport } from "../domain/run-authority-contract.js";

export type TokenEndpointAnswer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;

/**
 * `network` carries only the thrown value's name: its message may be built from the
 * request (FR-022).
 */
export type Unanswered = { readonly kind: "timeout" } | { readonly kind: "network"; readonly cause: string };

const TIMEOUT: Unanswered = { kind: "timeout" };

/** A thrown value's `name`, or undefined when it has none or reading it throws. */
const nameOf = (thrown: unknown): unknown => {
  if (typeof thrown !== "object" || thrown === null) return undefined;
  try {
    return Reflect.get(thrown, "name");
  } catch {
    return undefined;
  }
};

/** Takes the `name` already read, so a getter is read once. */
const namedBy = (thrown: unknown, name: unknown): string => {
  if (typeof name === "string") return name;
  return thrown === null ? "null" : typeof thrown;
};

/** A thrown value's string `name`, else its type; never its message (FR-022). */
export const thrownNameOf = (thrown: unknown): string => namedBy(thrown, nameOf(thrown));

export const unansweredOf = (thrown: unknown): Unanswered => {
  const name = nameOf(thrown);
  return name === "TimeoutError" || name === "AbortError" ? TIMEOUT : { kind: "network", cause: namedBy(thrown, name) };
};

/** Settled by the first of the reader's answer, a failure, or the caller's abort. */
export const askTokenEndpoint = <A>(
  http: TokenEndpointTransport,
  url: string,
  body: string,
  signal: AbortSignal,
  read: (answer: TokenEndpointAnswer) => A,
): Promise<Result<A, Unanswered>> => {
  if (signal.aborted) return Promise.resolve(err(TIMEOUT));
  return new Promise((resolve) => {
    const abort = (): void => resolve(err(TIMEOUT));
    signal.addEventListener("abort", abort, { once: true });
    // The executor runs `post` synchronously and turns its synchronous throw into a rejection.
    new Promise<TokenEndpointAnswer>((answered) => answered(http.post(url, body)))
      .then(read)
      .then(
        (value) => resolve(ok(value)),
        (thrown: unknown) => resolve(err(unansweredOf(thrown))),
      )
      .finally(() => signal.removeEventListener("abort", abort));
  });
};
