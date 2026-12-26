// group-approvers.test.ts — approvers by Entra group (ADR-0128), driven over a
// fake `fetch` that answers as Microsoft Graph did in a trial tenant: who is an
// approver, who is none, and every answer on which nobody may decide.

import { afterEach, describe, expect, it } from "bun:test";
import { canAccessDag, markTeam } from "../../../../domain/auth.js";
import { parseApproverGroups } from "../../../../domain/approver-groups.js";
import { oidOf, unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { describeApproverUnchecked } from "../../../identity.js";
import { parseTenantTokenUrl } from "../../../../domain/tenant-token-url.js";
import { createGroupApprovers } from "../group-approvers.js";

const TOKEN_URL = "https://login.example/tenant.example/oauth2/v2.0/token";
const ALICE = oidOf("aaaaaaaa-0000-4000-8000-00000000000a");
const SALES = "11111111-0000-4000-8000-000000000001";
const OPS = "22222222-0000-4000-8000-000000000002";

interface Call { readonly url: string; readonly init: RequestInit | undefined }
type Answer = (groupIds: readonly string[], init?: RequestInit) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const token = (): Response => Response.json({ access_token: "graph-token", expires_in: 3600 });
const groupIdsOf = (init: RequestInit | undefined): readonly string[] => (JSON.parse(String(init?.body)) as { groupIds: string[] }).groupIds;

/** The lookup over `groups`, Graph answering with `answer`; every call recorded. */
const approversOver = (answer: Answer, groups: Readonly<Record<string, readonly string[]>> = { [SALES]: ["sales"], [OPS]: ["ops"] }, signIn: (init: RequestInit | undefined) => Response | Promise<Response> = token) => {
  const tokenCalls: Call[] = [];
  const graphCalls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === TOKEN_URL) {
      tokenCalls.push({ url, init });
      return signIn(init);
    }
    graphCalls.push({ url, init });
    return answer(groupIdsOf(init), init);
  }) as typeof fetch;
  const source = { kind: "groups", groups: unwrap(parseApproverGroups(groups)), tokenUrl: unwrap(parseTenantTokenUrl(TOKEN_URL)) } as const;
  const find = createGroupApprovers(source, { appId: "bot-app", credential: { kind: "secret", secret: "pw" } });
  return { find, tokenCalls, graphCalls };
};

const memberOf = (...ids: readonly string[]): Answer => (asked) => Response.json({ value: ids.filter((id) => asked.includes(id.toLowerCase())) });
const refusal = (status: number, code: unknown): Answer => () => Response.json({ error: { code, message: "tenant detail" } }, { status });

describe("createGroupApprovers", () => {
  it("a member of an approver group approves for that group's teams and no other", async () => {
    const { find } = approversOver(memberOf(SALES));
    const approver = unwrap(await find(ALICE));
    if (approver === undefined) throw new Error("expected an approver");
    expect(approver.aadObjectId).toBe(ALICE);
    expect(canAccessDag(approver, markTeam("sales"))).toBe(true);
    expect(canAccessDag(approver, markTeam("ops"))).toBe(false);
  });

  it("matches a group Graph spells in upper case", async () => {
    expect(unwrap(await approversOver(memberOf(SALES.toUpperCase())).find(ALICE))?.canRunDag(markTeam("sales"))).toBe(true);
  });

  it.each<[string, Answer]>([
    ["a person in none of the groups", memberOf()],
    ["a person the tenant does not hold", refusal(404, "Request_ResourceNotFound")],
    ["a group that was not asked about", () => Response.json({ value: ["33333333-0000-4000-8000-000000000003", "not-a-guid"] })],
  ])("%s is no approver", async (_case, answer) => {
    expect(await approversOver(answer).find(ALICE)).toEqual({ ok: true, value: undefined });
  });

  it("asks Graph as the bot's app, without following a redirect, and signs in once", async () => {
    const { find, tokenCalls, graphCalls } = approversOver(memberOf(SALES));
    await find(ALICE);
    await find(ALICE);
    expect(tokenCalls).toHaveLength(1);
    expect(new URLSearchParams(String(tokenCalls[0]?.init?.body)).get("scope")).toBe("https://graph.microsoft.com/.default");
    expect(graphCalls.map((c) => c.url)).toEqual(Array(2).fill(`https://graph.microsoft.com/v1.0/users/${ALICE}/checkMemberGroups`));
    expect(graphCalls[0]?.init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer graph-token" } });
  });

  it("a person taken out of the group is no approver at the next click", async () => {
    let members = [SALES];
    const { find } = approversOver((asked) => memberOf(...members)(asked));
    expect(unwrap(await find(ALICE))).toBeDefined();
    members = [];
    expect(unwrap(await find(ALICE))).toBeUndefined();
  });

  describe("with more groups than one call may ask about", () => {
    const ids = Array.from({ length: 41 }, (_, i) => `44444444-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const groups = Object.fromEntries(ids.map((id, i) => [id, [`team-${i}`]]));

    it("asks about each group once, at most twenty at a time, and joins the answers", async () => {
      const { find, graphCalls } = approversOver(memberOf(ids[0]!, ids[40]!), groups);
      const approver = unwrap(await find(ALICE));
      const asked = graphCalls.map((c) => groupIdsOf(c.init));
      expect(asked.map((batch) => batch.length)).toEqual([20, 20, 1]);
      expect(asked.flat()).toEqual(ids);
      expect([0, 1, 40].map((i) => approver?.canRunDag(markTeam(`team-${i}`)))).toEqual([true, false, true]);
    });

    it("leaves the person unchecked when one call fails, though another found them", async () => {
      const { find } = approversOver((asked) => (asked.length === 1 ? refusal(503, "ServiceUnavailable") : memberOf(ids[0]!))(asked), groups);
      expect(await find(ALICE)).toEqual({ ok: false, error: { kind: "directory-refused", status: 503, code: "ServiceUnavailable" } });
    });
  });

  const PERMISSIONS = "it needs the application permissions GroupMember.Read.All and User.ReadBasic.All with admin consent, which can take an hour to apply";

  it.each<[string, Answer, string]>([
    ["the bot's app lacks the permission", refusal(403, "Authorization_RequestDenied"), `Microsoft Graph refused the bot's app: HTTP 403 (Authorization_RequestDenied) — ${PERMISSIONS}`],
    ["a refusal carries text for a code", refusal(403, "no, <b>go away</b>"), `Microsoft Graph refused the bot's app: HTTP 403 — ${PERMISSIONS}`],
    ["Graph is throttling", refusal(429, "TooManyRequests"), "Microsoft Graph refused: HTTP 429 (TooManyRequests)"],
    ["a 404 is not about the person", () => new Response("<html>", { status: 404 }), "Microsoft Graph refused: HTTP 404"],
    ["the answer is not JSON", () => new Response("<html>"), "Microsoft Graph's answer could not be read"],
    ["the answer names no groups", () => Response.json({}), "Microsoft Graph's answer could not be read"],
    ["Graph is out of time", () => Promise.reject(new DOMException("slow", "TimeoutError")), "Microsoft Graph did not answer in time"],
    ["Graph cannot be reached", () => Promise.reject(new TypeError("connect to 10.0.0.1 failed")), "Microsoft Graph could not be reached (TypeError)"],
    ["Graph's name does not resolve", () => Promise.reject(Object.assign(new TypeError("graph.microsoft.com"), { code: "ENOTFOUND" })), "Microsoft Graph could not be reached (TypeError ENOTFOUND)"],
  ])("nobody may decide when %s", async (_case, answer, log) => {
    const found = await approversOver(answer).find(ALICE);
    expect(found.ok ? undefined : describeApproverUnchecked(found.error)).toBe(log);
  });

  it.each([[401, 2], [403, 2], [429, 1], [503, 1]])("after a %i from Graph the next click has signed in %i time(s): only a refused token is dropped", async (status, signIns) => {
    const { find, tokenCalls } = approversOver(refusal(status, "Some_Code"));
    await find(ALICE);
    await find(ALICE);
    expect(tokenCalls).toHaveLength(signIns);
  });

  describe("with a service that never answers", () => {
    const realTimeout = AbortSignal.timeout;
    afterEach(() => { AbortSignal.timeout = realTimeout; });

    /** Settles only when the request's own signal gives up, a few milliseconds after it was sent. */
    const never = (init: RequestInit | undefined): Promise<Response> => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
    const hurried = (): readonly number[] => {
      const limits: number[] = [];
      AbortSignal.timeout = (ms) => { limits.push(ms); return realTimeout(5); };
      return limits;
    };

    it("gives up on Graph after four seconds", async () => {
      const limits = hurried();
      expect(await approversOver((_, init) => never(init)).find(ALICE)).toEqual({ ok: false, error: { kind: "directory-timeout" } });
      expect(limits).toEqual([4_000, 4_000]);
    });

    it("gives up on the sign-in after four seconds", async () => {
      const limits = hurried();
      const found = await approversOver(memberOf(SALES), undefined, never).find(ALICE);
      expect(found.ok ? undefined : found.error.kind).toBe("bot-token-unavailable");
      expect(limits).toEqual([4_000]);
    });
  });

  it("nobody may decide when the bot cannot sign in, and Graph is not asked", async () => {
    const { find, graphCalls } = approversOver(memberOf(SALES), undefined, () => Response.json({ error: "invalid_client", error_codes: [7000215] }, { status: 401 }));
    expect(await find(ALICE)).toEqual({
      ok: false,
      error: { kind: "bot-token-unavailable", reason: "bot token endpoint HTTP 401 (invalid_client, AADSTS7000215)" },
    });
    expect(graphCalls).toEqual([]);
  });
});
