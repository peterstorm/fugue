/**
 * The CT-5 persisted and wire shapes of a HITL decision, defined once at their
 * strict strength: the decision key's HitlDecision, the checkpoint envelope's
 * ApprovalRecords, and a refused HTTP answer. CT-3 (delegated-continuation) and
 * CT-5 (hitl-decision-record) both parse through these, so a malformed approver
 * fails both suites, and a change to the stored shape is made here alone.
 *
 * - ApproverRef is exactly `{kind: "realm-user", realmSub, entra: {oid, tid}}`,
 *   `{kind: "team", team}` or `{kind: "admin"}` on the http channel, and
 *   `{kind: "teams-user", aadObjectId}` on the teams channel with its activity id.
 * - The checkpoint key holds `{checkpoint, approvals}`; each ApprovalRecord is
 *   the decision's channel, approver and teamsActivityId, with `nodeId`,
 *   `action` (the HumanAction kind) and `decidedAtMs`.
 */

import { z } from "zod";

export const entraPrincipalSchema = z.object({ oid: z.string(), tid: z.string() }).strict();

export const httpApproverSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("realm-user"), realmSub: z.string(), entra: entraPrincipalSchema }).strict(),
  z.object({ kind: z.literal("team"), team: z.string() }).strict(),
  z.object({ kind: z.literal("admin") }).strict(),
]);

export const teamsApproverSchema = z.object({ kind: z.literal("teams-user"), aadObjectId: z.string() }).strict();

export const humanActionKindSchema = z.enum(["approve", "approve-with-edit", "reject", "reroute"]);
export type HumanActionKind = z.infer<typeof humanActionKindSchema>;

/** ApprovalChannel: the http approvers only on http, a teams-user only on teams with its activity id. */
export const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: httpApproverSchema },
  teams: { channel: z.literal("teams"), approver: teamsApproverSchema, teamsActivityId: z.string().min(1) },
} as const;

const decidedAtMsSchema = z.number().int().nonnegative();

/** The one value the decision key holds (HitlDecision): no shape without its approver. */
export const storedDecisionSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.teams, action: z.object({ kind: humanActionKindSchema }).passthrough(), decidedAtMs: decidedAtMsSchema }),
]);
export type StoredDecision = z.infer<typeof storedDecisionSchema>;

/** One persisted approval: the consumed decision's channel and approver, at its gate, with its action kind. */
export const approvalRecordSchema = z.discriminatedUnion("channel", [
  z.object({ ...approvalChannelShapes.http, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: decidedAtMsSchema }),
  z.object({ ...approvalChannelShapes.teams, nodeId: z.string(), action: humanActionKindSchema, decidedAtMs: decidedAtMsSchema }),
]);
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;

/** The checkpoint key's envelope: the framework checkpoint and the run's approvals, written together. */
export const checkpointEnvelopeSchema = z.object({ checkpoint: z.unknown(), approvals: z.array(approvalRecordSchema) });

/** A refused HTTP answer through errorResponse; a refusal naming its run names it as a string. */
export const refusalSchema = z
  .object({ ok: z.literal(false), error: z.string(), message: z.string(), runId: z.string().optional() })
  .passthrough();
