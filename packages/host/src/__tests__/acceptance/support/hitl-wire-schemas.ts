/**
 * The CT-5 persisted and wire shapes of a HITL decision, defined once at their
 * strict strength: the decision key's HitlDecision, the checkpoint envelope's
 * ApprovalRecords, and a refused HTTP answer. CT-3 (delegated-continuation) and
 * CT-5 (hitl-decision-record) both parse through these, so a malformed approver
 * fails both suites, and a change to the stored shape is made here alone.
 * The refused run-authority answer and its status table are here too, the one
 * parse point of CT-1 (run-authority-admission) and CT-3 (run-reauthorization).
 *
 * - ApproverRef is exactly `{kind: "realm-user", realmSub, entra: {oid, tid}}`,
 *   `{kind: "team", team}` or `{kind: "admin"}` on the http channel, and
 *   `{kind: "teams-user", aadObjectId}` on the teams channel with its activity id,
 *   `{kind: "telegram-user", telegramUserId}` on the telegram channel with its press id.
 * - The checkpoint key holds `{checkpoint, approvals}`; each ApprovalRecord is
 *   the decision's channel, approver and teamsActivityId, with `nodeId`,
 *   `action` (the HumanAction kind) and `decidedAtMs`.
 */

import { z } from "zod";
import type { RunAuthorityRefusal, RunAuthorityRefusalHttpStatus } from "../../../domain/run-authority-contract.js";

export const entraPrincipalSchema = z.object({ oid: z.string(), tid: z.string() }).strict();

export const httpApproverSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("realm-user"), realmSub: z.string(), entra: entraPrincipalSchema }).strict(),
  z.object({ kind: z.literal("team"), team: z.string() }).strict(),
  z.object({ kind: z.literal("admin") }).strict(),
]);

export const teamsApproverSchema = z.object({ kind: z.literal("teams-user"), aadObjectId: z.string() }).strict();

export const telegramApproverSchema = z.object({ kind: z.literal("telegram-user"), telegramUserId: z.number().int().positive() }).strict();

export const humanActionKindSchema = z.enum(["approve", "approve-with-edit", "reject", "reroute"]);
export type HumanActionKind = z.infer<typeof humanActionKindSchema>;

/** ApprovalChannel: the http approvers only on http, a teams-user only on teams with its activity id. */
export const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: httpApproverSchema },
  teams: { channel: z.literal("teams"), approver: teamsApproverSchema, teamsActivityId: z.string().min(1) },
  telegram: { channel: z.literal("telegram"), approver: telegramApproverSchema, telegramPressId: z.string().min(1) },
} as const;

const decidedAtMsSchema = z.number().int().nonnegative();

/** The one value the decision key holds (HitlDecision): no shape without its approver. */
export const storedDecisionSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.teams, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.telegram, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: decidedAtMsSchema }),
]);
export type StoredDecision = z.infer<typeof storedDecisionSchema>;

/** One persisted approval: the consumed decision's channel and approver, at its gate, with its action kind. */
export const approvalRecordSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.teams, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.telegram, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: decidedAtMsSchema }),
]);
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;

/** The checkpoint key's envelope: the framework checkpoint and the run's approvals, written together. */
export const checkpointEnvelopeSchema = z.object({ checkpoint: z.unknown(), approvals: z.array(approvalRecordSchema) });

/** A refused HTTP answer through errorResponse; a refusal naming its run names it as a string. */
export const refusalSchema = z
  .object({ ok: z.literal(false), error: z.string(), message: z.string(), runId: z.string().optional() })
  .passthrough();

// ── A refused run authority (CT-1 run start, CT-3 re-authorization) ──────────

/** The status each run-authority refusal is served at: by kind, and for delegation-not-established by its reason. */
export const RUN_AUTHORITY_REFUSAL_STATUS: RunAuthorityRefusalHttpStatus = {
  "capability-unknown": 503,
  "delegated-capability-requires-user": 403,
  "delegated-token-required": 401,
  "delegated-token-invalid": 401,
  "identity-binding-mismatch": 403,
  "reauthorization-initiator-mismatch": 403,
  "reauthorization-window-closed": 410,
  "reauthorization-agent-unmapped": 503,
  "reauthorization-token-required": 401,
  "delegated-token-unexpected": 400,
  "delegation-unconfigured": 503,
  "agent-client-unmapped": 503,
  "delegation-not-established": {
    refused: 403,
    "federation-rejected": 502,
    "grant-missing": 403,
    unreachable: 503,
    unconfigured: 503,
    defect: 500,
    "window-closed": 503,
  },
};

const isRefusalKind = (kind: unknown): kind is RunAuthorityRefusal["kind"] =>
  typeof kind === "string" && Object.hasOwn(RUN_AUTHORITY_REFUSAL_STATUS, kind);

/** A refusal as errorResponse serves it in `details.refusal`: a kind RunAuthorityRefusal names, its other fields as sent. */
export const servedRefusalSchema = z.object({ kind: z.custom<RunAuthorityRefusal["kind"]>(isRefusalKind) }).passthrough();
export type ServedRefusal = z.infer<typeof servedRefusalSchema>;

/** A refused run authority: errorResponse's refused answer, error `run-authority-refused`, the typed refusal in `details.refusal`. */
export const runAuthorityRefusedSchema = refusalSchema.extend({
  error: z.literal("run-authority-refused"),
  details: z.object({ refusal: servedRefusalSchema }),
});

/** The status the refusal table gives a served refusal: by kind, and for delegation-not-established by its reason. */
export const refusalStatusOf = (refusal: ServedRefusal): number => {
  const status = RUN_AUTHORITY_REFUSAL_STATUS[refusal.kind];
  if (typeof status === "number") return status;
  const reasoned = new Map<unknown, number>(Object.entries(status)).get(refusal.reason);
  if (reasoned === undefined) throw new Error(`a ${refusal.kind} refusal with no reason the table knows: ${JSON.stringify(refusal)}`);
  return reasoned;
};
