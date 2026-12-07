/**
 * Whether the live check (verify-frontend.ts) passed: ADR-0110's claim that an
 * employee signed in through the frontend starts delegated runs with no extra
 * prompt, judged from what the browser was seen doing. Pure: the script
 * collects the observations and prints the verdict.
 *
 *   - every run finished `done`, and the check itself raised no error
 *   - Entra asked the employee something only while signing in (the first
 *     sign-in, and re-authorizing after their sessions were revoked)
 *   - after sign-in no Entra page was shown for either agent
 *   - top-level round trips to Entra: none for either agent with third-party
 *     cookies allowed; with them blocked, at most one for the first agent (the
 *     redirect fallback, answered with no page) and none for the second
 *   - re-authorizing (when asked): the parked run named its audience, tenant,
 *     scope, header and endpoint, the browser re-authorized it, and it completed
 */

import { z } from "zod";

/** What the check is doing: signing in, running each agent's DAG, or the re-authorization steps. */
export type Phase = "sign-in" | "e2e-sites" | "e2e-mail" | "start-review" | "revoke-and-approve" | "reauthorize";

/** The two agents' DAGs the check runs, in order. */
export type AgentPhase = Extract<Phase, "e2e-sites" | "e2e-mail">;
const AGENT_PHASES: readonly AgentPhase[] = ["e2e-sites", "e2e-mail"];

/** The phases where Entra may rightly ask the employee to sign in. */
export const SIGN_IN_PHASES: ReadonlySet<Phase> = new Set<Phase>(["sign-in", "reauthorize"]);

export const ENTRA_HOST = "login.microsoftonline.com";

export type ThirdPartyCookies = "allowed" | "blocked";

/** What the browser did off the app's origin, by phase (hosts and step names only), and how the runs ended. */
export type Observations = {
  /** Committed top-level navigations away from the app. */
  readonly visits: readonly { readonly phase: Phase; readonly host: string }[];
  /** Sign-in steps the employee answered. */
  readonly prompts: readonly { readonly phase: Phase; readonly prompt: string }[];
  /** Top-level requests to Entra, shown or answered with a redirect, by the phase they happened in. */
  readonly roundTrips: readonly Phase[];
  readonly outcome:
    | { readonly kind: "errored"; readonly error: string }
    | { readonly kind: "ran"; readonly sites: unknown; readonly mail: unknown; readonly reauthorization?: unknown };
};

/** A criterion the check failed. */
export type Criterion =
  | { readonly kind: "check-errored" }
  | { readonly kind: "run-not-done"; readonly phase: AgentPhase }
  | { readonly kind: "not-reauthorized" }
  | { readonly kind: "prompt-after-sign-in"; readonly phase: Phase; readonly prompt: string }
  | { readonly kind: "entra-page-shown"; readonly phase: AgentPhase; readonly pages: number }
  | { readonly kind: "too-many-round-trips"; readonly phase: AgentPhase; readonly roundTrips: number; readonly allowed: number };

export type Verdict = { readonly kind: "passed" } | { readonly kind: "failed"; readonly criteria: readonly Criterion[] };

/** Entra pages the browser showed (committed navigations) in `phase`. */
export const entraPages = (observed: Observations, phase: Phase): number => observed.visits.filter((v) => v.phase === phase && v.host === ENTRA_HOST).length;

/** Top-level requests to Entra in `phase`. */
export const entraRoundTrips = (observed: Observations, phase: Phase): number => observed.roundTrips.filter((p) => p === phase).length;

/** The round trips each agent's run may take: the redirect fallback's one, only with third-party cookies blocked and only for the first agent (MSAL caches the rest). */
export const allowedRoundTrips = (cookies: ThirdPartyCookies, phase: AgentPhase): number => (cookies === "blocked" && phase === "e2e-sites" ? 1 : 0);

const Done = z.object({ state: z.literal("done") });
const Named = z.literal("named");
/** The parked run published everything a client needs, was re-authorized, and completed. */
const Reauthorized = z.object({
  state: z.literal("done"),
  finalStatus: z.literal("completed"),
  published: z.object({ window: z.literal("open"), audience: Named, tenant: Named, scope: Named, header: Named, endpoint: Named }),
});

const ranCriteria = (outcome: Observations["outcome"], reauthorizing: boolean): readonly Criterion[] => {
  if (outcome.kind === "errored") return [{ kind: "check-errored" }];
  const runs: Readonly<Record<AgentPhase, unknown>> = { "e2e-sites": outcome.sites, "e2e-mail": outcome.mail };
  const notDone = AGENT_PHASES.filter((phase) => !Done.safeParse(runs[phase]).success).map((phase): Criterion => ({ kind: "run-not-done", phase }));
  const notReauthorized: readonly Criterion[] = reauthorizing && !Reauthorized.safeParse(outcome.reauthorization).success ? [{ kind: "not-reauthorized" }] : [];
  return [...notDone, ...notReauthorized];
};

export const verdictOf = (observed: Observations, options: { readonly cookies: ThirdPartyCookies; readonly reauthorizing: boolean }): Verdict => {
  const prompted = observed.prompts
    .filter((p) => !SIGN_IN_PHASES.has(p.phase))
    .map((p): Criterion => ({ kind: "prompt-after-sign-in", phase: p.phase, prompt: p.prompt }));
  const shown = AGENT_PHASES.map((phase) => ({ phase, pages: entraPages(observed, phase) }))
    .filter(({ pages }) => pages > 0)
    .map(({ phase, pages }): Criterion => ({ kind: "entra-page-shown", phase, pages }));
  const tripped = AGENT_PHASES.map((phase) => ({ phase, roundTrips: entraRoundTrips(observed, phase), allowed: allowedRoundTrips(options.cookies, phase) }))
    .filter(({ roundTrips, allowed }) => roundTrips > allowed)
    .map((trips): Criterion => ({ kind: "too-many-round-trips", ...trips }));
  const criteria = [...ranCriteria(observed.outcome, options.reauthorizing), ...prompted, ...shown, ...tripped];
  return criteria.length === 0 ? { kind: "passed" } : { kind: "failed", criteria };
};
