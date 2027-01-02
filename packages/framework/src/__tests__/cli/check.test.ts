import { describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCheck } from "../../cli/check.js";
import { runBin } from "./_run-bin.js";

const frameworkEntry = pathToFileURL(resolve(__dirname, "../../index.js")).href;

const validDagSource = (id: string): string => `import { z } from "zod";
import { defineLinearDag, createFetchNode, createTransformNode, ok } from ${JSON.stringify(frameworkEntry)};

const fetchUser = createFetchNode({
  id: "fetch-user",
  inputSchema: z.object({ userId: z.string() }),
  outputSchema: z.object({ name: z.string() }),
  fetch: async (input) => ok({ name: input.userId }),
});
const summarize = createTransformNode({
  id: "summarize",
  inputSchema: z.object({ name: z.string() }),
  outputSchema: z.object({ summary: z.string() }),
  transform: (input) => ok({ summary: input.name }),
});
const dag = defineLinearDag({ id: ${JSON.stringify(id)}, nodes: [fetchUser, summarize] });
export default {
  dag,
  inputSchema: z.object({ userId: z.string() }),
  meta: { description: "check fixture", version: "1.0.0" },
};
`;

const writeAt = async (root: string, relative: string, source: string): Promise<void> => {
  const path = join(root, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, source);
};

const withTempRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(__dirname, ".check-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("fugue check (#238)", () => {
  it("lints every DAG under a directory, skips node_modules, and reports each failure", async () => {
    await withTempRoot(async (root) => {
      await writeAt(root, "dags/good/dag.ts", validDagSource("check-good"));
      await writeAt(root, "dags/bad/dag.ts", `throw new Error("boom");\n`);
      await writeAt(root, "node_modules/ignored/dag.ts", `throw new Error("must not be read");\n`);
      const result = await runCheck(root);
      expect(result.ok).toBe(false);
      expect(result.checked).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.dags.map((dag) => dag.relativePath)).toEqual(["dags/bad/dag.ts", "dags/good/dag.ts"]);
      const bad = result.dags[0]?.result;
      expect(bad?.ok).toBe(false);
      if (bad !== undefined && !bad.ok) expect(bad.errors[0]?.kind).toBe("import-failed");
      expect(result.dags[1]?.result.ok).toBe(true);
    });
  });

  it("passes when the only DAG is clean", async () => {
    await withTempRoot(async (root) => {
      await writeAt(root, "dags/good/dag.ts", validDagSource("check-clean"));
      const result = await runCheck(join(root, "dags", "good"));
      expect(result.ok).toBe(true);
      expect(result.checked).toBe(1);
      expect(result.failed).toBe(0);
    });
  });

  it("refuses a missing directory or one with no DAGs", async () => {
    await withTempRoot(async (root) => {
      const missing = await runCheck(join(root, "missing"));
      expect(missing.ok).toBe(false);
      expect(missing.problem).toContain("cannot read");
      await mkdir(join(root, "empty"));
      const empty = await runCheck(join(root, "empty"));
      expect(empty.ok).toBe(false);
      expect(empty.problem).toContain("no dag.ts files");
    });
  });

  it("the bin prints the report and answers exit 1 for a broken DAG", async () => {
    await withTempRoot(async (root) => {
      await writeAt(root, "dags/bad/dag.ts", `throw new Error("boom");\n`);
      const result = await runBin(["check", root]);
      expect(result.exitCode).toBe(1);
      const body = JSON.parse(result.stdout) as { ok: boolean; checked: number; failed: number };
      expect(body.ok).toBe(false);
      expect(body.checked).toBe(1);
      expect(body.failed).toBe(1);
    });
  });
});
