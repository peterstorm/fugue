/**
 * Runs one standalone lifecycle harness in its own process and keeps everything
 * it said. Both pipes are drained concurrently (an unread pipe can fill and block
 * the child), and the exit code is kept, so a failing harness reports its real
 * cause: a crash, a pid that never became a zombie, a reaper log on stderr.
 */

export type HarnessRun = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

/** Spawn `argv`, drain stdout and stderr together, and wait for the exit. */
export const runHarness = async (argv: readonly string[]): Promise<HarnessRun> => {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
};

/** The failure message for an assertion on a harness run: its exit code and both streams. */
export const harnessReport = (run: HarnessRun): string =>
  `harness exited ${run.exitCode}\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`;
