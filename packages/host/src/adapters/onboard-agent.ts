/**
 * Onboarding one agent (ADR-0109), the shell around the pure planner: read
 * what Entra holds, plan, and in apply mode write the plan and read again
 * until the plan is empty.
 *
 *   - check: nothing is written; a directory that disagrees is `drifted`,
 *     naming the plan. A delegating `--all` run only checks the agents it
 *     plans as offboarding: withdrawing a delegation takes `--offboard`.
 *   - apply: the plan is written in order. After it, and after any write
 *     that may have landed or may land shortly, the directory is read and
 *     planned again (reconcile, never retry blind): a lost answer, a
 *     throttle or an outage (429, 5xx), or Entra still replicating a scope
 *     just written and refusing a reference to it (400, 404, 409 or 412).
 *     Up to `settleAttempts` such rounds, each after a settle, until the plan
 *     is empty (`applied`). A write refused any other way stops this agent
 *     at once (`failed`, naming what was written); rounds run out with the
 *     plan still unwritten (`failed`) or written and not yet visible
 *     (`unsettled`). Every write is one of a plan made against a fresh read,
 *     so a change that landed is planned again only while a read lags it,
 *     and then its write sets what Entra already holds, or is refused as
 *     lag and reconciled. The scope id a creation names is drawn once per
 *     agent, so a creation planned again is the same creation. A write
 *     that may have landed without saying so (no answer, or a 5xx) is
 *     reported as `unanswered` until a fresh read shows Entra agreeing,
 *     which proves it (or a later write) landed; a change whose read before
 *     its write failed sent nothing.
 *
 * The command checks the admin token before each agent and reads the Azure
 * CLI's again, so a long --all run never starts an agent on a token about to
 * expire; a token GRAPH_ACCESS_TOKEN gives that expires mid-run stops the run
 * before the next agent, naming the agents not reached.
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
  describeArgsRefusal,
  describeAzureCliFault,
  exitCodeOf,
  parseOnboardArgs,
  reportLines,
  USAGE,
  type AzureCliFault,
  type GraphAdminToken,
  type OnboardCommand,
  type OnboardingMode,
  type OnboardingOutcome,
} from "../domain/onboard-agent-command.js";
import type { DirectoryFault, EntraOnboardingDirectory } from "../domain/port/entra-onboarding-directory.js";
import type { EntraPermissionId, EntraTenantId, NonEmptyArray } from "../domain/run-authority-contract.js";

export type OnboardingDeps = {
  readonly directory: EntraOnboardingDirectory;
  /** A fresh scope id, drawn once per agent and used only when its audience exposes no scope with the target's value yet. */
  readonly newScopeId: () => EntraPermissionId;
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

/** A change's identity: two plans name the same change with equal values. */
const keyOf = (change: OnboardingChange): string => JSON.stringify(change);

/** Each change once, in the order first written: a change written again after a lagging read is one change. */
const distinct = (changes: readonly OnboardingChange[]): readonly OnboardingChange[] => {
  const seen = new Set<string>();
  return changes.filter((change) => {
    const key = keyOf(change);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** What this run sent so far: each change Graph confirmed, and each it sent whose answer was lost and that no later write confirmed. */
type Sent = { readonly applied: readonly OnboardingChange[]; readonly unanswered: readonly OnboardingChange[] };

/** `distinct`, keeping the guarantee that something was written. */
const distinctNonEmpty = ([first, ...rest]: NonEmptyArray<OnboardingChange>): NonEmptyArray<OnboardingChange> => {
  const firstKey = keyOf(first);
  return [first, ...distinct(rest).filter((change) => keyOf(change) !== firstKey)];
};

const concat = <T>(before: readonly T[], last: NonEmptyArray<T>): NonEmptyArray<T> => {
  const [head, ...tail] = before;
  return head === undefined ? last : [head, ...tail, ...last];
};

const sentOf = (confirmed: readonly OnboardingChange[], lost: readonly OnboardingChange[]): Sent => {
  const keys = new Set(confirmed.map(keyOf));
  return { applied: distinct(confirmed), unanswered: distinct(lost).filter((change) => !keys.has(keyOf(change))) };
};

/** A write Graph did not clearly answer, which may have landed: no answer, or a 5xx (a gateway timeout often lands). A failed read first sent nothing. */
const mayHaveLanded = (fault: DirectoryFault): boolean =>
  fault.kind !== "unreadable" && fault.request === "write" && (fault.kind === "unreachable" || fault.status >= 500);

/** A Graph answer that may change by itself: no answer, a throttle, or an outage. */
const isPassing = (fault: DirectoryFault): boolean =>
  fault.kind === "unreachable" || (fault.kind === "refused" && (fault.status === 429 || fault.status >= 500));

/** Statuses Entra answers a write while it replicates an object a moment old. */
const REPLICATION_LAG = new Set([400, 404, 409, 412]);

/** A refused or lost write that reading and planning again may resolve. */
const isReconcilable = (fault: DirectoryFault): boolean => isPassing(fault) || (fault.kind === "refused" && REPLICATION_LAG.has(fault.status));

/** Read the directory and plan against it, reading again after a passing fault. */
const planNow = async (deps: OnboardingDeps, target: OnboardingTarget, scopeId: EntraPermissionId): Promise<Result<readonly OnboardingChange[], PlanFault>> => {
  let observed = await deps.directory.observe(target);
  for (let attempt = 1; !observed.ok && isPassing(observed.error) && attempt <= deps.settleAttempts; attempt++) {
    await deps.settle(attempt);
    observed = await deps.directory.observe(target);
  }
  if (!observed.ok) return err({ kind: "failed", fault: observed.error });
  const plan = planOnboarding(target, observed.value, scopeId);
  return plan.ok ? ok(plan.value) : err({ kind: "faulted", faults: plan.error });
};

const outcomeOfPlanFault = (fault: PlanFault, sent: Sent): OnboardingOutcome => ({ ...fault, ...sent });

/** The changes written in order, up to the first that is not, and that one with its fault. */
type Written = {
  readonly written: readonly OnboardingChange[];
  readonly stopped: { readonly change: OnboardingChange; readonly fault: DirectoryFault } | undefined;
};

const writeAll = async (deps: OnboardingDeps, target: OnboardingTarget, changes: readonly OnboardingChange[]): Promise<Written> => {
  const written: OnboardingChange[] = [];
  for (const change of changes) {
    const answer = await deps.directory.apply(target, change);
    if (!answer.ok) return { written, stopped: { change, fault: answer.error } };
    written.push(change);
  }
  return { written, stopped: undefined };
};

/** Write `plan`, then read and plan again after each settle until Entra agrees, or the rounds run out. */
const applyUntilAgreed = async (
  deps: OnboardingDeps,
  target: OnboardingTarget,
  scopeId: EntraPermissionId,
  plan: NonEmptyArray<OnboardingChange>,
): Promise<OnboardingOutcome> => {
  let confirmed: readonly OnboardingChange[] = [];
  let lost: readonly OnboardingChange[] = [];
  let next: NonEmptyArray<OnboardingChange> = plan;
  for (let round = 1; ; round++) {
    const before = confirmed;
    const { written, stopped } = await writeAll(deps, target, next);
    confirmed = [...before, ...written];
    if (stopped !== undefined && mayHaveLanded(stopped.fault)) lost = [...lost, stopped.change];
    if (stopped !== undefined && !isReconcilable(stopped.fault)) return { kind: "failed", fault: stopped.fault, ...sentOf(confirmed, lost) };
    await deps.settle(round);
    const replanned = await planNow(deps, target, scopeId);
    if (!replanned.ok) return outcomeOfPlanFault(replanned.error, sentOf(confirmed, lost));
    const remaining = nonEmpty(replanned.value);
    if (remaining === undefined) {
      // Entra agrees: every change sent landed, or a later write did its work.
      const applied = nonEmpty(distinct([...confirmed, ...lost]));
      return applied === undefined ? { kind: "converged" } : { kind: "applied", applied };
    }
    if (round >= deps.settleAttempts) {
      const sent = sentOf(confirmed, lost);
      if (stopped !== undefined) return { kind: "failed", fault: stopped.fault, ...sent };
      // No change stopped this round, so every change of `next` was written and confirmed.
      return { kind: "unsettled", applied: distinctNonEmpty(concat(before, next)), unanswered: sent.unanswered, remaining };
    }
    next = remaining;
  }
};

/** Onboard one agent: report its plan, or apply it until Entra agrees. */
export const onboardAgent =
  (deps: OnboardingDeps) =>
  async (target: OnboardingTarget, mode: OnboardingMode): Promise<OnboardingOutcome> => {
    const scopeId = deps.newScopeId();
    const planned = await planNow(deps, target, scopeId);
    if (!planned.ok) return outcomeOfPlanFault(planned.error, { applied: [], unanswered: [] });
    const plan = nonEmpty(planned.value);
    if (plan === undefined) return { kind: "converged" };
    return mode === "check" ? { kind: "drifted", plan } : applyUntilAgreed(deps, target, scopeId, plan);
  };

// ── The command ──────────────────────────────────────────────────────────────

/** What the command reads and writes, all of it injected. */
export type OnboardCommandIo = {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The Azure CLI's Graph token for `tenant`, or why there is none. Used when GRAPH_ACCESS_TOKEN is unset. */
  readonly azureCliToken: (tenant: EntraTenantId) => Promise<Result<string, AzureCliFault>>;
  readonly directoryFor: (token: GraphAdminToken) => EntraOnboardingDirectory;
  readonly now: () => Date;
  readonly newScopeId: () => EntraPermissionId;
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

/** The admin token: GRAPH_ACCESS_TOKEN, else the Azure CLI's (read afresh each call), checked against the tenant and its expiry. Never written anywhere. */
const adminTokenFor = async (io: OnboardCommandIo, tenant: EntraTenantId): Promise<Result<GraphAdminToken, 2>> => {
  const given = io.env["GRAPH_ACCESS_TOKEN"]?.trim();
  const token = given !== undefined && given !== "" ? ok(given) : await io.azureCliToken(tenant);
  if (!token.ok) return refuse(io, [describeAzureCliFault(token.error, tenant)]);
  const checked = checkAdminToken(token.value, tenant, io.now());
  return checked.ok ? checked : refuse(io, [describeAdminTokenRefusal(checked.error)]);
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
    io.err(`fugue-onboard-agent: ${describeArgsRefusal(command.error)}`);
    io.err(USAGE);
    return 2;
  }
  if (command.value.kind === "help") {
    io.out(USAGE);
    return 0;
  }
  const targets = targetsFor(io, command.value);
  if (!targets.ok) return targets.error;
  const outcomes: OnboardingOutcome[] = [];
  for (const [i, target] of targets.value.entries()) {
    // Checked before each agent, so none starts on a token about to expire.
    const token = await adminTokenFor(io, target.tenant);
    if (!token.ok) {
      const unreached = targets.value.slice(i).map((t) => t.agent);
      if (i > 0) io.err(`fugue-onboard-agent: not run: ${unreached.join(", ")}`);
      return exitCodeOf(outcomes) === 1 ? 1 : token.error;
    }
    const onboard = onboardAgent({ directory: io.directoryFor(token.value), newScopeId: io.newScopeId, settle: io.settle, settleAttempts: io.settleAttempts });
    // A delegating run reaches an offboarding target only through --all: it checks it, and leaves withdrawing to --offboard.
    const mode: OnboardingMode = command.value.intent === "delegate" && target.delegation.kind === "offboard" ? "check" : command.value.mode;
    const outcome = await onboard(target, mode);
    for (const line of reportLines(target, outcome)) io.out(line);
    outcomes.push(outcome);
  }
  return exitCodeOf(outcomes);
};
