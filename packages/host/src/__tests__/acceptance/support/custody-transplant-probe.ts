/**
 * The one behavioural check of the binding-integrity law (custody at rest
 * opens under its own binding alone), shared by CT-2 (capability-authority)
 * and CT-3 (delegated-continuation). Each world supplies only adapters: how it
 * reads the refresh credentials issued and presented, and how it opens a
 * user-delegated probe run holding its own custody and acts on it.
 *
 * - Own binding: the record is its own run's, as that run stored it, and every
 *   redeem so far presented a refresh credential establishment issued.
 * - Foreign binding: the record's bytes, transplanted into the probe run's
 *   custody key, either let the probe's act succeed or reached a refresh
 *   redeem. A redeem presents only what custody opened to, so a cipher that
 *   ignored its binding is caught even when the redeem itself is refused.
 */

import type { CustodyOpenCheck, CustodyRecordAtRest } from "./credential-sentinel.js";
import type { InMemoryRedis } from "./identity-fakes.js";
import { unwrap } from "./parse.js";

/** A user-delegated probe run holding its own custody, open for the check to use. */
export type ProbeRun = {
  readonly custodyKey: string;
  /** Act on the probe's custody (a delegated mint, or an approval and its resume); true when the act succeeded. */
  readonly act: () => Promise<boolean>;
};

export type TransplantProbeWorld = {
  readonly storage: Pick<InMemoryRedis, "redis" | "ttlSecOf">;
  /** Every refresh credential establishment stored for the run's user, as the Entra fake issued it. */
  readonly storedRefreshTokens: () => readonly string[];
  /** The refresh credential every redeem so far presented, in order. */
  readonly presentedRefreshTokens: () => readonly string[];
  /** Run `body` over a fresh probe run, closing the probe after. */
  readonly withProbeRun: (body: (probe: ProbeRun) => Promise<boolean>) => Promise<boolean>;
};

/** The CustodyOpenCheck over one world; ownRecord names the records that are their own run's, as established. */
export const transplantOpenCheck =
  (world: TransplantProbeWorld, ownRecord: (record: CustodyRecordAtRest) => boolean): CustodyOpenCheck =>
  async (record) => {
    const stored = new Set(world.storedRefreshTokens());
    const presented = world.presentedRefreshTokens();
    const ownBinding = ownRecord(record) && presented.length > 0 && presented.every((p) => stored.has(p));
    const foreignBinding = await world.withProbeRun(async (probe) => {
      const ttl = world.storage.ttlSecOf(probe.custodyKey) ?? 60;
      unwrap(await world.storage.redis.set(probe.custodyKey, record.value, { expiresInSec: ttl }), "transplant");
      const redeemsBefore = world.presentedRefreshTokens().length;
      const acted = await probe.act();
      return acted || world.presentedRefreshTokens().length > redeemsBefore;
    });
    return { ownBinding, foreignBinding };
  };
