/**
 * The review-notification receiver for the live e2e. A delegated DAG parks at
 * a human-review gate, and the host fails the review node when its
 * notification is not delivered (ADR-0060, durable-delivery amendment), so
 * TEAMS_WEBHOOK_URL must answer 2xx. The host only accepts an https URL: run
 * this behind a quick tunnel (`cloudflared tunnel --url http://127.0.0.1:8190`)
 * and point the webhook at the tunnel. It answers 200 to every POST and logs
 * only a delivery count, never the card's content.
 *
 *   bun examples/live-e2e/webhook-receiver.ts        # PORT defaults to 8190
 */

const port = Number(process.env["PORT"] ?? "8190");
let deliveries = 0;

Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: async (request) => {
    await request.text();
    deliveries += 1;
    process.stdout.write(`${JSON.stringify({ delivery: deliveries, method: request.method })}\n`);
    return new Response("1", { status: 200 });
  },
});

process.stdout.write(`${JSON.stringify({ listening: `http://127.0.0.1:${port}` })}\n`);
