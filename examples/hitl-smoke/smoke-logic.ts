// Pure decision logic of the HITL smoke driver, extracted from `smoke.ts` so it
// is unit-testable without a running host. All I/O (fetch, polling, env) stays in
// `smoke.ts`; everything here is a total function over plain values.

/** The decision the smoke run delivers to the gate. */
export type Decision = "approve" | "reject";

/**
 * Outcome of parsing `SMOKE_DECISION`: either a recognised decision, or an
 * explicit rejection of an unrecognised value. An unset/empty value is NOT an
 * error — it means "use the default (approve)". Any other value is a typo
 * (`Reject`, approev, …) and is surfaced as `{ ok: false }` so the harness can
 * fail loudly at the boundary instead of silently coercing it to the happy path.
 */
export type ParsedDecision =
  | { readonly ok: true; readonly decision: Decision }
  | { readonly ok: false; readonly raw: string };

/**
 * Parse the `SMOKE_DECISION` env value. Unset/empty → the default `approve`.
 * `approve`/`reject` → that decision. Anything else fails loudly: an operator
 * exercising the reject path who fat-fingers the value must NOT get a green
 * "HITL loop OK" that silently ran approve and never tested rejection.
 */
export const parseDecision = (raw: string | undefined): ParsedDecision => {
  if (raw === undefined || raw === "") return { ok: true, decision: "approve" };
  if (raw === "approve" || raw === "reject") return { ok: true, decision: raw };
  return { ok: false, raw };
};

/** The terminal run status expected for a given decision. */
export const expectedTerminal = (decision: Decision): "completed" | "failed" =>
  decision === "reject" ? "failed" : "completed";

/** The POST body for `/runs/:id/approve` for the chosen decision. */
export const decisionBody = (decision: Decision, actor: string): Record<string, unknown> =>
  decision === "reject"
    ? { decision: "reject", reason: "smoke: rejected for demo", actor }
    : { decision: "approve", actor };

/** Run statuses with no further transition — polling one is pointless. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed"]);

/**
 * A poll is done when the run reaches the wanted status OR reaches ANY terminal
 * status (`completed` / `failed`) — there is no point polling a run that can no
 * longer transition. The CALLER distinguishes the cases: reaching `want` is
 * success; reaching a DIFFERENT terminal status is a failure to surface with the
 * run's recorded error.
 *
 * The `completed`-while-waiting-for-`suspended` case is the one that matters:
 * it catches a humanReview DAG that ran straight through to `completed` WITHOUT
 * ever parking at the gate (a dropped-gate regression — exactly what this smoke
 * test exists to catch). Without treating `completed` as terminal here, the
 * caller would spin to an opaque timeout instead of reporting "run did not park".
 */
export const isPollDone = (status: unknown, want: string): boolean =>
  status === want || (typeof status === "string" && TERMINAL_STATUSES.has(status));

// --- Review-card delivery -------------------------------------------------------
//
// The host fails a review whose notification is not delivered (ADR-0060, the
// 2026-08-22 durable-delivery amendment), so run.sh points the webhook at a local
// receiver (`webhook-receiver.ts`). The receiver accepts only what the host's
// webhook notifier posts for a review, a Teams message carrying an Adaptive Card,
// and reports how many it got; the driver then asserts the card actually arrived.

const ADAPTIVE_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";

/** A JSON object, as opposed to an array, null or a primitive. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

type ParsedJson = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const parseJsonText = (text: string): ParsedJson => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

/**
 * Whether a webhook POST body is a Teams message carrying an Adaptive Card: the
 * shape the host's webhook notifier posts for a review. Anything else (not JSON,
 * another envelope, a card of another content type) is not a review card.
 */
export const isAdaptiveCardMessage = (body: string): boolean => {
  const parsed = parseJsonText(body);
  if (!parsed.ok || !isRecord(parsed.value) || parsed.value["type"] !== "message") return false;
  const attachments = parsed.value["attachments"];
  return isUnknownArray(attachments) && attachments.some((a) => isRecord(a) && a["contentType"] === ADAPTIVE_CARD_CONTENT_TYPE);
};

/** Whether the review card arrived, read from the receiver's `GET /deliveries`. */
export type CardDelivery =
  | { readonly ok: true; readonly cards: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Read the receiver's `{ "cards": n }` answer: one card or more is a delivery,
 * zero means the run parked without notifying anyone, and an answer that is not
 * a non-negative integer count is refused rather than guessed at.
 */
export const cardDelivery = (body: string): CardDelivery => {
  const parsed = parseJsonText(body);
  const cards = parsed.ok && isRecord(parsed.value) ? parsed.value["cards"] : undefined;
  if (typeof cards !== "number" || !Number.isInteger(cards) || cards < 0) {
    return { ok: false, reason: `unreadable receiver answer: ${body.slice(0, 200)}` };
  }
  return cards === 0
    ? { ok: false, reason: "the run parked, but no review card reached the receiver" }
    : { ok: true, cards };
};
