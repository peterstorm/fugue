/**
 * A single-flight, freshness-cached cell of minted tokens: the stateful shell over
 * pure `domain/token-cache.ts`. `obtain(key, acquire)` reuses a fresh cached token
 * (`cache-reuse`), joins an in-flight acquisition for `key` (`cache-reuse`), or leads
 * one (`minted`, carrying `acquire`'s witness). So the count of `minted` results
 * equals the count of real token requests (SC-008).
 *
 * Invariants:
 *   - I1 (no lost update): the only cache write re-reads the live value after the
 *     `acquire` await, so a mint for key A cannot clobber a concurrent mint for B.
 *   - Never rejects or throws: a throwing `acquire` or clock becomes
 *     `err(onThrow(thrown))`, so the promise shared with waiters cannot poison them.
 *   - Lookup, in-flight check and leader registration are one synchronous step.
 *
 * @satisfies SC-008 FR-503
 */

import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import {
  cacheToken,
  effectiveTtlMs,
  emptyCache,
  lookup,
  store,
  type EncodedCacheKey,
  type TokenCache,
} from "../domain/token-cache.js";
import type { EpochMs } from "../domain/run-authority-contract.js";

export type FreshToken<W> = {
  readonly token: string;
  readonly expiresInSec: number;
  /** Caller-defined evidence of how the token was minted, e.g. the authority mode. */
  readonly witness: W;
};

export type TokenAcquisition<W> =
  | { readonly acquisition: "minted"; readonly token: string; readonly witness: W }
  | { readonly acquisition: "cache-reuse"; readonly token: string };

export interface TokenCell<W, E> {
  readonly obtain: (
    key: EncodedCacheKey,
    acquire: () => Promise<Result<FreshToken<W>, E>>,
  ) => Promise<Result<TokenAcquisition<W>, E>>;
}

export interface TokenCellDeps<E> {
  /** Read once per lookup and once per store. */
  readonly now: () => EpochMs;
  /** Maps a value thrown by `acquire` or the clock onto the error channel. */
  readonly onThrow: (thrown: unknown) => E;
}

export const createTokenCell = <W, E>(deps: TokenCellDeps<E>): TokenCell<W, E> => {
  let cache: TokenCache = emptyCache;
  const inFlight = new Map<EncodedCacheKey, Promise<Result<TokenAcquisition<W>, E>>>();

  const lead = async (
    key: EncodedCacheKey,
    acquire: () => Promise<Result<FreshToken<W>, E>>,
  ): Promise<Result<TokenAcquisition<W>, E>> => {
    try {
      const acquired = await acquire();
      if (!acquired.ok) return acquired;
      const { token, expiresInSec, witness } = acquired.value;
      const storedAt = deps.now();
      // I1: `cache` is read here, after the await.
      cache = store(cache, key, cacheToken(token, storedAt, effectiveTtlMs(expiresInSec)), storedAt);
      return ok({ acquisition: "minted", token, witness });
    } catch (thrown) {
      return err(deps.onThrow(thrown));
    }
  };

  const obtain: TokenCell<W, E>["obtain"] = (key, acquire) => {
    // Nothing here awaits, so lookup, in-flight check and registration stay one synchronous step.
    try {
      const cached = lookup(cache, key, deps.now());
      if (cached !== undefined) return Promise.resolve(ok({ acquisition: "cache-reuse", token: cached.token }));

      const shared = inFlight.get(key);
      if (shared !== undefined) {
        return shared.then((r) => (r.ok ? ok({ acquisition: "cache-reuse", token: r.value.token }) : r));
      }

      const led = lead(key, acquire);
      inFlight.set(key, led);
      // `led` never rejects, so the cleanup derived from it cannot reject either.
      void led.then(() => {
        if (inFlight.get(key) === led) inFlight.delete(key);
      });
      return led;
    } catch (thrown) {
      return Promise.resolve(err(deps.onThrow(thrown)));
    }
  };

  return { obtain };
};
