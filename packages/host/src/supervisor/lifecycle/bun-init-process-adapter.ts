/**
 * Bun.spawn-backed `InitProcessPort` for the PID-1 thin-init (AD-2); the restart
 * policy is the pure `decideSupervisorRestart`.
 *
 *   - spawnSupervisor: `Bun.spawn` the supervisor; its exit is reconciled across
 *     both waiters (below).
 *   - reapZombies: a `waitpid(-1, WNOHANG)` loop via `bun:ffi`. Bun does not reap
 *     re-parented orphans, and a zombie answers signal 0, so an unreaped dead
 *     worker would read as alive and wedge its tenant.
 *   - onSigchld: a SIGCHLD handler plus a low-frequency safety-net interval.
 *
 * Two waiters: `waitpid(-1)` cannot exclude a pid, so the reaper sometimes
 * collects the supervisor and Bun's `proc.exited` rejects with ECHILD
 * (reproduced ~1 in 60 under load; forced by
 * `__tests__/supervisor/lifecycle/init-owned-exit-harness.ts`). `OwnedChildExits`
 * records the status of claimed pids the reaper collects and
 * `resolveSupervisorExit` recovers it, so `exited` never rejects.
 *
 * FFI rather than tini/dumb-init keeps thin-init one self-contained binary. A
 * base image without an FFI-loadable libc fails fast in `resolveReaper` rather
 * than run a silent non-reaping PID 1.
 */

import { probeErrorCode, safeErrorMessage } from "@fuguejs/framework";
import { cleanEnvRecord } from "./spawn-port.js";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import { match } from "ts-pattern";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import type { InitProcessPort, ReapOutcome } from "./thin-init.js";
import {
  ABNORMAL_SUPERVISOR_EXIT,
  classifyOwnerWaitRejection,
  decodeWaitStatus,
  resolveSupervisorExit,
  supervisorExitCode,
  supervisorExitLog,
  type ChildTermination,
  type OwnerWaitOutcome,
  type SupervisorExit,
} from "./supervisor-exit.js";

/** Map a Node `process.arch` to the musl shared-object arch token. */
export const muslArchName = (arch: string): string =>
  match(arch)
    .with("arm64", () => "aarch64")
    .with("x64", () => "x86_64")
    .otherwise((other) => other);

/**
 * `libc.so.6` first: it resolves on Debian/Ubuntu and the alpine Bun image. musl
 * names cover bare-musl images; darwin names keep local `bun test` working.
 */
export const libcCandidates = (platform: string, arch: string): readonly string[] => {
  if (platform === "darwin") {
    return ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib", "libc.dylib"];
  }
  const m = muslArchName(arch);
  return ["libc.so.6", `libc.musl-${m}.so.1`, `/lib/libc.musl-${m}.so.1`, `/lib/ld-musl-${m}.so.1`, "libc.so"];
};

const WNOHANG = 1;

type ReapFn = () => ReapOutcome;

export type ReaperLoadResult =
  | { readonly kind: "loaded"; readonly reaper: ReapFn }
  | { readonly kind: "failed"; readonly diagnostic: string };

const nativeLoadDiagnostic = (error: unknown): string => {
  let raw: string;
  try {
    raw = error instanceof Error ? error.message : String(error);
  } catch {
    // unread-failure: the loader diagnostic only needs a printable summary
    raw = "<unprintable native-loader failure>";
  }
  return raw.replace(/\s+/g, " ").slice(0, 500);
};

/**
 * Call `reapOne` (one non-blocking `waitpid`) until it returns 0 (children, none
 * exited) or less (ECHILD: no children); r > 0 drains a burst of coalesced exits.
 *
 * Never throws: it runs in a SIGCHLD handler, where a throw would take out PID 1.
 * An FFI fault ends the cycle and fires `onFault` once; the next SIGCHLD or the
 * interval retries. ECHILD is the only error `waitpid(-1, …, WNOHANG)` can return:
 * EINTR needs a blocking wait.
 */
export const drainReap = (reapOne: () => number, onFault?: () => void): ReapOutcome => {
  for (;;) {
    let r: number;
    try {
      r = reapOne();
    } catch {
      // unread-failure: any FFI fault is reported through onFault, not its text
      onFault?.();
      return "unknown";
    }
    if (r <= 0) return r === 0 ? "still-running" : "none-left";
  }
};

/** Observers of one reap cycle, wired by the adapter. */
interface ReapHooks {
  /** Fires once per broken cycle (see `drainReap`). */
  readonly onFault?: () => void;
  /** Feeds `OwnedChildExits`. */
  readonly onReaped?: (pid: number, rawStatus: number) => void;
}

/** A failure keeps a bounded one-line diagnostic so startup can explain every rejection. */
const loadWaitpidReaper = (candidate: string, hooks: ReapHooks = {}): ReaperLoadResult => {
  try {
    const lib = dlopen(candidate, {
      waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    if (typeof lib.symbols.waitpid !== "function") {
      return { kind: "failed", diagnostic: "loaded library did not expose a callable waitpid symbol" };
    }
    // The kernel writes into `status`; the closure keeps it (and `lib`) referenced
    // so it is never GC'd out from under a live native pointer.
    const status = new Int32Array(1);
    // -1: any child, including the Bun-owned supervisor when it wins the race.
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
 * Throws if no candidate provides `waitpid`: a PID 1 that cannot reap is more
 * dangerous than one that refuses to start.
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

interface WorkerBroadcastSeams {
  readonly selfPid: number;
  /** `/proc` entries; may throw. */
  readonly enumerate: () => readonly string[];
  /** May throw (ESRCH, EPERM). */
  readonly kill: (pid: number, sig: "SIGTERM" | "SIGINT") => void;
  readonly logger?: LogPort | undefined;
}

/**
 * Pod shutdown: signal every worker in the PID namespace so it drains
 * (multi-tenant spec FR-017); the supervisor does not propagate shutdown (AD-2),
 * so without this namespace teardown SIGKILLs them. Only when `selfPid === 1`:
 * as an ordinary child it would signal unrelated host processes.
 *
 * Fully observable, since a worker that misses the broadcast keeps running until
 * the grace timer kills it: an enumeration failure is an error log, and the
 * `enumerated`/`signalled` summary exposes a systematic EPERM. Never throws.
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
      // Keep pid + error so a missed drain is attributable, not just a count gap.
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

declare const __ownedPidBrand: unique symbol;

/** Minted only by `OwnedChildExits.claim`, so `release` cannot name an unclaimed pid. */
export type OwnedPid = number & { readonly [__ownedPidBrand]: true };

/** A refusal (an earlier owner's wait has not settled) leaves the earlier claim untouched. */
export type OwnedChildClaim =
  | { readonly kind: "claimed"; readonly pid: OwnedPid }
  | { readonly kind: "already-claimed"; readonly pid: number };

/**
 * Statuses the reaper collected for pids this adapter owns a `Bun.spawn` handle
 * for: claim → record → release. Only claimed pids are kept, so the record stays
 * bounded by the live owned children.
 */
export interface OwnedChildExits {
  /** The adapter now owns a Bun handle for `pid` (call synchronously after spawn); refused while `pid` is still claimed. */
  readonly claim: (pid: number) => OwnedChildClaim;
  /** The reaper collected `pid`; kept only when `pid` is claimed. */
  readonly record: (pid: number, rawStatus: number) => void;
  /** The owner's wait settled: drop the claim, answering what the reaper recorded for it. */
  readonly release: (owned: OwnedPid) => OwnedChildRelease;
}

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

/** Logs an exit the owner did not collect. Never throws. */
const reportSupervisorExit = (exit: SupervisorExit, pid: number | undefined, released: OwnedChildRelease, logger?: LogPort): void =>
  match(exit)
    .with({ kind: "collected-by-owner" }, () => undefined)
    .with({ kind: "collected-by-reaper" }, ({ termination, ownerWait }) => {
      const recovered = { pid, exitCode: supervisorExitCode(exit), termination };
      return match(ownerWait)
        .with({ kind: "already-reaped" }, () =>
          logWithoutThrowing(logger, "info", "[thin-init] supervisor exit collected by the PID-1 reaper; status recovered from its reap record", supervisorExitLog("supervisor-exit-reaped", recovered)),
        )
        .with({ kind: "wait-failed" }, ({ diagnostic }) =>
          logWithoutThrowing(logger, "error", "[thin-init] supervisor wait failed (not ECHILD); the PID-1 reaper's recorded status stands", supervisorExitLog("supervisor-wait-failed", {
            ...recovered,
            waitError: diagnostic,
          })),
        )
        .exhaustive();
    })
    .with({ kind: "unaccounted" }, ({ cause }) =>
      logWithoutThrowing(logger, "error", "[thin-init] supervisor exit status unaccounted; counting it as an abnormal exit", supervisorExitLog("supervisor-exit-unaccounted", { pid, cause, claim: released.kind })),
    )
    .exhaustive();

/**
 * Settle the supervisor's exit across both waiters. Never rejects: a rejected
 * `exited` escaping the supervise loop would exit PID 1 and kill every worker.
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

interface SpawnedSupervisorProcess {
  readonly pid?: number;
  readonly exited: Promise<number | null>;
}

type SpawnSupervisorFn = (
  command: readonly string[],
  options: { readonly env: Record<string, string>; readonly stdout: "inherit"; readonly stderr: "inherit" },
) => SpawnedSupervisorProcess;

interface BunInitAdapterConfig {
  readonly supervisorEntry: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Safety-net reap interval backing SIGCHLD. Default 30_000. */
  readonly reapIntervalMs?: number;
  readonly spawn?: SpawnSupervisorFn;
  readonly kill?: (pid: number, sig: "SIGTERM" | "SIGINT") => void;
}

interface BunInitProcessAdapter extends InitProcessPort {
  /**
   * Forward `sig` to the current supervisor and, as PID 1, to every worker. The
   * supervise loop then stops instead of respawning.
   */
  readonly beginTermination: (sig: "SIGTERM" | "SIGINT") => void;
}

/**
 * A broken `waitpid` fails every cycle and must not leak zombies silently, but
 * SIGCHLD bursts fire many cycles a second: log the first fault, then every 10th
 * consecutive one. A fault-free cycle resets the count.
 */
export const createReapFaultEscalation = (
  logger?: LogPort,
): {
  readonly onFault: () => void;
  readonly runCycle: <T>(cycle: () => T) => T;
} => {
  let consecutiveFaults = 0;
  return {
    onFault: (): void => {
      consecutiveFaults += 1;
      if (consecutiveFaults === 1 || consecutiveFaults % 10 === 0) {
        // Runs inside the SIGCHLD handler: a throwing logger must not escape.
        logWithoutThrowing(
          logger,
          "error",
          "[thin-init] waitpid FFI fault — reap cycle stopped; zombies will accumulate until the next SIGCHLD/interval",
          { faultCount: consecutiveFaults },
        );
      }
    },
    runCycle: (cycle) => {
      const before = consecutiveFaults;
      const outcome = cycle();
      if (consecutiveFaults === before) consecutiveFaults = 0;
      return outcome;
    },
  };
};

/** With no logger the failure still reaches stderr: off PID 1 it is the only drain signal. */
const reportSupervisorSignalFailure = (logger: LogPort | undefined, data: Record<string, unknown>): void => {
  try {
    if (logger !== undefined) {
      logger.error("[thin-init] failed to signal supervisor during termination", data);
    } else {
      process.stderr.write(`[thin-init] failed to signal supervisor during termination: ${JSON.stringify(data)}\n`);
    }
  } catch {
    // unread-failure: shutdown progression remains authoritative if diagnostics fail
  }
};

type KillFn = NonNullable<BunInitAdapterConfig["kill"]>;

/** Signal the supervisor. Never throws: a failure is reported, and shutdown goes on. */
const signalSupervisor = (kill: KillFn, pid: number, sig: "SIGTERM" | "SIGINT", logger?: LogPort): void => {
  try {
    kill(pid, sig);
  } catch (error) {
    const code = probeErrorCode(error);
    // Only ESRCH proves the child is already gone.
    if (code.kind === "code" && code.code === "ESRCH") return;
    reportSupervisorSignalFailure(logger, {
      pid,
      sig,
      code: code.kind === "code" ? code.code : undefined,
      error: safeErrorMessage(error),
    });
  }
};

/** Spawn the supervisor, or `undefined` (logged) when it could not be forked. */
const trySpawnSupervisor = (cfg: BunInitAdapterConfig, logger?: LogPort): SpawnedSupervisorProcess | undefined => {
  const spawn: SpawnSupervisorFn = cfg.spawn ?? ((command, options) => Bun.spawn([...command], options));
  try {
    // No custom process group: workers inherit PID 1's group and re-parent to
    // PID 1 (this process) on supervisor exit — they are NOT killed (AD-2).
    // The supervisor gets its env from process.env; a caller's .env must not add to it.
    return spawn(["bun", "--no-env-file", "run", cfg.supervisorEntry], {
      env: cleanEnvRecord(cfg.env ?? process.env),
      stdout: "inherit",
      stderr: "inherit",
    });
  } catch (e) {
    // A synchronous fork failure (EAGAIN/ENOMEM/EMFILE/ENOENT) is a non-start,
    // charged to the crash-loop budget like a crash. Throwing would exit PID 1
    // and kill every live worker without a drain (AD-2, multi-tenant spec
    // FR-019/FR-021), under exactly the memory pressure where the failure is
    // most likely transient.
    logWithoutThrowing(logger, "error", "[thin-init] supervisor spawn failed; treating as a crash for the restart budget", {
      supervisorEntry: cfg.supervisorEntry,
      error: safeErrorMessage(e),
    });
    return undefined;
  }
};

/**
 * Claim a spawned supervisor's pid and settle its exit. Nothing here may throw: a
 * throw would strand the claim and misread a running supervisor as a non-start.
 */
const superviseExit = (
  proc: SpawnedSupervisorProcess,
  pid: number | undefined,
  ownedExits: OwnedChildExits,
  logger?: LogPort,
): Promise<number | null> => {
  // Claim before yielding: the reaper runs only from a later task.
  const claim = pid === undefined ? undefined : ownedExits.claim(pid);
  if (claim?.kind === "already-claimed") {
    // Unreachable while each wait settles before the next spawn.
    logWithoutThrowing(logger, "error", "[thin-init] supervisor pid still claimed by an earlier owner; its exit cannot be recovered from the reap record", { pid });
  }
  logWithoutThrowing(logger, "info", "[thin-init] supervisor spawned", { pid });
  return settleSupervisorExit(proc.exited, claim, ownedExits, logger);
};

/** Run `handler` on every SIGCHLD and every `intervalMs`; the answer unsubscribes both. */
const subscribeSigchld = (handler: () => void, intervalMs: number): (() => void) => {
  const onChld = (): void => handler();
  process.on("SIGCHLD", onChld);
  // SIGCHLD can be coalesced under bursts; the timer bounds a dropped one.
  const timer = setInterval(handler, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => {
    process.off("SIGCHLD", onChld);
    clearInterval(timer);
  };
};

/** Resolves the reaper eagerly so a libc failure surfaces at startup, not on the first orphan. */
export const createBunInitProcessAdapter = (
  cfg: BunInitAdapterConfig,
  logger?: LogPort,
): BunInitProcessAdapter => {
  const reapFaults = createReapFaultEscalation(logger);
  const ownedExits = createOwnedChildExits();
  const rawReap = resolveReaper(libcCandidates(process.platform, process.arch), (candidate) =>
    loadWaitpidReaper(candidate, { onFault: reapFaults.onFault, onReaped: ownedExits.record }),
  );
  const kill: KillFn = cfg.kill ?? ((pid, sig) => process.kill(pid, sig));
  let terminating = false;
  let currentPid: number | undefined;

  return {
    spawnSupervisor: () => {
      const proc = trySpawnSupervisor(cfg, logger);
      currentPid = typeof proc?.pid === "number" ? proc.pid : undefined;
      return {
        exited: proc === undefined ? Promise.resolve(ABNORMAL_SUPERVISOR_EXIT) : superviseExit(proc, currentPid, ownedExits, logger),
      };
    },

    reapZombies: () => reapFaults.runCycle(rawReap),

    isTerminating: () => terminating,

    onSigchld: (handler) => subscribeSigchld(handler, cfg.reapIntervalMs ?? 30_000),

    beginTermination: (sig) => {
      terminating = true;
      // The only drain signal off PID 1; as PID 1 the broadcast re-signals it,
      // which the supervisor's idempotent drain handler tolerates.
      if (currentPid !== undefined) signalSupervisor(kill, currentPid, sig, logger);
      broadcastSignalToWorkers(sig, {
        selfPid: process.pid,
        enumerate: () => readdirSync("/proc"),
        kill: (pid, s) => process.kill(pid, s),
        logger,
      });
    },
  };
};
