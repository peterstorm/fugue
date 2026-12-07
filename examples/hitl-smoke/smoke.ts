#!/usr/bin/env bun
/**
 * HITL smoke driver — exercises the full ADR-0060 loop against a RUNNING host:
 *
 *   POST /dags/approval-demo/run   → 202 { runId }   (forks to the durable engine)
 *   GET  /runs/:runId  (poll)      → status: "suspended"  (parked for review)
 *   GET  <receiver>/deliveries     → { cards: n ≥ 1 }  (the review card arrived)
 *   POST /runs/:runId/approve      → 200 { status: "resuming" }
 *   GET  /runs/:runId  (poll)      → status: "completed"  (+ final output)
 *
 * No Azure / Teams / bot credentials needed — approval is delivered over the
 * authenticated HTTP API. `run.sh` starts the host and the local review-card
 * receiver with the right env and then runs this; or start the host yourself and
 * run `bun examples/hitl-smoke/smoke.ts`.
 *
 * Env:
 *   ADMIN_TOKEN         (required) — bearer used for run + approve (admin sees all teams)
 *   SMOKE_BASE_URL      (default http://localhost:3000)
 *   SMOKE_DECISION      (default "approve"; try "reject" to see the run fail)
 *   SMOKE_RECEIVER_URL  the local receiver run.sh starts; unset when TEAMS_WEBHOOK_URL
 *                       points elsewhere, and then card delivery is not checked
 */

import { cardDelivery, decisionBody, expectedTerminal, isPollDone, isRecord, parseDecision } from "./smoke-logic.js";

const BASE = process.env.SMOKE_BASE_URL ?? "http://localhost:3000";
const TOKEN = process.env.ADMIN_TOKEN;
const RECEIVER = process.env.SMOKE_RECEIVER_URL;
const DAG_ID = "approval-demo";

if (!TOKEN) {
  console.error("ADMIN_TOKEN is required (the host's ADMIN_TOKEN). Set it and retry.");
  process.exit(2);
}

const parsedDecision = parseDecision(process.env.SMOKE_DECISION);
if (!parsedDecision.ok) {
  console.error(
    `SMOKE_DECISION must be "approve" or "reject" (or unset for the default approve); ` +
      `got "${parsedDecision.raw}". Fix it and retry.`,
  );
  process.exit(2);
}
const DECISION = parsedDecision.decision;

const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (step: string, detail?: unknown) =>
  console.log(`\n▶ ${step}${detail !== undefined ? `\n${JSON.stringify(detail, null, 2)}` : ""}`);

/** The host wraps handler results in `{ ok, data, … }`; the status view is `data`. */
const unwrap = (body: Record<string, unknown>): Record<string, unknown> =>
  (body.data as Record<string, unknown> | undefined) ?? body;

/**
 * Perform a request and return the unwrapped status view, surfacing failures
 * LOUDLY rather than letting an error body masquerade as run state. Throws an
 * actionable error (HTTP status + body) on a non-OK response, a non-JSON body,
 * or an `{ ok: false }` error envelope — so a 401 (bad ADMIN_TOKEN), 404 (wrong
 * runId), or 5xx is reported as itself instead of a generic poll timeout.
 */
const requestJson = async (what: string, res: Response): Promise<Record<string, unknown>> => {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${what} → HTTP ${res.status}: ${text || "(empty body)"}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${what} → HTTP ${res.status}: non-JSON body: ${text.slice(0, 200)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${what} → HTTP ${res.status}: body is not a JSON object: ${text.slice(0, 200)}`);
  }
  const body = parsed;
  if (body.ok === false) {
    throw new Error(`${what} → host error envelope: ${JSON.stringify(body.error ?? body)}`);
  }
  return unwrap(body);
};

/** Poll GET /runs/:id until `want` (or terminal `failed`), up to `timeoutMs`. */
const pollUntil = async (
  runId: string,
  want: "suspended" | "completed",
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const res = await fetch(`${BASE}/runs/${encodeURIComponent(runId)}`, { headers: auth });
    last = await requestJson(`GET /runs/${runId}`, res);
    if (isPollDone(last.status, want)) return last; // matched, or terminal `failed` — surface it
    await sleep(400);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for '${want}' (last: ${JSON.stringify(last)})`);
};

/**
 * Assert the parked run's review card reached run.sh's local receiver. A run
 * parks only after its notification is delivered, so a missing card means the
 * host parked without notifying anyone.
 */
const checkCardDelivered = async (receiver: string): Promise<void> => {
  const res = await fetch(`${receiver}/deliveries`);
  const body = await res.text();
  if (!res.ok) throw new Error(`GET ${receiver}/deliveries → HTTP ${res.status}: ${body || "(empty body)"}`);
  const delivery = cardDelivery(body);
  if (!delivery.ok) throw new Error(`GET ${receiver}/deliveries: ${delivery.reason}`);
  log(`Review card DELIVERED to the receiver (cards: ${delivery.cards})`);
};

const main = async () => {
  // 1. Trigger — a humanReview DAG forks to the durable engine and returns 202.
  const runRes = await fetch(`${BASE}/dags/${DAG_ID}/run`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ orderId: "order-42", amount: 25 }),
  });
  const runBody = await requestJson(`POST /dags/${DAG_ID}/run`, runRes);
  log(`POST /dags/${DAG_ID}/run → ${runRes.status}`, runBody);
  if (runRes.status !== 202 || typeof runBody.runId !== "string") {
    throw new Error(
      `expected 202 + runId; got ${runRes.status} ${JSON.stringify(runBody)}` +
        ` (a 200 with an inline result means this DAG has no humanReview gate)`,
    );
  }
  const runId = runBody.runId;

  // 2. Poll until parked for review (or surface a run that died before parking).
  const suspended = await pollUntil(runId, "suspended");
  if (suspended.status !== "suspended") {
    throw new Error(`run did not park (status '${suspended.status}'): ${JSON.stringify(suspended.error ?? suspended)}`);
  }
  log("Run SUSPENDED (awaiting human review)", suspended);
  if (RECEIVER) await checkCardDelivered(RECEIVER);
  else log("Review card delivery NOT checked (TEAMS_WEBHOOK_URL points at an external receiver)");

  // 3. Approve (or reject) over the authenticated HTTP API.
  const approveRes = await fetch(`${BASE}/runs/${encodeURIComponent(runId)}/approve`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify(decisionBody(DECISION, "smoke-script")),
  });
  const approveBody = await requestJson(`POST /runs/${runId}/approve`, approveRes);
  log(`POST /runs/${runId}/approve (${DECISION}) → ${approveRes.status}`, approveBody);

  // 4. Poll until terminal.
  const terminal = await pollUntil(runId, "completed");
  log("Run TERMINAL", terminal);

  const expected = expectedTerminal(DECISION);
  if (terminal.status !== expected) {
    throw new Error(
      `expected terminal status '${expected}', got '${terminal.status}': ${JSON.stringify(terminal.error ?? terminal)}`,
    );
  }
  console.log(`\n✅ HITL loop OK — run ${runId} reached '${terminal.status}' after a '${DECISION}' decision.`);
};

main().catch((e) => {
  console.error(`\n❌ HITL smoke failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
