/** What makes a delegated credential unavailable after resume, each cause induced at a fake edge. */

import { match } from "ts-pattern";
import type { GraphRequest, GraphResponse } from "../../../adapters/graph-capability.js";
import type { HostConfig } from "../../../domain/config.js";
import { durationOfSeconds } from "../../../domain/duration.js";
import { custodySecondsOf } from "../../../domain/delegated-custody.js";
import type { ReauthorizationReason } from "../../../domain/capability-authority-contract.js";
import type { ClockControl } from "./clock-control.js";
import type { InMemoryRedis } from "./in-memory-redis.js";
import { unwrap } from "./parse.js";
import { CUSTODY_KEYSPACE, custodyKeyOf, retireCustodyKid } from "./acceptance-world.js";
import type { HitlWorld } from "./hitl-world.js";
import type { HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { CapturedFormPost } from "./entra-token-endpoint.js";

/** Refuse every refresh redeem (Entra's invalid_grant); every other request takes the default answer. */
export const refuseRefresh: Responder = (r) => (r.form.grant_type === "refresh_token" ? INVALID_GRANT : undefined);

/** One Graph request a handle made, as the Graph transport captured it: its method, URL and the bearer it presented. */
export type GraphCall = GraphRequest;

/** How Graph answers the CT-3 handles: a GET reads a site, a POST sends mail. */
export const siteAndMailAnswer = (req: GraphRequest): GraphResponse =>
  req.method === "GET" ? { status: 200, json: { displayName: "Acme site" } } : { status: 202, json: {} };

/** A scripted token-endpoint answer, or undefined for the default answer. */
export type Responder = (request: CapturedFormPost) => HttpPostResponse | undefined;

export const INVALID_GRANT: HttpPostResponse = {
  status: 400,
  json: { error: "invalid_grant", error_description: "AADSTS50057: The user account is disabled.", error_codes: [50057] },
};

/** AS-034, FR-017: the four causes a run's delegated credential is unavailable when a node next needs it (custody-unopenable since #73). */
export type ParkCause = ReauthorizationReason;

/**
 * The lever inducing one park cause on a world's own fake edges. refused:
 * Entra refuses every refresh redeem. custody-absent: the custody record of
 * `runId`, or of every run, is deleted. custody-unopenable: the custody record
 * of `runId`, or of every run, stays in place but names a key id the keyring
 * no longer holds (a retired kid), so it reads as held and cannot be opened.
 * custody-expired: the clock moves one second past the custody cap the world
 * was booted with (deployedCustodyMaxSec of its config) from now, so every
 * custody record established before it is past its cap.
 */
export type ParkLever =
  | { readonly cause: "refused" }
  | { readonly cause: "custody-absent" | "custody-unopenable"; readonly of: { readonly runId: string } | "every-run" }
  | { readonly cause: "custody-expired"; readonly clock: ClockControl };

/** Undo a scripted answer, so later requests take the answer before it again. */
export type DisarmPark = () => void;

const NOTHING_TO_DISARM: DisarmPark = () => undefined;

/**
 * The custody cap a world's config deploys, in seconds: DELEGATED_CUSTODY_MAX_SEC
 * bounded by HITL_RUN_TTL_SEC (the default when unset), through the production
 * custodySecondsOf the leg planner applies, so it is the cap custody is written under.
 */
export const deployedCustodyMaxSec = (config: Pick<HostConfig, "DELEGATED_CUSTODY_MAX_SEC" | "HITL_RUN_TTL_SEC">): number =>
  unwrap(custodySecondsOf(config.DELEGATED_CUSTODY_MAX_SEC, config.HITL_RUN_TTL_SEC), "the deployed custody cap");

/** The custody keys a lever names: one run's, or every run's in the world. */
const custodyKeysOf = (storage: InMemoryRedis, of: { readonly runId: string } | "every-run"): readonly string[] =>
  of === "every-run" ? storage.entries(CUSTODY_KEYSPACE).map((e) => e.key) : [custodyKeyOf(of.runId)];

/** Pull the lever on the world; resolves to its disarm once the cause is in place. */
export const induceParkCause = async (world: Pick<HitlWorld, "scriptEntra" | "storage" | "config">, lever: ParkLever): Promise<DisarmPark> =>
  match(lever)
    .with({ cause: "refused" }, (): DisarmPark => world.scriptEntra(refuseRefresh))
    .with({ cause: "custody-absent" }, async ({ of }): Promise<DisarmPark> => {
      for (const key of custodyKeysOf(world.storage, of)) unwrap(await world.storage.redis.del(key), "custody delete");
      return NOTHING_TO_DISARM;
    })
    .with({ cause: "custody-unopenable" }, async ({ of }): Promise<DisarmPark> => {
      for (const key of custodyKeysOf(world.storage, of)) await retireCustodyKid(world.storage, key);
      return NOTHING_TO_DISARM;
    })
    .with({ cause: "custody-expired" }, ({ clock }): DisarmPark => {
      clock.advance(durationOfSeconds(deployedCustodyMaxSec(world.config) + 1));
      return NOTHING_TO_DISARM;
    })
    .exhaustive();
