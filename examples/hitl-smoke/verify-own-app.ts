#!/usr/bin/env bun
/**
 * Live check of reviews in an app of one's own (ADR-0142), over a real host process and a real Redis.
 *
 *   bun examples/hitl-smoke/verify-own-app.ts
 *
 * The app here asks for the open reviews with its team's token, reads one, decides
 * it, and learns how the run ended. REDIS_URL defaults to redis://127.0.0.1:6379/15
 * and must name an empty database.
 */

import { z } from "zod";
import { ADMIN_TOKEN, check, onEmptyRedis, settled, startHost, until } from "./smoke-host.js";

const ReviewsSchema = z.object({ data: z.object({ reviews: z.array(z.object({ runId: z.string(), nodeId: z.string(), opening: z.string(), prompt: z.string(), openUntil: z.number() })) }) });
const ReviewSchema = z.object({ data: z.object({ nodeId: z.string(), opening: z.string(), output: z.unknown() }) });
const TokenSchema = z.object({ token: z.string() });

/** The host as `token`'s holder reaches it. */
const appOf = (base: string, token: string) => {
  const call = (path: string, body?: unknown): Promise<Response> =>
    fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const open = async () => ReviewsSchema.parse(await (await call("/reviews")).json()).data.reviews;
  const read = async (runId: string) => ReviewSchema.parse(await (await call(`/runs/${runId}/review`)).json()).data;
  return { call, open, read };
};

await onEmptyRedis(async () => {
  const host = await startHost(Number(process.env["PORT"] ?? 3620), { HITL_REVIEWS_VIA_API: "true" }, []);
  try {
    const admin = appOf(host.base, ADMIN_TOKEN);
    const tokenOf = async (team: string) => TokenSchema.parse(await (await admin.call("/admin/teams", { team, label: "own app" })).json()).token;
    const app = appOf(host.base, await tokenOf("demo"));
    const stranger = appOf(host.base, await tokenOf("other"));
    check("nothing is open before a run", (await app.open()).length === 0);

    const { runId } = await host.startRun();
    const listed = await until("the review in the list", 20, async () => (await app.open()).find((review) => review.runId === runId));
    check("the review is in the list, with its prompt and until when", listed.prompt.length > 0 && listed.openUntil > Date.now());
    check("another team's app does not see it", (await stranger.open()).length === 0);

    const review = await app.read(runId);
    check("the whole output can be read, under the same opening", review.output !== undefined && review.opening === listed.opening);
    const decision = { decision: "approve", nodeId: review.nodeId, opening: review.opening };
    check("another team's app cannot decide it", (await stranger.call(`/runs/${runId}/approve`, decision)).status === 403);
    check("the decision is taken", (await app.call(`/runs/${runId}/approve`, decision)).ok);
    check("the run completes", (await settled(host, runId, 20)).status === "completed");
    check("the review has left the list", (await app.open()).length === 0);
    check("the same decision again decides nothing", (await app.call(`/runs/${runId}/approve`, decision)).status === 409);
  } finally {
    await host.stop();
  }
});
