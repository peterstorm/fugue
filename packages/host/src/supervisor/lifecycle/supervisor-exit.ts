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
 *   handle for. When the owner's wait reports ECHILD, the status is recovered
 *   from that record: "already reaped by PID 1", not a failure. This module is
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

/** Why no exit status could be attributed to the supervisor. */
type UnaccountedCause =
  /** ECHILD, yet the PID-1 reaper recorded no status for the pid: an unknown waiter took it. */
  | { readonly kind: "echild-without-reap-record" }
  | { readonly kind: "wait-failed"; readonly diagnostic: string };

/** The supervisor's exit, attributed to the waiter that collected it. */
export type SupervisorExit =
  | { readonly kind: "collected-by-owner"; readonly exitCode: number | null }
  | { readonly kind: "collected-by-reaper"; readonly exitCode: number; readonly termination: ChildTermination }
  | { readonly kind: "unaccounted"; readonly exitCode: typeof ABNORMAL_SUPERVISOR_EXIT; readonly cause: UnaccountedCause };

/**
 * PURE: decide the supervisor's exit from the owner's wait outcome and the
 * PID-1 reaper's record for that pid (undefined when the reaper did not collect
 * it). Total: every outcome yields an exit code, so the supervise loop always
 * gets one and never crashes PID 1 on a wait failure.
 *
 *   - resolved                → the owner collected it; its code stands.
 *   - already-reaped + record → the reaper collected it; the recorded status stands.
 *   - already-reaped, none    → unaccounted (an unknown waiter): abnormal exit.
 *   - wait-failed             → unaccounted (the wait itself failed): abnormal exit.
 */
export const resolveSupervisorExit = (
  outcome: OwnerWaitOutcome,
  reaped: ChildTermination | undefined,
): SupervisorExit =>
  match(outcome)
    .with({ kind: "resolved" }, ({ exitCode }): SupervisorExit => ({ kind: "collected-by-owner", exitCode }))
    .with({ kind: "already-reaped" }, (): SupervisorExit =>
      reaped === undefined
        ? { kind: "unaccounted", exitCode: ABNORMAL_SUPERVISOR_EXIT, cause: { kind: "echild-without-reap-record" } }
        : { kind: "collected-by-reaper", exitCode: exitCodeOf(reaped), termination: reaped },
    )
    .with({ kind: "wait-failed" }, ({ diagnostic }): SupervisorExit => ({
      kind: "unaccounted",
      exitCode: ABNORMAL_SUPERVISOR_EXIT,
      cause: { kind: "wait-failed", diagnostic },
    }))
    .exhaustive();
