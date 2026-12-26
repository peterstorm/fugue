/** Who takes part in the HITL acceptance runs, their Redis keys, and the wire shapes their answers are parsed with. */

import { expect } from "bun:test";
import { z } from "zod";
import { gitSha, tryFromJson } from "@fuguejs/framework";
import { parseOrFail } from "./parse.js";
import { ACCEPTANCE_USER, createAcceptanceSigners, ENTRA_TENANT, TENANT_ID } from "./acceptance-world.js";
import type { AcceptanceSigners, HttpExchange, RealmUserClaims } from "./acceptance-world.js";

/**
 * The realm's and Entra's signing keys every HITL world signs with, created
 * once: the realm verifier, the Entra JWKS fake and initiatorEntraToken must
 * share one key set.
 */
let signerSet: Promise<AcceptanceSigners> | undefined;
export const hitlSigners = (): Promise<AcceptanceSigners> => (signerSet ??= createAcceptanceSigners());

/** The host's public address, which every request and approval link names. */
export const BASE_URL = "https://fugue.acceptance.test";
/** The workflow webhook the review cards are posted to. */
export const WEBHOOK_URL = "https://hooks.acceptance.test/workflows/review";

// ── People ───────────────────────────────────────────────────────────────────

export type RealmUser = RealmUserClaims;
export type TeamsUser = { readonly aadObjectId: string; readonly name: string };

/** The submitting user: team-a, the realm and Entra identity every run is initiated by. */
export const INITIATOR: RealmUser = ACCEPTANCE_USER;
export const APPROVER: RealmUser = { sub: "realm-approver-4b21", oid: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", teams: ["team-a"] };
/** A realm user of team-b only: canAccessDag refuses them every team-a run. */
export const OUTSIDER: RealmUser = { sub: "realm-outsider-e5a8", oid: "4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7a8b", teams: ["team-b"] };
export const TEAMS_APPROVER: TeamsUser = { aadObjectId: "5f6a7b8c-9d0e-4f1a-8b2c-4d5e6f7a8b9c", name: "Teams Approver" };

export const realmUserRef = (u: RealmUser) => ({ kind: "realm-user" as const, realmSub: u.sub, entra: { oid: u.oid, tid: ENTRA_TENANT } });
export const teamsUserRef = (u: TeamsUser) => ({ kind: "teams-user" as const, aadObjectId: u.aadObjectId });

// ── Keys (the production keyspace under the routed tenant) ───────────────────

export const runKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:run:${runId}`;
export const checkpointKeyOf = (runId: string): string => `fugue:${TENANT_ID}:hitl:ckpt:${runId}`;
export const HITL_KEYSPACE = `fugue:${TENANT_ID}:hitl:`;

// ── Wire shapes, parsed (never cast) ─────────────────────────────────────────

/**
 * A stored HITL value (run record, checkpoint, decision) decoded exactly as the
 * production adapters decode it: framework fromJson, with no fallback. A value
 * the production decoder rejects fails the testcase.
 */
export const decodeStored = (raw: string): unknown => {
  const decoded = tryFromJson(raw);
  if (!decoded.ok) throw new Error(`a stored value the production decoder (fromJson) rejects: ${decoded.error.message}`);
  return decoded.value;
};

export const runStatusSchema = z.object({ ok: z.literal(true), data: z.object({ status: z.string() }).passthrough() });
const startedSchema = z.object({ data: z.object({ runId: z.string() }).passthrough() }).passthrough();

/** One HTTP exchange through proxyToWorker: the status, the body text and its parsed JSON object. */
export type Exchange = HttpExchange;
export type BotReply = { readonly status: number; readonly body?: unknown };

/** The run id of a HITL start, after its 202. */
export const startedRunId = (started: Exchange): string => {
  expect(started.status).toBe(202);
  return parseOrFail(startedSchema, started.json, "the run start response").data.runId;
};

// ── What the nodes act on ───────────────────────────────────────────────────

export const sha = gitSha("e".repeat(40));
export const MAIL = { from: "agent@acme.test", to: "lead@acme.test", subject: "Follow-up", body: "Drafted by the agent." };
export const SITE_ID = "acme.sharepoint.com,site-1";
