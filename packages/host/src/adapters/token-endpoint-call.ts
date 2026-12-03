/**
 * The one token-endpoint request both identity hops make, the realm mint
 * (realm-assertion-mint-http.ts) and the Entra token endpoint
 * (entra-token-endpoint.ts): one POST through the injected
 * TokenEndpointTransport, bounded by the caller's signal, its answer read by
 * the caller's reader. Each hop supplies only the reader; the abort listener,
 * the synchronous-throw guard and the timeout/network classification live here,
 * so the two hops cannot classify one failure two ways.
 *
 *   - an already-aborted signal is a timeout with zero egress;
 *   - the request leaves synchronously, so none is sent after an abort has
 *     settled the result, and an abort in flight settles a timeout;
 *   - a transport that throws before returning a promise, one that rejects
 *     and a reader that throws all fail alike, through unansweredOf.
 *
 * A deadline is recognised by its name (TimeoutError, AbortError), not by its
 * class, so a cross-realm or polyfilled abort is a timeout on both hops.
 * Never rejects.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { TokenEndpointTransport } from "../domain/run-authority-contract.js";

/** What the transport resolved: a status and a JSON body, wire data until a reader parses it. */
export type TokenEndpointAnswer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;

/**
 * A request with no answer to read: its deadline elapsed or the caller aborted
 * (`timeout`), else the transport failed (`network`), carrying only the thrown
 * value's name (thrownNameOf) as its `cause`, so a hop can name the failure in
 * a diagnostic. The thrown value itself is never carried: no caller can reach
 * its message, which a transport may build from the request (FR-022).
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

/** thrownNameOf over a `name` already read, so one classification reads a getter once. */
const namedBy = (thrown: unknown, name: unknown): string => {
  if (typeof name === "string") return name;
  return thrown === null ? "null" : typeof thrown;
};

/**
 * What a diagnostic may say of a thrown value: its string `name` (TypeError,
 * AbortError), else its type. Never its message, which a transport may build
 * from the request it was given (FR-022).
 */
export const thrownNameOf = (thrown: unknown): string => namedBy(thrown, nameOf(thrown));

/**
 * Pure: a request deadline or an abort is a timeout, whatever realm built it;
 * anything else is the network's, named as thrownNameOf names it. The `name`
 * is read once, so a getter cannot answer the two questions differently.
 */
export const unansweredOf = (thrown: unknown): Unanswered => {
  const name = nameOf(thrown);
  return name === "TimeoutError" || name === "AbortError" ? TIMEOUT : { kind: "network", cause: namedBy(thrown, name) };
};

/**
 * One POST, settled by whichever comes first: the reader's reading of the
 * answer, the transport's (or the reader's) failure, or the caller's abort (a
 * timeout, its reason dropped). Never rejects.
 */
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
