# ADR 0139: Every decision names the review it was made on

## Status
Accepted (2026-12-30). Amends [0060](0060-hitl-suspend-resume-primitive.md), [0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) and [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md).

## Context

A reviewer can send a run back to an earlier step. When it comes to the same gate again, there is a new output to review. A Teams card and the review page named only the run and the gate. So somebody who still had the first card or page open could press Approve on the output they had read, and it approved the one they had not. ADR-0124 recorded this as a known limit.

The host closes a card when its review is decided, but only when it can: a card whose edit failed keeps its buttons, and a webhook's card cannot be edited. A page that is open in a browser is never told.

ADR-0138 solved this for Telegram. Each opening of a gate has a random id, held by its pending marker, and the decision is written only while the marker holds the id the button was made for.

## Decision

The same id goes with every review, whatever shows it.

- **A Teams card's buttons carry the opening** beside the run and the gate.
- **`GET /runs/:runId/review` answers it as `opening`, and `POST /runs/:runId/approve` takes it** together with `nodeId`. The review page sends back what it read. When that review is over the answer is 409, nothing is decided, and both the answer and the page say that a new review may be waiting.
- **The opening is read before the output.** A gate opens again only after the run's checkpoint has left it, so an output that is read later is never older than the opening named with it. If it is newer, the decision is refused, which is the safe side.
- **A gate without an opening shows no review.** The review route now answers 409 in the moment between the closing of an undecided review and the end of its run, as the approve route already did.
- **`nodeId` alone, or neither, still works.** An API caller that does not say what it read decides whatever is open, as before. A card posted by an older host has no opening and decides its gate.

## Consequences

- A stale card in Teams answers that its review is no longer open.
- A card posted before the upgrade keeps the old limit until its review is over.
- A script that reads a review and then decides it should pass `opening` on. The guide shows it.
- The id is random and says nothing about the run. It gives no authority: the caller is authorized as before.

## Verified by

- `packages/host/src/hitl/__tests__/service.test.ts`: a real run sent back to its gate; the first review's decision is refused, the second's completes the run; the opening is read before the output.
- `packages/host/src/hitl/adapters/bot/__tests__/bot.test.ts`: the buttons of a card built by the host, clicked before and after its gate opened again; a card without an opening.
- `packages/host/src/__tests__/handlers/hitl-http.test.ts`: the page's own reading and deciding over the real routes.
- `examples/hitl-smoke/verify-review-page.ts`: a browser with a review open while the run is sent back.
