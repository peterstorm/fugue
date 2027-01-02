/**
 * What a run notification says (ADR-0060), as blocks no transport owns, so none
 * can leave a part out. A transport renders the blocks and adds only its own
 * envelope and controls; one with a size limit says what it cut. Pure.
 */

import { safeErrorMessage } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { DelegatedAudienceAnswer } from "../../domain/delegated-custody-contract.js";
import type { DurationMs } from "../../domain/primitives.js";
import { describeActingPrincipal } from "../approval-display.js";
import { encodeReviewedOutput } from "../reviewed-output.js";
import type { ReauthorizationNotice, ReviewNotification, RunFailedNotice, RunNotification } from "../types.js";

/** A piece of a line; `code` is a name to be shown as such. */
export type Span = string | { readonly code: string };

export type NotificationBlock =
  | { readonly kind: "title"; readonly text: string; readonly tone: "normal" | "attention" }
  | { readonly kind: "label"; readonly text: string }
  | { readonly kind: "line"; readonly spans: readonly Span[]; readonly weight: "normal" | "subtle" }
  /**
   * What is under review: the DAG's `text` when it gave one, else the JSON
   * `whole`. The whole output stays reachable through the review route/page.
   */
  | { readonly kind: "output"; readonly runId: RunId; readonly whole: string; readonly text?: string };

const line = (...spans: readonly Span[]): NotificationBlock => ({ kind: "line", spans, weight: "normal" });
const aside = (...spans: readonly Span[]): NotificationBlock => ({ kind: "line", spans, weight: "subtle" });
const code = (name: string): Span => ({ code: name });

/**
 * Total rendering of the output under review. `JSON.stringify` throws on cyclic
 * values and `String(output)` can throw again on a null-prototype object or a
 * hostile `toString`; a throw here would escalate a parked run to a retriable
 * node-failed, so the fallback is the never-throwing `safeErrorMessage` (FR-040).
 */
const renderedOutput = (output: unknown): string => {
  try {
    return JSON.stringify(encodeReviewedOutput(output), null, 2);
  } catch { // unread-failure: the output itself is shown instead
    return safeErrorMessage(output);
  }
};

const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
] as const;

/** In the largest unit that says it exactly, so 90 minutes is never "1 hour"; else in seconds, with their fraction. */
const spelledDuration = (duration: DurationMs): string => {
  const [unit, ms] = UNITS.find(([, size]) => duration % size === 0) ?? ["second", 1000];
  const count = duration / ms;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/** Where a reviewer signs in to read and decide (ADR-0124); absent when the host serves no review page. */
export type ReviewPageLink = (runId: RunId) => string;

export const reviewPath = (runId: RunId): string => `/runs/${encodeURIComponent(runId)}/review`;

/** Gate, prompt, output under review, and the principal the gated step acts as (FR-028). */
const reviewBlocks = (n: ReviewNotification): readonly NotificationBlock[] => [
  { kind: "title", text: "Human review required", tone: "normal" },
  aside("DAG ", code(n.dagId), " · node ", code(n.nodeId), " · run ", code(n.runId)),
  line(n.prompt),
  { kind: "label", text: "Output under review:" },
  { kind: "output", runId: n.runId, whole: renderedOutput(n.output), ...(n.text === undefined ? {} : { text: n.text }) },
  line(describeActingPrincipal(n.executesAs)),
  aside(`If nobody decides within ${spelledDuration(n.openFor)}, the run ends.`),
];

const describeAudience = (answer: DelegatedAudienceAnswer): readonly Span[] =>
  match(answer)
    .returnType<readonly Span[]>()
    .with({ kind: "audience" }, ({ audience }) => ["a delegated token issued to ", code(audience)])
    .with({ kind: "delegation-unconfigured" }, () => ["a delegated token (delegation is not configured on this host)"])
    .with({ kind: "agent-unmapped" }, ({ agentClientId }) => ["a delegated token (agent ", code(agentClientId), " has no delegated audience)"])
    .exhaustive();

/** Where the run parked, what to present where, and until when (AD-13, FR-017). It names no credential. */
const reauthorizationBlocks = ({ runId, dagId, status, view }: ReauthorizationNotice): readonly NotificationBlock[] => [
  { kind: "title", text: "Re-authorization required", tone: "normal" },
  aside("DAG ", code(dagId), " · node ", code(status.nodeId), " · run ", code(runId)),
  line("The run is parked: capability ", code(status.capability), ` needs its initiator's delegated credential (${status.reason}).`),
  line("The initiator presents ", ...describeAudience(view.audience), " in the ", code(view.header), " header to POST ", code(view.endpoint), "."),
  line(`Until ${new Date(view.until).toISOString()} (${view.until} ms); past it the run fails.`),
];

/** What became of the run, for a reader who may or may not have approved it. */
const failureSummaryOf = ({ kind }: RunFailedNotice["error"]): string =>
  kind === "review-expired"
    ? "Nobody decided this run's review while it was open, so the run has ended. Nothing after the review was done. Start it again if it is still wanted."
    : "This run reached a review, but it has stopped and will not finish. If you approved it, the approval did not complete it.";

/** True for every reader (ADR-0131): not everyone in the channel approved the run, and its card may never have arrived. */
const runFailedBlocks = (n: RunFailedNotice): readonly NotificationBlock[] => [
  { kind: "title", text: "Run failed", tone: "attention" },
  aside("DAG ", code(n.dagId), " · run ", code(n.runId)),
  line(failureSummaryOf(n.error)),
  line(`Reason: ${n.error.message} (`, code(n.error.kind), ")"),
  line("Some of its steps may already have taken effect. Check that before you start it again."),
];

export const notificationBlocksOf = (n: RunNotification): readonly NotificationBlock[] =>
  match(n)
    .with({ kind: "review" }, reviewBlocks)
    .with({ kind: "reauthorization-required" }, reauthorizationBlocks)
    .with({ kind: "run-failed" }, runFailedBlocks)
    .exhaustive();

/** One line, for a transport that shows a summary beside the content. */
export const notificationSummaryOf = (n: RunNotification): string =>
  match(n)
    .with({ kind: "review" }, ({ runId, nodeId }) => `Run ${runId} is waiting for review at node ${nodeId}.`)
    .with({ kind: "reauthorization-required" }, ({ runId, status }) => `Run ${runId} is awaiting re-authorization at node ${status.nodeId}.`)
    .with({ kind: "run-failed" }, ({ runId }) => `Run ${runId} failed.`)
    .exhaustive();
