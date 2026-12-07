/**
 * Whether the live check (verify-frontend.ts) passed: ADR-0110's claim that an
 * employee signed in through the frontend starts delegated runs with no extra
 * prompt, judged from what the browser was seen doing. Pure: the script
 * collects the observations (src/observer.ts) and prints the verdict.
 *
 *   - every run finished `done`, and the check itself raised no error
 *   - Entra asked the employee something only while signing in (the first
 *     sign-in, and re-authorizing after their sessions were revoked)
 *   - after sign-in no Entra page was shown for either agent
 *   - top-level round trips to Entra: none for either agent with third-party
 *     cookies allowed; with them blocked, at most one for the first agent (the
 *     redirect fallback, answered with no page) and none for the second
 *   - re-authorizing (when the check asked for it): the parked run named its
 *     audience, tenant, scope, header and endpoint, the browser re-authorized
 *     it, and it completed
 */

import { z } from "zod";

/** What the check is doing, in order: signing in, running each agent's DAG, then the re-authorization steps. */
export const PHASES = ["sign-in", "e2e-sites", "e2e-mail", "start-review", "revoke-and-approve", "reauthorize"] as const;
export type Phase = (typeof PHASES)[number];

/** The two agents' DAGs the check runs, in order. */
export const AGENT_PHASES = ["e2e-sites", "e2e-mail"] as const satisfies readonly Phase[];
export type AgentPhase = (typeof AGENT_PHASES)[number];

/** The phases where Entra may rightly ask the employee to sign in. */
export const SIGN_IN_PHASES: ReadonlySet<Phase> = new Set<Phase>(["sign-in", "reauthorize"]);

export const ENTRA_HOST = "login.microsoftonline.com";

export type ThirdPartyCookies = "allowed" | "blocked";

/** How one of the page's actions ended: the page state it settled in, the token path, and the answer it showed. */
export type RunSeen = { readonly state: string; readonly tokenPath: string; readonly result: unknown };

/**
 * One field of a parked run's re-authorization block, as presence: no GUID,
 * scope or path is ever printed. A gap the host names in the audience's place
 * is shown as its kind.
 */
export type Presence = "named" | "absent" | "unreadable" | { readonly gap: string };

/** What a parked run's re-authorization block published. */
export type Published = {
  readonly window: "open" | "closed" | "unreadable";
  readonly audience: Presence;
  readonly tenant: Presence;
  readonly scope: Presence;
  readonly header: Presence;
  readonly endpoint: Presence;
};

const Gap = z.object({ kind: z.string() });

const presenceOf = (block: Readonly<Record<string, unknown>>, field: string): Presence => {
  if (!(field in block)) return "absent";
  const value = block[field];
  if (typeof value === "string") return "named";
  const gap = Gap.safeParse(value);
  return gap.success ? { gap: gap.data.kind } : "unreadable";
};

/** A run status's re-authorization block (anything, as the host served it) as what it published. */
export const publishedOf = (block: unknown): Published => {
  const read = z.record(z.string(), z.unknown()).safeParse(block);
  const fields = read.success ? read.data : {};
  const window = fields["window"];
  return {
    window: window === "open" || window === "closed" ? window : "unreadable",
    audience: presenceOf(fields, "audience"),
    tenant: presenceOf(fields, "tenant"),
    scope: presenceOf(fields, "scope"),
    header: presenceOf(fields, "header"),
    endpoint: presenceOf(fields, "endpoint"),
  };
};

/** How re-authorizing a parked run went: the page's action, what the parked run published, and how the run ended. */
export type ReauthorizationSeen = RunSeen & {
  /** Why the run parked, as the host said (`refused`, …). */
  readonly reason: string | undefined;
  readonly published: Published;
  /** The run's status once the page re-authorized it; undefined when the page did not. */
  readonly finalStatus: string | undefined;
};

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
    | {
        readonly kind: "ran";
        readonly sites: RunSeen;
        readonly mail: RunSeen;
        readonly reauthorization: { readonly kind: "not-asked" } | { readonly kind: "asked"; readonly seen: ReauthorizationSeen };
      };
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

/** The parked run published everything a client needs, was re-authorized, and completed. */
const reauthorized = (seen: ReauthorizationSeen): boolean =>
  seen.state === "done" &&
  seen.finalStatus === "completed" &&
  seen.published.window === "open" &&
  [seen.published.audience, seen.published.tenant, seen.published.scope, seen.published.header, seen.published.endpoint].every((field) => field === "named");

const ranCriteria = (outcome: Observations["outcome"]): readonly Criterion[] => {
  if (outcome.kind === "errored") return [{ kind: "check-errored" }];
  const runs: Readonly<Record<AgentPhase, RunSeen>> = { "e2e-sites": outcome.sites, "e2e-mail": outcome.mail };
  const notDone = AGENT_PHASES.filter((phase) => runs[phase].state !== "done").map((phase): Criterion => ({ kind: "run-not-done", phase }));
  const asked = outcome.reauthorization;
  const notReauthorized: readonly Criterion[] = asked.kind === "asked" && !reauthorized(asked.seen) ? [{ kind: "not-reauthorized" }] : [];
  return [...notDone, ...notReauthorized];
};

export const verdictOf = (observed: Observations, cookies: ThirdPartyCookies): Verdict => {
  const prompted = observed.prompts
    .filter((p) => !SIGN_IN_PHASES.has(p.phase))
    .map((p): Criterion => ({ kind: "prompt-after-sign-in", phase: p.phase, prompt: p.prompt }));
  const shown = AGENT_PHASES.map((phase) => ({ phase, pages: entraPages(observed, phase) }))
    .filter(({ pages }) => pages > 0)
    .map(({ phase, pages }): Criterion => ({ kind: "entra-page-shown", phase, pages }));
  const tripped = AGENT_PHASES.map((phase) => ({ phase, roundTrips: entraRoundTrips(observed, phase), allowed: allowedRoundTrips(cookies, phase) }))
    .filter(({ roundTrips, allowed }) => roundTrips > allowed)
    .map((trips): Criterion => ({ kind: "too-many-round-trips", ...trips }));
  const criteria = [...ranCriteria(observed.outcome), ...prompted, ...shown, ...tripped];
  return criteria.length === 0 ? { kind: "passed" } : { kind: "failed", criteria };
};
