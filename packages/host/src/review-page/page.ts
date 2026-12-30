/**
 * The review page's flow (ADR-0124): sign in, read the output, decide. It runs
 * over plain ports and hands each state to `render`; `main.ts` binds both to
 * the browser.
 */

import { match, P } from "ts-pattern";
import { decisionAnswerOf, decisionBodyOf, reviewOf, typedReasonOf } from "./answers.js";
import type { Decision, HostAnswer, Refusal, ShownReview } from "./answers.js";
import { createConnection } from "./connection.js";
import type { ConnectionPorts } from "./connection.js";
import { authorizationUrl, newSignInAttempt, parseSignInAttempt, realmCallbackOf } from "./sign-in.js";
import type { GrantAnswer, RealmCallback, SignInPrompt } from "./sign-in.js";

/** What the reviewer can do about a stop. */
export type NextStep = "sign-in" | "switch-account" | "read-again";

export type PageState =
  | { readonly kind: "working"; readonly text: string }
  /** `reason` and `notice` bring back what was typed, and say why, after a decision that was not recorded. */
  | { readonly kind: "reviewing"; readonly review: ShownReview; readonly reason: string; readonly notice: string | undefined }
  | { readonly kind: "deciding"; readonly review: ShownReview; readonly decision: Decision }
  | { readonly kind: "decided"; readonly decision: Decision["kind"] }
  | { readonly kind: "stopped"; readonly text: string; readonly next: NextStep | undefined };

/** The states that show the output. */
export type OpenReview = Extract<PageState, { kind: "reviewing" | "deciding" }>;

export interface DecisionForm {
  readonly reason: string;
  readonly notice: string | undefined;
  /** The decision on its way; the form is locked meanwhile. */
  readonly sending: Decision["kind"] | undefined;
}

export const decisionFormOf = (state: OpenReview): DecisionForm =>
  state.kind === "deciding"
    ? { reason: typedReasonOf(state.decision), notice: undefined, sending: state.decision.kind }
    : { reason: state.reason, notice: state.notice, sending: undefined };

export interface PagePorts extends ConnectionPorts {
  readonly address: () => URL;
  /** Changes the address shown, without a visit. */
  readonly showAddress: (url: string) => void;
  readonly leaveFor: (url: string) => void;
  /** Tab-scoped storage of the one sign-in under way; `take` reads and removes it. */
  readonly attempt: { readonly save: (value: string) => void; readonly take: () => string | null };
  readonly randomBytes: (length: number) => Uint8Array;
  readonly render: (state: PageState) => void;
}

export interface ReviewPage {
  readonly open: () => Promise<void>;
  readonly signIn: (prompt: SignInPrompt) => Promise<void>;
  readonly read: () => Promise<void>;
  readonly decide: (review: ShownReview, decision: Decision) => Promise<void>;
}

/** `.` and `..` would name another path; the host parses the rest. */
const runIdIn = (url: URL): string | undefined => {
  const runId = url.searchParams.get("run");
  return runId === null || ["", ".", ".."].includes(runId) ? undefined : runId;
};

/** The registered redirect address: this page, with no run and no answer in it. */
const pageAddress = ({ origin, pathname }: URL): string => `${origin}${pathname}`;

const stopFor = (refusal: Refusal): PageState =>
  match(refusal)
    .returnType<PageState>()
    .with({ kind: "signed-out" }, () => ({ kind: "stopped", text: "The host did not accept your sign-in, or it has expired.", next: "sign-in" }))
    .with({ kind: "not-allowed" }, () => ({ kind: "stopped", text: "Your account is not in the team that owns this run, so you cannot review it.", next: "switch-account" }))
    .with({ kind: "run-unknown" }, () => ({ kind: "stopped", text: "The host does not know this run. It may have expired.", next: undefined }))
    .with({ kind: "not-pending" }, () => ({ kind: "stopped", text: "This run has nothing waiting for review now. Someone may already have decided.", next: "read-again" }))
    .with({ kind: P.union("not-sent", "failed") }, ({ detail }) => ({ kind: "stopped", text: detail, next: "read-again" }))
    .exhaustive();

/** Of a decision, not of a read: another review may be open, so this does not say that nothing is waiting. */
const REVIEW_OVER: PageState = {
  kind: "stopped",
  text: "This review is no longer open. It was decided already, or the run was sent back and has a new review. Read it again to see.",
  next: "read-again",
};

const NO_RUN: PageState = { kind: "stopped", text: "This address names no run. Open the review from its card.", next: undefined };
const NOT_STARTED_HERE: PageState = {
  kind: "stopped",
  text: "This sign-in was not started here, or was already used. Open the review from its card again.",
  next: undefined,
};

const readState = (answer: HostAnswer): PageState => {
  const read = reviewOf(answer);
  return read.kind === "shown" ? { kind: "reviewing", review: read.review, reason: "", notice: undefined } : stopFor(read);
};

const decidedState = (review: ShownReview, decision: Decision, answer: HostAnswer): PageState => {
  const decided = decisionAnswerOf(answer);
  if (decided.kind === "recorded") return { kind: "decided", decision: decision.kind };
  if (decided.kind === "not-pending") return REVIEW_OVER;
  if (decided.kind !== "failed" && decided.kind !== "not-sent") return stopFor(decided);
  // Sending the same decision again is safe either way: the host keeps one per gate.
  const outcome = decided.kind === "failed" ? "may not be recorded" : "was not sent";
  return {
    kind: "reviewing",
    review,
    reason: typedReasonOf(decision),
    notice: `${decided.detail} Your decision ${outcome}. You can send it again.`,
  };
};

const signInStopped = (answer: Exclude<GrantAnswer, { kind: "signed-in" }>): PageState => {
  const why = answer.kind === "refused" ? `The sign-in service refused it (${answer.error}).` : answer.detail;
  return { kind: "stopped", text: `The sign-in could not be completed. ${why}`, next: "sign-in" };
};

export const createReviewPage = (ports: PagePorts): ReviewPage => {
  const { render } = ports;
  const connection = createConnection(ports);
  const here = (): string => pageAddress(ports.address());

  const askAbout = (runId: string, path: "review" | "approve", init: RequestInit): Promise<HostAnswer> =>
    connection.ask(new URL(`runs/${encodeURIComponent(runId)}/${path}`, here()).href, init);

  const signIn = async (prompt: SignInPrompt): Promise<void> => {
    const runId = runIdIn(ports.address());
    if (runId === undefined) return render(NO_RUN);
    render({ kind: "working", text: "Taking you to sign in…" });
    const attempt = newSignInAttempt(runId, ports.randomBytes);
    ports.attempt.save(JSON.stringify(attempt));
    ports.leaveFor(await authorizationUrl(ports.client, attempt, here(), prompt));
  };

  const read = async (): Promise<void> => {
    const runId = runIdIn(ports.address());
    if (runId === undefined) return render(NO_RUN);
    render({ kind: "working", text: "Loading the review…" });
    render(readState(await askAbout(runId, "review", { method: "GET" })));
  };

  const decide = async (review: ShownReview, decision: Decision): Promise<void> => {
    render({ kind: "deciding", review, decision });
    const body = JSON.stringify(decisionBodyOf(review, decision));
    const answer = await askAbout(review.runId, "approve", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    render(decidedState(review, decision, answer));
  };

  /** An answer is used only by the tab that asked for it, once. */
  const finishSignIn = async (callback: Exclude<RealmCallback, { kind: "none" }>): Promise<void> => {
    const attempt = parseSignInAttempt(ports.attempt.take());
    const redirectUri = here();
    const started = attempt?.state === callback.state ? attempt : undefined;
    ports.showAddress(started === undefined ? redirectUri : `${redirectUri}?${new URLSearchParams({ run: started.runId })}`);
    if (started === undefined) return render(NOT_STARTED_HERE);
    if (callback.kind === "refused") return render({ kind: "stopped", text: `You were not signed in (${callback.error}).`, next: "sign-in" });
    render({ kind: "working", text: "Signing you in…" });
    const answer = await connection.signIn({ kind: "code", code: callback.code, verifier: started.verifier, redirectUri });
    if (answer.kind === "signed-in") return read();
    return render(signInStopped(answer));
  };

  const open = async (): Promise<void> => {
    const callback = realmCallbackOf(ports.address().hash);
    return callback.kind === "none" ? signIn("realm-session") : finishSignIn(callback);
  };

  return { open, signIn, read, decide };
};
