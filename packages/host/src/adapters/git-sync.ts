/**
 * `GitPort` adapters: raw `git` via Bun.spawn, and a dev-mode (`DAGS_LOCAL_PATH`)
 * adapter that hashes file mtimes and sizes in place of a SHA.
 *
 * @satisfies FR-001 — Poll git branch and detect new commits by comparing SHAs
 * @satisfies FR-005 — Run bun install if the lockfile (bun.lock / bun.lockb) changed between commits
 * @satisfies ADR-0034 — Raw git via Bun.spawn
 */

import { join } from "node:path";
import { ok, err, gitSha as brandGitSha, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { GitPort } from "../ports.js";

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * SIGTERM-to-SIGKILL grace for a timed-out child. The timeout error is never
 * gated on it; it only bounds background cleanup of a SIGTERM-ignoring child.
 */
const KILL_GRACE_MS = 2_000;

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Remove userinfo from URLs so credentials in a repository URL never reach errors, logs or API responses. */
export const sanitizeGitUrl = (value: string): string => {
  try {
    const parsed = new URL(value);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
    return value;
  } catch { // unread-failure: a non-URL value falls through to the userinfo-stripping pattern
    return value.replace(/(\/\/)[^/\s]+@/g, "$1");
  }
};

/** Strip URL userinfo from free text (git stderr may echo the remote URL). */
export const sanitizeGitText = (text: string): string =>
  text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s'"]+@/gi, "$1");

const failureOf = (result: SpawnResult): string =>
  sanitizeGitText(result.stderr || `exit code ${result.exitCode}`);

/**
 * SIGTERM → grace race → SIGKILL → stream drain, in the background. Best-effort:
 * the timeout error is already delivered, so a fault here is logged rather than
 * escaping as an unhandled rejection.
 *
 * @internal Exported for hostile child-exit promise regression tests. */
export const cleanupTimedOutChild = (
  terminate: () => void,
  forceKill: () => void,
  exited: Promise<number>,
  drainStreams: () => Promise<unknown>,
): void => {
  terminate();
  const settled = exited.catch((error) => {
    console.warn(
      `[git-sync] timed-out child exit wait failed; forcing SIGKILL: ${safeErrorMessage(error)}`,
    );
    forceKill();
    return "exit-wait-failed" as const;
  });
  void (async () => {
    try {
      const winner = await Promise.race([
        settled,
        new Promise<"grace">((resolve) =>
          setTimeout(() => resolve("grace"), KILL_GRACE_MS),
        ),
      ]);
      if (winner === "grace") forceKill();
      await drainStreams();
    } catch (e) {
      console.warn(`[git-sync] bounded cleanup of timed-out child failed (timeout error already delivered): ${e instanceof Error ? e.message : String(e)}`);
    }
  })();
};

const runBoundedProcess = async (
  command: readonly string[],
  cwd: string | undefined,
  timeoutMs: number,
): Promise<SpawnResult | "timeout"> => {
  // Own process group, so timeout cleanup also reaches descendants (git
  // transports, package managers) that would hold sockets or stdio open.
  const proc = Bun.spawn([...command], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const killProcessGroup = (signal: NodeJS.Signals = "SIGTERM"): void => {
    if (process.platform !== "win32") {
      try {
        process.kill(-proc.pid, signal);
        return;
      } catch { // unread-failure: the group may already be gone; fall back to the direct child
        // The group may already be gone; fall back to the direct child.
      }
    }
    try {
      proc.kill(signal);
    } catch { // unread-failure: timeout cleanup is best-effort and must preserve the typed timeout
      // Timeout cleanup is best-effort and must preserve the typed timeout.
    }
  };
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutId = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const result = await Promise.race([proc.exited, timeout]);
  const drainStreams = async (): Promise<readonly [string, string]> =>
    Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

  if (result === "timeout") {
    cleanupTimedOutChild(
      killProcessGroup,
      () => killProcessGroup("SIGKILL"),
      proc.exited,
      drainStreams,
    );
    return "timeout";
  }

  clearTimeout(timeoutId);
  const [stdout, stderr] = await drainStreams();
  return { exitCode: result, stdout: stdout.trim(), stderr: stderr.trim() };
};

const spawnGit = async (
  args: readonly string[],
  cwd?: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Result<SpawnResult, HostError>> => {
  try {
    const result = await runBoundedProcess(["git", ...args], cwd, timeoutMs);
    if (result === "timeout") {
      return err({
        kind: "git-timeout",
        operation: `git ${args.map(sanitizeGitUrl).join(" ")}`,
      });
    }
    return ok(result);
  } catch (e) {
    return err({
      kind: "git-spawn-failed",
      operation: `git ${args[0]}`,
      message: sanitizeGitText(e instanceof Error ? e.message : String(e)),
    });
  }
};

export const createBunGitAdapter = (timeoutMs: number = DEFAULT_TIMEOUT_MS): GitPort => ({
  clone: async (url, target, opts) => {
    const args: string[] = ["clone"];
    if (opts?.branch) args.push("--branch", opts.branch);
    if (opts?.depth) args.push("--depth", String(opts.depth));
    args.push(url, target);

    const result = await spawnGit(args, undefined, timeoutMs);
    if (!result.ok) return result;

    if (result.value.exitCode !== 0) {
      return err({
        kind: "git-clone-failed",
        url: sanitizeGitUrl(url),
        message: failureOf(result.value),
      });
    }

    return ok(undefined);
  },

  pull: async (repoPath) => {
    const result = await spawnGit(["pull", "--ff-only"], repoPath, timeoutMs);
    if (!result.ok) return result;

    if (result.value.exitCode !== 0) {
      return err({
        kind: "git-pull-failed",
        message: failureOf(result.value),
      });
    }

    return ok(undefined);
  },

  currentSha: async (repoPath) => {
    const result = await spawnGit(["rev-parse", "HEAD"], repoPath, timeoutMs);
    if (!result.ok) return result;

    if (result.value.exitCode !== 0) {
      return err({
        kind: "git-spawn-failed",
        operation: "rev-parse HEAD",
        message: failureOf(result.value),
      });
    }

    const sha = result.value.stdout;
    if (!sha || sha.length < 7 || /^0+$/.test(sha)) {
      return err({
        kind: "git-spawn-failed",
        operation: "rev-parse HEAD",
        message: `rev-parse returned invalid or empty SHA: "${sha}"`,
      });
    }

    return ok(brandGitSha(sha));
  },

  hasLockfileChanged: async (repoPath, fromSha, toSha) => {
    // Bun ≥1.2 writes the text `bun.lock`; older repos carry binary `bun.lockb`.
    const result = await spawnGit(
      ["diff", "--name-only", fromSha, toSha, "--", "bun.lock", "bun.lockb"],
      repoPath,
      timeoutMs,
    );
    if (!result.ok) return result;

    if (result.value.exitCode !== 0) {
      return err({
        kind: "git-pull-failed",
        message: `diff check failed: ${failureOf(result.value)}`,
      });
    }

    return ok(result.value.stdout.length > 0);
  },

  install: (repoPath) => runBunInstall(repoPath, timeoutMs),
});

/**
 * Dev mode: no clone/pull; `currentSha` is a djb2-like hash of mtimes and sizes.
 * A collision skips a sync — acceptable for dev; touch a .ts file to force one.
 */
export const createLocalGitAdapter = (): GitPort => ({
  clone: async () => ok(undefined),

  pull: async () => ok(undefined),

  currentSha: async (repoPath) => {
    try {
      const glob = new Bun.Glob("**/*.ts");
      let mtimeHash = 0;

      for await (const file of glob.scan({ cwd: repoPath })) {
        const stat = Bun.file(`${repoPath}/${file}`);
        const size = stat.size;
        const lastModified = stat.lastModified;
        mtimeHash = ((mtimeHash << 5) - mtimeHash + lastModified + size) | 0;
      }

      return ok(brandGitSha(Math.abs(mtimeHash).toString(16).padStart(8, "0")));
    } catch (e) {
      return err({
        kind: "git-pull-failed",
        message: `local mtime hash failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  },

  hasLockfileChanged: async () => ok(false),

  install: async () => ok(undefined),
});

/**
 * No `package.json` is a no-op success: a dependency-free dags repo must not
 * block startup on `bun install` erroring.
 *
 * @satisfies FR-005
 */
export const runBunInstall = async (
  cwd: string,
  timeoutMs: number = 60_000,
): Promise<Result<void, HostError>> => {
  try {
    if (!(await Bun.file(join(cwd, "package.json")).exists())) {
      return ok(undefined);
    }
    const result = await runBoundedProcess(
      ["bun", "install", "--frozen-lockfile"],
      cwd,
      timeoutMs,
    );
    if (result === "timeout") {
      return err({
        kind: "bun-install-failed",
        message: "bun install timed out",
      });
    }
    if (result.exitCode !== 0) {
      return err({
        kind: "bun-install-failed",
        message: failureOf(result),
      });
    }
    return ok(undefined);
  } catch (e) {
    return err({
      kind: "bun-install-failed",
      message: e instanceof Error ? e.message : String(e),
    });
  }
};
