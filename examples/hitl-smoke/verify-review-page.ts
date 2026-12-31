#!/usr/bin/env bun
/**
 * Drives the review page (ADR-0124) in Chrome, against the host and realm that
 * run-review-page.sh starts:
 *
 *   1. a reviewer opens a card's link, signs in, and reads an output longer than
 *      a card shows; the address keeps the run and no code or token;
 *   2. the reviewer waits until the access token must be renewed, then approves;
 *      the run completes;
 *   3. a second run opens without another sign-in and is rejected with a reason;
 *      the run fails;
 *   4. the decided run says that nothing is waiting;
 *   5. an outsider is refused, then signs in as the reviewer and reads it;
 *   6. a run is sent back while its review is open: the open page decides nothing,
 *      and the new review does (ADR-0139);
 *   7. a sign-in answer this tab did not ask for is refused.
 *
 * Any script error or blocked request on the page fails the check.
 *
 * Env: ADMIN_TOKEN, SMOKE_BASE_URL, SMOKE_REVIEWER_PASSWORD,
 *      SMOKE_OUTSIDER_PASSWORD (required); CHROME, SCREENSHOTS.
 */

import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { isRecord } from "./smoke-logic.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required (run-review-page.sh sets it)`);
  return value;
};

const BASE = required("SMOKE_BASE_URL");
const ADMIN = { Authorization: `Bearer ${required("ADMIN_TOKEN")}`, "Content-Type": "application/json" };
const PASSWORDS = { reviewer: required("SMOKE_REVIEWER_PASSWORD"), outsider: required("SMOKE_OUTSIDER_PASSWORD") };
/** Past the 4,000 characters of a card, and only visible at the very end. */
const LAST_WORDS = "last-words-of-the-order";
const LONG_ORDER = `${"order line, ".repeat(600)}${LAST_WORDS}`;
/** The realm's tokens live 20 s and are renewed 15 s early. */
const PAST_RENEWAL_MS = 6_000;

const check = (holds: boolean, what: string): void => {
  if (!holds) throw new Error(what);
  console.log(`✓ ${what}`);
};

const hostData = async (path: string, init?: RequestInit): Promise<Record<string, unknown>> => {
  const response = await fetch(`${BASE}${path}`, { ...init, headers: ADMIN });
  const body: unknown = await response.json();
  if (!response.ok || !isRecord(body) || !isRecord(body.data)) throw new Error(`${path} → HTTP ${response.status}: ${JSON.stringify(body)}`);
  return body.data;
};

const runReaches = async (runId: string, wanted: string): Promise<void> => {
  let last: unknown;
  for (let i = 0; i < 100; i++) {
    last = (await hostData(`/runs/${runId}`)).status;
    if (last === wanted) return;
    await Bun.sleep(200);
  }
  throw new Error(`run ${runId} is '${String(last)}', not '${wanted}'`);
};

/** The opening of the review a run waits at, once it is another than `before`. */
const openingAfter = async (runId: string, before?: string): Promise<string> => {
  for (let i = 0; i < 100; i++) {
    const response = await fetch(`${BASE}/runs/${runId}/review`, { headers: ADMIN });
    const body: unknown = await response.json();
    const opening = isRecord(body) && isRecord(body.data) ? body.data.opening : undefined;
    if (response.ok && typeof opening === "string" && opening !== before) return opening;
    if (!response.ok && response.status !== 409) throw new Error(`reading the review of ${runId} → HTTP ${response.status}`);
    await Bun.sleep(200);
  }
  throw new Error(`run ${runId} opened no new review`);
};

const parkedRun = async (): Promise<string> => {
  const { runId } = await hostData("/dags/approval-demo/run", { method: "POST", body: JSON.stringify({ orderId: LONG_ORDER, amount: 25 }) });
  if (typeof runId !== "string") throw new Error("the run has no id");
  await runReaches(runId, "suspended");
  return runId;
};

const signInAs = async (page: Page, username: keyof typeof PASSWORDS): Promise<void> => {
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(PASSWORDS[username]);
  await page.locator("#kc-login").click();
};

const heading = (page: Page, text: string | RegExp) => page.getByRole("heading", { name: text }).waitFor();
const reviewUrl = (runId: string): string => `${BASE}/review?run=${runId}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? Bun.which("google-chrome-stable") ?? "google-chrome", headless: true });
try {
  const faults: string[] = [];
  const newPage = async (width = 1100, colorScheme: "light" | "dark" = "light"): Promise<Page> => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (e) => faults.push(e.message));
    // A refused request is the host's answer, not a fault of the page.
    page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) faults.push(m.text()); });
    return page;
  };
  const shot = async (page: Page, name: string): Promise<void> => {
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}.png`) });
  };

  const [first, second, third] = [await parkedRun(), await parkedRun(), await parkedRun()];

  const page = await newPage();
  await page.goto(reviewUrl(first));
  await signInAs(page, "reviewer");
  await heading(page, /^Approve this refund\?/);
  check((await page.locator("pre").innerText()).includes(LAST_WORDS), "the reviewer reads the output to its end");
  check(await page.getByText(/^Open until \S/).isVisible(), "the reviewer sees until when it can be decided");
  check(page.url() === reviewUrl(first), "the address names the run and holds no code");
  check((await page.evaluate("JSON.stringify([sessionStorage.length, localStorage.length, document.cookie])")) === '[0,0,""]', "the page stores no token and sets no cookie");
  await shot(page, "review");

  await page.getByRole("button", { name: "Reject" }).click();
  check(await page.getByRole("alert").isVisible(), "a rejection needs a reason");
  await shot(page, "reason-missing");
  await page.waitForTimeout(PAST_RENEWAL_MS);
  const renewal = page.waitForRequest((request) => request.url().endsWith("/token") && (request.postData() ?? "").includes("refresh_token"));
  await page.getByRole("button", { name: "Approve" }).click();
  await renewal;
  await heading(page, "Approved");
  await shot(page, "approved");
  await runReaches(first, "completed");
  check(true, "an approval after the token was renewed completes the run");

  await page.goto(reviewUrl(second));
  await heading(page, /^Approve this refund\?/);
  check(true, "a second review opens without another sign-in");
  await page.getByLabel("Reason").fill("The amount is wrong.");
  await page.getByRole("button", { name: "Reject" }).click();
  await heading(page, "Rejected");
  await runReaches(second, "failed");
  check(true, "a rejection ends the run");

  await page.goto(reviewUrl(second));
  await page.getByText("nothing waiting for review").waitFor();
  check(true, "a decided run says that nothing is waiting");

  const other = await newPage(390);
  await other.goto(reviewUrl(third));
  await signInAs(other, "outsider");
  await other.getByText("not in the team that owns this run").waitFor();
  check((await other.locator("pre").count()) === 0, "an outsider is refused and shown no output");
  await shot(other, "outsider");
  await other.getByRole("button", { name: "Use another account" }).click();
  await other.waitForURL(/openid-connect/);
  // Keycloak asks for the same account again; its "Restart login" button takes another name.
  await other.locator("#reset-login").click();
  await signInAs(other, "reviewer");
  await heading(other, /^Approve this refund\?/);
  check(true, "the outsider signs in as the reviewer and reads the output");

  const narrow = await newPage(390, "dark");
  await narrow.goto(reviewUrl(third));
  await signInAs(narrow, "reviewer");
  await heading(narrow, /^Approve this refund\?/);
  check((await narrow.evaluate("document.documentElement.scrollWidth <= innerWidth")) === true, "the review fits a phone");
  await shot(narrow, "phone-dark");

  const read = await openingAfter(third);
  await hostData(`/runs/${third}/approve`, { method: "POST", body: JSON.stringify({ decision: "reroute", targetNodeId: "draft" }) });
  const reopened = await openingAfter(third, read);
  await narrow.getByRole("button", { name: "Approve" }).click();
  await narrow.getByText("This review is no longer open").waitFor();
  check((await openingAfter(third)) === reopened, "a review left open while its run was sent back decides nothing");
  await narrow.goto("about:blank");
  await narrow.goto(reviewUrl(third));
  await heading(narrow, /^Approve this refund\?/);
  await narrow.getByRole("button", { name: "Approve" }).click();
  await heading(narrow, "Approved");
  await runReaches(third, "completed");
  check(true, "the new review is decided on its own page");

  await narrow.goto("about:blank");
  await narrow.goto(`${BASE}/review#state=forged&code=forged`);
  await narrow.getByText("not started here").waitFor();
  check(!narrow.url().includes("forged"), "an answer this tab did not ask for is refused and removed");

  check(faults.length === 0, `no script error or blocked request (${faults.join("; ")})`);
  console.log("\n✅ Review page OK");
} finally {
  await browser.close();
}
