// `fugue diff --runs` reads the values this host stores in Redis, saved to files
// the way the framework's authoring guide says (ADR-0120). The CLI lives in the
// framework and cannot see the run store, so its reading of these bytes, and the
// keys the guide names, are held together here.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createTransformNode, defineLinearDag, GENESIS_TRANSITIONS, ok, toJson } from "@fuguejs/framework";
import type { DagId, Result, RunId } from "@fuguejs/framework";
import { parseRunRecording } from "@fuguejs/framework/testing";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import { markTeam } from "../../../domain/auth.js";
import { unbrokeredAccessOf } from "../../../domain/run-access.js";
import { tenantId } from "../../../domain/tenant.js";
import { createRunLeaseAuthority } from "../../ports.js";
import { tryRunTimestampMs } from "../../types.js";
import { createRedisRunStore } from "../run-store.js";
import { createInMemoryHitlRedis } from "./fixtures/in-memory-hitl-redis.js";

const FRAMEWORK = join(__dirname, "../../../../../framework");
const root = mkdtempSync(join(tmpdir(), "stored-run-diff-"));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(`expected Ok, got ${JSON.stringify(result.error)}`);
  return result.value;
};

const dagWith = (output: z.ZodType<{ text: string }>) => defineLinearDag({
  id: "letters",
  nodes: [createTransformNode({ id: "draft", inputSchema: z.object({ text: z.string() }), outputSchema: output, transform: (v) => ok(v) })],
});
const dag = dagWith(z.object({ text: z.string() }));

/** The same DAG as a module; `output` is its output schema as source. */
const dagFile = (name: string, output: string): string => {
  const file = join(root, name);
  writeFileSync(file, `import { z } from ${JSON.stringify(Bun.resolveSync("zod", FRAMEWORK))};
import { createTransformNode, defineLinearDag, ok } from ${JSON.stringify(join(FRAMEWORK, "src/index.ts"))};
export default { dag: defineLinearDag({ id: "letters", nodes: [
  createTransformNode({ id: "draft", inputSchema: z.object({ text: z.string() }), outputSchema: ${output}, transform: (v) => ok(v) }),
] }) };\n`);
  return file;
};

const checkpoint = (state?: object): string => {
  const compiled = unwrap(compileDagToMachine(dag, { text: "hello" }));
  return toJson({ state: state ?? compiled.initialState, context: persistDagContext(compiled.initialContext, dag, null), transitions: GENESIS_TRANSITIONS });
};

const completed = (): string => checkpoint({ kind: "succeeded", output: { text: "done" } });

describe("a run in the host's Redis", () => {
  it("is read by `fugue diff --runs`, before its first slice and after it", async () => {
    const { redis, kv, sets } = createInMemoryHitlRedis();
    const authority = createRunLeaseAuthority();
    const store = createRedisRunStore(redis, unwrap(tenantId("tenant-a")), { ttlSec: 60 }, authority.verifier);
    const runIds = ["accepted", "started"] as RunId[];
    const at = unwrap(tryRunTimestampMs(100));
    for (const runId of runIds) {
      unwrap(await store.create({
        runId, dagId: "letters" as DagId, ownerTeam: markTeam("sales"), input: { text: "hello" }, status: { kind: "queued" },
        authority: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) },
        checkpoint: checkpoint(), createdAtMs: at, updatedAtMs: at,
      }));
    }
    unwrap(await redis.setNx("fugue:tenant-a:hitl:lock:started", "owner", { expiresInSec: 60 }));
    const lease = authority.issuer.issue(runIds[1]!, "owner", new AbortController().signal, new AbortController().signal);
    const fence = unwrap(await store.beginExecution(lease, 30_000));
    unwrap(await store.saveCheckpoint(lease, fence, { checkpoint: checkpoint(), approvals: [] }));

    // A replay reads the same bytes (ADR-0121), and refuses a run that is not done.
    expect(parseRunRecording(kv.get("fugue:tenant-a:hitl:ckpt:started")!)).toEqual({ ok: false, error: "is of a run that did not complete: it is pending" });
    unwrap(await store.saveCheckpoint(lease, fence, { checkpoint: completed(), approvals: [] }));
    expect(parseRunRecording(kv.get("fugue:tenant-a:hitl:ckpt:started")!)).toMatchObject({ ok: true, value: { output: { text: "done" } } });
    unwrap(await store.saveCheckpoint(lease, fence, { checkpoint: checkpoint(), approvals: [] }));

    // The guide's keys: the active runs, each run's DAG, each run's checkpoint.
    expect([...sets.get("fugue:tenant-a:hitl:active")!].sort()).toEqual(runIds);
    const files = mkdtempSync(join(root, "runs-"));
    for (const runId of runIds) {
      expect(JSON.parse(kv.get(`fugue:tenant-a:hitl:run:${runId}`)!)).toMatchObject({ dagId: "letters" });
      writeFileSync(join(files, `${runId}.json`), `${kv.get(`fugue:tenant-a:hitl:ckpt:${runId}`)!}\n`);
    }

    const before = dagFile("before.ts", "z.object({ text: z.string() })");
    const after = dagFile("after.ts", "z.object({ text: z.string().min(1) })");
    // Both processes have exited before either is judged, so a failure leaves none behind.
    const diff = async (to: string) => {
      const proc = Bun.spawn(["bun", join(FRAMEWORK, "bin/fugue.ts"), "diff", before, to, "--runs", files], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, exitCode };
    };
    const [same, changed] = (await Promise.all([diff(before), diff(after)])).map(({ stdout, stderr, exitCode }): unknown => {
      expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
      return JSON.parse(stdout);
    });
    const verdicts = (verdict: string) => runIds.map((run) => expect.objectContaining({ run, phase: "pending", recognised: true, verdict }));
    expect(same).toMatchObject({ safe: true, runs: { checked: verdicts("continues"), unreadable: [] } });
    expect(changed).toMatchObject({ safe: false, runs: { checked: verdicts("refused"), unreadable: [] } });
  });
});
