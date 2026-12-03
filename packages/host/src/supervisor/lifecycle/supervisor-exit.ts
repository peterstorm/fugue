/**
 * supervisor-exit — PURE reconciliation of WHO collected the supervisor's exit
 * status, for the PID-1 thin-init (AD-2, ADR-0065).
 *
 * THE RACE THIS MODULE SETTLES:
 *   PID 1 has TWO waiters for the supervisor it spawns. Bun's subprocess handle
 *   waits on its own child (`proc.exited`), and the PID-1 zombie reaper calls
 *   `waitpid(-1, WNOHANG)` on every SIGCHLD. `waitpid(-1)` cannot exclude a pid,
 *   so whenever the reaper runs between the supervisor's exit and Bun's own
 *   per-pid wait, the REAPER collects the supervisor. Bun's wait then fails with
 *   ECHILD and REJECTS `proc.exited` (proven deterministically by
 *   `packages/host/src/__tests__/supervisor/lifecycle/init-owned-exit-harness.ts`).
 *   Unreconciled, that rejection escaped the
 *   supervise loop to `main().catch → process.exit(1)`: PID 1 died and the
 *   namespace teardown SIGKILLed every live worker — the exact outcome AD-2
 *   exists to prevent.
 *
 * THE RESOLUTION:
 *   The reaper keeps reaping EVERY child (the zombie-reaping guarantee stays
 *   total), and RECORDS the raw wait status of any pid the adapter owns a Bun
 *   handle for. When the owner's wait rejects (ECHILD, or any other shape) and
 *   that record holds a status, the status is recovered from it: "already reaped
 *   by PID 1", not a failure. This module is
 *   the pure half — decoding a wait status and deciding the supervisor's exit
 *   from (owner outcome, reap record). The adapter shell only records, awaits
 *   and logs.
 */

import { match } from "ts-pattern";

/**
 * The synthetic exit code for a supervisor that ended abnormally without a
 * real status (a fork failure, an unaccounted wait). The supervise loop counts
 * it against the crash-loop budget like any crash.
 */
export const ABNORMAL_SUPERVISOR_EXIT = -1;

/** How a child terminated, decoded from a raw POSIX wait status. */
export type ChildTermination =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: number }
  /** Stopped/continued statuses — never requested (no WUNTRACED/WCONTINUED), kept total. */
  | { readonly kind: "unrecognized"; readonly rawStatus: number };

/** The POSIX WIFSTOPPED low-7-bit marker; also the low bits of WIFCONTINUED's 0xffff. */
const STOPPED_MARKER = 0x7f;

/**
 * PURE: decode a raw `waitpid` status with the POSIX macro semantics shared by
 * Linux (glibc, musl) and darwin: low 7 bits 0 → WIFEXITED, with the
 * WEXITSTATUS exit code in bits 8-15; low 7 bits a signal number → WIFSIGNALED.
 */
export const decodeWaitStatus = (rawStatus: number): ChildTermination => {
  const termSignal = rawStatus & 0x7f;
  if (termSignal === 0) return { kind: "exited", code: (rawStatus >> 8) & 0xff };
  if (termSignal !== STOPPED_MARKER) return { kind: "signaled", signal: termSignal };
  return { kind: "unrecognized", rawStatus };
};

/**
 * PURE: the exit code Bun's `proc.exited` would have resolved for this
 * termination, so a status recovered from the reap record is indistinguishable
 * from one Bun collected: the exit code itself, or `128 + signal` for a signal
 * death (Bun resolves a SIGTERM-killed child to 143).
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

/**
 * PURE: classify a rejected owner wait by its errno. ECHILD means the pid was
 * already collected by another waiter (in PID 1: the reaper); any other
 * rejection is a genuine wait failure.
 */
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

/** PURE: the exit code the supervise loop sees for this exit. */
export const supervisorExitCode = (exit: SupervisorExit): number | null =>
  match(exit)
    .with({ kind: "collected-by-owner" }, ({ exitCode }) => exitCode)
    .with({ kind: "collected-by-reaper" }, ({ termination }) => exitCodeOf(termination))
    .with({ kind: "unaccounted" }, () => ABNORMAL_SUPERVISOR_EXIT)
    .exhaustive();

/** The cause of an unaccounted exit: a rejected owner wait with no reap record. */
const unaccountedCauseOf = (rejection: OwnerWaitRejection): UnaccountedCause =>
  match(rejection)
    .with({ kind: "already-reaped" }, (): UnaccountedCause => ({ kind: "echild-without-reap-record" }))
    .with({ kind: "wait-failed" }, ({ diagnostic }): UnaccountedCause => ({ kind: "wait-failed", diagnostic }))
    .exhaustive();

/**
 * PURE: decide the supervisor's exit from the owner's wait outcome and the
 * PID-1 reaper's record for that pid (undefined when the reaper did not collect
 * it). Total over BOTH inputs: every pair yields an exit, so the supervise loop
 * always gets a code and never crashes PID 1 on a wait failure.
 *
 *   - resolved                  → the owner collected it; its code stands.
 *   - any rejection + record    → the reaper collected it; the recorded status
 *                                 stands, whatever the rejection's shape (ECHILD,
 *                                 or an unexpected errno kept beside it for the log).
 *   - already-reaped, no record → unaccounted (an unknown waiter): abnormal exit.
 *   - wait-failed, no record    → unaccounted (the wait itself failed): abnormal exit.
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
