# ADR-0148: A DAG says what the reviewer reads, and the review keeps that text

## Status

Accepted (2027-01-02, issue #228).

## Context

A human-review gate used to show its reviewer the JSON of the gated node's
output. That is accurate but often unreadable: an LLM draft, a list of records
or a decision object is shown with quotes and field names, and a DAG author who
wanted something better had to shape the node's output itself. Shaping the output
for the card also changed what the run continued with, and the review route
still answered the structured output. [ADR-0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md)
added a way to read the whole output before deciding, and [ADR-0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md)
a page to read it; neither let a DAG say how its output should be read.

The text a reviewer sees must be the same everywhere: every transport (Teams
cards, the Telegram message, the webhook), the review page, and
`GET /runs/:runId/review`. Recomputing it on each read would let a deploy change
the words under a review that is already open, and would make a card and the
page disagree after a DAG change. The whole output must stay reachable, and a DAG
must not be able to fail its run by formatting text badly.

## Decision

1. **A gate may declare `show`.** `withHumanReview(node, { prompt, show? })` adds
   an optional pure function from the node's output to the text a reviewer reads.
   Without it, nothing changes: the output is shown as JSON. The function runs
   once, when the gate parks for review.
2. **The text belongs to the opening, not to the DAG version.** The first park
   that opens a gate stores the produced text with that review, under its
   `opening` (the review-opening id, ADR-0139), before the notification is sent.
   Every transport, the review page and `GET /runs/:runId/review` read that
   stored text. A later deploy that changes `show` does not change an open
   review's words; a reroute opens a new opening and produces a new text.
3. **The whole output stays whole beside it.** `GET /runs/:runId/review`
   answers both `text` (when the DAG produced one) and `output`. The review page
   shows the text and the whole output in a disclosure, and cards that show the
   DAG's text say where the whole output is. Approving with an edit
   (`approve-with-edit`) still edits the output, not the text: the text is how a
   person reads the review, not a change to what the run continues with.
4. **A bad `show` falls back to JSON; a store or delivery failure still retries.**
   If `show` throws or returns a non-string, the gate parks as if no `show` were
   declared, with the JSON output and no `text`. It never fails a parked run.
   Storing the text follows the notification's fail-safe path: a lookup or write
   error throws into the kernel's hook retry, like a failed notification, so a
   parked gate is never left without the text it was meant to have.
5. **Long text is cut for the card, never refused.** The card preview and the
   Telegram message use the 4,000-character card limit
   (`HUMAN_REVIEW_TEXT_LIMIT`). Longer review text is cut with a count and the
   place to read the rest and the whole output; the full text and output stay
   available through the review route and page. A DAG does not fail to park
   because its text is long.
6. **The text is untrusted input for markup.** It is escaped for Adaptive Card
   Markdown (links and mentions render as written), sent as plain text with
   positional entities in Telegram, and set as `textContent` on the review page.
   It can carry whatever the output can, so it is stored under the tenant-prefixed
   decision-store keys, has the same TTL as the gate, and is removed with the
   pending marker and decision on clear or close. No audit record carries it.
7. **`show` is presentation only for resume checks.** It is excluded from the
   behaviour manifest: changing it neither refuses nor records a resume, because
   an open review keeps its stored text and a new park uses the new function.

## Consequences

- DAG authors can write a review prompt's text without changing the node's
  output schema, and a reviewer reads the same words on Teams, Telegram, the
  page and the API, including across a deploy.
- A review's text is durable in the decision store until the gate is decided or
  closes, so it is not recomputed on a resume and a failed first notification
  retry sends the same text.
- The decision store gains a `reviewtext` key per gate and ports for reading and
  writing it; `ReviewNotification` and `GateReview` gain an optional `text`.
  The review reader tolerates a store that keeps no text, as do the in-memory
  test fakes, while the Redis adapter always keeps it and deletes it on clear
  and close.
- The card's preview still shows at most 4,000 characters, now of the DAG's text
  when given, and the reviewer is told both that it is the DAG's review text and
  where the whole output is.

## Amendments

- [ADR-0060](0060-hitl-suspend-resume-primitive.md): a gate's review notification
  may carry the stored text, and the decision store keeps it with the opening.
- [ADR-0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md): the
  review route answers the stored `text` beside the whole `output`.
- [ADR-0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md): the review
  page shows the stored text and keeps the whole output reachable.
