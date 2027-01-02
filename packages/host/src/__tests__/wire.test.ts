import { describe, expect, it } from "bun:test";
import {
  ApiErrorSchema,
  CancelResponseSchema,
  DecisionResponseSchema,
  ReviewResponseSchema,
  RunStatusResponseSchema,
  RunStatusSchema,
  createHostWireClient,
  runStatusPath,
  type RunStatus,
  type WireFetch,
} from "../wire.js";

const base = { runId: "run-1", dagId: "summary" };

const statuses: readonly RunStatus[] = [
  { ...base, status: "queued" },
  { ...base, status: "running" },
  { ...base, status: "reauthorized", reauthorization: { nodeId: "review" } },
  { ...base, status: "completed", output: { answer: 42 }, endedAtMs: 1000 },
  { ...base, status: "failed", error: { kind: "rejected", message: "no" }, endedAtMs: 1000, rejectionReason: "no" },
  { ...base, status: "completed", output: null, endedAtMs: 1000 },
  { ...base, status: "failed", error: { kind: "validation", message: "bad", details: { field: "x" } }, endedAtMs: 1000, rejectionReason: null },
  { ...base, status: "cancelled", endedAtMs: 1000 },
  {
    ...base,
    status: "suspended",
    review: {
      nodeId: "review",
      prompt: "Approve?",
      executesAs: { kind: "unbrokered" },
      openUntil: 5000,
    },
  },
  {
    ...base,
    status: "awaiting-reauthorization",
    reauthorization: {
      nodeId: "call",
      capability: "graph",
      reason: "custody-expired",
      window: "closed",
      until: 9000,
    },
  },
  {
    ...base,
    status: "awaiting-reauthorization",
    reauthorization: {
      nodeId: "call",
      capability: "graph",
      reason: "refused",
      window: "open",
      until: 9000,
      audience: "client-id",
      tenant: "tenant-id",
      scope: "scope.read",
      header: "X-Fugue-Delegated-Authorization",
      endpoint: "/runs/run-1/delegation",
    },
  },
  {
    ...base,
    status: "awaiting-reauthorization",
    reauthorization: {
      nodeId: "call",
      capability: "graph",
      reason: "custody-absent",
      window: "open",
      until: 9000,
      audience: { kind: "agent-unmapped", agentClientId: "agent-id" },
      header: "X-Fugue-Delegated-Authorization",
      endpoint: "/runs/run-1/delegation",
    },
  },
];

describe("the exported run wire contract", () => {
  it("parses every status the host answers", () => {
    for (const status of statuses) {
      const parsed = RunStatusSchema.safeParse(status);
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data).toEqual(status);
    }
    for (const status of statuses) {
      const envelope = { ok: true, data: status };
      expect(RunStatusResponseSchema.safeParse(envelope).success).toBe(true);
    }
  });

  it("refuses an unknown status and a missing run id", () => {
    expect(RunStatusSchema.safeParse({ ...base, status: "bogus" }).success).toBe(false);
    expect(RunStatusSchema.safeParse({ dagId: "summary", status: "queued" }).success).toBe(false);
    expect(ApiErrorSchema.safeParse({ ok: false, error: "run-not-found", message: "missing" }).success).toBe(true);
    expect(ApiErrorSchema.safeParse({ ok: true, error: "run-not-found", message: "missing" }).success).toBe(false);
  });

  it("encodes path segments rather than trusting an id", () => {
    expect(runStatusPath("a/b c")).toBe("/runs/a%2Fb%20c");
  });
});

const reply = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const recorder = (answer: () => Response): { fetch: WireFetch; calls: Array<{ url: string; init: RequestInit | undefined }> } => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return answer();
    },
  };
};

describe("the wire client", () => {
  const clientOver = (answer: () => Response, origin = "http://host.test/") => {
    const seen = recorder(answer);
    return { client: createHostWireClient({ origin, token: "fug_test", fetch: seen.fetch }), seen };
  };

  it("reads a run and attaches the bearer token", async () => {
    const status: RunStatus = { ...base, status: "completed", output: { ok: true }, endedAtMs: 10 };
    const { client, seen } = clientOver(() => reply({ ok: true, data: status }));
    const result = await client.getRun("run-1");
    expect(result.ok && result.value).toEqual(status);
    expect(seen.calls[0]?.url).toBe("http://host.test/runs/run-1");
    expect(seen.calls[0]?.init?.method).toBe("GET");
    expect(new Headers(seen.calls[0]?.init?.headers).get("authorization")).toBe("Bearer fug_test");
  });

  it("parses a queued start on 202 and a sync answer on 200", async () => {
    const queued = clientOver(() => reply({ ok: true, data: { runId: "run-9", status: "queued" }, runId: "run-9" }, 202));
    const started = await queued.client.startRun("summary", { text: "hi" });
    expect(started.ok && started.value).toEqual({ kind: "queued", runId: "run-9" });
    expect(queued.seen.calls[0]?.url).toBe("http://host.test/dags/summary/run");
    expect(queued.seen.calls[0]?.init?.body).toBe('{"text":"hi"}');

    const sync = clientOver(() => reply({ ok: true, data: { answer: 1 }, runId: "run-8", durationMs: 7 }));
    const done = await sync.client.startRun("summary", {});
    expect(done.ok && done.value).toEqual({ kind: "sync", output: { answer: 1 }, runId: "run-8", durationMs: 7 });
  });

  it("reads a review and lists reviews", async () => {
    const review = {
      ...base,
      nodeId: "review",
      opening: "op-1",
      prompt: "Approve?",
      openUntil: 50,
      executesAs: { kind: "unbrokered" as const },
      actsAs: "Acts under no brokered identity (an unbrokered run).",
      output: { answer: 42 },
      text: "The answer is 42.",
    };
    const one = clientOver(() => reply({ ok: true, data: review, runId: "run-1" }));
    const read = await one.client.readReview("run-1");
    expect(read.ok && read.value).toEqual(review);
    expect(one.seen.calls[0]?.url).toBe("http://host.test/runs/run-1/review");

    const list = clientOver(() => reply({
      ok: true,
      data: { reviews: [{ runId: "run-1", dagId: "summary", nodeId: "review", opening: "op-1", prompt: "Approve?", openUntil: 50 }] },
    }));
    const listed = await list.client.listReviews();
    expect(listed.ok && listed.value.length).toBe(1);
    expect(list.seen.calls[0]?.url).toBe("http://host.test/reviews");
  });

  it("decides and cancels", async () => {
    const approved = clientOver(() => reply({
      ok: true,
      data: { runId: "run-1", status: "resuming", outcome: "accepted", executesAs: { kind: "app", agent: "agent", asAgent: ["a"] } },
      runId: "run-1",
    }));
    const decided = await approved.client.decide("run-1", { decision: "approve", nodeId: "review", opening: "op-1" });
    expect(decided.ok && decided.value.outcome).toBe("accepted");
    expect(approved.seen.calls[0]?.url).toBe("http://host.test/runs/run-1/approve");
    expect(JSON.parse(String(approved.seen.calls[0]?.init?.body))).toEqual({ decision: "approve", nodeId: "review", opening: "op-1" });

    const cancelled = clientOver(() => reply({
      ok: true,
      data: { runId: "run-1", status: "cancelled", outcome: "duplicate", endedAtMs: 10 },
      runId: "run-1",
    }));
    const answer = await cancelled.client.cancel("run-1", { actedBy: "bridge" });
    expect(answer.ok && answer.value.status).toBe("cancelled");
    expect(cancelled.seen.calls[0]?.init?.body).toBe('{"actedBy":"bridge"}');
  });

  it("returns the host's error code and message", async () => {
    const { client } = clientOver(() => reply({ ok: false, error: "run-not-found", message: "Run 'x' not found" }, 404));
    const result = await client.getRun("x");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual({ kind: "http", status: 404, code: "run-not-found", message: "Run 'x' not found" });
  });

  it("refuses malformed JSON, malformed success bodies, and unreachable hosts", async () => {
    const badJson = clientOver(() => new Response("not json", { status: 200 }));
    const invalid = await badJson.client.getRun("r");
    expect(!invalid.ok && invalid.error.kind).toBe("invalid-response");

    const badBody = clientOver(() => reply({ ok: true, data: { status: "queued" } }));
    const refused = await badBody.client.getRun("r");
    expect(!refused.ok && refused.error.kind).toBe("invalid-response");

    const down = createHostWireClient({
      origin: "http://host.test",
      token: "t",
      fetch: async () => { throw new Error("connection refused"); },
    });
    const unreachable = await down.getRun("r");
    expect(!unreachable.ok && unreachable.error).toEqual({ kind: "unreachable", message: "connection refused" });
  });

  it("keeps review, decision, and cancel envelope schemas aligned with the host", () => {
    expect(ReviewResponseSchema.safeParse({ ok: true, data: { ...base, nodeId: "n", opening: "o", prompt: "p", openUntil: 1, executesAs: { kind: "unbrokered" }, actsAs: "", output: null } }).success).toBe(true);
    expect(DecisionResponseSchema.safeParse({ ok: true, data: { runId: "r", status: "resuming", outcome: "accepted", executesAs: { kind: "unbrokered" } } }).success).toBe(true);
    expect(CancelResponseSchema.safeParse({ ok: true, data: { runId: "r", status: "cancelled", outcome: "accepted", endedAtMs: 1 } }).success).toBe(true);
  });
});
