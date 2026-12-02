// webhook-notifier.test.ts — the smoke-test Teams transport (ADR-0060).
// Asserts the Adaptive Card body, the approval deep-link, and status mapping
// with an injected fake HTTP transport (no network), and the re-authorization
// notice card (AD-13) built from the same shared body as the bot transport.

import { describe, it, expect } from "bun:test";
import { nonEmptyString } from "@fuguejs/framework";
import type { DagId, RunId, NodeId } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import type { AgentClientId } from "../../../domain/auth.js";
import type { EntraObjectId, EntraTenantId, RealmSubject } from "../../../domain/run-authority-contract.js";
import type { ReauthorizationNotice, ReviewNotification } from "../../types.js";
import { epochMsOf } from "../../../domain/duration.js";
import {
  buildAdaptiveCardPayload,
  approvalUrl,
  createWebhookNotifier,
  type WebhookHttp,
} from "../webhook-notifier.js";

const notification: ReviewNotification = {
  kind: "review",
  runId: "run-42" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  nodeId: "review" as NodeId,
  prompt: nonEmptyString("Approve the drafted reply?"),
  output: { reply: "Hello!" },
  executesAs: { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] },
};

const DELEGATING: ReviewNotification["executesAs"] = {
  kind: "delegating",
  agent: "agent-mail" as AgentClientId,
  asAgent: ["mail.send"],
  onBehalfOf: {
    initiator: {
      realmSub: "realm-initiator" as RealmSubject,
      entra: { oid: "aaaaaaaa-1111-2222-3333-444444444444" as EntraObjectId, tid: "bbbbbbbb-1111-2222-3333-444444444444" as EntraTenantId },
    },
    capabilities: ["calendar.read"],
  },
};

const cardTexts = (n: ReviewNotification): string => {
  const payload = buildAdaptiveCardPayload(n, "https://fugue.example.com") as {
    attachments: { content: { body: { text?: string }[] } }[];
  };
  return payload.attachments[0]!.content.body.map((b) => b.text ?? "").join("\n");
};

describe("webhook notifier — the acting principal (AS-043)", () => {
  it("AS-043: an agent run's card states the agent and the permissions it acts with, and no user", () => {
    const texts = cardTexts(notification);
    expect(texts).toContain("agent-mail");
    expect(texts).toContain("mail.send");
    expect(texts).not.toContain("on behalf of");
  });

  it("AS-043: a delegated run's card also states the initiator it acts on behalf of and for which capabilities", () => {
    const texts = cardTexts({ ...notification, executesAs: DELEGATING });
    expect(texts).toContain("agent-mail");
    expect(texts).toContain("mail.send");
    expect(texts).toContain("on behalf of realm-initiator (Entra object aaaaaaaa-1111-2222-3333-444444444444) for: calendar.read");
  });

  it("AS-043: an unbrokered run's card says it acts under no brokered identity", () => {
    expect(cardTexts({ ...notification, executesAs: { kind: "unbrokered" } })).toContain("unbrokered");
  });
});

describe("webhook notifier — card payload", () => {
  it("builds an Adaptive Card with the prompt and an OpenUrl approval deep-link", () => {
    const payload = buildAdaptiveCardPayload(notification, "https://fugue.example.com/") as {
      attachments: { content: { body: { text?: string }[]; actions: { type: string; url: string }[] } }[];
    };
    const card = payload.attachments[0]!.content;
    const texts = card.body.map((b) => b.text ?? "").join("\n");

    expect(texts).toContain("Approve the drafted reply?");
    expect(texts).toContain("lead-desk");
    expect(texts).toContain("review");
    expect(texts).toContain("run-42");

    expect(card.actions).toHaveLength(1);
    expect(card.actions[0]!.type).toBe("Action.OpenUrl");
    expect(card.actions[0]!.url).toBe("https://fugue.example.com/runs/run-42");
  });

  it("approvalUrl trims a trailing slash and encodes the run id", () => {
    expect(approvalUrl("https://h.example.com/", "run/1")).toBe("https://h.example.com/runs/run%2F1");
  });
});

describe("webhook notifier — POST + status mapping", () => {
  const cfg = { webhookUrl: "https://teams.example.com/hook", approvalBaseUrl: "https://fugue.example.com" };

  it("POSTs the card to the webhook URL and returns ok on 2xx", async () => {
    const calls: { url: string; body: string }[] = [];
    const http: WebhookHttp = { post: async (url, body) => { calls.push({ url, body }); return { status: 200 }; } };

    const res = await createWebhookNotifier(cfg, http).notify(notification);

    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://teams.example.com/hook");
    expect(calls[0]!.body).toContain("Approve the drafted reply?");
  });

  it("maps a non-2xx status to notification-failed", async () => {
    const http: WebhookHttp = { post: async () => ({ status: 429 }) };
    const res = await createWebhookNotifier(cfg, http).notify(notification);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe("notification-failed");
      expect("operation" in res.error && res.error.operation).toContain("429");
    }
  });

  it("maps a transport rejection to notification-failed (never throws)", async () => {
    const http: WebhookHttp = { post: async () => { throw new Error("socket reset"); } };
    const res = await createWebhookNotifier(cfg, http).notify(notification);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("notification-failed");
  });

  it("renders a hostile output through the TOTAL preview fallback (never a raw rejection, never a throw)", async () => {
    // A cyclic NULL-PROTOTYPE output: JSON.stringify throws (circular), and
    // the old catch fallback `String(output)` threw AGAIN (null-prototype has
    // no toString) — a raw rejection that would escalate a parked run to
    // node-failed. The shared total renderer must produce a preview string
    // for this class; the card build itself is inside notify's guarded body.
    const hostile = Object.create(null) as Record<string, unknown>;
    hostile.self = hostile; // circular AND null-prototype
    const bodies: string[] = [];
    const http: WebhookHttp = {
      post: async (_url, body) => { bodies.push(body); return { status: 200 }; },
    };
    const res = await createWebhookNotifier(cfg, http).notify({ ...notification, output: hostile });
    expect(res.ok).toBe(true);
    // A preview is still embedded in the POSTed body — the fallback rendered.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.length).toBeGreaterThan(0);
    expect(() => JSON.parse(bodies[0]!)).not.toThrow();
  });
});

// ── The re-authorization notice (AD-13, AS-034): what to present, where, until when ──

const UNTIL = 1_950_003_600_000;
const notice = (audience: ReauthorizationNotice["view"]["audience"]): ReauthorizationNotice => ({
  kind: "reauthorization-required",
  runId: "run-77" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  status: { kind: "awaiting-reauthorization", nodeId: "read-sites" as NodeId, capability: "msgraph:sites.read", reason: "custody-expired" },
  view: { until: epochMsOf(UNTIL), window: "open", audience, header: "X-Fugue-Delegated-Authorization", endpoint: "/runs/run-77/delegation" },
});

const noticeCard = (n: ReauthorizationNotice) => {
  const payload = buildAdaptiveCardPayload(n, "https://fugue.example.com") as {
    attachments: { content: { body: { text?: string }[]; actions: { type: string; title: string; url: string }[] } }[];
  };
  const card = payload.attachments[0]!.content;
  return { texts: card.body.map((b) => b.text ?? "").join("\n"), actions: card.actions };
};

describe("webhook notifier — the re-authorization notice (AS-034)", () => {
  it("AS-034: the notice names the run, node, capability and reason, the audience, header and endpoint to present to, and the deadline as ISO and epoch ms", () => {
    const { texts } = noticeCard(notice({ kind: "audience", audience: "blueprint-app-id" as never }));
    for (const field of ["run-77", "lead-desk", "read-sites", "msgraph:sites.read", "custody-expired", "blueprint-app-id", "X-Fugue-Delegated-Authorization", "/runs/run-77/delegation"]) {
      expect(texts).toContain(field);
    }
    expect(texts).toContain(new Date(UNTIL).toISOString());
    expect(texts).toContain(String(UNTIL));
  });

  it("AS-034: the notice links to the run's status, never to an approval: one OpenUrl action titled View run", () => {
    const { actions } = noticeCard(notice({ kind: "audience", audience: "blueprint-app-id" as never }));
    expect(actions).toEqual([{ type: "Action.OpenUrl", title: "View run", url: "https://fugue.example.com/runs/run-77" }]);
  });

  it("AS-034: an unmapped agent or a dark delegation leg is named as the gap it is, never a default audience", () => {
    expect(noticeCard(notice({ kind: "agent-unmapped", agentClientId: "agent-gone" as AgentClientId })).texts).toContain("agent `agent-gone` has no delegated audience");
    expect(noticeCard(notice({ kind: "delegation-unconfigured" })).texts).toContain("delegation is not configured on this host");
  });

  it("AS-034: a review notification keeps its Review action: only the notice is re-routed", () => {
    const payload = buildAdaptiveCardPayload(notification, "https://fugue.example.com") as {
      attachments: { content: { actions: { title: string }[] } }[];
    };
    expect(payload.attachments[0]!.content.actions.map((a) => a.title)).toEqual(["Review"]);
  });

  it("AS-034: notify POSTs the notice card to the webhook", async () => {
    const bodies: string[] = [];
    const http: WebhookHttp = { post: async (_url, body) => { bodies.push(body); return { status: 200 }; } };
    const res = await createWebhookNotifier(
      { webhookUrl: "https://teams.example.com/hook", approvalBaseUrl: "https://fugue.example.com" },
      http,
    ).notify(notice({ kind: "audience", audience: "blueprint-app-id" as never }));
    expect(res.ok).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Re-authorization required");
  });
});
