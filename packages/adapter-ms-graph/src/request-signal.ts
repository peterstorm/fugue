/**
 * The one per-request `AbortSignal` composition for this package, shared by the
 * stock adapter's `graphGet` and the path-resolving wrapper's `graphJson` so a
 * single `requestTimeoutMs` cannot mean two things. A leaf module, to avoid an
 * import cycle (`index.ts` re-exports `path-resolving.ts`).
 */

interface SignalCarrier {
  readonly signal?: AbortSignal;
}

/**
 * Compose the caller signal with a per-request timeout. A non-positive
 * `timeoutMs` means "no timeout", not a zero-length budget. Returns `undefined`
 * when neither source contributes.
 */
export const buildSignal = (
  opts: SignalCarrier | undefined,
  timeoutMs: number,
): AbortSignal | undefined => {
  const signals: AbortSignal[] = [];
  if (opts?.signal) signals.push(opts.signal);
  if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
};

/** `buildSignal` as the `fetch` init field; no key when there is no signal. */
export const signalField = (opts: SignalCarrier | undefined, timeoutMs: number): SignalCarrier => {
  const signal = buildSignal(opts, timeoutMs);
  return signal === undefined ? {} : { signal };
};
