/**
 * The review page's wiring (ADR-0124), through the real compositions. The page
 * is optional everywhere, so a composition that drops it still compiles.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { buildHitlNotifier } from "../host.js";
import { markTeam } from "../domain/auth.js";
import { reviewNotificationOf } from "../hitl/adapters/__tests__/fixtures/run-notifications.js";
import { bootHarness, getAsAdmin, hostOf, REALM_ISSUER } from "./fixtures/boot-harness.js";
import { fakeInfra, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";

const PAGE_ENV = { REVIEW_PAGE_CLIENT_ID: "review-page", REALM_JWT_ISSUER: REALM_ISSUER, HITL_APPROVAL_BASE_URL: "https://fugue.example" };

const { boot, teardown } = bootHarness("fugue-review-page");
afterEach(teardown);

describe("a booted host", () => {
  it("serves the page only when it is configured", async () => {
    const withPage = await boot({ env: PAGE_ENV });
    hostOf(withPage);
    const page = await getAsAdmin(withPage, "/review?run=run-1");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`"issuer":"${REALM_ISSUER}","clientId":"review-page"`);

    const without = await boot();
    hostOf(without);
    expect((await getAsAdmin(without, "/review")).status).toBe(404);
  });

  it("hands the notifier the page's link", async () => {
    const cards: string[] = [];
    const teams = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => { cards.push(await req.text()); return new Response(null, { status: 202 }); } });
    try {
      for (const env of [PAGE_ENV, {}]) {
        const wired = buildHitlNotifier(
          { kind: "webhook", webhookUrl: teams.url.href, team: markTeam("sales"), approvalBaseUrl: "https://fugue.example" },
          { config: makeConfig(env), sharedInfra: fakeInfra(fakeRedis().redis), routedTenant: mkTenant("acme"), logger: testLogger() },
        );
        expect((wired.kind === "wired" ? await wired.notifier.notify(reviewNotificationOf()) : undefined)?.ok).toBe(true);
      }
    } finally {
      await teams.stop(true);
    }
    expect(cards.map((card) => /"url":"([^"]+)"/.exec(card)?.[1])).toEqual(["https://fugue.example/review?run=run-1", "https://fugue.example/runs/run-1/review"]);
  });
});
