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
 *
 * A probe act answers a ProbeActOutcome, never a bare boolean: a probe refused
 * because its custody did not open (the cipher rejected the foreign binding) is
 * the only failure that proves the binding held. A probe that failed for any
 * other cause (a refused approval, a broken probe setup) proves nothing, so the
 * check throws instead of passing vacuously.
 */

import type { FrameworkError, Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import type { CustodyOpenCheck, CustodyRecordAtRest } from "./credential-sentinel.js";
import type { InMemoryRedis } from "./in-memory-redis.js";
import { unwrap } from "./parse.js";

/**
 * What a probe's act did over the custody under its key.
 * - acted: the act succeeded, so custody opened for the probe.
 * - custody-unopenable: the delegated acquisition was refused
 *   reauthorization-required{custody-unopenable}, the one answer a custody
 *   record the cipher cannot open gets (#73). custody-absent is not it: a
 *   record that is gone shows nothing about the binding.
 * - failed: anything else; `cause` names it, never a credential.
 */
export type ProbeActOutcome =
  | { readonly kind: "acted" }
  | { readonly kind: "custody-unopenable" }
  | { readonly kind: "failed"; readonly cause: string };

const ACTED: ProbeActOutcome = { kind: "acted" };
const CUSTODY_UNOPENABLE: ProbeActOutcome = { kind: "custody-unopenable" };

/** A user-delegated probe run holding its own custody, open for the check to use. */
export type ProbeRun = {
  readonly custodyKey: string;
  /** Act on the probe's custody (a delegated mint, or an approval and its resume). */
  readonly act: () => Promise<ProbeActOutcome>;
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

/** A failure is the custody refusal an unopenable record gets: authority-unavailable{reauthorization-required{custody-unopenable}}. */
const isCustodyUnopenable = (error: FrameworkError): boolean =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required" && error.cause.reason === "custody-unopenable";

/** A delegated mint's answer as a probe outcome. */
export const probeOutcomeOfMint = (minted: Result<unknown, FrameworkError>): ProbeActOutcome => {
  if (minted.ok) return ACTED;
  return isCustodyUnopenable(minted.error) ? CUSTODY_UNOPENABLE : { kind: "failed", cause: `the mint failed ${minted.error.kind}` };
};

const settledViewSchema = z.object({
  ok: z.literal(true),
  data: z.object({ status: z.string(), reauthorization: z.object({ reason: z.string() }).passthrough().optional() }).passthrough(),
});

/** A probe run's settled GET /runs/:runId body as a probe outcome: completed acted, parked custody-unopenable was refused by its custody. */
export const probeOutcomeOfRunView = (body: unknown): ProbeActOutcome => {
  const parsed = settledViewSchema.safeParse(body);
  if (!parsed.success) return { kind: "failed", cause: "the probe run's status could not be read" };
  const { status, reauthorization } = parsed.data.data;
  if (status === "completed") return ACTED;
  if (status === "awaiting-reauthorization" && reauthorization?.reason === "custody-unopenable") return CUSTODY_UNOPENABLE;
  return { kind: "failed", cause: `the probe run settled ${status}${reauthorization === undefined ? "" : `{${reauthorization.reason}}`}` };
};

/**
 * Whether the transplanted record opened under the probe's (foreign) binding:
 * yes when the probe acted or a redeem was presented (only an opened custody
 * presents one), no when its custody refused to open. Any other failure with no
 * redeem presented throws: it shows nothing about the binding.
 */
export const openedUnderForeignBinding = (outcome: ProbeActOutcome, redeemPresented: boolean): boolean =>
  match(outcome)
    .with({ kind: "acted" }, () => true)
    .with({ kind: "custody-unopenable" }, () => redeemPresented)
    .with({ kind: "failed" }, ({ cause }) => {
      if (redeemPresented) return true;
      throw new Error(`the transplant probe failed for a cause other than its custody, so it shows nothing about the binding: ${cause}`);
    })
    .exhaustive();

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
      const outcome = await probe.act();
      return openedUnderForeignBinding(outcome, world.presentedRefreshTokens().length > redeemsBefore);
    });
    return { ownBinding, foreignBinding };
  };
