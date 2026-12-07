/**
 * Bun.spawn-backed `InitProcessPort` — the IMPERATIVE SHELL for the PID-1
 * thin-init (AD-2). The supervise POLICY (crash-loop budget) is the PURE
 * `decideSupervisorRestart` in thin-init.ts; this adapter only does OS I/O:
 *
 *   - spawnSupervisor — `Bun.spawn(["bun","run", <main-supervisor.ts>])`; the
 *     supervise loop awaits its exit, reconciled across BOTH waiters (below).
 *   - reapZombies     — `waitpid(-1, …, WNOHANG)` loop (via `bun:ffi` → libc) that
 *     reaps the per-tenant WORKERS re-parented to PID 1 when a supervisor exits.
 *     Bun does NOT reap re-parented orphans, so PID 1 must — otherwise the pod
 *     leaks zombies AND the supervisor's `process.kill(pid, 0)` liveness probe
 *     reads a dead worker as ALIVE (a zombie still answers signal 0), wedging the
 *     tenant.
 *   - onSigchld       — installs a SIGCHLD handler driving `reapZombies`, plus a
 *     low-frequency interval as a delivery-quirk safety net.
 *
 * TWO WAITERS, ONE SUPERVISOR (the reaper/owner race):
 *   `waitpid(-1)` cannot exclude a pid, so the reaper ALSO collects the supervisor
 *   whenever it runs between the supervisor's exit and Bun's own per-pid wait. Bun's
 *   wait then fails with ECHILD and REJECTS `proc.exited` — it does NOT resolve it
 *   (reproduced ~1 in 60 runs of the PID-namespace harness under load; forced
 *   deterministically by
 *   `packages/host/src/__tests__/supervisor/lifecycle/init-owned-exit-harness.ts`).
 *   The adapter therefore keeps an `OwnedChildExits` record: every pid spawned
 *   through `Bun.spawn` is claimed, the reaper records the raw wait status of any
 *   claimed pid it collects, and the owner's rejected wait (ECHILD, or any other
 *   rejection when a status was recorded) is resolved from that record by the pure
 *   `resolveSupervisorExit` (supervisor-exit.ts). The reaper keeps reaping
 *   EVERY child, so the zombie-reaping guarantee is unchanged; the supervise loop
 *   always gets the real exit code and `spawnSupervisor().exited` never rejects.
 *
 * VALIDATED on real PID-namespace semantics (glibc box + oven/bun alpine/musl):
 *   - `waitpid(-1, WNOHANG)` reaps re-parented orphan workers → zero zombies.
 *   - `dlopen("libc.so.6")` resolves on BOTH glibc and the alpine Bun image; the
 *     musl/darwin candidate list covers other images/arches/dev machines.
 *
 * WHY FFI, not tini/dumb-init: keeps thin-init a single self-contained Bun binary
 * (AD-2: "thin-init IS PID 1") with no extra image dependency; the reap is a dozen
 * lines and is unit + integration tested. A real init would also work as a fallback
 * if a future base image ever lacks an FFI-loadable libc — in which case
 * construction FAILS FAST (see `resolveReaper`) rather than running a silent
 * non-reaping PID 1.
 */

import { probeErrorCode, safeErrorMessage } from "@fuguejs/framework";
import { cleanEnvRecord } from "./spawn-port.js";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import { match } from "ts-pattern";
import { logWithoutThrowing } from "../../hitl/diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import type { InitProcessPort } from "./thin-init.js";
import {
  ABNORMAL_SUPERVISOR_EXIT,
  classifyOwnerWaitRejection,
  decodeWaitStatus,
  resolveSupervisorExit,
  supervisorExitCode,
  type ChildTermination,
  type OwnerWaitOutcome,
  type SupervisorExit,
} from "./supervisor-exit.js";

// ── Pure: libc resolution candidates (testable without dlopen) ──────────────────

/** Map a Node `process.arch` to the musl shared-object arch token. */
export const muslArchName = (arch: string): string =>
  match(arch)
    .with("arm64", () => "aarch64")
    .with("x64", () => "x86_64")
    .otherwise((other) => other);

/**
 * PURE: the ordered list of libc shared objects to try for the `waitpid` symbol,
 * for a given `process.platform` / `process.arch`. `libc.so.6` (glibc) is first
 * because it resolves on Debian/Ubuntu AND the alpine Bun image; the musl names
 * cover bare-musl images, and the darwin names keep local `bun test` working on
 * macOS dev machines.
 */
export const libcCandidates = (platform: string, arch: string): readonly string[] => {
  if (platform === "darwin") {
    return ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib", "libc.dylib"];
  }
  const m = muslArchName(arch);
  return ["libc.so.6", `libc.musl-${m}.so.1`, `/lib/libc.musl-${m}.so.1`, `/lib/ld-musl-${m}.so.1`, "libc.so"];
};

// ── Reaper (impure: bun:ffi → libc waitpid) ─────────────────────────────────────

/** `waitpid` option: return immediately if no child has exited (non-blocking). */
const WNOHANG = 1;

/** A non-blocking zombie reaper: drains every currently-reapable child. */
type ReapFn = () => void;

/** Closed result of probing one libc candidate for a callable `waitpid`. */
export type ReaperLoadResult =
  | { readonly kind: "loaded"; readonly reaper: ReapFn }
  | { readonly kind: "failed"; readonly diagnostic: string };

const nativeLoadDiagnostic = (error: unknown): string => {
  let raw: string;
  try {
    raw = error instanceof Error ? error.message : String(error);
  } catch {
    raw = "<unprintable native-loader failure>";
  }
  return raw.replace(/\s+/g, " ").slice(0, 500);
};

/**
 * PURE drain loop for the reaper: invoke `reapOne` (one non-blocking `waitpid`)
 * until it reports nothing left to reap. `reapOne` returns the waitpid result:
 * r > 0 reaped a pid (keep draining a burst of coalesced exits); r === 0 children
 * exist but none have exited; r < 0 ECHILD / no children. Stops on r <= 0.
 *
 * NEVER THROWS: a throw from the underlying FFI call is caught and ends THIS drain
 * cycle, signaling the fault through `onFault` exactly once (the wiring counts
 * consecutive faults and escalates a persistent broken seam to an error log —
 * see `createBunInitProcessAdapter`). The reaper runs inside a SIGCHLD handler
 * AND an unref'd safety-net interval — an uncaught throw there would escape into
 * PID 1 (worst case: a bad reap takes out PID 1 from a signal handler). On a
 * fault we stop the cycle; the next SIGCHLD / the interval retries.
 *
 * EINTR: a `waitpid(-1, WNOHANG)` that returns -1 on EINTR (extremely rare —
 * WNOHANG does not block, so the interrupt window is tiny) is indistinguishable
 * from ECHILD here and breaks early. That defers the rest of that burst's reaps
 * to the next cycle, bounded by the safety-net interval — never a persistent
 * zombie leak.
 *
 * Exported so the multi-reap drain + the throw-safety are unit-testable without a
 * real PID namespace.
 */
export const drainReap = (reapOne: () => number, onFault?: () => void): void => {
  for (;;) {
    let r: number;
    try {
      r = reapOne();
    } catch {
      // FFI call-time fault — stop this cycle; SIGCHLD / the interval retries.
      // A transient fault is still invisible at the caller unless signaled:
      // `onFault` fires exactly once per broken cycle so the wiring can count
      // and escalate a PERSISTENTLY broken waitpid seam (a broken native seam
      // fails identically every cycle — without a signal, PID 1 leaks zombies
      // indefinitely with zero log line, defeating the "dead-worker-reads-as-alive"
      // invariant this module's header warns about).
      onFault?.();
      break;
    }
    if (r <= 0) break;
  }
};

/** Observers of one reap cycle, wired by the adapter. */
interface ReapHooks {
  /** A `waitpid` FFI call threw; fires once per broken cycle (see `drainReap`). */
  readonly onFault?: () => void;
  /** `waitpid` collected `pid` with this raw wait status (feeds `OwnedChildExits`). */
  readonly onReaped?: (pid: number, rawStatus: number) => void;
}

/**
 * Try to bind a reaper to libc's `waitpid` via ONE candidate shared object.
 * Failure retains a bounded one-line diagnostic so startup can explain why
 * every candidate was rejected. Injectable into `resolveReaper` so the pure
 * candidate-resolution loop and its fail-fast are unit-testable.
 */
const loadWaitpidReaper = (candidate: string, hooks: ReapHooks = {}): ReaperLoadResult => {
  try {
    const lib = dlopen(candidate, {
      waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    if (typeof lib.symbols.waitpid !== "function") {
      return { kind: "failed", diagnostic: "loaded library did not expose a callable waitpid symbol" };
    }
    // `status` MUST stay alive for the process lifetime (the kernel writes the
    // child's exit status into it); `ptr(status)` is recomputed each call so the
    // closure keeps `status` (and `lib`) referenced — never GC'd out from under a
    // live native pointer.
    const status = new Int32Array(1);
    // -1 = wait for ANY child (incl. re-parented orphans AND, when it wins the
    // race, the Bun-owned supervisor — hence `onReaped`). Drained (and made
    // throw-safe) by `drainReap`.
    const reapOne = (): number => {
      const pid = lib.symbols.waitpid(-1, ptr(status), WNOHANG) as number;
      if (pid > 0) hooks.onReaped?.(pid, status[0] ?? 0);
      return pid;
    };
    return { kind: "loaded", reaper: () => drainReap(reapOne, hooks.onFault) };
  } catch (error) {
    return { kind: "failed", diagnostic: nativeLoadDiagnostic(error) };
  }
};

/**
 * Resolve a non-blocking zombie-reaper by trying each candidate libc until one
 * provides `waitpid`. FAILS FAST (throws) if none does — a PID 1 that cannot reap
 * is more dangerous than one that refuses to start (zombie leak +
 * dead-worker-reads-as-alive). `load` is injectable so tests can drive the loop to
 * exhaustion and assert the throw without an unloadable real libc.
 */
export const resolveReaper = (
  candidates: readonly string[],
  load: (candidate: string) => ReaperLoadResult = loadWaitpidReaper,
): ReapFn => {
  const failures: string[] = [];
  for (const candidate of candidates) {
    const result = load(candidate);
    if (result.kind === "loaded") return result.reaper;
    failures.push(`${candidate}: ${result.diagnostic}`);
  }
  throw new Error(
    `[thin-init] could not load a libc exporting waitpid (PID 1 cannot reap zombies). Candidate failures: ${failures.join("; ")}`,
  );
};

// ── Pod-shutdown worker broadcast (PID-1 only; injected OS seams) ────────────────

/** OS seams for the worker-drain broadcast — injected so the PID-1-only path is testable. */
interface WorkerBroadcastSeams {
  /** This process's PID. The broadcast is a NO-OP unless this is 1 (genuine pod PID 1). */
  readonly selfPid: number;
  /** Enumerate `/proc` entries (pid dir names). MAY throw (no `/proc` / EACCES). */
  readonly enumerate: () => readonly string[];
  /** Send `sig` to `pid`. MAY throw (ESRCH gone / EPERM not permitted). */
  readonly kill: (pid: number, sig: "SIGTERM" | "SIGINT") => void;
  readonly logger?: LogPort;
}

/**
 * POD SHUTDOWN: broadcast `sig` to every per-tenant WORKER in the pod's PID
 * namespace so they drain gracefully (multi-tenant spec FR-017) — the supervisor deliberately does
 * NOT propagate shutdown to workers (AD-2), so PID 1 must, else they are
 * hard-SIGKILLed by namespace teardown. GUARDED on `selfPid === 1`: only as the
 * pod's genuine PID 1 (its own PID namespace) is enumerating + signalling every
 * process safe; as a normal child (tests/dev) it would signal UNRELATED host
 * processes.
 *
 * FULLY OBSERVABLE (this is the single most load-bearing action PID 1 takes on
 * shutdown):
 *   - a `/proc` enumeration failure is LOGGED at `error`, not swallowed — without
 *     the broadcast the caller's grace-timer `exit(0)` SIGKILLs the workers
 *     mid-drain, so a dropped broadcast MUST be diagnosable.
 *   - a summary (`enumerated`/`signalled`) is logged so a systematic EPERM that
 *     signals ZERO workers is distinguishable from a clean broadcast. Each per-pid
 *     `kill` failure is swallowed (the pid is gone / not ours) but counted.
 *
 * Never throws: it runs while PID 1 terminates, so every log goes through
 * `logWithoutThrowing` (stderr when the logger itself fails).
 *
 * Exported with injected seams so this PID-1-only path is unit-testable without a
 * real PID namespace (production passes `readdirSync("/proc")` + `process.kill`).
 */
export const broadcastSignalToWorkers = (sig: "SIGTERM" | "SIGINT", seams: WorkerBroadcastSeams): void => {
  if (seams.selfPid !== 1) return; // only safe as the pod's genuine PID 1
  let entries: readonly string[];
  try {
    entries = seams.enumerate();
  } catch (e) {
    logWithoutThrowing(
      seams.logger,
      "error",
      "[thin-init] pod shutdown: cannot enumerate /proc — workers will NOT receive the drain signal; the grace-timer exit will SIGKILL them mid-drain",
      { sig, error: safeErrorMessage(e) },
    );
    return;
  }
  let enumerated = 0;
  let signalled = 0;
  const failures: Array<{ readonly pid: number; readonly error: string }> = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === 1) continue; // never signal ourselves (PID 1 has no default disposition)
    enumerated++;
    try {
      seams.kill(pid, sig);
      signalled++;
    } catch (error) {
      // Best-effort broadcast continues, but retain pid + errno/message so a
      // missed drain is attributable rather than visible only as a count gap.
      failures.push({ pid, error: safeErrorMessage(error) });
    }
  }
  if (failures.length > 0) {
    logWithoutThrowing(seams.logger, "warn", "[thin-init] pod shutdown: worker drain signals failed", {
      sig,
      failures,
    });
  }
  logWithoutThrowing(seams.logger, "info", "[thin-init] pod shutdown: broadcast drain signal to workers", {
    sig,
    enumerated,
    signalled,
  });
};

// ── Owned-child exits: reconcile the reaper/owner race (see header) ─────────────

/** @internal Unique symbol for type-level branding: only `OwnedChildExits.claim` mints an `OwnedPid`. */
declare const __ownedPidBrand: unique symbol;

/**
 * A pid this adapter holds a granted claim on: the only key `release` accepts,
 * so a release can never name a pid that was not claimed through this record.
 */
export type OwnedPid = number & { readonly [__ownedPidBrand]: true };

/**
 * What `claim` answered: the claim was granted (with its `OwnedPid` token), or
 * refused because `pid` is still claimed by an earlier owner whose wait has not
 * settled. A refusal leaves the earlier claim, and any status already recorded
 * for it, untouched.
 */
export type OwnedChildClaim =
  | { readonly kind: "claimed"; readonly pid: OwnedPid }
  | { readonly kind: "already-claimed"; readonly pid: number };

/**
 * The exit statuses the PID-1 reaper collected on behalf of a pid this adapter
 * OWNS a `Bun.spawn` handle for. Only claimed pids are recorded, and each entry
 * leaves on `release`, so the record stays bounded by the live owned children
 * (re-parented workers the reaper collects are never stored). The lifecycle is
 * claim → (record) → release: `release` takes the token `claim` minted, and a
 * pid cannot be claimed again until that token is released.
 */
export interface OwnedChildExits {
  /** The adapter now owns a Bun handle for `pid` (call synchronously after spawn); refused while `pid` is still claimed. */
  readonly claim: (pid: number) => OwnedChildClaim;
  /** The reaper collected `pid`; kept only when `pid` is claimed. */
  readonly record: (pid: number, rawStatus: number) => void;
  /** The owner's wait settled: drop the claim, answering what the reaper recorded for it. */
  readonly release: (owned: OwnedPid) => OwnedChildRelease;
}

/**
 * What a settle found for its supervisor's pid: no claim held (no pid, a refused
 * claim, or a token already released), claimed with no reap recorded (the
 * owner's own wait collected it, or nobody has), or reaped by the PID-1 reaper
 * with its decoded termination.
 */
export type OwnedChildRelease =
  | { readonly kind: "not-claimed" }
  | { readonly kind: "pending" }
  | { readonly kind: "reaped"; readonly termination: ChildTermination };

const NOT_CLAIMED: OwnedChildRelease = { kind: "not-claimed" };
const PENDING: OwnedChildRelease = { kind: "pending" };

export const createOwnedChildExits = (): OwnedChildExits => {
  const owned = new Map<number, OwnedChildRelease>();
  return {
    claim: (pid) => {
      if (owned.has(pid)) return { kind: "already-claimed", pid };
      owned.set(pid, PENDING);
      // The one place an OwnedPid is minted: the claim was just granted.
      return { kind: "claimed", pid: pid as OwnedPid };
    },
    record: (pid, rawStatus) => {
      if (owned.has(pid)) owned.set(pid, { kind: "reaped", termination: decodeWaitStatus(rawStatus) });
    },
    release: (pid) => {
      const claimed = owned.get(pid) ?? NOT_CLAIMED;
      owned.delete(pid);
      return claimed;
    },
  };
};

/**
 * Observability for a supervisor exit the OWNER did not collect; the owner's own
 * exit is logged by the loop. Never throws: the settle it reports on must not
 * reject (see `settleSupervisorExit`).
 */
const reportSupervisorExit = (exit: SupervisorExit, pid: number | undefined, released: OwnedChildRelease, logger?: LogPort): void =>
  match(exit)
    .with({ kind: "collected-by-owner" }, () => undefined)
    .with({ kind: "collected-by-reaper" }, ({ termination, ownerWait }) => {
      const recovered = { pid, exitCode: supervisorExitCode(exit), termination };
      return match(ownerWait)
        .with({ kind: "already-reaped" }, () =>
          logWithoutThrowing(logger, "info", "[thin-init] supervisor exit collected by the PID-1 reaper; status recovered from its reap record", recovered),
        )
        .with({ kind: "wait-failed" }, ({ diagnostic }) =>
          logWithoutThrowing(logger, "error", "[thin-init] supervisor wait failed (not ECHILD); the PID-1 reaper's recorded status stands", {
            ...recovered,
            waitError: diagnostic,
          }),
        )
        .exhaustive();
    })
    .with({ kind: "unaccounted" }, ({ cause }) =>
      logWithoutThrowing(logger, "error", "[thin-init] supervisor exit status unaccounted; counting it as an abnormal exit", { pid, cause, claim: released.kind }),
    )
    .exhaustive();

/**
 * Settle the supervisor's exit across BOTH waiters: await the owner's Bun handle,
 * classify a rejection (ECHILD = already reaped), and resolve it against the
 * reaper's record for the claimed pid via the pure `resolveSupervisorExit`.
 * `claim` is what `OwnedChildExits.claim` answered for the supervisor's pid
 * (undefined when it had none); only a granted claim is released. NEVER
 * rejects — a rejected `exited` escaping the supervise loop would exit PID 1
 * and SIGKILL every live worker. Exported so the reconciliation is
 * unit-testable without a real race.
 */
export const settleSupervisorExit = async (
  exited: Promise<number | null>,
  claim: OwnedChildClaim | undefined,
  ownedExits: OwnedChildExits,
  logger?: LogPort,
): Promise<number | null> => {
  const outcome = await exited.then(
    (exitCode): OwnerWaitOutcome => ({ kind: "resolved", exitCode }),
    (error: unknown): OwnerWaitOutcome => {
      const probe = probeErrorCode(error);
      return classifyOwnerWaitRejection(probe.kind === "code" ? probe.code : undefined, safeErrorMessage(error));
    },
  );
  const released = claim?.kind === "claimed" ? ownedExits.release(claim.pid) : NOT_CLAIMED;
  const exit = resolveSupervisorExit(outcome, released.kind === "reaped" ? released.termination : undefined);
  reportSupervisorExit(exit, claim?.pid, released, logger);
  return supervisorExitCode(exit);
};

// ── Adapter ─────────────────────────────────────────────────────────────────────

/** What the adapter needs from a spawned supervisor: its pid + a promise of its exit code. */
interface SpawnedSupervisorProcess {
  readonly pid?: number;
  readonly exited: Promise<number | null>;
}

/**
 * Spawn seam: start the supervisor process. Injected so the SYNCHRONOUS fork-failure
 * path (`Bun.spawn` throwing on EAGAIN/ENOMEM/EMFILE/ENOENT) is unit-testable without
 * a real resource-exhaustion fork. Production defaults to `Bun.spawn`.
 */
type SpawnSupervisorFn = (
  command: readonly string[],
  options: { readonly env: Record<string, string>; readonly stdout: "inherit"; readonly stderr: "inherit" },
) => SpawnedSupervisorProcess;

interface BunInitAdapterConfig {
  /** Absolute path to the supervisor binary (`main-supervisor.ts`) to spawn. */
  readonly supervisorEntry: string;
  /** Env handed to the spawned supervisor. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Safety-net reap interval (ms) backing SIGCHLD. Default 30_000. */
  readonly reapIntervalMs?: number;
  /**
   * Spawn seam (injected for tests; production defaults to `Bun.spawn`). Lets the
   * fork-failure branch be exercised without a real resource-exhaustion fork.
   */
  readonly spawn?: SpawnSupervisorFn;
  /** Supervisor-signal seam; production delegates to `process.kill`. */
  readonly kill?: (pid: number, sig: "SIGTERM" | "SIGINT") => void;
}

/**
 * The concrete adapter the thin-init binary holds: the `InitProcessPort` the pure
 * `runThinInit` loop codes against, PLUS a `beginTermination` control seam the
 * binary's SIGTERM handler uses to forward shutdown to the current supervisor and
 * stop respawning (the loop is otherwise infinite).
 */
interface BunInitProcessAdapter extends InitProcessPort {
  /**
   * Pod shutdown: forward `sig` to the CURRENT supervisor child AND (when we are
   * actually PID 1) to every per-tenant WORKER in the pod so they drain gracefully
   * (multi-tenant spec FR-017) — the supervisor deliberately does NOT propagate shutdown to
   * workers (AD-2), so without this they would be hard-SIGKILLed by namespace
   * teardown. Latches a flag so the supervise loop PARKS instead of respawning;
   * the binary then `process.exit`s after a bounded grace.
   */
  readonly beginTermination: (sig: "SIGTERM" | "SIGINT") => void;
}

/**
 * Escalation policy for FFI reap faults, separated from the adapter so it is
 * unit-testable without a real FFI fault. A broken `waitpid` seam fails
 * identically on every cycle, so the first fault logs at error level, then every
 * 10th consecutive fault (SIGCHLD bursts can fire the reaper many times per
 * second — unthrottled per-fault logging would be spam). A fault-free cycle
 * resets the counter, so a transient fault followed by healthy reaping never
 * leaves the counter elevated. A persistently broken reaper must not leak
 * zombies with ZERO signal (a dead worker reads as alive — the invariant this
 * module's header warns about).
 */
export const createReapFaultEscalation = (
  logger?: LogPort,
): {
  readonly onFault: () => void;
  readonly runCycle: (cycle: () => void) => void;
} => {
  let consecutiveFaults = 0;
  return {
    onFault: (): void => {
      consecutiveFaults += 1;
      if (consecutiveFaults === 1 || consecutiveFaults % 10 === 0) {
        // Runs in drainReap's catch inside the SIGCHLD handler: a throwing logger must not escape it.
        logWithoutThrowing(
          logger,
          "error",
          "[thin-init] waitpid FFI fault — reap cycle stopped; zombies will accumulate until the next SIGCHLD/interval",
          { faultCount: consecutiveFaults },
        );
      }
    },
    runCycle: (cycle: () => void): void => {
      const before = consecutiveFaults;
      cycle();
      if (consecutiveFaults === before) consecutiveFaults = 0;
    },
  };
};

/**
 * Build the Bun.spawn-backed PID-1 adapter. Resolves the libc reaper eagerly so a
 * libc-resolution failure surfaces at startup (fail-fast), not on the first
 * orphaned worker.
 */
export const createBunInitProcessAdapter = (
  cfg: BunInitAdapterConfig,
  logger?: LogPort,
): BunInitProcessAdapter => {
  const reapFaults = createReapFaultEscalation(logger);
  const ownedExits = createOwnedChildExits();
  const rawReap = resolveReaper(libcCandidates(process.platform, process.arch), (candidate) =>
    loadWaitpidReaper(candidate, { onFault: reapFaults.onFault, onReaped: ownedExits.record }),
  );
  const reapZombies: ReapFn = () => reapFaults.runCycle(rawReap);
  const spawn: SpawnSupervisorFn = cfg.spawn ?? ((command, options) => Bun.spawn([...command], options));
  const killSupervisor = cfg.kill ?? ((pid: number, sig: "SIGTERM" | "SIGINT") => process.kill(pid, sig));
  let terminating = false;
  let currentPid: number | undefined;

  const buildEnv = (): Record<string, string> => cleanEnvRecord(cfg.env ?? process.env);

  return {
    spawnSupervisor: () => {
      if (terminating) {
        // Pod is shutting down — do NOT respawn. Park the loop on a promise that
        // never resolves; the binary's grace-timeout `process.exit` ends it (and
        // PID-namespace teardown SIGKILLs anything still running).
        return { exited: new Promise<number | null>(() => {}) };
      }
      let proc: SpawnedSupervisorProcess;
      try {
        // No custom process group: workers inherit PID 1's group and re-parent to
        // PID 1 (this process) on supervisor exit — they are NOT killed (AD-2).
        proc = spawn(["bun", "run", cfg.supervisorEntry], {
          env: buildEnv(),
          stdout: "inherit",
          stderr: "inherit",
        });
      } catch (e) {
        // A SYNCHRONOUS fork failure (EAGAIN/ENOMEM under memory pressure, EMFILE on
        // fd exhaustion, ENOENT if the entry vanished) is a supervisor NON-START, not
        // a PID-1 crash. Hand the supervise loop a synthetic failed exit (-1, the
        // signal/abnormal-exit convention) so `decideSupervisorRestart` applies the
        // crash-loop budget + the pod's give-up/grace-drain path — exactly as it does
        // for a supervisor that starts then crashes. Letting it THROW would escape the
        // loop to `main().catch` → `process.exit(1)`, tearing down the PID namespace and
        // SIGKILLing every live worker mid-flight with NO drain (AD-2/multi-tenant spec FR-019/FR-021
        // violated) — the worst outcome at precisely the moment (memory pressure) a
        // fork failure is most likely AND most likely to be transient/self-healing.
        // Clear `currentPid` so a subsequent `beginTermination` never signals a stale
        // pid. Logged at `error` (not swallowed): a non-start that burns restart budget
        // must be diagnosable.
        currentPid = undefined;
        logWithoutThrowing(logger, "error", "[thin-init] supervisor spawn failed; treating as a crash for the restart budget", {
          supervisorEntry: cfg.supervisorEntry,
          error: safeErrorMessage(e),
        });
        return { exited: Promise.resolve(ABNORMAL_SUPERVISOR_EXIT) };
      }
      // The supervisor STARTED: from here nothing may throw. A throw between the
      // claim and handing back `settleSupervisorExit` would strand the claim (a
      // later supervisor reusing the pid is then refused, its exit unaccounted)
      // and misread a running supervisor as a non-start; so the diagnostics
      // below are subordinate and never throw.
      const pid = typeof proc.pid === "number" ? proc.pid : undefined;
      currentPid = pid;
      // Claim BEFORE yielding to the event loop: the SIGCHLD-driven reaper only
      // runs from a later task, so it can never collect this pid unclaimed.
      const claim = pid === undefined ? undefined : ownedExits.claim(pid);
      if (claim?.kind === "already-claimed") {
        // Unreachable while each supervisor's wait settles before the next spawn;
        // if it ever happens, the earlier owner keeps its record and this exit
        // settles unowned (an ECHILD then counts as an abnormal exit).
        logWithoutThrowing(logger, "error", "[thin-init] supervisor pid still claimed by an earlier owner; its exit cannot be recovered from the reap record", { pid });
      }
      logWithoutThrowing(logger, "info", "[thin-init] supervisor spawned", { pid });
      return { exited: settleSupervisorExit(proc.exited, claim, ownedExits, logger) };
    },

    reapZombies,

    onSigchld: (handler) => {
      const onChld = (): void => handler();
      process.on("SIGCHLD", onChld);
      // SIGCHLD delivery to a JS runtime can be coalesced under bursts; a
      // low-frequency timer guarantees re-parented orphans are reaped within the
      // interval even if a SIGCHLD is dropped. `waitpid(-1, WNOHANG)` is a cheap
      // no-op when nothing is reapable. `unref` so it never holds the loop open.
      const timer = setInterval(handler, cfg.reapIntervalMs ?? 30_000);
      if (typeof timer.unref === "function") timer.unref();
      return () => {
        process.off("SIGCHLD", onChld);
        clearInterval(timer);
      };
    },

    beginTermination: (sig) => {
      terminating = true;
      // Signal the current supervisor explicitly. This is the ONLY drain signal it
      // gets on the non-PID-1 dev/test path (the broadcast below is skipped there);
      // when we ARE pid 1 the broadcast also re-signals it — benign, the
      // supervisor's drain handler is idempotent.
      if (currentPid !== undefined) {
        try {
          killSupervisor(currentPid, sig);
        } catch (error) {
          const code = probeErrorCode(error);
          // Only ESRCH proves the child is already gone. EPERM/EINVAL/runtime
          // faults mean the sole non-PID-1 drain signal was not delivered.
          if (!(code.kind === "code" && code.code === "ESRCH")) {
            const data = {
              pid: currentPid,
              sig,
              code: code.kind === "code" ? code.code : undefined,
              error: safeErrorMessage(error),
            };
            try {
              if (logger !== undefined) {
                logger.error("[thin-init] failed to signal supervisor during termination", data);
              } else {
                process.stderr.write(`[thin-init] failed to signal supervisor during termination: ${JSON.stringify(data)}\n`);
              }
            } catch {
              // Shutdown progression remains authoritative if diagnostics fail.
            }
          }
        }
      }
      // POD SHUTDOWN: broadcast to the per-tenant WORKERS so they drain too (PID-1
      // only; a /proc-read failure and the signalled count are logged, never
      // swallowed — a dropped broadcast means the grace-timer exit SIGKILLs them).
      broadcastSignalToWorkers(sig, {
        selfPid: process.pid,
        enumerate: () => readdirSync("/proc"),
        kill: (pid, s) => process.kill(pid, s),
        logger,
      });
    },
  };
};
