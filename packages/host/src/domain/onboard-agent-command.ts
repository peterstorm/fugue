/**
 * The `fugue-onboard-agent` command (ADR-0109), its pure part: the argument
 * grammar, the admin token's checks, each agent's outcome as report lines and
 * the exit code. The shell (main-onboard-agent.ts) reads the environment,
 * acquires the token and talks to Entra.
 *
 *   fugue-onboard-agent (--agent <client-id>)... | --all  [--apply] [--offboard]
 *
 * Exit codes: 0 when Entra agrees with the configuration (or was made to),
 * 3 when a check found it disagreeing, 1 when onboarding failed, 2 when the
 * command or the configuration was refused before Entra was read.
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
import type { EntraTenantId, NonEmptyArray } from "./run-authority-contract.js";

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
  "  --all         every agent client the configuration names",
  "  --apply       write the changes; without it, only report them",
  "  --offboard    withdraw the delegation of agents the configuration no longer delegates for",
  "",
  "Acts with an Entra administrator's Graph token: GRAPH_ACCESS_TOKEN, else the",
  "Azure CLI's (az login). Exit 0 agrees, 3 disagrees (check), 1 failed, 2 refused.",
].join("\n");

const FLAGS = new Set(["--all", "--apply", "--offboard", "--help", "-h"]);

type Tokens = { readonly agents: readonly string[]; readonly flags: ReadonlySet<string> };

/** Split the arguments into agent ids and flags, or name the first one not understood. */
const tokensOf = (argv: readonly string[]): Result<Tokens, string> => {
  const agents: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--agent=")) agents.push(arg.slice("--agent=".length));
    else if (arg === "--agent") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) return err("--agent needs a client id");
      agents.push(value);
      i++;
    } else if (FLAGS.has(arg)) flags.add(arg);
    else return err(`unknown argument '${arg}'`);
  }
  return ok({ agents, flags });
};

/** The command the arguments ask for, or why they ask for none. */
export const parseOnboardArgs = (argv: readonly string[]): Result<OnboardCommand, string> => {
  const tokens = tokensOf(argv);
  if (!tokens.ok) return tokens;
  const { agents, flags } = tokens.value;
  if (flags.has("--help") || flags.has("-h")) return ok({ kind: "help" });
  if (agents.some((agent) => agent.trim() === "")) return err("--agent needs a client id");
  const [first, ...rest] = agents;
  if (first !== undefined && flags.has("--all")) return err("name agents with --agent, or select every one with --all, not both");
  if (first === undefined && !flags.has("--all")) return err("name an agent with --agent <client-id>, or select every one with --all");
  const selection: OnboardingSelection = first === undefined ? { kind: "all" } : { kind: "agents", agents: [first, ...rest] };
  return ok({
    kind: "onboard",
    selection,
    mode: flags.has("--apply") ? "apply" : "check",
    intent: flags.has("--offboard") ? "offboard" : "delegate",
  });
};

// ── The admin token ──────────────────────────────────────────────────────────

/** Graph's identifier as an access token's audience: its URI, with or without the trailing slash, or its application id. */
const GRAPH_AUDIENCES = new Set(["https://graph.microsoft.com", "https://graph.microsoft.com/", "00000003-0000-0000-c000-000000000000"]);

/** Why an admin token is not used. Never carries the token. */
export type AdminTokenRefusal =
  | { readonly kind: "token-unreadable" }
  | { readonly kind: "token-not-for-graph"; readonly audience: string }
  | { readonly kind: "token-wrong-tenant"; readonly tenant: string; readonly expected: EntraTenantId };

/** The `tid` and `aud` claims of a JWT, without verifying it, or `undefined` when it has no readable payload. */
const claimsOf = (token: string): { readonly tid: unknown; readonly aud: unknown } | undefined => {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null && "tid" in claims && "aud" in claims ? { tid: claims.tid, aud: claims.aud } : undefined;
  } catch {
    return undefined; // not JSON: token-unreadable, below
  }
};

/**
 * Check, without verifying its signature (Graph does), that the token is a
 * Graph token issued by `tenant`: writing another tenant's directory with a
 * stray `az login` must not happen.
 */
export const checkAdminToken = (token: string, tenant: EntraTenantId): Result<void, AdminTokenRefusal> => {
  const claims = claimsOf(token);
  if (claims === undefined || typeof claims.tid !== "string" || typeof claims.aud !== "string") return err({ kind: "token-unreadable" });
  if (!GRAPH_AUDIENCES.has(claims.aud)) return err({ kind: "token-not-for-graph", audience: claims.aud });
  return claims.tid.toLowerCase() === tenant ? ok(undefined) : err({ kind: "token-wrong-tenant", tenant: claims.tid, expected: tenant });
};

export const describeAdminTokenRefusal = (refusal: AdminTokenRefusal): string =>
  match(refusal)
    .with({ kind: "token-unreadable" }, () => "the Graph token is not a readable access token")
    .with({ kind: "token-not-for-graph" }, (r) => `the token is for '${r.audience}', not Microsoft Graph`)
    .with({ kind: "token-wrong-tenant" }, (r) => `the token was issued by tenant ${r.tenant}, but this host's ENTRA_TENANT_ID is ${r.expected}`)
    .exhaustive();

// ── Outcomes ─────────────────────────────────────────────────────────────────

/** How one agent's onboarding ended. */
export type OnboardingOutcome =
  | { readonly kind: "converged" }
  | { readonly kind: "drifted"; readonly plan: NonEmptyArray<OnboardingChange> }
  | { readonly kind: "applied"; readonly plan: NonEmptyArray<OnboardingChange> }
  | { readonly kind: "unsettled"; readonly applied: readonly OnboardingChange[]; readonly remaining: NonEmptyArray<OnboardingChange> }
  | { readonly kind: "faulted"; readonly faults: NonEmptyArray<OnboardingFault> }
  | { readonly kind: "failed"; readonly fault: DirectoryFault; readonly applied: readonly OnboardingChange[] };

const graphAnswer = (status: number, code: string | undefined, message: string | undefined): string =>
  `Graph answered ${status}${code === undefined ? "" : ` ${code}`}${message === undefined ? "" : `: ${message}`}`;

export const describeDirectoryFault = (fault: DirectoryFault): string =>
  match(fault)
    .with({ kind: "refused" }, (f) => `could not ${f.operation}: ${graphAnswer(f.status, f.code, f.message)}`)
    .with({ kind: "unreadable" }, (f) => `could not ${f.operation}: Graph's answer was unreadable (${f.why})`)
    .with({ kind: "unreachable" }, (f) => `could not ${f.operation}: Graph did not answer (${f.why}); run again to see what landed`)
    .exhaustive();

const bullets = (changes: readonly OnboardingChange[]): readonly string[] => changes.map((change) => `  - ${describeChange(change)}`);

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** One agent's outcome as report lines: a heading, then what changed or stopped it. */
export const reportLines = (target: OnboardingTarget, outcome: OnboardingOutcome): readonly string[] => {
  const intent = target.delegation.kind === "delegate" ? "delegating" : "offboarding";
  const head = `agent ${target.agent} (${target.model}, audience ${target.audience}, ${intent})`;
  return match(outcome)
    .with({ kind: "converged" }, () => [`${head}: Entra agrees with the configuration`])
    .with({ kind: "drifted" }, (o) => [`${head}: ${plural(o.plan.length, "change")} to apply (run with --apply)`, ...bullets(o.plan)])
    .with({ kind: "applied" }, (o) => [`${head}: applied ${plural(o.plan.length, "change")}; Entra now agrees`, ...bullets(o.plan)])
    .with({ kind: "unsettled" }, (o) => [
      `${head}: applied ${plural(o.applied.length, "change")}, but Entra still differs; run again once it has replicated`,
      ...bullets(o.remaining),
    ])
    .with({ kind: "faulted" }, (o) => [`${head}: cannot be onboarded`, ...o.faults.map((fault) => `  - ${describeFault(fault)}`)])
    .with({ kind: "failed" }, (o) => [
      `${head}: ${describeDirectoryFault(o.fault)}`,
      ...(o.applied.length === 0 ? [] : ["  applied before it stopped:", ...bullets(o.applied)]),
    ])
    .exhaustive();
};

/** The exit code for every agent's outcome: failure outranks disagreement, which outranks agreement. */
export const exitCodeOf = (outcomes: readonly OnboardingOutcome[]): 0 | 1 | 3 => {
  if (outcomes.some((o) => o.kind === "faulted" || o.kind === "failed" || o.kind === "unsettled")) return 1;
  return outcomes.some((o) => o.kind === "drifted") ? 3 : 0;
};
