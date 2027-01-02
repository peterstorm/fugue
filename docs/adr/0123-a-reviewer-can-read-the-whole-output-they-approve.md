# ADR-0123: A reviewer can read the whole output they approve

## Status
Accepted (2026-12-23). Amended 2027-01-02 (#228): the route answers the DAG's stored review text beside the whole output.

## Context

A run that waits at a human gate sends its reviewer a Teams card. The card shows the first 4,000 characters of the output and cuts the rest. `GET /runs/:runId` leaves the output out on purpose: it is a status poll and must not repeat data on every call. So a reviewer could approve something they had no way to see. The first DAG with a gate, the call list in `fugue-dags`, shortens its list to fit the card, which is a limit of the host moved into a DAG.

## Options Considered

1. **Put the output in `GET /runs/:runId`.** No new route, but every poll then returns it, and no one can tell a poll from a reading.
2. **A route of its own**, `GET /runs/:runId/review`, for those who may decide the gate, audited.
3. **Split a long output over several cards.** Works inside Teams, but Teams limits a message to about 28 KB, and the parts can arrive incomplete or out of order.
4. **Refuse to park when the output is longer than the card.** Nobody approves unseen output, but every such DAG fails.

## Decision

Option 2. The route answers the output whole, with the gate's node, its prompt and the principal the next step acts as.

- **Who may read is who may decide.** The rule is `authorizeApproval`, against the owning team recorded on the run, and it is checked before the output is read.
- **Each output shown and each unauthorized caller is one `hitl-review-read` audit record.** It names the reader and the gate, never the output.
- **It is there only while the run waits at the gate.** Before and after, the answer is 409 `run-not-suspended`, as for an approval.
- **The output comes from the run's checkpoint**, the value the run continues with, not from a copy made for the notification. It is in the checkpoint's encoding, so a `Map`, `Set` or `Date` is tagged where `JSON.stringify` would lose it. Plain JSON is unchanged. The card uses the same encoding, so its text is the start of what the route answers.
- **A cut card says so**: how many characters there are, and the route to read them. The webhook card's Review link opens the route.

## Consequences

- The route needs a bearer credential, as every `/runs` route does. A browser that follows the card's link without one gets 401. A reviewer who only has Teams still sees 4,000 characters; reading the rest needs a page that signs them in, which [ADR-0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md) adds.
- Without that page, a DAG whose reviewers use only Teams should still keep its output within the card: 4,000 characters of the output as indented JSON, which is longer than its compact form.
- Nothing proves that the reviewer read the output before deciding. The audit log shows only whether they fetched it from this route; reading the card leaves no record.
- The status and the checkpoint are two reads. When the run leaves the gate between them, both are read again: the reader gets the next gate's output, or 409 when none is pending. A record that disagrees with itself is a server fault, never an empty review.

## Amendment — The route answers the review text made at park (2027-01-02, #228)

When a gate declared `show`, the review route returns `text`, the text made once
when the gate parked and stored with that opening, beside `output`, the whole
output from the checkpoint. The text is not recomputed here: a deploy that
changed `show` does not change what an already-open review reads. The response
still authorizes with `authorizeApproval` before either is read, and the audit
record names neither the text nor the output. A gate without `show` (or whose
`show` failed) omits `text` and shows the JSON output as before. See
[ADR-0148](0148-a-dag-says-what-the-reviewer-reads.md).

## Related

[ADR-0060](0060-hitl-suspend-resume-primitive.md) (durable human review), [ADR-0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md) (one decision per gate).
