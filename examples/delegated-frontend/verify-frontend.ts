/**
 * Live check of issue #80 item 1 (ADR-0110): an employee signed in through the
 * frontend, under a realm that brokers Entra, starts delegated runs with no
 * extra prompt.
 *
 * Drives a real Chrome (playwright-core, the system's browser) against the
 * app run-frontend.sh serves:
 *   1. Sign-in: the app sends the browser to Keycloak, which goes straight to
 *      Entra (the identity provider hint); the employee signs in there once.
 *   2. A delegated run of one agent (e2e-sites), then of another (e2e-mail,
 *      another audience). Every top-level visit to Entra after sign-in is
 *      counted, and any Entra page that asks the user anything fails the check.
 *
 * After sign-in, no Entra page may be shown at all. THIRD_PARTY_COOKIES=allowed
 * (the default) expects no top-level request to Entra either: ssoSilent rides
 * the session in a hidden iframe. THIRD_PARTY_COOKIES=blocked (Chrome's
 * third-party cookie phase-out) expects at most one round trip for the first
 * agent, which Entra answers with a redirect and no page (the redirect
 * fallback, where its cookie is first-party), and none for the second (MSAL's
 * cache). The app's token path (#token-path) names each MSAL step and how it
 * ended.
 *
 * REAUTHORIZE=1 adds re-authorization (the run status the host publishes,
 * and the client's reauthorize): the employee starts e2e-sites-review, which
 * parks at its review gate holding sealed custody; the employee's Entra
 * sessions are revoked (so redeeming that custody is refused); the kit's realm
 * user approves over HTTP; the run parks awaiting re-authorization, its block
 * naming audience, tenant, scope, header and endpoint; the employee clicks
 * Re-authorize, signs in to Entra again if Entra asks (their sessions were
 * revoked, so it may), and the run completes.
 *
 * Reads the employee's credentials from $E2E_STATE/frontend.json and prints a
 * JSON summary with no token, password or address.
 *
 * Env: E2E_STATE (required), CHROME (default google-chrome on PATH),
 *      THIRD_PARTY_COOKIES (allowed or blocked), HEADLESS (default 1),
 *      SCREENSHOT (a path: the page is saved there when the check times out),
 *      REAUTHORIZE (1 adds re-authorization), FUGUE_HOST (default
 *      http://127.0.0.1:3077: the approver's API calls), AZ (default az,
 *      logged in as a tenant admin: revoking the employee's sessions).
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reauthorizationOf } from "@fuguejs/delegation-client";
import { chromium, type Page } from "playwright-core";
import { z } from "zod";
import { messageOf } from "./src/message.js";
import { createObserver } from "./src/observer.js";
import { AGENT_PHASES, ENTRA_HOST, entraPages, entraRoundTrips, parkedOf, SIGN_IN_PHASES, verdictOf, type AgentPhase, type Observations, type Phase, type ReauthorizationSeen, type RunSeen } from "./src/verdict.js";
import { base32Bytes, totp, totpStep } from "./totp.js";

const FrontendState = z.object({
  employee: z.object({ upn: z.string(), oid: z.string(), password: z.string(), totpSecret: z.string().optional() }),
  spa: z.object({ appOrigin: z.url() }),
});
const M365State = z.object({ sites: z.object({ inScope: z.string() }) });
const RealmState = z.object({ user: z.object({ username: z.string(), password: z.string(), client: z.string() }) });
const TenantState = z.object({ issuer: z.url() });

const statePath = process.env["E2E_STATE"];
if (statePath === undefined) throw new Error("E2E_STATE is required");
/** A kit state file, parsed. */
const readState = <T>(name: string, schema: z.ZodType<T>): T => schema.parse(JSON.parse(readFileSync(join(statePath, name), "utf8")) as unknown);
const frontend = readState("frontend.json", FrontendState);
const m365 = readState("m365.json", M365State);
const cookies = z.enum(["allowed", "blocked"]).parse(process.env["THIRD_PARTY_COOKIES"] ?? "allowed");
const origin = new URL(frontend.spa.appOrigin).origin;
const reauthorizing = process.env["REAUTHORIZE"] === "1";
const MYSIGNINS_HOST = "mysignins.microsoft.com";

/** What the browser did at Entra and Keycloak, by phase (hosts and step names only): collected here, judged by verdictOf. */
const observer = createObserver();
const pageErrors: string[] = [];

const redact = (text: string): string => text.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "<jwt>").replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, "<upn>");

const visible = async (page: Page, selector: string): Promise<boolean> => page.locator(selector).first().isVisible().catch(() => false);

/**
 * The employee's authenticator: the tenant requires MFA, so the first sign-in
 * registers a third-party authenticator app (TOTP) in Entra's registration
 * wizard and keeps its secret in frontend.json (mode 600); later sign-ins
 * answer Entra's code prompt with it. A code is used at most once per step.
 */
let lastStep = -1n;
const nextCode = async (page: Page): Promise<string> => {
  const key = base32Bytes(frontend.employee.totpSecret ?? "");
  if (key === undefined) throw new Error("Entra asks for a code, but no authenticator is registered in frontend.json");
  while (totpStep(Date.now()) === lastStep) await page.waitForTimeout(1000);
  const now = Date.now();
  lastStep = totpStep(now);
  return totp(key, now);
};
const keepSecret = (secret: string): void => {
  const path = join(statePath, "frontend.json");
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const stored = z.looseObject({ employee: z.looseObject({}) }).parse(raw);
  writeFileSync(path, JSON.stringify({ ...stored, employee: { ...stored.employee, totpSecret: secret } }, null, 2), { mode: 0o600 });
  frontend.employee.totpSecret = secret;
};

type Step = { readonly name: string; readonly host: string; readonly heading: RegExp; readonly act: (page: Page) => Promise<void> };
const click = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).first().click();

/** The sign-in steps the employee answers, each recognized by its page's accessible heading (Entra keeps every step's fields in the page). */
const STEPS: readonly Step[] = [
  { name: "password", host: ENTRA_HOST, heading: /^Enter password$/, act: async (page) => {
    await page.locator("input[name=passwd]").fill(frontend.employee.password);
    await click(page, "Sign in");
  } },
  { name: "account", host: ENTRA_HOST, heading: /^Sign in$/, act: async (page) => {
    await page.locator("input[name=loginfmt]").fill(frontend.employee.upn);
    await click(page, "Next");
  } },
  { name: "mfa-code", host: ENTRA_HOST, heading: /^Enter (the )?code$/, act: async (page) => {
    await page.locator("input[name=otc]").fill(await nextCode(page));
    await click(page, /^(Verify|Next)$/);
  } },
  { name: "pick-account", host: ENTRA_HOST, heading: /^Pick an account$/, act: (page) => page.getByText(frontend.employee.upn, { exact: false }).first().click() },
  { name: "stay-signed-in", host: ENTRA_HOST, heading: /^Stay signed in\?$/, act: (page) => click(page, "Yes") },
  { name: "mfa-registration", host: ENTRA_HOST, heading: /keep your account secure/i, act: (page) => click(page, "Next") },
  { name: "mfa-other-app", host: MYSIGNINS_HOST, heading: /^Install Microsoft Authenticator$/, act: (page) => page.getByRole("link", { name: /different authentication app/i }).click() },
  { name: "mfa-app-account", host: MYSIGNINS_HOST, heading: /^Set up your account in app$/, act: (page) => click(page, "Next") },
  { name: "mfa-secret", host: MYSIGNINS_HOST, heading: /^Scan the QR code$/, act: async (page) => {
    await click(page, /can.t scan/i);
    await page.waitForTimeout(1000);
    const secret = /Secret key:\s*([A-Za-z2-7]{16,})/.exec(await page.locator("main").innerText())?.[1];
    if (secret === undefined) throw new Error("the registration wizard showed no secret key");
    keepSecret(secret);
    await click(page, "Next");
  } },
  { name: "mfa-confirm", host: MYSIGNINS_HOST, heading: /^Enter (the )?code$/, act: async (page) => {
    await page.getByRole("textbox").first().fill(await nextCode(page));
    await click(page, "Next");
  } },
  { name: "mfa-registered", host: MYSIGNINS_HOST, heading: /^Success!?$/, act: (page) => click(page, /^(Done|Next)$/) },
];

/** One step of whatever Entra or Keycloak page is showing, answered as the employee would; the step's name, or undefined. */
const answerPage = async (page: Page): Promise<string | undefined> => {
  const url = new URL(page.url());
  if (url.hostname === ENTRA_HOST) {
    const failure = await page.locator("text=/AADSTS\\d+/").first().textContent({ timeout: 200 }).catch(() => null);
    if (failure !== null) throw new Error(`Entra refused: ${redact(failure).slice(0, 300)}`);
    if (await visible(page, "text=/Permissions requested/")) return "consent";
  }
  for (const step of STEPS) {
    if (step.host !== url.hostname) continue;
    const heading = page.getByRole("heading", { name: step.heading }).first();
    if (!(await heading.isVisible().catch(() => false))) continue;
    await step.act(page);
    // The step is answered once: wait for its page to go (a verifying spinner can keep its heading a while).
    await heading.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => undefined);
    return step.name;
  }
  if (url.hostname !== new URL(origin).hostname && (await visible(page, "#kc-idp-review-profile-form, #kc-update-profile-form"))) {
    await page.click("input[type=submit], button[type=submit]");
    return "keycloak-profile-review";
  }
  return undefined;
};

/** Waits for the app to settle in one of `states` (the state reached), answering sign-in pages on the way; a prompt after sign-in fails the run. */
const settle = async <S extends string>(page: Page, states: readonly S[], timeoutMs: number): Promise<S> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (page.url().startsWith(origin)) {
      const state = await page.locator("body").getAttribute("data-state", { timeout: 1000 }).catch(() => null);
      const reached = states.find((s) => s === state);
      if (reached !== undefined) return reached;
    } else {
      const step = await answerPage(page);
      if (step !== undefined) {
        observer.prompted(step);
        if (!SIGN_IN_PHASES.has(observer.phase())) throw new Error(`Entra asked the employee for "${step}" during ${observer.phase()}`);
      }
    }
    await page.waitForTimeout(400);
  }
  const shot = process.env["SCREENSHOT"];
  if (shot !== undefined) await page.screenshot({ path: shot }).catch(() => undefined);
  throw new Error(`the app did not reach ${states.join("/")} during ${observer.phase()} (at ${new URL(page.url()).hostname})`);
};

/** The last answer the page showed (#result). */
const resultOf = async (page: Page): Promise<unknown> => JSON.parse((await page.textContent("#result")) ?? "null") as unknown;

/** How MSAL answered, over the whole tab session (#token-path; a redirect reloads the page and it carries on). */
const tokenPathOf = async (page: Page): Promise<string> => (await page.textContent("#token-path"))?.trim() ?? "";

const runOf = async (page: Page, dagId: AgentPhase, input: unknown): Promise<RunSeen> => {
  observer.enter(dagId);
  await page.fill("#dag", dagId);
  await page.fill("#input", JSON.stringify(input));
  await page.click("#start");
  const state = await settle(page, ["done", "failed"], 180_000);
  return { state, tokenPath: await tokenPathOf(page), result: await resultOf(page) };
};

// ── Re-authorization: the host's run API as the kit's realm user, and Graph as the admin ──

const hostUrl = process.env["FUGUE_HOST"] ?? "http://127.0.0.1:3077";

/** The kit's realm user's access token (a direct grant on the realm's frontend client): the approver. */
const approverToken = async (): Promise<string> => {
  const realm = readState("realm.json", RealmState);
  const issuer = readState("tenant.json", TenantState).issuer;
  const form = new URLSearchParams({ grant_type: "password", client_id: realm.user.client, username: realm.user.username, password: realm.user.password, scope: "openid" });
  const answer = await fetch(`${issuer}/protocol/openid-connect/token`, { method: "POST", body: form });
  const parsed = z.object({ access_token: z.string() }).safeParse(await answer.json());
  if (!parsed.success) throw new Error(`the realm refused the approver's sign-in (HTTP ${answer.status})`);
  return parsed.data.access_token;
};

const RunStatusWire = z.object({ ok: z.literal(true), data: z.looseObject({ status: z.string() }) });
/** A run's status, and its body as the host served it (for the client's own parser). */
type RunStatus = { readonly status: string; readonly body: unknown };

const runStatus = async (runId: string): Promise<RunStatus> => {
  const answer = await fetch(`${hostUrl}/runs/${encodeURIComponent(runId)}`, { headers: { Authorization: `Bearer ${await approverToken()}` } });
  const body: unknown = await answer.json();
  const parsed = RunStatusWire.safeParse(body);
  if (!parsed.success) throw new Error(`GET /runs/:runId answered HTTP ${answer.status} without a run status`);
  return { status: parsed.data.data.status, body };
};

/** Polls the run until its status is one of `statuses`; the status reached. */
const awaitStatus = async (runId: string, statuses: readonly string[], timeoutMs: number): Promise<RunStatus> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await runStatus(runId);
    if (statuses.includes(status.status)) return status;
    if (Date.now() > deadline) throw new Error(`run stayed ${status.status}, never ${statuses.join("/")}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
};

/** Revokes every refresh token and session cookie Entra issued the employee, as the tenant admin. */
const revokeEmployeeSessions = (): void => {
  const url = `https://graph.microsoft.com/v1.0/users/${frontend.employee.oid}/revokeSignInSessions`;
  const revoked = spawnSync(process.env["AZ"] ?? "az", ["rest", "--method", "post", "--url", url], { encoding: "utf8" });
  if (revoked.status !== 0) throw new Error(`revoking the employee's sessions failed: ${redact(revoked.stderr).slice(0, 200)}`);
};

/** Parks a run awaiting re-authorization (start, revoke, approve), then re-authorizes it from the page as the employee. */
const driveReauthorization = async (page: Page): Promise<ReauthorizationSeen> => {
  observer.enter("start-review");
  await page.fill("#dag", "e2e-sites-review");
  await page.fill("#input", JSON.stringify({ siteId: m365.sites.inScope }));
  await page.click("#start");
  await settle(page, ["done", "failed"], 180_000);
  const started = z.object({ kind: z.literal("queued"), runId: z.string() }).safeParse(await resultOf(page));
  if (!started.success) throw new Error("e2e-sites-review did not queue");
  const runId = started.data.runId;
  await awaitStatus(runId, ["suspended"], 120_000);

  observer.enter("revoke-and-approve");
  revokeEmployeeSessions();
  const approved = await fetch(`${hostUrl}/runs/${encodeURIComponent(runId)}/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await approverToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve" }),
  });
  if (!approved.ok) throw new Error(`the approval was refused (HTTP ${approved.status})`);
  const parked = await awaitStatus(runId, ["awaiting-reauthorization", "completed", "failed"], 180_000);
  if (parked.status !== "awaiting-reauthorization") throw new Error(`the run ${parked.status} without parking: redeeming custody was not refused`);
  // Read by the client's own parser: open means the block names everything a presentation needs.
  const read = parkedOf(reauthorizationOf(parked.body));

  observer.enter("reauthorize");
  await page.fill("#run", runId);
  await page.click("#reauthorize");
  const state = await settle(page, ["done", "failed"], 240_000);
  const seen = { parked: read, result: await resultOf(page), tokenPath: await tokenPathOf(page) };
  if (state === "failed") return { ...seen, state };
  return { ...seen, state, finalStatus: (await awaitStatus(runId, ["completed", "failed"], 180_000)).status };
};

const profile = mkdtempSync(join(tmpdir(), "fugue-frontend-"));
mkdirSync(join(profile, "Default"));
writeFileSync(
  join(profile, "Default", "Preferences"),
  JSON.stringify({ profile: { block_third_party_cookies: cookies === "blocked", cookie_controls_mode: cookies === "blocked" ? 1 : 0 } }),
);
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env["CHROME"] ?? "google-chrome",
  headless: process.env["HEADLESS"] !== "0",
  args: cookies === "blocked" ? ["--test-third-party-cookie-phaseout"] : [],
});
const page = context.pages()[0] ?? (await context.newPage());
// A top-level request to Entra is a round trip even when Entra answers with a redirect and no page is ever shown.
page.on("request", (request) => {
  if (request.isNavigationRequest() && request.frame() === page.mainFrame() && new URL(request.url()).hostname === ENTRA_HOST) observer.trippedToEntra();
});
page.on("framenavigated", (frame) => {
  if (frame !== page.mainFrame()) return;
  const host = new URL(frame.url()).hostname;
  if (host !== new URL(origin).hostname) observer.visited(host);
});
page.on("console", (message) => {
  if (message.type() === "error") pageErrors.push(redact(message.text()).slice(0, 300));
});

let outcome: Observations["outcome"];
try {
  await page.goto(origin);
  await settle(page, ["ready"], 180_000);
  const sites = await runOf(page, "e2e-sites", { siteId: m365.sites.inScope });
  const mail = await runOf(page, "e2e-mail", { from: frontend.employee.upn, to: frontend.employee.upn });
  outcome = { kind: "ran", sites, mail, reauthorization: reauthorizing ? { kind: "asked", seen: await driveReauthorization(page) } : { kind: "not-asked" } };
} catch (e) {
  outcome = { kind: "errored", error: redact(messageOf(e)) };
} finally {
  await context.close();
}

const observed = observer.snapshot(outcome);
const verdict = verdictOf(observed, cookies);
const passed = verdict.kind === "passed";
/** A count for sign-in and each agent, keyed as printed (`signIn`, then the agents' DAG ids). */
const byPhase = (count: (phase: Phase) => number): Readonly<Record<string, number>> =>
  Object.fromEntries((["sign-in", ...AGENT_PHASES] as const).map((phase) => [phase === "sign-in" ? "signIn" : phase, count(phase)]));
/** The runs as printed: the re-authorization's result beside the agents' only when it was asked for. */
const runs =
  outcome.kind === "errored"
    ? outcome
    : { sites: outcome.sites, mail: outcome.mail, ...(outcome.reauthorization.kind === "asked" ? { reauthorization: outcome.reauthorization.seen } : {}) };

console.log(
  JSON.stringify(
    {
      thirdPartyCookies: cookies,
      passed,
      ...(verdict.kind === "failed" ? { failed: verdict.criteria } : {}),
      signInSteps: observed.prompts.filter((p) => p.phase === "sign-in").map((p) => p.prompt),
      promptsAfterSignIn: observed.prompts.filter((p) => p.phase !== "sign-in"),
      entraPagesShown: byPhase((phase) => entraPages(observed, phase)),
      entraRoundTrips: byPhase((phase) => entraRoundTrips(observed, phase)),
      runs: JSON.parse(redact(JSON.stringify(runs))) as unknown,
      pageErrors: pageErrors.slice(0, 10),
    },
    null,
    2,
  ),
);
process.exit(passed ? 0 : 1);
