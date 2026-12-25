/**
 * Standalone harness — NOT a `*.test.ts`, so the test glob never auto-runs it.
 * `bun-init-process-adapter.test.ts` invokes it under `unshare -rpf --mount-proc`:
 * the REAL `main-thin-init.ts` binary runs as PID 1 of a throwaway PID namespace,
 * with a fake supervisor and one worker, and is stopped by SIGTERM.
 *
 * The binary starts the `main-supervisor.ts` beside its own script path, so this
 * writes the fake one into a temp dir and points `process.argv[1]` there.
 *
 * argv[2]: how long the worker drains after SIGTERM, in ms.
 * Emits machine-readable `RESULT …` lines the test parses.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const drainMs = Number(process.argv[2]);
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
// Like the real supervisor, it exits at once on SIGTERM and leaves the worker to PID 1.
writeFileSync(
  join(dir, "main-supervisor.ts"),
  `process.on("SIGTERM", () => process.exit(0));
Bun.spawn(["bun", "run", ${JSON.stringify(worker)}], { stdout: "inherit", stderr: "inherit" });
while (!(await Bun.file(${JSON.stringify(workerReady)}).exists())) await Bun.sleep(20);
console.info("RESULT signalledAt=" + Date.now());
process.kill(1, "SIGTERM");
setInterval(() => {}, 1000);
`,
);

console.info("RESULT pid=" + process.pid); // 1 inside the namespace
process.argv[1] = join(dir, "main-thin-init.ts");
await import("../../../main-thin-init.js");
