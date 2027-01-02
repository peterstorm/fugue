/** What the host's answers mean to a reviewer (ADR-0124), pure. */

import { match } from "ts-pattern";
import { isJsonObject } from "../hitl/json-object.js";

/** `GET /runs/:runId/review`, as the page shows it. */
export interface ShownReview {
  readonly runId: string;
  readonly dagId: string;
  readonly nodeId: string;
  readonly opening: string;
  readonly prompt: string;
  /** Epoch ms: when it closes undecided and the run ends. */
  readonly openUntil: number;
  readonly actsAs: string;
  readonly output: unknown;
  /** The DAG-chosen review text made once when the gate parked (ADR-0148); absent means `output` is shown as JSON. */
  readonly text?: string;
}

declare const reasonBrand: unique symbol;
/** Why a reviewer rejects: never blank. Minted by `rejectionOf`. */
export type Reason = string & { readonly [reasonBrand]: void };

export type Decision = { readonly kind: "approve" } | { readonly kind: "reject"; readonly reason: Reason };

/** `undefined` when nothing was typed: a rejection says why. */
export const rejectionOf = (typed: string): Decision | undefined => {
  const reason = typed.trim();
  return reason === "" ? undefined : { kind: "reject", reason: reason as Reason };
};

/** What the reviewer had typed, to show it again. */
export const typedReasonOf = (decision: Decision): string => (decision.kind === "reject" ? decision.reason : "");

/** An HTTP answer; `unreachable` when none came. */
export type HttpAnswer = { readonly kind: "answered"; readonly status: number; readonly body: unknown } | { readonly kind: "unreachable" };

/** What came of asking the host. The last two were never sent: the sign-in had ended, or could not be renewed just now. */
export type HostAnswer = HttpAnswer | { readonly kind: "signed-out" } | { readonly kind: "not-renewed"; readonly detail: string };

/** Why the page cannot go on, for either request. */
export type Refusal =
  | { readonly kind: "signed-out" }
  | { readonly kind: "not-allowed" }
  | { readonly kind: "run-unknown" }
  | { readonly kind: "not-pending" }
  /** The host was never asked. */
  | { readonly kind: "not-sent"; readonly detail: string }
  /** The host was asked; what it did is unknown. */
  | { readonly kind: "failed"; readonly detail: string };

const refusalOf = (answer: HostAnswer): Refusal =>
  match(answer)
    .returnType<Refusal>()
    .with({ kind: "unreachable" }, () => ({ kind: "failed", detail: "The host did not answer." }))
    .with({ kind: "signed-out" }, () => ({ kind: "signed-out" }))
    .with({ kind: "not-renewed" }, ({ detail }) => ({ kind: "not-sent", detail }))
    .with({ status: 401 }, () => ({ kind: "signed-out" }))
    .with({ status: 403 }, () => ({ kind: "not-allowed" }))
    .with({ status: 404 }, () => ({ kind: "run-unknown" }))
    .with({ status: 409 }, () => ({ kind: "not-pending" }))
    .otherwise(({ status, body }) => {
      const said = isJsonObject(body) && typeof body.message === "string" ? `: ${body.message}` : ".";
      return { kind: "failed", detail: `The host answered ${status}${said}` };
    });

const dataOf = (answer: HostAnswer): Readonly<Record<string, unknown>> | undefined =>
  answer.kind === "answered" && answer.status === 200 && isJsonObject(answer.body) && isJsonObject(answer.body.data) ? answer.body.data : undefined;

const UNREADABLE: Refusal = { kind: "failed", detail: "The host's answer could not be read." };

const refusedOrUnreadable = (answer: HostAnswer): Refusal =>
  answer.kind === "answered" && answer.status === 200 ? UNREADABLE : refusalOf(answer);

export const reviewOf = (answer: HostAnswer): { readonly kind: "shown"; readonly review: ShownReview } | Refusal => {
  const data = dataOf(answer);
  if (data === undefined || !("output" in data)) return refusedOrUnreadable(answer);
  const { runId, dagId, nodeId, opening, prompt, openUntil, actsAs, output, text } = data;
  return typeof runId === "string" && typeof dagId === "string" && typeof nodeId === "string" && typeof opening === "string" && typeof prompt === "string" && typeof openUntil === "number" && typeof actsAs === "string" && (text === undefined || typeof text === "string")
    ? { kind: "shown", review: { runId, dagId, nodeId, opening, prompt, openUntil, actsAs, output, ...(text === undefined ? {} : { text }) } }
    : UNREADABLE;
};

export const decisionAnswerOf = (answer: HostAnswer): { readonly kind: "recorded" } | Refusal => {
  const outcome = dataOf(answer)?.outcome;
  return outcome === "accepted" || outcome === "duplicate" ? { kind: "recorded" } : refusedOrUnreadable(answer);
};

/** Names the review that was read, so the decision cannot land on another gate or a later output (ADR-0139). */
export const decisionBodyOf = ({ nodeId, opening }: ShownReview, decision: Decision): Readonly<Record<string, unknown>> => ({
  nodeId,
  opening,
  decision: decision.kind,
  ...(decision.kind === "reject" ? { reason: decision.reason } : {}),
});

/** Text reads as it was written; anything else as indented JSON. */
export const outputTextOf = (output: unknown): string => (typeof output === "string" ? output : JSON.stringify(output, null, 2));
