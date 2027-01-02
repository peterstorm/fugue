/**
 * Unit and property tests for CLI LLM diagnostic redaction, error
 * classification, exhausted-chain summarization, and usage normalization
 * (domain/cli-llm-errors.ts, domain/cli-llm-parse.ts).
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { nodeId, usageOfError } from "@fuguejs/framework";
import {
  MAX_CLI_DIAGNOSTIC_CHARS,
  classifyAttemptFailure,
  classifyCliDiagnostic,
  normalizeCliDiagnostic,
  summarizeExhaustedChain,
} from "../cli-llm-errors.js";
import { normalizeCliUsage } from "../cli-llm-parse.js";

const NODE = nodeId("node-cli");
const TARGET = "claude:sonnet";

describe("normalizeCliDiagnostic", () => {
  it.each([
    ["sk-* token ending in dash", "failed with sk-proj-secret123-", "sk-proj-secret123-"],
    ["Bearer token", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload", "eyJhbGciOiJIUzI1NiJ9"],
    ["Basic credentials", "Authorization: Basic dXNlcjpwYXNzMTIz", "dXNlcjpwYXNzMTIz"],
    ["JSON api_key", '{"api_key": "top_secret_json_key"}', "top_secret_json_key"],
    ["JSON access_token", '{"access_token": "tok_json_999"}', "tok_json_999"],
    ["JSON password", '{"password": "my_db_password"}', "my_db_password"],
    ["Google API key", `key=${"AIza" + "A".repeat(35)}`, `AIza${"A".repeat(35)}`],
    ["Google OAuth token", "token ya29.a0AfH6SMC_secret_oauth", "ya29.a0AfH6SMC_secret_oauth"],
    ["Google refresh token", "refresh 1//0g_secret_refresh_token", "1//0g_secret_refresh_token"],
    ["GitHub PAT", "token ghp_secretgithubtoken12345", "ghp_secretgithubtoken12345"],
    ["AWS access key", "aws AKIAIOSFODNN7EXAMPLE leaked", "AKIAIOSFODNN7EXAMPLE"],
    ["JWT", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_part_here", "eyJzdWIiOiIxMjMifQ"],
    ["URL userinfo", "connect https://admin:supersecret@api.example.com/v1", "supersecret"],
    ["query ?key=", "GET https://api.example.com/v1?key=query_secret_123&a=1", "query_secret_123"],
  ])("redacts %s", (_label, raw, secret) => {
    const clean = normalizeCliDiagnostic(raw);
    expect(clean).not.toContain(secret);
    expect(clean).toContain("[redacted]");
  });

  it("collapses whitespace and truncates diagnostics longer than MAX_CLI_DIAGNOSTIC_CHARS (400)", () => {
    expect(normalizeCliDiagnostic("line 1\n\t  line 2")).toBe("line 1 line 2");
    const clean = normalizeCliDiagnostic("x".repeat(600));
    expect(clean.length).toBe(MAX_CLI_DIAGNOSTIC_CHARS);
    expect(clean.endsWith("…")).toBe(true);
  });
});

describe("classifyCliDiagnostic — diagnostic classification matrix", () => {
  it.each([
    "Request timed out after 30s",
    "HTTP 429 Too Many Requests",
    "rate_limit_error: slow down",
    "Daily quota reached",
    "Usage limit exceeded",
    "Insufficient credit balance",
    "HTTP 503 Service Unavailable",
    "529 overloaded_error",
    "connect ECONNREFUSED 127.0.0.1:443",
    "socket hang up",
  ])("classifies %p as transient and fallback-eligible", (diagnostic) => {
    const res = classifyCliDiagnostic(diagnostic, NODE, TARGET);
    expect(res.error.kind).toBe("transient");
    expect(res.fallbackEligible).toBe(true);
  });

  it.each([
    "HTTP 401 Unauthorized",
    "Not logged in: please login first",
    "invalid_api_key provided",
    "OAuth token expired",
    "command not found: claude",
    "ENOENT spawning binary",
    "unknown model: foo-99",
    "Model not found",
    '{"code":"model_not_supported"}',
    "requested model not supported",
    "Claude Code can't use your Claude subscription right now",
    "Your plan has ended",
    "Account payment is past due",
  ])("classifies %p as non-retriable node-crash and fallback-eligible", (diagnostic) => {
    const res = classifyCliDiagnostic(diagnostic, NODE, TARGET);
    expect(res.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
    expect(res.fallbackEligible).toBe(true);
  });

  it.each([
    "maximum context length exceeded",
    "maximum context length exceeded (capacity)",
    "context_length_exceeded",
    "content_policy_violation",
    "stopped by content_filter",
    "model refused request (refusal)",
    "prompt is too long",
    "blocked by content policy",
  ])("classifies terminal %p as non-retriable node-crash and NOT fallback-eligible (beating TRANSIENT_RE)", (diagnostic) => {
    const res = classifyCliDiagnostic(diagnostic, NODE, TARGET);
    expect(res.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
    expect(res.fallbackEligible).toBe(false);
  });

  it("classifies unknown errors as retriable node-crash and fallback-eligible", () => {
    const res = classifyCliDiagnostic("unexpected crash", NODE, TARGET);
    expect(res.error).toMatchObject({ kind: "node-crash", retriability: "retriable" });
    expect(res.fallbackEligible).toBe(true);
  });
});

describe("classifyAttemptFailure", () => {
  it("classifies timed-out, cli-error, empty-output, and spawn-error accurately", () => {
    const timedOut = classifyAttemptFailure({ kind: "timed-out", timeoutMs: 5_000, stderr: "still waiting" }, NODE, TARGET);
    expect(timedOut.error).toMatchObject({ kind: "transient", nodeId: NODE });
    expect(timedOut.fallbackEligible).toBe(true);

    const cliErr = classifyAttemptFailure({ kind: "cli-error", diagnostic: "429 rate limit" }, NODE, TARGET);
    expect(cliErr.error).toMatchObject({ kind: "transient", nodeId: NODE });
    expect(cliErr.fallbackEligible).toBe(true);

    const empty = classifyAttemptFailure({ kind: "empty-output", diagnostic: "no answer" }, NODE, TARGET);
    expect(empty.error).toMatchObject({ kind: "node-crash", retriability: "retriable", nodeId: NODE });
    expect(empty.fallbackEligible).toBe(true);

    for (const code of ["ENOENT", "EACCES"] as const) {
      const res = classifyAttemptFailure({ kind: "spawn-error", code, message: "spawn failed" }, NODE, TARGET);
      expect(res.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
      expect(res.fallbackEligible).toBe(true);
    }
  });

  it("marks isolation-violation, truncated, aborted, and schema-enforcement-failed as NOT fallbackEligible", () => {
    const iso = classifyAttemptFailure({ kind: "isolation-violation", reason: "hook ran" }, NODE, TARGET);
    expect(iso.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
    expect(iso.fallbackEligible).toBe(false);

    const trunc = classifyAttemptFailure({ kind: "truncated", message: "max_tokens" }, NODE, TARGET);
    expect(trunc.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
    expect(trunc.fallbackEligible).toBe(false);

    const ab = classifyAttemptFailure({ kind: "aborted" }, NODE, TARGET);
    expect(ab.error).toEqual({ kind: "aborted", reason: "signal" });
    expect(ab.fallbackEligible).toBe(false);

    const schema = classifyAttemptFailure(
      { kind: "schema-enforcement-failed", message: "retries exhausted" },
      NODE,
      TARGET,
    );
    expect(schema.error).toMatchObject({ kind: "llm-output-invalid", nodeId: NODE });
    expect(schema.fallbackEligible).toBe(false);
  });
});

describe("summarizeExhaustedChain", () => {
  it("returns the single error directly when only one attempt failed", () => {
    const onlyError = { kind: "transient" as const, nodeId: NODE, message: "429" };
    expect(summarizeExhaustedChain([{ targetLabel: TARGET, error: onlyError }], NODE)).toBe(onlyError);
  });

  it("accumulates usage across attempts, avoids duplicate [targetLabel], and preserves transient", () => {
    const u1 = { tokensIn: 100, tokensOut: 10, cacheWriteTokens: 20, cacheReadTokens: 30 };
    const u2 = { tokensIn: 50, tokensOut: 5, cacheWriteTokens: 0, cacheReadTokens: 10 };
    const summary = summarizeExhaustedChain(
      [
        {
          targetLabel: "claude:sonnet",
          error: { kind: "node-crash", retriability: "non-retriable", nodeId: NODE, message: "[claude:sonnet] 401", usage: u1 },
        },
        {
          targetLabel: "agy:gemini-2.5-pro",
          error: { kind: "transient", nodeId: NODE, message: "[agy:gemini-2.5-pro] 429", usage: u2 },
        },
      ],
      NODE,
    );
    expect(summary).toMatchObject({
      kind: "transient",
      nodeId: NODE,
      usage: { tokensIn: 150, tokensOut: 15, cacheWriteTokens: 20, cacheReadTokens: 40 },
    });
    if (summary.kind === "transient") {
      expect(summary.message).toContain("All 2 CLI LLM targets failed");
      expect(summary.message.match(/\[claude:sonnet\]/g)).toHaveLength(1);
      expect(summary.message.match(/\[agy:gemini-2\.5-pro\]/g)).toHaveLength(1);
    }
  });

  it("omits usage when a spawned attempt lacks usage, but preserves known usage across non-spawned attempts", () => {
    const u1 = { tokensIn: 40, tokensOut: 5, cacheWriteTokens: 0, cacheReadTokens: 0 };
    const mixedSpawned = summarizeExhaustedChain(
      [
        { targetLabel: "claude:sonnet", error: { kind: "transient", nodeId: NODE, message: "429", usage: u1 }, spawned: true },
        { targetLabel: "pi:gpt-4o", error: { kind: "transient", nodeId: NODE, message: "timed out" }, spawned: true },
      ],
      NODE,
    );
    expect(usageOfError(mixedSpawned)).toBeUndefined();

    const withUnspawned = summarizeExhaustedChain(
      [
        { targetLabel: "claude:sonnet", error: { kind: "transient", nodeId: NODE, message: "429", usage: u1 }, spawned: true },
        { targetLabel: "agy:pro", error: { kind: "node-crash", retriability: "non-retriable", nodeId: NODE, message: "ENOENT" }, spawned: false },
      ],
      NODE,
    );
    expect(usageOfError(withUnspawned)).toEqual(u1);
  });

  it("preserves non-retriable only when every attempt was a non-retriable node-crash", () => {
    const allNonRetriable = summarizeExhaustedChain(
      [
        { targetLabel: "claude:sonnet", error: { kind: "node-crash", retriability: "non-retriable", nodeId: NODE, message: "ENOENT" } },
        { targetLabel: "pi:gpt-4o", error: { kind: "node-crash", retriability: "non-retriable", nodeId: NODE, message: "401" } },
      ],
      NODE,
    );
    expect(allNonRetriable).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });

    const mixed = summarizeExhaustedChain(
      [
        { targetLabel: "claude:sonnet", error: { kind: "node-crash", retriability: "non-retriable", nodeId: NODE, message: "ENOENT" } },
        { targetLabel: "pi:gpt-4o", error: { kind: "node-crash", retriability: "retriable", nodeId: NODE, message: "empty" } },
      ],
      NODE,
    );
    expect(mixed).toMatchObject({ kind: "node-crash", retriability: "retriable" });
  });
});

describe("property test — normalizeCliUsage", () => {
  const weirdNumberArb = fc.oneof(
    fc.constant(undefined),
    fc.double({ noNaN: false, noDefaultInfinity: false }),
    fc.integer({ min: -1_000_000, max: 1_000_000 }),
    fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_VALUE,
      -0,
    ),
  );

  it("always produces safe non-negative integers with cacheWriteTokens + cacheReadTokens <= tokensIn", async () => {
    await fc.assert(
      fc.property(
        weirdNumberArb,
        weirdNumberArb,
        weirdNumberArb,
        weirdNumberArb,
        (tokensIn, tokensOut, cacheWriteTokens, cacheReadTokens) => {
          const usage = normalizeCliUsage({ tokensIn, tokensOut, cacheWriteTokens, cacheReadTokens });
          for (const count of [usage.tokensIn, usage.tokensOut, usage.cacheWriteTokens, usage.cacheReadTokens]) {
            expect(Number.isSafeInteger(count)).toBe(true);
            expect(count).toBeGreaterThanOrEqual(0);
          }
          expect(usage.cacheWriteTokens + usage.cacheReadTokens).toBeLessThanOrEqual(usage.tokensIn);
        },
      ),
    );
  });
});
