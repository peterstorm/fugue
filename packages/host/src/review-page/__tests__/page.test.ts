// The whole flow over plain fakes: a realm and a host that answer over fetch, and a tab.

import { describe, expect, it } from "bun:test";
import { createReviewPage, type PageState } from "../page.js";

const PAGE = "https://fugue.example/base/review";
const REVIEW = { dagId: "call-list", nodeId: "review", prompt: "Send it?", actsAs: "Acts as agent x.", output: { calls: ["Carelink"] } };
const SHOWN: Reply = [200, { ok: true, data: REVIEW }];
const RECORDED: Reply = [200, { ok: true, data: { outcome: "accepted" } }];

type Reply = readonly [status: number, body: unknown] | "unreachable";
type Sent = { readonly url: string; readonly init: RequestInit };

/** One tab. `realm` and `host` answer in order; the last answer repeats. */
const tab = ({ host = [SHOWN], realm = [[200, { access_token: "t1", refresh_token: "r1", expires_in: 300 }]] }: { readonly host?: readonly Reply[]; readonly realm?: readonly Reply[] }) => {
  const states: PageState[] = [];
  const sent: Sent[] = [];
  const visits: string[] = [];
  let address = new URL(`${PAGE}?run=run-1`);
  let stored: string | null = null;
  let nowMs = 0;
  const inOrder = (replies: readonly Reply[]) => { let i = 0; return () => replies[Math.min(i++, replies.length - 1)] ?? "unreachable"; };
  const [nextRealm, nextHost] = [inOrder(realm), inOrder(host)];
  const page = createReviewPage({
    client: { issuer: "https://kc.example/realms/fugue", clientId: "review-page" },
    address: () => address,
    showAddress: (url) => { address = new URL(url); },
    leaveFor: (url) => { visits.push(url); },
    attempt: { save: (value) => { stored = value; }, take: () => { const value = stored; stored = null; return value; } },
    fetch: async (url, init) => {
      sent.push({ url, init });
      const reply = url.startsWith("https://kc.example") ? nextRealm() : nextHost();
      if (reply === "unreachable") throw new TypeError("network");
      return new Response(JSON.stringify(reply[1]), { status: reply[0] });
    },
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    now: () => nowMs,
    render: (state) => { states.push(state); },
  });
  return {
    page, sent, visits,
    shown: () => states.at(-1),
    address: () => address.href,
    goTo: (url: string) => { address = new URL(url); },
    pass: (ms: number) => { nowMs += ms; },
    /** The realm sends the browser back with `answer` under the state it was given. */
    comeBack: async (answer: Readonly<Record<string, string>>) => {
      const state = new URL(visits.at(-1) ?? "").searchParams.get("state") ?? "";
      address = new URL(`${PAGE}#${new URLSearchParams({ state, ...answer })}`);
      await page.open();
    },
  };
};

const signedIn = async (answers: Parameters<typeof tab>[0]) => {
  const t = tab(answers);
  await t.page.open();
  await t.comeBack({ code: "c1" });
  return t;
};

const bearerOf = ({ init }: Sent): string | null => new Headers(init.headers).get("Authorization");

describe("signing in", () => {
  it("a card's link goes to the realm, and back to the output with neither code nor token in the address", async () => {
    const t = tab({});
    await t.page.open();
    expect(t.sent).toEqual([]);
    expect(new URL(t.visits[0] ?? "").searchParams.get("redirect_uri")).toBe(PAGE);

    await t.comeBack({ code: "c1" });
    expect(t.shown()).toEqual({ kind: "reviewing", review: REVIEW, reason: "", notice: undefined });
    expect(t.address()).toBe(`${PAGE}?run=run-1`);
    expect(t.sent.map(({ url }) => url)).toEqual(["https://kc.example/realms/fugue/protocol/openid-connect/token", "https://fugue.example/base/runs/run-1/review"]);
    expect(t.sent.map(bearerOf)).toEqual([null, "Bearer t1"]);
    for (const { init } of t.sent) expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
  });

  it("an answer under another state, or used twice, reaches neither the realm nor the host", async () => {
    const forged = tab({});
    await forged.page.open();
    await forged.comeBack({ code: "c1", state: "forged" });
    expect(forged.shown()).toMatchObject({ kind: "stopped", next: undefined });
    expect(forged.sent).toEqual([]);
    expect(forged.address()).toBe(PAGE);

    const used = await signedIn({});
    const before = used.sent.length;
    await used.comeBack({ code: "c1" });
    expect(used.shown()).toMatchObject({ kind: "stopped", next: undefined });
    expect(used.sent).toHaveLength(before);
  });

  it("a refusal at the realm, or a code it will not redeem, stops with a way to sign in and the run still in the address", async () => {
    const refused = tab({});
    await refused.page.open();
    await refused.comeBack({ error: "access_denied" });
    expect(refused.shown()).toEqual({ kind: "stopped", text: "You were not signed in (access_denied).", next: "sign-in" });
    expect(refused.address()).toBe(`${PAGE}?run=run-1`);

    for (const reply of [[400, { error: "invalid_grant" }], [200, {}], "unreachable"] as const) {
      expect((await signedIn({ realm: [reply] })).shown()).toMatchObject({ kind: "stopped", next: "sign-in" });
    }
  });

  it.each(["", "?run=", "?run=.", "?run=.."])("an address that names no run (%j) asks for no sign-in", async (query) => {
    const t = tab({});
    t.goTo(`${PAGE}${query}`);
    await t.page.open();
    expect(t.shown()).toMatchObject({ kind: "stopped", next: undefined });
    expect(t.visits).toEqual([]);
  });

  it("a run id cannot lead the token to another path", async () => {
    const t = tab({});
    t.goTo(`${PAGE}?${new URLSearchParams({ run: "../../admin/teams?x=#" })}`);
    await t.page.open();
    await t.comeBack({ code: "c1" });
    expect(t.sent.at(-1)?.url).toBe("https://fugue.example/base/runs/..%2F..%2Fadmin%2Fteams%3Fx%3D%23/review");
  });
});

describe("reading", () => {
  it.each([
    [[401, {}], "sign-in"],
    [[403, {}], "switch-account"],
    [[404, {}], undefined],
    [[409, {}], "read-again"],
    [[503, { message: "Try later" }], "read-again"],
    [[200, { ok: true, data: { ...REVIEW, output: undefined } }], "read-again"],
    [[200, "not json"], "read-again"],
    ["unreachable", "read-again"],
  ] as const)("%j is no review, and offers %j", async (reply, next) => {
    expect((await signedIn({ host: [reply] })).shown()).toMatchObject({ kind: "stopped", next });
  });

  it("a server fault repeats what the host said, and reading again can succeed", async () => {
    const t = await signedIn({ host: [[503, { message: "Try later" }], SHOWN] });
    expect(t.shown()).toMatchObject({ text: "The host answered 503: Try later" });
    await t.page.read();
    expect(t.shown()).toMatchObject({ kind: "reviewing" });
  });
});

describe("deciding", () => {
  const bodyOf = ({ init }: Sent): unknown => JSON.parse(String(init.body));

  it("a decision names the gate that was read", async () => {
    const t = await signedIn({ host: [SHOWN, RECORDED] });
    await t.page.decide(REVIEW, { kind: "approve" });
    expect(t.shown()).toEqual({ kind: "decided", decision: "approve" });
    expect(t.sent.at(-1)?.url).toBe("https://fugue.example/base/runs/run-1/approve");
    expect(bodyOf(t.sent.at(-1)!)).toEqual({ nodeId: "review", decision: "approve" });

    await t.page.decide(REVIEW, { kind: "reject", reason: "Wrong list" });
    expect(bodyOf(t.sent.at(-1)!)).toEqual({ nodeId: "review", decision: "reject", reason: "Wrong list" });
  });

  it("a token spent while reading is renewed first, once; a renewal the realm refuses asks for a sign-in", async () => {
    const renewed = await signedIn({ host: [SHOWN, RECORDED], realm: [[200, { access_token: "t1", refresh_token: "r1", expires_in: 300 }], [200, { access_token: "t2", refresh_token: "r2", expires_in: 300 }]] });
    renewed.pass(290_000);
    await renewed.page.decide(REVIEW, { kind: "approve" });
    await renewed.page.read();
    expect(renewed.sent.slice(2).map(bearerOf)).toEqual([null, "Bearer t2", "Bearer t2"]);

    const ended = await signedIn({ host: [SHOWN, RECORDED], realm: [[200, { access_token: "t1", refresh_token: "r1", expires_in: 300 }], [400, {}]] });
    ended.pass(290_000);
    await ended.page.decide(REVIEW, { kind: "approve" });
    expect(ended.shown()).toMatchObject({ kind: "stopped", next: "sign-in" });
    expect(ended.sent.filter(({ url }) => url.endsWith("/approve"))).toEqual([]);
  });

  it("when no answer comes, the output and the reason stay, and the reviewer is told the outcome is unknown", async () => {
    const t = await signedIn({ host: [SHOWN, "unreachable"] });
    await t.page.decide(REVIEW, { kind: "reject", reason: "Wrong list" });
    expect(t.shown()).toEqual({
      kind: "reviewing", review: REVIEW, reason: "Wrong list",
      notice: "The host did not answer. Your decision may not be recorded. You can send it again.",
    });
  });

  it("a gate decided by someone else is not reported as recorded", async () => {
    const t = await signedIn({ host: [SHOWN, [409, {}]] });
    await t.page.decide(REVIEW, { kind: "approve" });
    expect(t.shown()).toMatchObject({ kind: "stopped", next: "read-again" });
  });
});
