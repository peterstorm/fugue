/**
 * Subprocess execution shell tests for `cli-llm-runner.ts` using object-literal
 * port fakes plus focused real-filesystem permission/symlink/cleanup tests.
 */

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CliLaunchPlan } from "../../domain/cli-llm-parse.js";
import {
  createBunCliProcessPort,
  createNodeCliFsPort,
  runCliLaunchPlan,
  withEphemeralRunDir,
} from "../cli-llm-runner.js";
import {
  codedError,
  createFakeFsPort,
  createFakeProcessPort,
  createFakeRunnerDeps,
  createHangingStream,
  createPullStream,
  makeDeferred,
  makeFakeSpawnedProcess,
} from "./cli-llm-test-helpers.js";

const ENCODER = new TextEncoder();

const basePlan = (overrides: Partial<CliLaunchPlan> = {}): CliLaunchPlan => ({
  argv: ["claude", "-p"],
  stdin: "hello prompt",
  env: { PATH: "/usr/bin" },
  files: {},
  ...overrides,
});

describe("withEphemeralRunDir", () => {
  it("creates and removes the temp directory on success, failure, and tolerates cleanup error", async () => {
    const fsState = createFakeFsPort();
    const out = await withEphemeralRunDir(fsState.fs, async (dir) => `used:${dir}`, "/tmp/test-");
    expect(out).toBe("used:/tmp/test-1");
    expect(fsState.createdDirs).toEqual(["/tmp/test-1"]);
    expect(fsState.removedDirs).toEqual(["/tmp/test-1"]);

    await expect(
      withEphemeralRunDir(
        fsState.fs,
        async () => {
          throw new Error("boom");
        },
        "/tmp/test-",
      ),
    ).rejects.toThrow("boom");
    expect(fsState.removedDirs).toEqual(["/tmp/test-1", "/tmp/test-2"]);

    const failingCleanup = createFakeFsPort({ failRmDir: true });
    expect(await withEphemeralRunDir(failingCleanup.fs, async () => "ok", "/tmp/test-")).toBe("ok");
    expect(failingCleanup.removedDirs).toEqual(["/tmp/test-1"]);
  });
});

describe("runCliLaunchPlan — staging, confinement, symlink safety, and real fs", () => {
  it("stages files with mode 0o600, feeds stdin, and returns stdout/stderr on exit", async () => {
    let writtenStdin: string[] = [];
    const { deps, fsState, spawns } = createFakeRunnerDeps(() => {
      const built = makeFakeSpawnedProcess({ exitCode: 0, stdout: "out-data", stderr: "err-data" });
      writtenStdin = built.stdinChunks;
      return built.proc;
    });

    const outcome = await withEphemeralRunDir(
      deps.fs,
      (runDir) =>
        runCliLaunchPlan(
          basePlan({ files: { "nested/schema.json": '{"type":"object"}' } }),
          { runDir, timeoutMs: 5_000 },
          deps,
        ),
      deps.tmpDirPrefix,
    );

    expect(outcome).toEqual({
      kind: "exited",
      exitCode: 0,
      stdout: "out-data",
      stderr: "err-data",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    expect(writtenStdin).toEqual(["hello prompt"]);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.cwd).toBe("/fake-tmp/fugue-cli-1");
    expect(fsState.writtenFiles).toEqual([
      { path: "/fake-tmp/fugue-cli-1/nested/schema.json", content: '{"type":"object"}', mode: 0o600 },
    ]);
    expect(fsState.removedDirs).toEqual(["/fake-tmp/fugue-cli-1"]);
  });

  it.each([
    "../escape.txt",
    "nested/../../escape.txt",
    "..\\escape.txt",
    ".",
    "./",
    "/etc/passwd",
    "",
    "bad\0file.json",
  ])("refuses path traversal or unsafe staged path %p before touching fs or spawning", async (badPath) => {
    const { deps, fsState, spawns } = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    const outcome = await runCliLaunchPlan(
      basePlan({ files: { [badPath]: "secret" } }),
      { runDir: "/fake-tmp/run1", timeoutMs: 5_000 },
      deps,
    );
    expect(outcome).toMatchObject({ kind: "spawn-error" });
    if (outcome.kind === "spawn-error") expect(outcome.message).toContain("outside runDir");
    expect(fsState.writtenFiles).toHaveLength(0);
    expect(spawns).toHaveLength(0);
  });

  it("writes real 0o600 files inside an ephemeral dir, deletes it on exit, and refuses symlink overwrites (O_NOFOLLOW)", async () => {
    const realFs = createNodeCliFsPort();
    let observedRunDir = "";
    let observedMode = 0;
    let observedContent = "";

    const procState = createFakeProcessPort((call) => {
      observedRunDir = call.cwd;
      const exited = (async () => {
        const filePath = path.join(call.cwd, "sub/settings.json");
        const st = await stat(filePath);
        observedMode = st.mode & 0o777;
        observedContent = await readFile(filePath, "utf8");
        return 0;
      })();
      return makeFakeSpawnedProcess({ exited }).proc;
    });

    const outcome = await withEphemeralRunDir(
      realFs,
      (runDir) =>
        runCliLaunchPlan(
          basePlan({ files: { "sub/settings.json": '{"isolated":true}' } }),
          { runDir, timeoutMs: 5_000 },
          { process: procState.process, fs: realFs },
        ),
      path.join(os.tmpdir(), "fugue-cli-runner-test-"),
    );

    expect(outcome.kind).toBe("exited");
    expect(observedMode).toBe(0o600);
    expect(observedContent).toBe('{"isolated":true}');
    expect(existsSync(observedRunDir)).toBe(false);

    // Pre-planted symlink must be refused without touching the symlink target.
    await withEphemeralRunDir(
      realFs,
      async (dir) => {
        const target = path.join(dir, "victim.txt");
        const link = path.join(dir, "staged.json");
        await writeFile(target, "original-content", "utf8");
        await symlink(target, link);

        let errCode: string | undefined;
        try {
          await realFs.writeFile(link, "overwritten", 0o600);
        } catch (error) {
          errCode = (error as { code?: string }).code;
        }
        expect(["EEXIST", "ELOOP"]).toContain(errCode ?? "");
        expect(await readFile(target, "utf8")).toBe("original-content");
      },
      path.join(os.tmpdir(), "fugue-cli-symlink-test-"),
    );
  });

  it("converts fs.mkdir, fs.writeFile, spawn, and proc.exited rejections into typed spawn-error outcomes", async () => {
    const mkdirFail = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc, {
      fsOpts: { onMkdir: () => { throw codedError("no space left", "ENOSPC"); } },
    });
    expect(
      await runCliLaunchPlan(basePlan({ files: { "a.json": "{}" } }), { runDir: "/fake-tmp/r", timeoutMs: 5_000 }, mkdirFail.deps),
    ).toEqual({ kind: "spawn-error", code: "ENOSPC", message: "no space left" });

    const writeFail = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc, {
      fsOpts: { onWriteFile: () => { throw codedError("read-only fs", "EROFS"); } },
    });
    expect(
      await runCliLaunchPlan(basePlan({ files: { "a.json": "{}" } }), { runDir: "/fake-tmp/r", timeoutMs: 5_000 }, writeFail.deps),
    ).toEqual({ kind: "spawn-error", code: "EROFS", message: "read-only fs" });

    const spawnFail = createFakeRunnerDeps(() => { throw codedError("spawn claude ENOENT", "ENOENT"); });
    const spawnOutcome = await withEphemeralRunDir(
      spawnFail.deps.fs,
      (runDir) => runCliLaunchPlan(basePlan(), { runDir, timeoutMs: 5_000 }, spawnFail.deps),
      spawnFail.deps.tmpDirPrefix,
    );
    expect(spawnOutcome).toEqual({ kind: "spawn-error", code: "ENOENT", message: "spawn claude ENOENT" });
    expect(spawnFail.fsState.removedDirs).toEqual(["/fake-tmp/fugue-cli-1"]);

    const exitedReject = createFakeRunnerDeps(() =>
      makeFakeSpawnedProcess({ exited: Promise.reject(codedError("waitpid failed", "ECHILD")) }).proc,
    );
    expect(
      await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/r", timeoutMs: 5_000 }, exitedReject.deps),
    ).toEqual({ kind: "spawn-error", code: "ECHILD", message: "waitpid failed" });
  });
});

describe("runCliLaunchPlan — timers, hung drains, abort races, EPIPE, and output cap", () => {
  it("sends SIGTERM then SIGKILL after killGraceMs on timeout, and cancels timers on clean or SIGTERM exit", async () => {
    const exited = makeDeferred<number>();
    const kills: Array<{ readonly pid: number; readonly signal: "SIGTERM" | "SIGKILL" }> = [];
    const timeoutOutcome = await runCliLaunchPlan(
      basePlan(),
      { runDir: "/fake-tmp/run-timeout", timeoutMs: 15 },
      {
        fs: createFakeFsPort().fs,
        killGraceMs: 15,
        process: {
          spawn: () => makeFakeSpawnedProcess({ pid: 7777, stderr: "hanging", exited: exited.promise }).proc,
          killProcessGroup: (pid, signal) => {
            kills.push({ pid, signal });
            if (signal === "SIGKILL") exited.resolve(137);
          },
        },
      },
    );
    expect(kills).toEqual([
      { pid: 7777, signal: "SIGTERM" },
      { pid: 7777, signal: "SIGKILL" },
    ]);
    expect(timeoutOutcome).toEqual({ kind: "timed-out", timeoutMs: 15, stderr: "hanging" });

    // Normal fast exit cancels timeoutTimer so killProcessGroup never fires after timeoutMs.
    const fast = createFakeRunnerDeps(() => makeFakeSpawnedProcess({ exitCode: 0 }).proc);
    expect(
      (await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/fast", timeoutMs: 15 }, fast.deps)).kind,
    ).toBe("exited");
    await Bun.sleep(30);
    expect(fast.kills).toEqual([]);

    // Fast exit on SIGTERM cancels graceTimer so SIGKILL never fires after killGraceMs.
    const termExited = makeDeferred<number>();
    const termKills: Array<{ readonly pid: number; readonly signal: "SIGTERM" | "SIGKILL" }> = [];
    await runCliLaunchPlan(
      basePlan(),
      { runDir: "/fake-tmp/term", timeoutMs: 10 },
      {
        fs: createFakeFsPort().fs,
        killGraceMs: 20,
        process: {
          spawn: () => makeFakeSpawnedProcess({ pid: 7778, exited: termExited.promise }).proc,
          killProcessGroup: (pid, signal) => {
            termKills.push({ pid, signal });
            if (signal === "SIGTERM") termExited.resolve(143);
          },
        },
      },
    );
    await Bun.sleep(35);
    expect(termKills).toEqual([{ pid: 7778, signal: "SIGTERM" }]);
  });

  it("cancels hung stdout/stderr readers after drainGraceMs so runCliLaunchPlan settles cleanly", async () => {
    const out = createHangingStream("partial-out");
    const errStream = createHangingStream("partial-err");
    const { deps } = createFakeRunnerDeps(
      () => makeFakeSpawnedProcess({ exitCode: 0, stdout: out.stream, stderr: errStream.stream }).proc,
      { drainGraceMs: 15 },
    );

    const outcome = await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/hung", timeoutMs: 5_000 }, deps);
    expect(outcome).toEqual({
      kind: "exited",
      exitCode: 0,
      stdout: "partial-out",
      stderr: "partial-err",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    expect(out.cancelled()).toBe(true);
    expect(errStream.cancelled()).toBe(true);
  });

  it("handles pre-aborted, abort-during-staging, mid-flight abort, and abort-after-timeout precedence", async () => {
    const pre = new AbortController();
    pre.abort();
    const preRunner = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc);
    expect(
      await runCliLaunchPlan(basePlan({ files: { "a.json": "{}" } }), { runDir: "/fake-tmp/pre", timeoutMs: 5_000, signal: pre.signal }, preRunner.deps),
    ).toEqual({ kind: "aborted" });
    expect(preRunner.spawns).toHaveLength(0);

    // Abort while stagePlanFiles is awaiting fs.writeFile must not spawn.
    const stageCtrl = new AbortController();
    const stageRunner = createFakeRunnerDeps(() => makeFakeSpawnedProcess().proc, {
      fsOpts: { onWriteFile: () => { stageCtrl.abort(); } },
    });
    expect(
      await runCliLaunchPlan(basePlan({ files: { "a.json": "{}" } }), { runDir: "/fake-tmp/stage", timeoutMs: 5_000, signal: stageCtrl.signal }, stageRunner.deps),
    ).toEqual({ kind: "aborted" });
    expect(stageRunner.spawns).toHaveLength(0);

    // Caller abort arriving during killGraceMs after timeout wins over timed-out.
    const raceCtrl = new AbortController();
    const raceExited = makeDeferred<number>();
    const raceOutcome = await runCliLaunchPlan(
      basePlan(),
      { runDir: "/fake-tmp/race", timeoutMs: 10, signal: raceCtrl.signal },
      {
        fs: createFakeFsPort().fs,
        killGraceMs: 25,
        process: {
          spawn: () => makeFakeSpawnedProcess({ pid: 8889, exited: raceExited.promise }).proc,
          killProcessGroup: (_pid, signal) => {
            if (signal === "SIGTERM") raceCtrl.abort();
            if (signal === "SIGKILL") raceExited.resolve(137);
          },
        },
      },
    );
    expect(raceOutcome).toEqual({ kind: "aborted" });
  });

  it("handles empty stdin without calling write, and tolerates EPIPE on stdin.write and stdin.end", async () => {
    let emptyWrites = -1;
    const emptyRunner = createFakeRunnerDeps(() => {
      const built = makeFakeSpawnedProcess({ exitCode: 0, stdout: "ok" });
      emptyWrites = built.writeCount();
      return {
        ...built.proc,
        stdin: {
          write: (data) => {
            const n = built.proc.stdin.write(data);
            emptyWrites = built.writeCount();
            return n;
          },
          end: built.proc.stdin.end,
        },
      };
    });
    expect(
      await runCliLaunchPlan(basePlan({ stdin: "" }), { runDir: "/fake-tmp/empty", timeoutMs: 5_000 }, emptyRunner.deps),
    ).toMatchObject({ kind: "exited", exitCode: 0, stdout: "ok" });
    expect(emptyWrites).toBe(0);

    for (const failPoint of ["write", "end"] as const) {
      const runner = createFakeRunnerDeps(() =>
        makeFakeSpawnedProcess({
          exitCode: 1,
          stdout: '{"type":"result","is_error":true}',
          stderr: "auth expired",
          ...(failPoint === "write"
            ? { onStdinWrite: () => { throw codedError("write EPIPE", "EPIPE"); } }
            : { stdinEnd: () => { throw codedError("end EPIPE", "EPIPE"); } }),
        }).proc,
      );
      expect(
        await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/epipe", timeoutMs: 5_000 }, runner.deps),
      ).toEqual({
        kind: "exited",
        exitCode: 1,
        stdout: '{"type":"result","is_error":true}',
        stderr: "auth expired",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    }
  });

  it("pulls every post-cap chunk through to EOF and handles multi-byte UTF-8 split across chunks and cut at cap", async () => {
    // 😀 is 4 bytes in UTF-8: [0xf0, 0x9f, 0x98, 0x80]. Split across two chunks, then cut mid-char at maxOutputBytes=6.
    const emoji = ENCODER.encode("😀");
    const outPull = createPullStream([
      ENCODER.encode("ab"),
      emoji.subarray(0, 2),
      emoji.subarray(2),
      ENCODER.encode("tail-1"),
      ENCODER.encode("tail-2"),
    ]);
    const errPull = createPullStream([
      ENCODER.encode("123456"),
      ENCODER.encode("7890"),
      ENCODER.encode("ignored-err"),
    ]);

    const { deps } = createFakeRunnerDeps(
      () => makeFakeSpawnedProcess({ exitCode: 0, stdout: outPull.stream, stderr: errPull.stream }).proc,
      { maxOutputBytes: 6 },
    );

    const outcome = await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/cap", timeoutMs: 5_000 }, deps);
    expect(outcome).toEqual({
      kind: "exited",
      exitCode: 0,
      stdout: "ab😀",
      stderr: "123456",
      stdoutTruncated: true,
      stderrTruncated: true,
    });
    expect(outPull.pulledCount()).toBe(5);
    expect(outPull.reachedEof()).toBe(true);
    expect(errPull.pulledCount()).toBe(3);
    expect(errPull.reachedEof()).toBe(true);

    // Cut mid-character (2 bytes into a 4-byte emoji) and verify decoder flushes cleanly and drains EOF.
    const cutPull = createPullStream([ENCODER.encode("ab😀"), ENCODER.encode("after")]);
    const cutRunner = createFakeRunnerDeps(
      () => makeFakeSpawnedProcess({ exitCode: 0, stdout: cutPull.stream }).proc,
      { maxOutputBytes: 4 },
    );
    const cutOutcome = await runCliLaunchPlan(basePlan(), { runDir: "/fake-tmp/cut", timeoutMs: 5_000 }, cutRunner.deps);
    expect(cutOutcome).toMatchObject({ kind: "exited", stdoutTruncated: true });
    if (cutOutcome.kind === "exited") expect(cutOutcome.stdout).toBe("ab\uFFFD");
    expect(cutPull.reachedEof()).toBe(true);
  });

  it("createBunCliProcessPort().killProcessGroup safely ignores non-positive and non-integer pids", () => {
    const port = createBunCliProcessPort();
    for (const badPid of [0, -1, -999, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => port.killProcessGroup(badPid, "SIGTERM")).not.toThrow();
    }
  });
});
