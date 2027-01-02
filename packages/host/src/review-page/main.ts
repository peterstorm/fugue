/** Binds the review page to the browser: the ports, and one screen per state. Output is only ever set as text. */

import { match, P } from "ts-pattern";
import { outputTextOf, rejectionOf } from "./answers.js";
import { createReviewPage, decisionFormOf } from "./page.js";
import type { NextStep, OpenReview, PageState } from "./page.js";
import { isJsonObject } from "../hitl/json-object.js";
import type { RealmClient } from "./sign-in.js";

const ATTEMPT_KEY = "fugue-review-sign-in";

type Child = Node | string;

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], "style">>,
  ...children: readonly Child[]
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const realmClient = (): RealmClient => {
  const raw: unknown = JSON.parse(document.getElementById("realm-client")?.textContent ?? "null");
  if (!isJsonObject(raw) || typeof raw.issuer !== "string" || typeof raw.clientId !== "string") {
    throw new Error("the page names no realm client");
  }
  return { issuer: raw.issuer, clientId: raw.clientId };
};

const main = document.querySelector("main") ?? document.body.appendChild(element("main", {}));

const page = createReviewPage({
  client: realmClient(),
  address: () => new URL(location.href),
  showAddress: (url) => history.replaceState(null, "", url),
  leaveFor: (url) => location.assign(url),
  attempt: {
    save: (value) => sessionStorage.setItem(ATTEMPT_KEY, value),
    take: () => {
      const value = sessionStorage.getItem(ATTEMPT_KEY);
      sessionStorage.removeItem(ATTEMPT_KEY);
      return value;
    },
  },
  fetch: (url, init) => fetch(url, init),
  randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
  now: () => Date.now(),
  render: (state) => {
    main.replaceChildren(...screenOf(state));
    main.setAttribute("aria-busy", String(state.kind === "working" || state.kind === "deciding"));
    main.querySelector<HTMLElement>("[data-focus]")?.focus();
  },
});

/** Focused when its screen appears, so a screen reader starts at what changed. */
const focused = <T extends HTMLElement>(node: T): T => {
  node.tabIndex = -1;
  node.dataset.focus = "";
  return node;
};

const NEXT_STEPS: Readonly<Record<NextStep, { readonly label: string; readonly take: () => Promise<void> }>> = {
  "sign-in": { label: "Sign in again", take: () => page.signIn("realm-session") },
  "switch-account": { label: "Use another account", take: () => page.signIn("switch-account") },
  "read-again": { label: "Check again", take: () => page.read() },
};

const nextStep = (next: NextStep): HTMLElement =>
  element("button", { className: "primary", textContent: NEXT_STEPS[next].label, onclick: () => void NEXT_STEPS[next].take() });

const messageScreen = (title: string, text: string, ...actions: readonly Child[]): readonly Child[] => [
  element("section", { className: "message" }, focused(element("h1", { textContent: title })), element("p", { textContent: text }), ...actions),
];

const reviewScreen = (state: OpenReview): readonly Child[] => {
  const { review } = state;
  const { sending, notice, reason } = decisionFormOf(state);
  const busy = sending !== undefined;
  const missing = element("p", { id: "reason-missing", className: "notice", role: "alert", hidden: true, textContent: "Say why you are rejecting it." });
  const reasonBox = element("textarea", { id: "reason", value: reason, rows: 1, disabled: busy });
  const reject = (): void => {
    const rejection = rejectionOf(reasonBox.value);
    if (rejection !== undefined) return void page.decide(review, rejection);
    missing.hidden = false;
    reasonBox.setAttribute("aria-invalid", "true");
    reasonBox.setAttribute("aria-describedby", missing.id);
    reasonBox.focus();
  };
  const heading = element("h1", { textContent: review.prompt });
  const output = review.text === undefined
    ? [element("pre", { textContent: outputTextOf(review.output) })]
    : [
        element("p", { className: "origin", textContent: "The DAG chose this review text. The whole output is below." }),
        element("pre", { textContent: review.text }),
        element("details", {}, element("summary", { textContent: "Whole output" }), element("pre", { textContent: outputTextOf(review.output) })),
      ];
  return [
    element(
      "header",
      {},
      notice === undefined ? focused(heading) : heading,
      element("p", { className: "origin", textContent: `${review.dagId} · ${review.nodeId}` }),
      element("p", { className: "origin", textContent: `Open until ${new Date(review.openUntil).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" })}` }),
    ),
    element("section", { className: "output", ariaLabel: "Output under review" }, ...output),
    element(
      "footer",
      {},
      ...(notice === undefined ? [] : [focused(element("p", { className: "notice", role: "alert", textContent: notice }))]),
      element("p", { className: "acts-as", textContent: review.actsAs }),
      element("label", { htmlFor: "reason", textContent: "Reason (needed to reject)" }),
      reasonBox,
      missing,
      element(
        "div",
        { className: "actions" },
        element("button", { className: "primary", textContent: sending === "approve" ? "Approving…" : "Approve", disabled: busy, onclick: () => void page.decide(review, { kind: "approve" }) }),
        element("button", { className: "reject", textContent: sending === "reject" ? "Rejecting…" : "Reject", disabled: busy, onclick: reject }),
      ),
    ),
  ];
};

const screenOf = (state: PageState): readonly Child[] =>
  match(state)
    .returnType<readonly Child[]>()
    .with({ kind: "working" }, ({ text }) => [element("p", { className: "message", role: "status", textContent: text })])
    .with({ kind: P.union("reviewing", "deciding") }, reviewScreen)
    .with({ kind: "decided" }, ({ decision }) =>
      messageScreen(decision === "approve" ? "Approved" : "Rejected", "Your decision is recorded. You can close this page."))
    .with({ kind: "stopped" }, ({ text, next }) => messageScreen("Review", text, ...(next === undefined ? [] : [nextStep(next)])))
    .exhaustive();

void page.open().catch((error: unknown) => {
  main.replaceChildren(...messageScreen("Review", `The page stopped working: ${error instanceof Error ? error.message : "unknown error"}`));
});
