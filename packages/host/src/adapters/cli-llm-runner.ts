/**
 * Subprocess execution shell for the CLI-backed LLM provider.
 *
 * Isolates every attempt in an ephemeral working directory (`withEphemeralRunDir`),
 * confines all staged files under `runDir` with mode `0o600` (`O_NOFOLLOW`),
 * spawns detached in its own process group, drains stdout/stderr concurrently up
 * to a hard cap with a bounded post-exit drain grace window, and terminates the
 * entire process group on timeout or caller cancellation.
 */

import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { probeErrorCode, safeErrorMessage } from "@fuguejs/framework";
import type { CliLaunchPlan, CliProcessOutcome } from "../domain/cli-llm-parse.js";

export const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const DEFAULT_CLI_DRAIN_GRACE_MS = 1_000;

export interface CliSpawnedProcess {
  readonly pid: number;
  readonly stdin: {
    readonly write: (data: string | Uint8Array) => number | Promise<number>;
    readonly end: () => number | void | Promise<number | void>;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

export interface KillGroupOptions {
  /** True once the process-group leader has exited and its PID may be reused. */
  readonly leaderExited?: boolean | undefined;
}

export interface CliProcessPort {
  readonly spawn: (opts: {
    readonly argv: readonly [string, ...string[]];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  }) => CliSpawnedProcess;
  readonly killProcessGroup: (
    pid: number,
    signal: "SIGTERM" | "SIGKILL",
    opts?: KillGroupOptions,
  ) => void;
}

export interface CliFsPort {
  readonly mkdtemp: (prefix: string) => Promise<string>;
  readonly mkdir: (dir: string) => Promise<void>;
  readonly writeFile: (filePath: string, content: string, mode: number) => Promise<void>;
  readonly rmDir: (dir: string) => Promise<void>;
}

export interface CliRunnerDeps {
  readonly process: CliProcessPort;
  readonly fs: CliFsPort;
  readonly killGraceMs?: number | undefined;
  readonly drainGraceMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly tmpDirPrefix?: string | undefined;
}

export interface RunCliOptions {
  readonly runDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** Real `CliProcessPort` backed by `Bun.spawn` (detached process group) and `process.kill`. */
export const createBunCliProcessPort = (): CliProcessPort => ({
  spawn: (opts) => {
    const proc = Bun.spawn([...opts.argv], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    return {
      pid: proc.pid,
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      exited: proc.exited,
    };
  },
  killProcessGroup: (pid, signal, opts) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // unread-failure: process group may already have exited (ESRCH) or lack group membership
      if (opts?.leaderExited) return;
      try {
        process.kill(pid, signal);
      } catch {
        // unread-failure: child already exited before the fallback signal arrived
      }
    }
  },
});

const STAGED_FILE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Real `CliFsPort` backed by `node:fs/promises`, refusing symlink writes via `O_NOFOLLOW`. */
export const createNodeCliFsPort = (): CliFsPort => ({
  mkdtemp: (prefix) => mkdtemp(prefix),
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  },
  writeFile: async (filePath, content, mode) => {
    const handle = await open(filePath, STAGED_FILE_FLAGS, mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
  },
  rmDir: (dir) => rm(dir, { recursive: true, force: true }),
});

export const createDefaultCliRunnerDeps = (): CliRunnerDeps => ({
  process: createBunCliProcessPort(),
  fs: createNodeCliFsPort(),
});

/** Run `fn` inside a freshly created temp directory and always delete it on exit. */
export const withEphemeralRunDir = async <T>(
  fs: CliFsPort,
  fn: (runDir: string) => Promise<T>,
  prefix: string = path.join(os.tmpdir(), "fugue-cli-llm-"),
): Promise<T> => {
  const runDir = await fs.mkdtemp(prefix);
  try {
    return await fn(runDir);
  } finally {
    try {
      await fs.rmDir(runDir);
    } catch {
      // unread-failure: best-effort cleanup of the ephemeral temp directory must not mask the call outcome
    }
  }
};

const toSpawnError = (error: unknown): Extract<CliProcessOutcome, { kind: "spawn-error" }> => {
  const probed = probeErrorCode(error);
  return {
    kind: "spawn-error",
    ...(probed.kind === "code" ? { code: probed.code } : {}),
    message: safeErrorMessage(error),
  };
};

const confineFilePath = (runDir: string, relPath: string): string | undefined => {
  if (relPath.length === 0 || relPath.includes("\0") || path.isAbsolute(relPath)) return undefined;
  const segments = relPath.split(/[\\/]/);
  if (segments.some((segment) => segment === "..")) return undefined;
  const root = path.resolve(runDir);
  const resolved = path.resolve(root, relPath);
  return resolved !== root && resolved.startsWith(`${root}${path.sep}`) ? resolved : undefined;
};

const stagePlanFiles = async (
  fs: CliFsPort,
  runDir: string,
  files: Readonly<Record<string, string>>,
): Promise<Extract<CliProcessOutcome, { kind: "spawn-error" }> | undefined> => {
  for (const [relPath, content] of Object.entries(files)) {
    const targetPath = confineFilePath(runDir, relPath);
    if (targetPath === undefined) {
      return { kind: "spawn-error", message: `Refused to stage CLI file outside runDir: ${relPath}` };
    }
    try {
      await fs.mkdir(path.dirname(targetPath));
      await fs.writeFile(targetPath, content, 0o600);
    } catch (error) {
      return toSpawnError(error);
    }
  }
  return undefined;
};

interface StreamDrain {
  readonly promise: Promise<{ readonly text: string; readonly truncated: boolean }>;
  readonly cancel: () => void;
}

const startStreamDrain = (stream: ReadableStream<Uint8Array>, maxBytes: number): StreamDrain => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let cancelled = false;

  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    reader.cancel().catch(() => {
      // unread-failure: cancelling an already-closed or errored pipe reader is a no-op
    });
  };

  const promise = (async () => {
    const chunks: string[] = [];
    let capturedBytes = 0;
    let truncated = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (truncated) continue;
        const buf = next.value;
        const remaining = maxBytes - capturedBytes;
        if (buf.byteLength <= remaining) {
          chunks.push(decoder.decode(buf, { stream: true }));
          capturedBytes += buf.byteLength;
        } else {
          if (remaining > 0) chunks.push(decoder.decode(buf.subarray(0, remaining), { stream: true }));
          capturedBytes = maxBytes;
          truncated = true;
        }
      }
    } catch {
      // unread-failure: an abrupt process-group kill may reset the pipe before EOF; keep captured output
    } finally {
      reader.releaseLock();
    }
    chunks.push(decoder.decode());
    return { text: chunks.join(""), truncated };
  })();

  return { promise, cancel };
};

const feedStdin = async (stdin: CliSpawnedProcess["stdin"], data: string): Promise<void> => {
  try {
    if (data.length > 0) await stdin.write(data);
    await stdin.end();
  } catch {
    // unread-failure: child may exit early and close stdin (EPIPE); stdout/stderr carry the real CLI diagnostic
  }
};

const spawnPlanProcess = (
  port: CliProcessPort,
  plan: CliLaunchPlan,
  runDir: string,
): { readonly ok: true; readonly proc: CliSpawnedProcess } | { readonly ok: false; readonly outcome: CliProcessOutcome } => {
  try {
    const proc = port.spawn({ argv: plan.argv, cwd: runDir, env: plan.env });
    return { ok: true, proc };
  } catch (error) {
    return { ok: false, outcome: toSpawnError(error) };
  }
};

type TerminationReason = "none" | "timed-out" | "aborted";

interface ProcessGuard {
  readonly reason: () => TerminationReason;
  readonly markLeaderExited: () => void;
  readonly cleanup: () => void;
}

const attachTerminationGuard = (
  pid: number,
  opts: RunCliOptions,
  port: CliProcessPort,
  killGraceMs: number,
  onForceDrain: () => void,
): ProcessGuard => {
  let state: TerminationReason = "none";
  let leaderExited = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const terminate = (reason: "timed-out" | "aborted"): void => {
    if (state !== "none") {
      if (reason === "aborted") state = "aborted";
      return;
    }
    state = reason;
    port.killProcessGroup(pid, "SIGTERM", { leaderExited });
    graceTimer = setTimeout(() => {
      port.killProcessGroup(pid, "SIGKILL", { leaderExited });
      onForceDrain();
    }, killGraceMs);
  };

  const timeoutTimer = setTimeout(() => terminate("timed-out"), opts.timeoutMs);
  const onAbort = (): void => terminate("aborted");
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();

  return {
    reason: () => state,
    markLeaderExited: () => {
      leaderExited = true;
      onForceDrain();
    },
    cleanup: () => {
      clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    },
  };
};

type ExitedResult =
  | { readonly ok: true; readonly exitCode: number }
  | { readonly ok: false; readonly outcome: Extract<CliProcessOutcome, { kind: "spawn-error" }> };

const awaitProcessExit = (
  exited: Promise<number>,
  onSettled: () => void,
): Promise<ExitedResult> =>
  exited.then(
    (exitCode): ExitedResult => {
      onSettled();
      return { ok: true, exitCode };
    },
    (error): ExitedResult => {
      onSettled();
      return { ok: false, outcome: toSpawnError(error) };
    },
  );

const createDrainController = (
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
  maxBytes: number,
  drainGraceMs: number,
): {
  readonly stdout: StreamDrain["promise"];
  readonly stderr: StreamDrain["promise"];
  readonly armGrace: () => void;
  readonly clearGrace: () => void;
} => {
  const stdoutDrain = startStreamDrain(stdout, maxBytes);
  const stderrDrain = startStreamDrain(stderr, maxBytes);
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    stdout: stdoutDrain.promise,
    stderr: stderrDrain.promise,
    armGrace: () => {
      if (drainTimer !== undefined) return;
      drainTimer = setTimeout(() => {
        stdoutDrain.cancel();
        stderrDrain.cancel();
      }, drainGraceMs);
    },
    clearGrace: () => {
      if (drainTimer !== undefined) clearTimeout(drainTimer);
    },
  };
};

/** Stage `plan.files`, execute `plan.argv` in `opts.runDir`, and return the bounded outcome. */
export const runCliLaunchPlan = async (
  plan: CliLaunchPlan,
  opts: RunCliOptions,
  deps: CliRunnerDeps,
): Promise<CliProcessOutcome> => {
  if (opts.signal?.aborted) return { kind: "aborted" };
  if (Object.keys(plan.files).length > 0) {
    const stageError = await stagePlanFiles(deps.fs, opts.runDir, plan.files);
    if (stageError !== undefined) return stageError;
    if (opts.signal?.aborted) return { kind: "aborted" };
  }

  const spawned = spawnPlanProcess(deps.process, plan, opts.runDir);
  if (!spawned.ok) return spawned.outcome;
  const { proc } = spawned;

  const drains = createDrainController(
    proc.stdout,
    proc.stderr,
    deps.maxOutputBytes ?? MAX_CLI_OUTPUT_BYTES,
    deps.drainGraceMs ?? DEFAULT_CLI_DRAIN_GRACE_MS,
  );
  const guard = attachTerminationGuard(
    proc.pid,
    opts,
    deps.process,
    deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    drains.armGrace,
  );
  try {
    const [exitedRes, stdoutRes, stderrRes] = await Promise.all([
      awaitProcessExit(proc.exited, guard.markLeaderExited),
      drains.stdout,
      drains.stderr,
      feedStdin(proc.stdin, plan.stdin),
    ]);
    const stopped = guard.reason();
    if (stopped === "aborted" || opts.signal?.aborted) return { kind: "aborted" };
    if (stopped === "timed-out") {
      return { kind: "timed-out", timeoutMs: opts.timeoutMs, stderr: stderrRes.text };
    }
    if (!exitedRes.ok) return exitedRes.outcome;
    return {
      kind: "exited",
      exitCode: exitedRes.exitCode,
      stdout: stdoutRes.text,
      stderr: stderrRes.text,
      stdoutTruncated: stdoutRes.truncated,
      stderrTruncated: stderrRes.truncated,
    };
  } finally {
    guard.cleanup();
    drains.clearGrace();
  }
};
