/**
 * The `fugue-onboard-agent` command (ADR-0109), its pure part: the argument
 * grammar, the admin token's checks, each agent's outcome as report lines and
 * the exit code. The shell (adapters/onboard-agent.ts, wired by
 * onboard-agent-wiring.ts) reads the environment, acquires the token and
 * talks to Entra.
 *
 *   fugue-onboard-agent (--agent <client-id>)... | --all  [--apply] [--offboard]
 *
 * Exit codes: 0 when Entra agrees with the configuration (or was made to),
 * 3 when a check found it disagreeing (an --all run only checks an agent it
 * would offboard), 1 when onboarding failed, 2 when the command, the
 * configuration or the admin token was refused.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import {
  describeChange,
  describeFault,
  type OnboardingChange,
  type OnboardingFault,
  type OnboardingIntent,
  type OnboardingSelection,
  type OnboardingTarget,
} from "./agent-onboarding.js";
import type { DirectoryFault } from "./port/entra-onboarding-directory.js";
import type { Brand, EntraTenantId, NonEmptyArray } from "./run-authority-contract.js";

/** Report only, or write and verify. */
export type OnboardingMode = "check" | "apply";

/** What the operator asked the command to do. */
export type OnboardCommand =
  | { readonly kind: "help" }
  | { readonly kind: "onboard"; readonly selection: OnboardingSelection; readonly mode: OnboardingMode; readonly intent: OnboardingIntent };

export const USAGE = [
  "usage: fugue-onboard-agent (--agent <client-id>)... | --all  [--apply] [--offboard]",
  "",
  "Makes Entra hold exactly what this host's configuration delegates for each",
  "agent client (ADR-0109). Run it with the host's environment.",
  "",
  "  --agent <id>  an agent client to onboard (repeatable)",
  "  --all         every agent client of the directory: each one the configuration",
  "                delegates for is onboarded, and each one it does not is checked",
  "                for a delegation left behind (withdrawn only with --offboard);",
  "                with --offboard, each one the configuration no longer delegates for",
  "  --apply       write the changes; without it, only report them",
  "  --offboard    withdraw the delegation of agents the configuration no longer delegates for",
  "",
  "Acts with an Entra administrator's Graph token: GRAPH_ACCESS_TOKEN, else the",
  "Azure CLI's (az login). Exit 0 agrees, 3 disagrees (a check, or an agent --all",
  "only checks), 1 failed, 2 refused.",
].join("\n");

const FLAGS = new Set(["--all", "--apply", "--offboard", "--help", "-h"]);

/** Why the arguments ask for no command. */
export type OnboardArgsRefusal =
  | { readonly kind: "unknown-argument"; readonly argument: string }
  | { readonly kind: "agent-id-missing" }
  | { readonly kind: "selection-missing" }
  | { readonly kind: "selection-conflict" };

export const describeArgsRefusal = (refusal: OnboardArgsRefusal): string =>
  match(refusal)
    .with({ kind: "unknown-argument" }, (r) => `unknown argument '${r.argument}'`)
    .with({ kind: "agent-id-missing" }, () => "--agent needs a client id")
    .with({ kind: "selection-missing" }, () => "name an agent with --agent <client-id>, or select every one with --all")
    .with({ kind: "selection-conflict" }, () => "name agents with --agent, or select every one with --all, not both")
    .exhaustive();

type Tokens = { readonly agents: readonly string[]; readonly flags: ReadonlySet<string> };

/** Split the arguments into agent ids and flags, or name the first one not understood. */
const tokensOf = (argv: readonly string[]): Result<Tokens, OnboardArgsRefusal> => {
  const agents: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--agent=")) agents.push(arg.slice("--agent=".length));
    else if (arg === "--agent") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) return err({ kind: "agent-id-missing" });
      agents.push(value);
      i++;
    } else if (FLAGS.has(arg)) flags.add(arg);
    else return err({ kind: "unknown-argument", argument: arg });
  }
  return ok({ agents, flags });
};

/** The command the arguments ask for, or why they ask for none. */
export const parseOnboardArgs = (argv: readonly string[]): Result<OnboardCommand, OnboardArgsRefusal> => {
  const tokens = tokensOf(argv);
  if (!tokens.ok) return tokens;
  const { agents, flags } = tokens.value;
  if (flags.has("--help") || flags.has("-h")) return ok({ kind: "help" });
  if (agents.some((agent) => agent.trim() === "")) return err({ kind: "agent-id-missing" });
  const [first, ...rest] = agents;
  if (first !== undefined && flags.has("--all")) return err({ kind: "selection-conflict" });
  if (first === undefined && !flags.has("--all")) return err({ kind: "selection-missing" });
  const selection: OnboardingSelection = first === undefined ? { kind: "all" } : { kind: "agents", agents: [first, ...rest] };
  return ok({
    kind: "onboard",
    selection,
    mode: flags.has("--apply") ? "apply" : "check",
    intent: flags.has("--offboard") ? "offboard" : "delegate",
  });
};

// ── The admin token ──────────────────────────────────────────────────────────

/** An Entra administrator's Graph token for the host's tenant, not about to expire: built only by checkAdminToken. Never written anywhere. */
export type GraphAdminToken = Brand<string, "GraphAdminToken">;

/**
 * How long a token must still be valid for when an agent's run starts: more
 * than one agent normally takes (a Graph outage can stretch one past it; the
 * 401 then fails that agent, naming what it wrote). The command checks the
 * token again before each agent (reading the Azure CLI's again), and stays
 * under the 5 min before expiry at which the Azure CLI hands out a renewed
 * token, so its token always passes.
 */
export const ADMIN_TOKEN_MARGIN_S = 4 * 60;

/** Graph's identifier as an access token's audience: its URI, with or without the trailing slash, or its application id. */
const GRAPH_AUDIENCES = new Set(["https://graph.microsoft.com", "https://graph.microsoft.com/", "00000003-0000-0000-c000-000000000000"]);

/** Why an admin token is not used. Never carries the token. */
export type AdminTokenRefusal =
  | { readonly kind: "token-unreadable" }
  | { readonly kind: "token-expiring"; readonly secondsLeft: number }
  | { readonly kind: "token-not-for-graph"; readonly audience: string }
  | { readonly kind: "token-wrong-tenant"; readonly tenant: string; readonly expected: EntraTenantId };

type AdminClaims = { readonly tid: string; readonly aud: string; readonly exp: number };

/** The `tid`, `aud` and `exp` claims of a JWT, without verifying it, or `undefined` when it has no readable payload. */
const claimsOf = (token: string): AdminClaims | undefined => {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null || !("tid" in claims) || !("aud" in claims) || !("exp" in claims)) return undefined;
    const { tid, aud, exp } = claims;
    return typeof tid === "string" && typeof aud === "string" && typeof exp === "number" ? { tid, aud, exp } : undefined;
  } catch {
    return undefined; // not JSON: token-unreadable, below
  }
};

/**
 * Check, without verifying its signature (Graph does), that the token is a
 * Graph token issued by `tenant` and valid for at least ADMIN_TOKEN_MARGIN_S
 * after `now`: writing another tenant's directory with a stray `az login`
 * must not happen, nor, normally, an agent's run that stops halfway when the
 * token expires.
 * The one builder of GraphAdminToken.
 */
export const checkAdminToken = (token: string, tenant: EntraTenantId, now: Date): Result<GraphAdminToken, AdminTokenRefusal> => {
  const claims = claimsOf(token);
  if (claims === undefined) return err({ kind: "token-unreadable" });
  if (!GRAPH_AUDIENCES.has(claims.aud)) return err({ kind: "token-not-for-graph", audience: claims.aud });
  if (claims.tid.toLowerCase() !== tenant) return err({ kind: "token-wrong-tenant", tenant: claims.tid, expected: tenant });
  const secondsLeft = Math.floor(claims.exp - now.getTime() / 1000);
  return secondsLeft < ADMIN_TOKEN_MARGIN_S ? err({ kind: "token-expiring", secondsLeft }) : ok(token as GraphAdminToken);
};

export const describeAdminTokenRefusal = (refusal: AdminTokenRefusal): string =>
  match(refusal)
    .with({ kind: "token-unreadable" }, () => "the Graph token is not a readable access token")
    .with({ kind: "token-expiring" }, (r) =>
      r.secondsLeft <= 0
        ? "the Graph token has expired: get a fresh one"
        : // Rounded down (or in seconds under two minutes), so the time left never reads as the margin it falls short of.
          `the Graph token expires in ${r.secondsLeft < 120 ? `${r.secondsLeft} s` : `${Math.floor(r.secondsLeft / 60)} min`}, less than the ${ADMIN_TOKEN_MARGIN_S / 60} min an agent's run may take: get a fresh one`)
    .with({ kind: "token-not-for-graph" }, (r) => `the token is for '${r.audience}', not Microsoft Graph`)
    .with({ kind: "token-wrong-tenant" }, (r) => `the token was issued by tenant ${r.tenant}, but this host's ENTRA_TENANT_ID is ${r.expected}`)
    .exhaustive();

/** Why the Azure CLI gave no token. Never carries its stdout, which is the token. */
export type AzureCliFault =
  | { readonly kind: "cli-failed"; readonly exitCode: number; readonly reason: string }
  | { readonly kind: "cli-timed-out"; readonly afterSeconds: number }
  | { readonly kind: "cli-unrunnable"; readonly why: string };

export const describeAzureCliFault = (fault: AzureCliFault, tenant: EntraTenantId): string => {
  const said = match(fault)
    .with({ kind: "cli-failed" }, (f) => `the Azure CLI gave no Graph token (exit ${f.exitCode}${f.reason === "" ? "" : `: ${f.reason}`})`)
    .with({ kind: "cli-timed-out" }, (f) => `the Azure CLI gave no Graph token (killed after ${f.afterSeconds} s)`)
    .with({ kind: "cli-unrunnable" }, (f) => `the Azure CLI could not be run (${f.why})`)
    .exhaustive();
  return `${said}; sign in with 'az login --tenant ${tenant}', or set GRAPH_ACCESS_TOKEN`;
};

// ── Outcomes ─────────────────────────────────────────────────────────────────

/**
 * How one agent's onboarding ended. `applied` is each change this run wrote
 * and Graph confirmed, once, in the order first written; `unanswered` each
 * change it sent that Graph did not clearly answer (no answer, or a 5xx) and
 * that it did not confirm since: it may have landed.
 */
export type OnboardingOutcome =
  /** Entra agrees with the configuration, and this run sent nothing. */
  | { readonly kind: "converged" }
  /** Check mode: Entra differs by `plan`. */
  | { readonly kind: "drifted"; readonly plan: NonEmptyArray<OnboardingChange> }
  /** Apply mode: Entra now agrees, and this run sent `applied` (a change Graph did not clearly answer counts: Entra now holds it). */
  | { readonly kind: "applied"; readonly applied: NonEmptyArray<OnboardingChange> }
  /** Apply mode: the last round's writes were all confirmed, but Entra still showed `remaining` when the rounds ran out. */
  | {
      readonly kind: "unsettled";
      readonly applied: NonEmptyArray<OnboardingChange>;
      readonly unanswered: readonly OnboardingChange[];
      readonly remaining: NonEmptyArray<OnboardingChange>;
    }
  /** Entra lacks what the target needs (an application, a principal, a permission). */
  | {
      readonly kind: "faulted";
      readonly faults: NonEmptyArray<OnboardingFault>;
      readonly applied: readonly OnboardingChange[];
      readonly unanswered: readonly OnboardingChange[];
    }
  /** Graph refused or did not answer. */
  | { readonly kind: "failed"; readonly fault: DirectoryFault; readonly applied: readonly OnboardingChange[]; readonly unanswered: readonly OnboardingChange[] };

const graphAnswer = (status: number, code: string | undefined, message: string | undefined): string =>
  `Graph answered ${status}${code === undefined ? "" : ` ${code}`}${message === undefined ? "" : `: ${message}`}`;

export const describeDirectoryFault = (fault: DirectoryFault): string =>
  match(fault)
    .with({ kind: "refused" }, (f) => `could not ${f.operation}: ${graphAnswer(f.status, f.code, f.message)}`)
    .with({ kind: "unreadable" }, (f) => `could not ${f.operation}: Graph's answer was unreadable (${f.why})`)
    .with({ kind: "unreachable" }, (f) => `could not ${f.operation}: Graph did not answer (${f.why}); run again to see what landed`)
    .exhaustive();

const bullets = (changes: readonly OnboardingChange[]): readonly string[] => changes.map((change) => `  - ${describeChange(change)}`);

const sentBeforeStop = (applied: readonly OnboardingChange[], unanswered: readonly OnboardingChange[]): readonly string[] => [
  ...(applied.length === 0 ? [] : ["  applied before it stopped:", ...bullets(applied)]),
  ...(unanswered.length === 0 ? [] : ["  sent, but Graph did not say whether it landed:", ...bullets(unanswered)]),
];

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** One agent's outcome as report lines: a heading, then what changed or stopped it. */
export const reportLines = (target: OnboardingTarget, outcome: OnboardingOutcome): readonly string[] => {
  const delegating = target.delegation.kind === "delegate";
  const head = `agent ${target.agent} (${target.model}, audience ${target.audience}, ${delegating ? "delegating" : "offboarding"})`;
  // An offboarding target's changes are applied only under --offboard.
  const toApply = delegating ? "run with --apply" : "run with --offboard --apply";
  return match(outcome)
    .with({ kind: "converged" }, () => [`${head}: Entra agrees with the configuration`])
    .with({ kind: "drifted" }, (o) => [`${head}: ${plural(o.plan.length, "change")} to apply (${toApply})`, ...bullets(o.plan)])
    .with({ kind: "applied" }, (o) => [`${head}: applied ${plural(o.applied.length, "change")}; Entra now agrees`, ...bullets(o.applied)])
    .with({ kind: "unsettled" }, (o) => [
      `${head}: applied ${plural(o.applied.length, "change")}, but Entra still differs; run again once it has replicated`,
      ...bullets(o.remaining),
      ...sentBeforeStop([], o.unanswered),
    ])
    .with({ kind: "faulted" }, (o) => [`${head}: cannot be onboarded`, ...o.faults.map((fault) => `  - ${describeFault(fault)}`), ...sentBeforeStop(o.applied, o.unanswered)])
    .with({ kind: "failed" }, (o) => [`${head}: ${describeDirectoryFault(o.fault)}`, ...sentBeforeStop(o.applied, o.unanswered)])
    .exhaustive();
};

type ExitCode = 0 | 1 | 3;

/** One outcome's exit code and its rank among the codes: failure outranks disagreement, which outranks agreement. */
const exitOf = (outcome: OnboardingOutcome): { readonly code: ExitCode; readonly rank: number } =>
  match(outcome)
    .with({ kind: "converged" }, { kind: "applied" }, () => ({ code: 0 as const, rank: 0 }))
    .with({ kind: "drifted" }, () => ({ code: 3 as const, rank: 1 }))
    .with({ kind: "unsettled" }, { kind: "faulted" }, { kind: "failed" }, () => ({ code: 1 as const, rank: 2 }))
    .exhaustive();

/** The exit code for every agent's outcome: the highest-ranked one's. */
export const exitCodeOf = (outcomes: readonly OnboardingOutcome[]): ExitCode =>
  outcomes.map(exitOf).reduce<{ readonly code: ExitCode; readonly rank: number }>((worst, exit) => (exit.rank > worst.rank ? exit : worst), { code: 0, rank: 0 }).code;
