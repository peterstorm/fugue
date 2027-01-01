/**
 * Boot-time HITL notifier transport selection (`hitl/notifier-transport.ts`
 * `selectHitlNotifierTransport`, architecture-tech-lead-1 of review run
 * run.vtN26syQLu).
 *
 * The pure authority seam extracted from `createHost` so the selection
 * branches are unit-testable WITHOUT a full host boot (the sibling boot
 * composition, `composeRunAuthorityWiring`, is pinned in
 * `broker-selection.test.ts`).
 * Pins:
 *   - `BOT_APP_ID` with a password or a certificate selects the Bot
 *     Framework transport — and BEATS the webhook when both are configured;
 *   - a lone `BOT_APP_ID` (no credential) with NO webhook is classified
 *     disabled/bot-credential-missing (the shell's single boot warning);
 *   - a lone `BOT_APP_ID` with a configured webhook still selects the webhook
 *     (the original chain's order — a complete webhook wins over an
 *     incomplete bot pair; behavior preserved by the extraction);
 *   - `TEAMS_WEBHOOK_URL` selects the webhook transport with the explicit
 *     `HITL_APPROVAL_BASE_URL` or the `http://localhost:<PORT>` default;
 *   - complete Telegram settings select Telegram (ADR-0138);
 *   - `HITL_REVIEWS_VIA_API` selects the transport that sends nothing (ADR-0142);
 *   - no transport configured → disabled/unconfigured (HITL stays off).
 */

import { afterEach, describe, it, expect } from "bun:test";
import { approversOf } from "../host.js";
import { selectHitlNotifierTransport } from "../hitl/notifier-transport.js";
import { parseApproverGroups } from "../domain/approver-groups.js";
import { approverSourceOf } from "../domain/approver-source.js";
import type { ApproverSettings } from "../domain/approver-source.js";
import { markTeam } from "../domain/auth.js";
import { parseEntraObjectId } from "../domain/entra-guid.js";
import { parseTelegramApprovers, parseTelegramBotToken, parseTelegramChats } from "../domain/telegram-settings.js";
import { unwrap } from "../hitl/__tests__/fixtures/identity-generators.js";
import { describeRejectedApproverKey } from "../hitl/identity.js";
import { testLogger } from "./fixtures/host-boot-fakes.js";
import { A_BOT } from "../domain/__tests__/fixtures/bot-app-id.js";

type SelectionConfig = Parameters<typeof selectHitlNotifierTransport>[0];

const base = (overrides: Partial<SelectionConfig> = {}): SelectionConfig => ({
  PORT: 8080,
  BOT_APP_ID: undefined,
  telegram: undefined,
  HITL_REVIEWS_VIA_API: false,
  ...overrides,
});

describe("selectHitlNotifierTransport (boot wiring, ADR-0060)", () => {
  it("selects the Bot Framework transport from the complete BOT_APP_ID + BOT_APP_PASSWORD pair", () => {
    const selection = selectHitlNotifierTransport(
      base({ BOT_APP_ID: A_BOT, BOT_APP_PASSWORD: "pw-1" }),
    );
    expect(selection).toEqual({ kind: "bot-framework", appId: A_BOT, credential: { kind: "secret", secret: "pw-1" } });
  });

  it("selects the Bot Framework transport from BOT_APP_ID with a certificate, a blank password beside it included (ADR-0127)", () => {
    const certificate = { BOT_APP_ID: A_BOT, BOT_APP_CERTIFICATE_PATH: "/run/secrets/bot.pem" };
    const expected = { kind: "bot-framework", appId: A_BOT, credential: { kind: "certificate", path: "/run/secrets/bot.pem" } } as const;
    expect(selectHitlNotifierTransport(base(certificate))).toEqual(expected);
    expect(selectHitlNotifierTransport(base({ ...certificate, BOT_APP_PASSWORD: "" }))).toEqual(expected);
  });

  it("carries the optional BOT_TOKEN_URL through the Bot Framework selection", () => {
    const selection = selectHitlNotifierTransport(
      base({ BOT_APP_ID: A_BOT, BOT_APP_PASSWORD: "pw-1", BOT_TOKEN_URL: "https://token.example.com" }),
    );
    expect(selection).toEqual({
      kind: "bot-framework",
      appId: A_BOT,
      credential: { kind: "secret", secret: "pw-1" },
      tokenUrl: "https://token.example.com",
    });
  });

  it("Bot Framework WINS over the webhook when both are configured (in-Teams precedence)", () => {
    const selection = selectHitlNotifierTransport(
      base({
        BOT_APP_ID: A_BOT,
        BOT_APP_PASSWORD: "pw-1",
        TEAMS_WEBHOOK_URL: "https://hook.example.com/hook",
      }),
    );
    expect(selection.kind).toBe("bot-framework");
  });

  it.each([
    ["no credential", {}],
    ["a blank password", { BOT_APP_PASSWORD: "" }],
    ["two credentials, which the config parse refuses", { BOT_APP_PASSWORD: "pw-1", BOT_APP_CERTIFICATE_PATH: "/run/secrets/bot.pem" }],
  ])("BOT_APP_ID with %s and no webhook is disabled/bot-credential-missing (the shell's single boot warning)", (_case, credential) => {
    const selection = selectHitlNotifierTransport(base({ BOT_APP_ID: A_BOT, ...credential }));
    expect(selection).toEqual({ kind: "disabled", reason: "bot-credential-missing" });
  });

  it("a lone BOT_APP_ID still falls through to a configured webhook — the original chain's order, preserved", () => {
    // The pre-extraction chain was: complete bot pair → webhook → lone
    // BOT_APP_ID warning. A complete webhook therefore wins over an
    // incomplete bot pair (and no warning is due: HITL is functional via
    // the webhook). The extraction must not reorder this.
    const selection = selectHitlNotifierTransport(
      base({ BOT_APP_ID: A_BOT, TEAMS_WEBHOOK_URL: "https://hook.example.com/hook", TEAMS_WEBHOOK_TEAM: markTeam("sales") }),
    );
    expect(selection).toEqual({
      kind: "webhook",
      webhookUrl: "https://hook.example.com/hook",
      team: markTeam("sales"),
      approvalBaseUrl: "http://localhost:8080",
    });
  });

  it("TEAMS_WEBHOOK_URL with its owning team selects the webhook with the http://localhost:<PORT> default approval base", () => {
    const selection = selectHitlNotifierTransport(
      base({ PORT: 9999, TEAMS_WEBHOOK_URL: "https://hook.example.com/hook", TEAMS_WEBHOOK_TEAM: markTeam("sales") }),
    );
    expect(selection).toEqual({
      kind: "webhook",
      webhookUrl: "https://hook.example.com/hook",
      team: markTeam("sales"),
      approvalBaseUrl: "http://localhost:9999",
    });
  });

  it("TEAMS_WEBHOOK_URL without its owning team is disabled, never shared across teams", () => {
    expect(selectHitlNotifierTransport(base({ TEAMS_WEBHOOK_URL: "https://hook.example.com/hook" })))
      .toEqual({ kind: "disabled", reason: "webhook-team-missing" });
  });

  it("the derived default follows BIND_ADDRESS, where localhost need not answer", () => {
    expect(selectHitlNotifierTransport(base({ PORT: 9999, BIND_ADDRESS: "192.0.2.1", TEAMS_WEBHOOK_URL: "https://hook.example.com/hook", TEAMS_WEBHOOK_TEAM: markTeam("sales") })))
      .toMatchObject({ kind: "webhook", team: markTeam("sales"), approvalBaseUrl: "http://192.0.2.1:9999" });
  });

  it("an explicit HITL_APPROVAL_BASE_URL overrides the derived default", () => {
    const selection = selectHitlNotifierTransport(
      base({
        PORT: 9999,
        TEAMS_WEBHOOK_URL: "https://hook.example.com/hook",
        TEAMS_WEBHOOK_TEAM: markTeam("sales"),
        HITL_APPROVAL_BASE_URL: "https://approve.example.com",
      }),
    );
    expect(selection).toEqual({
      kind: "webhook",
      webhookUrl: "https://hook.example.com/hook",
      team: markTeam("sales"),
      approvalBaseUrl: "https://approve.example.com",
    });
  });

  it("complete Telegram settings select Telegram (ADR-0138)", () => {
    const settings = {
      token: unwrap(parseTelegramBotToken("1:AA")),
      chats: unwrap(parseTelegramChats({ sales: 42 })),
      approvers: unwrap(parseTelegramApprovers({ "7": ["sales"] })),
    };
    expect(selectHitlNotifierTransport(base({ telegram: settings }))).toEqual({ kind: "telegram", settings });
  });

  it("HITL_REVIEWS_VIA_API selects the transport that sends nothing (ADR-0142)", () => {
    expect(selectHitlNotifierTransport(base({ HITL_REVIEWS_VIA_API: true }))).toEqual({ kind: "api" });
  });

  it("no transport configured → disabled/unconfigured (HITL stays off)", () => {
    const selection = selectHitlNotifierTransport(base({}));
    expect(selection).toEqual({ kind: "disabled", reason: "unconfigured" });
  });
});

describe("approversOf (ADR-0128)", () => {
  const BOT = { kind: "bot-framework", appId: A_BOT, credential: { kind: "secret", secret: "pw-1" } } as const;
  const TOKEN_URL = "https://login.example/tenant.example/oauth2/v2.0/token";
  const GROUP = "aaaaaaaa-0000-4000-8000-00000000000a";
  const ALICE = "bbbbbbbb-0000-4000-8000-00000000000b";
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** Alice as the settings' source finds her, every address asked, and what boot logged. */
  const findAlice = async (settings: ApproverSettings) => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return Response.json(String(url) === TOKEN_URL ? { access_token: "t", expires_in: 3600 } : { value: [GROUP] });
    }) as typeof fetch;
    const alice = parseEntraObjectId(ALICE);
    if (!alice.ok) throw new Error(alice.error);
    const source = approverSourceOf(settings);
    if (!source.ok) throw new Error(JSON.stringify(source.error));
    const logger = testLogger();
    const found = await approversOf(BOT, source.value, logger)(alice.value);
    return { found: found.ok ? found.value?.canRunDag(markTeam("sales")) : found.error, urls, logs: logger.logs.map(({ level, msg }) => ({ level, msg })) };
  };

  it("asks Entra, signed in at the tenant's own endpoint, when groups are set", async () => {
    const groups = parseApproverGroups({ [GROUP]: ["sales"] });
    if (!groups.ok) throw new Error(groups.error);
    expect(await findAlice({ HITL_APPROVER_GROUPS: groups.value, HITL_APPROVER_TEAMS: {}, BOT_TOKEN_URL: TOKEN_URL })).toEqual({
      found: true,
      urls: [TOKEN_URL, `https://graph.microsoft.com/v1.0/users/${ALICE}/checkMemberGroups`],
      logs: [],
    });
  });

  it("reads the list, asking nobody, when they are not", async () => {
    expect(await findAlice({ HITL_APPROVER_TEAMS: { [ALICE]: ["sales"] } })).toEqual({ found: true, urls: [], logs: [] });
  });

  it("warns at boot of a list key that names nobody", async () => {
    expect(await findAlice({ HITL_APPROVER_TEAMS: { "aad-alice": ["sales"] } })).toEqual({
      found: undefined,
      urls: [],
      logs: [{ level: "warn", msg: describeRejectedApproverKey({ kind: "not-an-entra-object-id", key: "aad-alice" }) }],
    });
  });
});
