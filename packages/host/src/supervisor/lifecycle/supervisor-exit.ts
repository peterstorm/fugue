/**
 * Pure reconciliation of who collected the supervisor's exit status, for the
 * PID-1 thin-init (AD-2, ADR-0065).
 *
 * PID 1 has two waiters for the supervisor: Bun's `proc.exited` and the zombie
 * reaper's `waitpid(-1, WNOHANG)`, which cannot exclude a pid. When the reaper
 * wins, Bun's wait rejects with ECHILD (proven by
 * `__tests__/supervisor/lifecycle/init-owned-exit-harness.ts`); unreconciled, that
 * rejection killed PID 1 and with it every live worker. The reaper therefore
 * records the raw status of every pid the adapter owns a handle for, and a
 * rejected owner wait recovers the status from that record. This module decodes
 * statuses and decides the exit; the adapter only records, awaits and logs.
 */

import { match } from "ts-pattern";

/**
 * The synthetic exit code for a supervisor that ended abnormally without a
 * real status (a fork failure, an unaccounted wait). The supervise loop counts
 * it against the crash-loop budget like any crash.
 */
export const ABNORMAL_SUPERVISOR_EXIT = -1;

/**
 * What a log line about a supervisor's exit reports, carried in its `event`
 * field: every such line of the supervise loop and of the adapter has one.
 * Whoever acts on those lines (an alert, the lifecycle harnesses) reads the
 * field, so the wording beside it stays free to change.
 */
export type SupervisorExitEvent =
  /** The supervise loop restarts the supervisor, within its budget. */
  | "supervisor-restarting"
  /** The supervise loop gives up: the crash-loop budget is spent. */
  | "supervisor-crash-loop"
  /** The supervisor was killed or failed while the pod was shutting down. */
  | "supervisor-shutdown-failed"
  /** The PID-1 reaper collected the exit before Bun's own wait did. */
  | "supervisor-exit-reaped"
  /** Bun's own wait failed; the reaper's recorded status stands. */
  | "supervisor-wait-failed"
  /** No waiter has the exit's status: it counts as an abnormal exit. */
  | "supervisor-exit-unaccounted";

/** `data` as the log fields of a line reporting `event`, which `data` cannot replace. */
export const supervisorExitLog = <E extends SupervisorExitEvent, D extends object>(
  event: E,
  data: D & { readonly event?: never },
): { readonly event: E } & D => ({ event, ...data });

/** How a child terminated, decoded from a raw POSIX wait status. */
export type ChildTermination =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: number }
  /** Stopped/continued statuses — never requested (no WUNTRACED/WCONTINUED), kept total. */
  | { readonly kind: "unrecognized"; readonly rawStatus: number };

/** The POSIX WIFSTOPPED low-7-bit marker; also the low bits of WIFCONTINUED's 0xffff. */
const STOPPED_MARKER = 0x7f;

/**
 * Decode a raw `waitpid` status with the POSIX macro semantics shared by Linux
 * (glibc, musl) and darwin: low 7 bits 0 → WIFEXITED (code in bits 8-15); low 7
 * bits a signal number → WIFSIGNALED.
 */
export const decodeWaitStatus = (rawStatus: number): ChildTermination => {
  const termSignal = rawStatus & 0x7f;
  if (termSignal === 0) return { kind: "exited", code: (rawStatus >> 8) & 0xff };
  if (termSignal !== STOPPED_MARKER) return { kind: "signaled", signal: termSignal };
  return { kind: "unrecognized", rawStatus };
};

/**
 * The exit code Bun's `proc.exited` would have resolved, so a recovered status is
 * indistinguishable from one Bun collected (`128 + signal`; SIGTERM → 143).
 */
export const exitCodeOf = (termination: ChildTermination): number =>
  match(termination)
    .with({ kind: "exited" }, ({ code }) => code)
    .with({ kind: "signaled" }, ({ signal }) => 128 + signal)
    .with({ kind: "unrecognized" }, () => ABNORMAL_SUPERVISOR_EXIT)
    .exhaustive();

/** What awaiting the owner's Bun handle (`proc.exited`) produced. */
export type OwnerWaitOutcome =
  | { readonly kind: "resolved"; readonly exitCode: number | null }
  /** The owner's wait saw ECHILD: some other waiter collected the pid first. */
  | { readonly kind: "already-reaped" }
  | { readonly kind: "wait-failed"; readonly diagnostic: string };

/** ECHILD means another waiter (in PID 1: the reaper) already collected the pid. */
export const classifyOwnerWaitRejection = (errno: string | undefined, diagnostic: string): OwnerWaitOutcome =>
  errno === "ECHILD" ? { kind: "already-reaped" } : { kind: "wait-failed", diagnostic };

/** An owner wait that did not resolve: ECHILD, or a genuine wait failure. */
export type OwnerWaitRejection = Exclude<OwnerWaitOutcome, { readonly kind: "resolved" }>;

/** Why no exit status could be attributed to the supervisor. */
export type UnaccountedCause =
  /** ECHILD, yet the PID-1 reaper recorded no status for the pid: an unknown waiter took it. */
  | { readonly kind: "echild-without-reap-record" }
  /** The owner's wait failed (not ECHILD) and the reaper recorded no status either. */
  | { readonly kind: "wait-failed"; readonly diagnostic: string };

/**
 * The supervisor's exit, attributed to the waiter that collected it. Only the
 * owner's variant stores an exit code (what Bun resolved); the others derive it
 * through `supervisorExitCode`, so no value can carry a code that disagrees with
 * its termination.
 */
export type SupervisorExit =
  | { readonly kind: "collected-by-owner"; readonly exitCode: number | null }
  /** The reaper's record stands; `ownerWait` is how the owner's own wait rejected (ECHILD, or a wait error kept for the log). */
  | { readonly kind: "collected-by-reaper"; readonly termination: ChildTermination; readonly ownerWait: OwnerWaitRejection }
  | { readonly kind: "unaccounted"; readonly cause: UnaccountedCause };

export const supervisorExitCode = (exit: SupervisorExit): number | null =>
  match(exit)
    .with({ kind: "collected-by-owner" }, ({ exitCode }) => exitCode)
    .with({ kind: "collected-by-reaper" }, ({ termination }) => exitCodeOf(termination))
    .with({ kind: "unaccounted" }, () => ABNORMAL_SUPERVISOR_EXIT)
    .exhaustive();

const unaccountedCauseOf = (rejection: OwnerWaitRejection): UnaccountedCause =>
  match(rejection)
    .with({ kind: "already-reaped" }, (): UnaccountedCause => ({ kind: "echild-without-reap-record" }))
    .with({ kind: "wait-failed" }, ({ diagnostic }): UnaccountedCause => ({ kind: "wait-failed", diagnostic }))
    .exhaustive();

/**
 * Decide the supervisor's exit from the owner's wait outcome and the reaper's
 * record (undefined when the reaper did not collect it). Total over both inputs,
 * so a wait failure never crashes PID 1. Any rejection with a record means the
 * reaper's status stands, whatever the errno.
 */
export const resolveSupervisorExit = (
  outcome: OwnerWaitOutcome,
  reaped: ChildTermination | undefined,
): SupervisorExit => {
  if (outcome.kind === "resolved") return { kind: "collected-by-owner", exitCode: outcome.exitCode };
  return reaped === undefined
    ? { kind: "unaccounted", cause: unaccountedCauseOf(outcome) }
    : { kind: "collected-by-reaper", termination: reaped, ownerWait: outcome };
};
