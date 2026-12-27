/**
 * Standalone harness — NOT a `*.test.ts`, so the test glob never auto-runs it.
 * `bun-init-process-adapter.test.ts` runs the REAL `main-thin-init.ts` binary in
 * this process with a fake supervisor, which is stopped by SIGTERM or crash-loops.
 *
 * The binary starts the `main-supervisor.ts` beside its own script path, so this
 * writes the fake one into a temp dir and points `process.argv[1]` there.
 *
 * argv[2]: which fake supervisor. "leaves-worker" needs `unshare -rpf --mount-proc`:
 *   only PID 1 inherits and signals the worker. The others run in any process.
 * argv[3]: for "leaves-worker", how long the worker drains after SIGTERM, in ms.
 * Emits machine-readable `RESULT …` lines the test parses.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const drainMs = Number(process.argv[3] ?? 0);
const dir = mkdtempSync(join(tmpdir(), "thininit-shutdown-"));
const worker = join(dir, "worker.ts");
const workerReady = join(dir, "worker-ready");

// The worker outlives the supervisor and finishes its work after the signal.
writeFileSync(
  worker,
  `process.on("SIGTERM", async () => { await Bun.sleep(${drainMs}); console.info("RESULT worker=drained"); process.exit(0); });
await Bun.write(${JSON.stringify(workerReady)}, "1");
setInterval(() => {}, 1000);
`,
);

const stopInit = `console.info("RESULT signalledAt=" + Date.now());
process.kill(process.ppid, "SIGTERM");
`;
const supervisors: Readonly<Record<string, string>> = {
  // Like the real supervisor without open requests, it exits at once on SIGTERM and leaves the worker to PID 1.
  "leaves-worker": `process.on("SIGTERM", () => process.exit(0));
Bun.spawn(["bun", "run", ${JSON.stringify(worker)}], { stdout: "inherit", stderr: "inherit" });
while (!(await Bun.file(${JSON.stringify(workerReady)}).exists())) await Bun.sleep(20);
${stopInit}setInterval(() => {}, 1000);
`,
  "fails-its-stop-after-1s": `process.on("SIGTERM", async () => { await Bun.sleep(1000); process.exit(5); });
${stopInit}setInterval(() => {}, 1000);
`,
  // Ends itself in the end, so that nothing outlives the test.
  "ignores-sigterm": `process.on("SIGTERM", () => {});
${stopInit}setTimeout(() => process.exit(0), 4000);
`,
  "crash-loops": `process.exit(3);
`,
};
const supervisor = supervisors[process.argv[2] ?? ""];
if (supervisor === undefined) throw new Error(`unknown fake supervisor: ${process.argv[2]}`);
writeFileSync(join(dir, "main-supervisor.ts"), supervisor);

// The kernel can tell the binary that no child is left before Bun tells it how the
// supervisor ended. Bun is held back here, so that a supervisor which is the last
// child to exit always takes that order.
const LATE_REPORT_MS = 300;
const spawn = Bun.spawn;
Bun.spawn = ((command: string[], options: object) => {
  const { pid, exited } = spawn(command, options);
  return { pid, exited: exited.finally(() => Bun.sleep(LATE_REPORT_MS)) };
}) as typeof Bun.spawn;

process.on("exit", () => {
  console.info("RESULT exitedAt=" + Date.now());
  rmSync(dir, { recursive: true });
});
console.info("RESULT dir=" + dir);
console.info("RESULT pid=" + process.pid); // 1 inside a namespace
process.argv[1] = join(dir, "main-thin-init.ts");
await import("../../../main-thin-init.js");
