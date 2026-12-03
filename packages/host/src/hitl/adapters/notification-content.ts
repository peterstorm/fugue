/**
 * The content of a run notification (ADR-0060), shared by every transport.
 *
 * One module states what an approver or initiator is told, so no transport
 * can drop part of it:
 *
 *   - a review notification: the gate, the prompt, the output under review,
 *     and the principal the gated step acts as (FR-028), so the approver reads
 *     what their approval authorizes;
 *   - a re-authorization notice (AD-13, FR-017): the run, the node and
 *     capability it parked at and why, what to present where, and until when.
 *
 * A transport only wraps this content in its own envelope and interaction
 * controls: the Bot Framework adapter adds Approve/Reject buttons and a
 * reason input, the webhook adapter an `Action.OpenUrl` link out. All
 * builders here are pure.
 */

import { safeErrorMessage } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { DelegatedAudienceAnswer } from "../../domain/delegated-custody-contract.js";
import { describeActingPrincipal } from "../approval-display.js";
import type { ReauthorizationNotice, ReviewNotification, RunNotification } from "../types.js";

/** The attachment content type of an Adaptive Card, in a Bot Framework activity or a webhook message. */
export const ADAPTIVE_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";

/** The Adaptive Card envelope every card is sent in: one schema and version for every transport. */
export const adaptiveCard = (body: readonly unknown[], actions?: readonly unknown[]): unknown => ({
  $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
  type: "AdaptiveCard",
  version: "1.4",
  body,
  ...(actions !== undefined ? { actions } : {}),
});

/**
 * TOTAL preview renderer for the output under review. `JSON.stringify` fails
 * on cyclic values; the catch fallback must itself be total: `String(output)`
 * can THROW again on a null-prototype object or a hostile
 * `toString`/Symbol.toPrimitive (a second throw would escape the notify
 * surface as a raw rejection and the review hook would escalate a parked run
 * to a retriable node-failed). `safeErrorMessage` is the framework's
 * never-throwing renderer — constant fallback, diagnostics safe for arbitrary
 * thrown values (FR-040).
 */
export const outputPreview = (output: unknown): string => {
  let s: string;
  try {
    s = JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    s = safeErrorMessage(output);
  }
  return s.length > 4000 ? `${s.slice(0, 4000)}\n… (truncated)` : s;
};

/**
 * A review notification's card body: the gate, the prompt, the output under
 * review, and the principal the gated step acts as (FR-028). Transports
 * append only their interaction controls.
 */
export const reviewCardBody = (n: ReviewNotification): readonly unknown[] => [
  { type: "TextBlock", size: "Large", weight: "Bolder", text: "Human review required" },
  {
    type: "TextBlock",
    isSubtle: true,
    wrap: true,
    text: `DAG \`${n.dagId}\` · node \`${n.nodeId}\` · run \`${n.runId}\``,
  },
  { type: "TextBlock", wrap: true, text: n.prompt },
  { type: "TextBlock", weight: "Bolder", text: "Output under review:" },
  { type: "TextBlock", wrap: true, fontType: "Monospace", text: outputPreview(n.output) },
  { type: "TextBlock", wrap: true, text: describeActingPrincipal(n.executesAs) },
];

/** Whom the initiator's delegated token must be issued to, or why the host names no audience. */
const describeAudience = (answer: DelegatedAudienceAnswer): string =>
  match(answer)
    .with({ kind: "audience" }, ({ audience }) => `a delegated token issued to \`${audience}\``)
    .with({ kind: "delegation-unconfigured" }, () => "a delegated token (delegation is not configured on this host)")
    .with({ kind: "agent-unmapped" }, ({ agentClientId }) => `a delegated token (agent \`${agentClientId}\` has no delegated audience)`)
    .exhaustive();

/**
 * The re-authorization notice's card body (AD-13, FR-017): the run, the node
 * and capability it parked at and why, what to present (audience and header)
 * where (the endpoint), and until when, as an ISO instant and epoch
 * milliseconds. It names no credential.
 */
export const reauthorizationNoticeBody = (n: ReauthorizationNotice): readonly unknown[] => {
  const { status, view } = n;
  return [
    { type: "TextBlock", size: "Large", weight: "Bolder", text: "Re-authorization required" },
    { type: "TextBlock", isSubtle: true, wrap: true, text: `DAG \`${n.dagId}\` · node \`${status.nodeId}\` · run \`${n.runId}\`` },
    {
      type: "TextBlock",
      wrap: true,
      text: `The run is parked: capability \`${status.capability}\` needs its initiator's delegated credential (${status.reason}).`,
    },
    {
      type: "TextBlock",
      wrap: true,
      text: `The initiator presents ${describeAudience(view.audience)} in the \`${view.header}\` header to POST \`${view.endpoint}\`.`,
    },
    { type: "TextBlock", wrap: true, text: `Until ${new Date(view.until).toISOString()} (${view.until} ms); past it the run fails.` },
  ];
};

/**
 * What a notification says, as every transport sends it: a one-line summary
 * a transport may show beside its card (the acting principal of a review,
 * FR-028; the gate a re-authorization waits at), and the card body.
 */
export type NotificationContent = { readonly summary: string; readonly body: readonly unknown[] };

/**
 * A notification's one-line summary, on its own: a transport that builds its
 * own card (the bot's interactive review card) reads it without rendering the
 * shared body, and so the output preview, a second time.
 */
export const notificationSummaryOf = (n: RunNotification): string =>
  n.kind === "reauthorization-required"
    ? `Run ${n.runId} is awaiting re-authorization at node ${n.status.nodeId}.`
    : describeActingPrincipal(n.executesAs);

/** The content of any run notification: a review, or a re-authorization notice. */
export const notificationContentOf = (n: RunNotification): NotificationContent => ({
  summary: notificationSummaryOf(n),
  body: n.kind === "reauthorization-required" ? reauthorizationNoticeBody(n) : reviewCardBody(n),
});
