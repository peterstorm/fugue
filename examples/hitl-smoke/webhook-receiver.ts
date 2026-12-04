#!/usr/bin/env bun
/**
 * The smoke's review-notification receiver. The host fails a review whose
 * notification is not delivered (ADR-0060, 2026-08-22 durable-delivery
 * amendment), and it only posts to an https TEAMS_WEBHOOK_URL, so `run.sh`
 * starts this on localhost with a throwaway self-signed certificate that the
 * host trusts through NODE_EXTRA_CA_CERTS.
 *
 *   POST /hook        200 for a Teams message carrying an Adaptive Card (what the
 *                     webhook notifier posts for a review); 400 for anything else,
 *                     so a malformed card fails the run instead of passing.
 *   GET  /deliveries  { "cards": n }, the review cards accepted so far.
 *
 * Env: SMOKE_TLS_CERT, SMOKE_TLS_KEY (PEM paths, required), SMOKE_HOOK_PORT
 * (default 3443). It logs nothing of the cards' content.
 */

import { isAdaptiveCardMessage } from "./smoke-logic.js";

const cert = process.env.SMOKE_TLS_CERT;
const key = process.env.SMOKE_TLS_KEY;
if (!cert || !key) {
  console.error("SMOKE_TLS_CERT and SMOKE_TLS_KEY (PEM file paths) are required.");
  process.exit(2);
}

let cards = 0;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.SMOKE_HOOK_PORT ?? "3443"),
  tls: { cert: Bun.file(cert), key: Bun.file(key) },
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/hook") {
      if (!isAdaptiveCardMessage(await request.text())) return new Response("not an Adaptive Card message", { status: 400 });
      cards += 1;
      return new Response("1");
    }
    if (request.method === "GET" && pathname === "/deliveries") return Response.json({ cards });
    return new Response("not found", { status: 404 });
  },
});

console.log(`review-card receiver on https://localhost:${server.port}`);
