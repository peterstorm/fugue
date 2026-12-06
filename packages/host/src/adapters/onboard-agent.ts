/**
 * Onboarding one agent (ADR-0109), the shell around the pure planner: read
 * what Entra holds, plan, and in apply mode write the plan and read again
 * until the plan is empty.
 *
 *   - check: nothing is written; a directory that disagrees is `drifted`,
 *     naming the plan.
 *   - apply: the plan is written in order. After it, and after any write
 *     that may have landed or may land shortly, the directory is read and
 *     planned again (reconcile, never retry blind): a lost answer, a
 *     throttle, or Entra still replicating an object just written (a scope,
 *     a principal) refusing a reference to it with 400, 404, 409 or 412. Up
 *     to `settleAttempts` such rounds, each after a settle, until the plan is
 *     empty (`applied`). A write refused any other way stops at once
 *     (`failed`, naming what was written); rounds run out with the plan
 *     still unwritten (`failed`) or written and not yet visible
 *     (`unsettled`). Every write is one of the plan's, which reads Entra
 *     first, so a change that landed is never planned again.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import {
  describeRefusal,
  onboardingTargetsOf,
  planOnboarding,
  type OnboardingChange,
  type OnboardingFault,
  type OnboardingTarget,
} from "../domain/agent-onboarding.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../domain/capability-catalog.js";
import { parseOnboardingConfig } from "../domain/config.js";
import { formatHostError } from "../domain/host-error.js";
import {
  checkAdminToken,
  describeAdminTokenRefusal,
  exitCodeOf,
  parseOnboardArgs,
  reportLines,
  USAGE,
  type OnboardCommand,
  type OnboardingMode,
  type OnboardingOutcome,
} from "../domain/onboard-agent-command.js";
import type { DirectoryFault, EntraOnboardingDirectory } from "../domain/port/entra-onboarding-directory.js";
import type { EntraTenantId, NonEmptyArray } from "../domain/run-authority-contract.js";

export type OnboardingDeps = {
  readonly directory: EntraOnboardingDirectory;
  /** A fresh scope id, used only when the audience exposes no scope with the target's value yet. */
  readonly newScopeId: () => string;
  /** Waits before read number `attempt` (1-based) while Entra replicates or recovers. */
  readonly settle: (attempt: number) => Promise<void>;
  /** How many settled reads (and the writes each plans) before giving up. */
  readonly settleAttempts: number;
};

const nonEmpty = <T>(xs: readonly T[]): NonEmptyArray<T> | undefined => {
  const [first, ...rest] = xs;
  return first === undefined ? undefined : [first, ...rest];
};

type PlanFault = { readonly kind: "faulted"; readonly faults: NonEmptyArray<OnboardingFault> } | { readonly kind: "failed"; readonly fault: DirectoryFault };

/** A Graph answer that may change by itself: no answer, a throttle, or an outage. */
const isPassing = (fault: DirectoryFault): boolean =>
  fault.kind === "unreachable" || (fault.kind === "refused" && (fault.status === 429 || fault.status >= 500));

/** Statuses Entra answers a write while it replicates an object a moment old. */
const REPLICATION_LAG = new Set([400, 404, 409, 412]);

/** A refused or lost write that reading and planning again may resolve. */
const isReconcilable = (fault: DirectoryFault): boolean => isPassing(fault) || (fault.kind === "refused" && REPLICATION_LAG.has(fault.status));

/** Read the directory and plan against it, reading again after a passing fault. */
const planNow = async (deps: OnboardingDeps, target: OnboardingTarget): Promise<Result<readonly OnboardingChange[], PlanFault>> => {
  let observed = await deps.directory.observe(target);
  for (let attempt = 1; !observed.ok && isPassing(observed.error) && attempt <= deps.settleAttempts; attempt++) {
    await deps.settle(attempt);
    observed = await deps.directory.observe(target);
  }
  if (!observed.ok) return err({ kind: "failed", fault: observed.error });
  const plan = planOnboarding(target, observed.value, deps.newScopeId());
  return plan.ok ? ok(plan.value) : err({ kind: "faulted", faults: plan.error });
};

const outcomeOfPlanFault = (fault: PlanFault, applied: readonly OnboardingChange[]): OnboardingOutcome =>
  fault.kind === "failed" ? { ...fault, applied } : fault;

/** Write the changes in order, up to the first that is not written. */
const writeAll = async (
  deps: OnboardingDeps,
  target: OnboardingTarget,
  changes: readonly OnboardingChange[],
): Promise<{ readonly written: readonly OnboardingChange[]; readonly fault: DirectoryFault | undefined }> => {
  const written: OnboardingChange[] = [];
  for (const change of changes) {
    const answer = await deps.directory.apply(target, change);
    if (!answer.ok) return { written, fault: answer.error };
    written.push(change);
  }
  return { written, fault: undefined };
};

/** Write `plan`, then read and plan again after each settle until Entra agrees, or the rounds run out. */
const applyUntilAgreed = async (deps: OnboardingDeps, target: OnboardingTarget, plan: NonEmptyArray<OnboardingChange>): Promise<OnboardingOutcome> => {
  const applied: OnboardingChange[] = [];
  let next: NonEmptyArray<OnboardingChange> = plan;
  for (let round = 1; ; round++) {
    const { written, fault } = await writeAll(deps, target, next);
    applied.push(...written);
    if (fault !== undefined && !isReconcilable(fault)) return { kind: "failed", fault, applied };
    await deps.settle(round);
    const replanned = await planNow(deps, target);
    if (!replanned.ok) return outcomeOfPlanFault(replanned.error, applied);
    const remaining = nonEmpty(replanned.value);
    if (remaining === undefined) return { kind: "applied", plan: nonEmpty(applied) ?? plan };
    if (round >= deps.settleAttempts) {
      return fault === undefined ? { kind: "unsettled", applied, remaining } : { kind: "failed", fault, applied };
    }
    next = remaining;
  }
};

/** Onboard one agent: report its plan, or apply it until Entra agrees. */
export const onboardAgent =
  (deps: OnboardingDeps) =>
  async (target: OnboardingTarget, mode: OnboardingMode): Promise<OnboardingOutcome> => {
    const planned = await planNow(deps, target);
    if (!planned.ok) return outcomeOfPlanFault(planned.error, []);
    const plan = nonEmpty(planned.value);
    if (plan === undefined) return { kind: "converged" };
    return mode === "check" ? { kind: "drifted", plan } : applyUntilAgreed(deps, target, plan);
  };

// ── The command ──────────────────────────────────────────────────────────────

/** What the command reads and writes, all of it injected. */
export type OnboardCommandIo = {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The Azure CLI's Graph token for `tenant`, or why there is none. Used when GRAPH_ACCESS_TOKEN is unset. */
  readonly azureCliToken: (tenant: EntraTenantId) => Promise<Result<string, string>>;
  readonly directoryFor: (token: string) => EntraOnboardingDirectory;
  readonly newScopeId: () => string;
  readonly settle: (attempt: number) => Promise<void>;
  readonly settleAttempts: number;
  /** The capability catalog the host boots with; the code catalog when unset (an embedder passes its own). */
  readonly catalog?: unknown;
};

/** The targets the command asks for, read from the host's configuration, or the exit code 2 after saying why. */
const targetsFor = (io: OnboardCommandIo, command: Extract<OnboardCommand, { kind: "onboard" }>): Result<NonEmptyArray<OnboardingTarget>, 2> => {
  const config = parseOnboardingConfig(io.env);
  if (!config.ok) return refuse(io, [formatHostError(config.error)]);
  const catalog = loadCapabilityCatalog(io.catalog ?? CAPABILITY_CATALOG, config.value.CAPABILITY_AUTHORITY);
  if (!catalog.ok) return refuse(io, [formatHostError(catalog.error)]);
  const targets = onboardingTargetsOf(config.value, catalog.value, command.selection, command.intent);
  return targets.ok ? targets : refuse(io, targets.error.map(describeRefusal));
};

/** The admin token: GRAPH_ACCESS_TOKEN, else the Azure CLI's, checked against the tenant. Never written anywhere. */
const adminTokenFor = async (io: OnboardCommandIo, tenant: EntraTenantId): Promise<Result<string, 2>> => {
  const given = io.env["GRAPH_ACCESS_TOKEN"]?.trim();
  const token = given !== undefined && given !== "" ? ok(given) : await io.azureCliToken(tenant);
  if (!token.ok) return refuse(io, [token.error]);
  const checked = checkAdminToken(token.value, tenant);
  return checked.ok ? token : refuse(io, [describeAdminTokenRefusal(checked.error)]);
};

const refuse = (io: OnboardCommandIo, lines: readonly string[]): Result<never, 2> => {
  for (const line of lines) io.err(`fugue-onboard-agent: ${line}`);
  return err(2);
};

/**
 * Run `fugue-onboard-agent` with the host's environment: parse the arguments
 * and the configuration, read each target, then onboard the agents one by
 * one, reporting each. Answers the exit code.
 */
export const runOnboardCommand = async (io: OnboardCommandIo): Promise<0 | 1 | 2 | 3> => {
  const command = parseOnboardArgs(io.argv);
  if (!command.ok) {
    io.err(`fugue-onboard-agent: ${command.error}`);
    io.err(USAGE);
    return 2;
  }
  if (command.value.kind === "help") {
    io.out(USAGE);
    return 0;
  }
  const targets = targetsFor(io, command.value);
  if (!targets.ok) return targets.error;
  const token = await adminTokenFor(io, targets.value[0].tenant);
  if (!token.ok) return token.error;
  const onboard = onboardAgent({ directory: io.directoryFor(token.value), newScopeId: io.newScopeId, settle: io.settle, settleAttempts: io.settleAttempts });
  const outcomes: OnboardingOutcome[] = [];
  for (const target of targets.value) {
    const outcome = await onboard(target, command.value.mode);
    for (const line of reportLines(target, outcome)) io.out(line);
    outcomes.push(outcome);
  }
  return exitCodeOf(outcomes);
};
