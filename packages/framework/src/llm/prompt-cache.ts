// Where provider-side cache breakpoints go, as a pure decision. The clients
// translate a `PromptCachePlan` into their wire format.
//
// The rules this module owns (from the Anthropic prompt-caching contract):
//
//   1. Caching is a prefix match over the rendered `tools → system → messages`
//      order. A breakpoint at the end of `system` therefore caches tools and
//      system together — there is no separate "cache the tools" step.
//   2. At most four breakpoints per request. Exceeding it is a 400.
//   3. Content after the last breakpoint is never cached, so volatile content
//      (the per-call user message) must follow it. `LlmRequest` puts the user
//      message in `messages`, which renders last — this holds by construction.
//   4. A breakpoint walks back at most 20 content blocks to find a prior entry.
//      A single turn appending more than 20 blocks breaks the chain; that shows
//      up as an inert policy (FR-PC-009) rather than as silence.
//
// @satisfies FR-PC-001 — policy in, placement out
// @satisfies FR-PC-002 — `static-prefix` ⇒ one breakpoint, end of system
// @satisfies FR-PC-003 — `conversation` ⇒ plus one rolling per-turn breakpoint

import { match } from "ts-pattern";
import type { CacheTtl, ConversationCachePolicy, GenAiProvider } from "../types/llm.js";

/** The provider's hard cap on `cache_control` breakpoints in one request. */
export const MAX_CACHE_BREAKPOINTS = 4;

/**
 * Where a request's breakpoints go. Booleans, not indices: the two placements
 * (end of system, end of the latest turn) are structural. A union, so a TTL
 * exists exactly when breakpoints do, and a turn breakpoint requires the
 * system one (the cheapest, largest cacheable span).
 */
export type PromptCachePlan =
  | {
      /** Emit a breakpoint at the end of the system block — caches tools + system. */
      readonly systemBreakpoint: false;
      readonly turnBreakpoint: false;
      /** No breakpoints, so there is no lifetime to carry. */
      readonly ttl: null;
    }
  | {
      readonly systemBreakpoint: true;
      /**
       * Roll a breakpoint onto the last block of each completed turn, so the
       * next turn reads the prefix this one wrote. Tool loops only.
       */
      readonly turnBreakpoint: boolean;
      /** TTL carried by every breakpoint this plan emits. */
      readonly ttl: CacheTtl;
    };

/** The plan that emits nothing, and the default. */
export const NO_CACHE_PLAN: PromptCachePlan = Object.freeze({
  systemBreakpoint: false,
  turnBreakpoint: false,
  ttl: null,
});

/**
 * Derive breakpoint placement from a declared policy. Total over the union and
 * over `undefined` (an omitted policy means `none`).
 */
export const planPromptCache = (
  policy: ConversationCachePolicy | undefined,
): PromptCachePlan =>
  policy === undefined
    ? NO_CACHE_PLAN
    : match(policy)
        .returnType<PromptCachePlan>()
        .with({ kind: "none" }, () => NO_CACHE_PLAN)
        .with({ kind: "static-prefix" }, ({ ttl }) => ({
          systemBreakpoint: true as const,
          turnBreakpoint: false,
          ttl,
        }))
        .with({ kind: "conversation" }, ({ ttl }) => ({
          systemBreakpoint: true as const,
          turnBreakpoint: true,
          ttl,
        }))
        .exhaustive();

/**
 * How many breakpoints this plan emits in a single request. The per-turn
 * breakpoint rolls, so a `conversation` plan emits two however long the loop
 * runs: structurally clear of the four-slot cap (INV-PC-5).
 */
export const plannedBreakpointCount = (plan: PromptCachePlan): number =>
  (plan.systemBreakpoint ? 1 : 0) + (plan.turnBreakpoint ? 1 : 0);

/** True when the plan asked the provider for caching and expects a report back. */
export const planRequestsCaching = (plan: PromptCachePlan): boolean =>
  plan.systemBreakpoint || plan.turnBreakpoint;

/** The policy's discriminant for telemetry; omitted renders as `"none"`, the same request. */
export const cachePolicyLabel = (
  policy: ConversationCachePolicy | undefined,
): ConversationCachePolicy["kind"] => policy?.kind ?? "none";

/**
 * Whether a provider honours framework prompt-cache directives and reports a
 * write/read split. OpenAI/Azure cache automatically without reporting writes,
 * and `cli` delegates caching to external CLI backends outside framework control.
 */
export const providerReportsPromptCache = (
  provider: GenAiProvider | undefined,
): boolean =>
  provider === undefined
    ? true
    : match(provider)
        .with("anthropic", () => true)
        .with("openai", "azure.ai.openai", "cli", () => false)
        .exhaustive();
