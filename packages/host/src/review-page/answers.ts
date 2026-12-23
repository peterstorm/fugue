/** What the host's answers mean to a reviewer (ADR-0124), pure. */

import { match } from "ts-pattern";
import { isJsonObject } from "../hitl/json-object.js";

/** `GET /runs/:runId/review`, as the page shows it. */
export interface ShownReview {
  readonly dagId: string;
  readonly nodeId: string;
  readonly prompt: string;
  readonly actsAs: string;
  readonly output: unknown;
}

export type Decision = { readonly kind: "approve" } | { readonly kind: "reject"; readonly reason: string };

/** An HTTP answer; `unreachable` when none came. */
export type HostAnswer = { readonly kind: "answered"; readonly status: number; readonly body: unknown } | { readonly kind: "unreachable" };

/** Why the page cannot go on, for either request. */
export type Refusal =
  | { readonly kind: "signed-out" }
  | { readonly kind: "not-allowed" }
  | { readonly kind: "run-unknown" }
  | { readonly kind: "not-pending" }
  | { readonly kind: "failed"; readonly detail: string };

const refusalOf = (answer: HostAnswer): Refusal =>
  match(answer)
    .returnType<Refusal>()
    .with({ kind: "unreachable" }, () => ({ kind: "failed", detail: "The host did not answer." }))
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
  const { dagId, nodeId, prompt, actsAs, output } = data;
  return typeof dagId === "string" && typeof nodeId === "string" && typeof prompt === "string" && typeof actsAs === "string"
    ? { kind: "shown", review: { dagId, nodeId, prompt, actsAs, output } }
    : UNREADABLE;
};

export const decisionAnswerOf = (answer: HostAnswer): { readonly kind: "recorded" } | Refusal => {
  const outcome = dataOf(answer)?.outcome;
  return outcome === "accepted" || outcome === "duplicate" ? { kind: "recorded" } : refusedOrUnreadable(answer);
};

/** The gate the reviewer read is named, so a decision never lands on a later one. */
export const decisionBodyOf = ({ nodeId }: ShownReview, decision: Decision): Readonly<Record<string, unknown>> => ({
  nodeId,
  decision: decision.kind,
  ...(decision.kind === "reject" ? { reason: decision.reason } : {}),
});

/** Text reads as it was written; anything else as indented JSON. */
export const outputTextOf = (output: unknown): string => (typeof output === "string" ? output : JSON.stringify(output, null, 2));
