import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { parseProductionBunVersion } from "../verify-prerequisites.ts";

const repoRoot = resolve(import.meta.dir, "../..");
const workflowPath = (name: string): string => resolve(repoRoot, ".github/workflows", name);
const readWorkflowText = (name: string): string => readFileSync(workflowPath(name), "utf8");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`${label} must be a YAML mapping`);
  return value;
};

const list = (value: unknown, label: string): readonly unknown[] => {
  if (!Array.isArray(value)) throw new Error(`${label} must be a YAML sequence`);
  return value;
};

const text = (value: unknown, label: string): string => {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
};

const jsonMapping = (path: string): Record<string, unknown> =>
  record(JSON.parse(readFileSync(resolve(repoRoot, path), "utf8")), path);

const workflow = (name: string): Record<string, unknown> =>
  record(parse(readWorkflowText(name)), name);

const jobsOf = (document: Record<string, unknown>): Record<string, unknown> =>
  record(document.jobs, "jobs");

const jobOf = (
  document: Record<string, unknown>,
  name: string,
): Record<string, unknown> => record(jobsOf(document)[name], `jobs.${name}`);

const stepsOf = (job: Record<string, unknown>): readonly Record<string, unknown>[] =>
  list(job.steps, "job steps").map((step, index) => record(step, `steps[${index}]`));

const namedStep = (
  job: Record<string, unknown>,
  name: string,
): Record<string, unknown> => {
  const found = stepsOf(job).find((step) => step.name === name);
  if (found === undefined) throw new Error(`missing workflow step '${name}'`);
  return found;
};

const setupBunVersion = (job: Record<string, unknown>): string => {
  const setup = stepsOf(job).find((step) => step.uses === "oven-sh/setup-bun@v2");
  if (setup === undefined) throw new Error("missing setup-bun step");
  return text(record(setup.with, "setup-bun.with")["bun-version"], "bun-version");
};

const expectedProductionBunVersion = (): string => {
  const dockerfile = readFileSync(resolve(repoRoot, "packages/host/Dockerfile"), "utf8");
  const parsed = parseProductionBunVersion(dockerfile);
  if (!parsed.ok) throw new Error(`production Dockerfile version parse failed: ${parsed.error.kind}`);
  return parsed.value;
};

type BuildableTestLeaf = Readonly<{
  manifestPath: string;
  testScript: string;
}>;

const workspaceManifests = (): readonly string[] =>
  list(jsonMapping("package.json").workspaces, "package.json workspaces")
    .map((pattern, index) => text(pattern, `workspaces[${index}]`))
    .flatMap((pattern) => [
      ...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot, onlyFiles: true }),
    ])
    .sort();

const buildableTestLeaves = (): readonly BuildableTestLeaf[] =>
  workspaceManifests().flatMap((manifestPath): readonly BuildableTestLeaf[] => {
    const directory = resolve(repoRoot, dirname(manifestPath));
    const manifest = jsonMapping(manifestPath);
    const scripts = isRecord(manifest.scripts) ? manifest.scripts : {};
    if (scripts.build !== "tsc" || typeof scripts.test !== "string") return [];

    const tsconfig = jsonMapping(join(dirname(manifestPath), "tsconfig.json"));
    const compilerOptions = record(tsconfig.compilerOptions, "tsconfig compilerOptions");
    const emittedTests = [
      ...new Bun.Glob("src/**/*.test.ts").scanSync({ cwd: directory, onlyFiles: true }),
    ];
    return compilerOptions.outDir === "dist" && emittedTests.length > 0
      ? [{ manifestPath, testScript: scripts.test }]
      : [];
  });

/**
 * Every package name reachable from what the workspaces ship. Development
 * dependencies are left out; optional and peer dependencies are kept, because an
 * application may install them. Versions of one name are taken together, so the
 * answer can be too wide, never too narrow.
 */
const shippedPackages = (lock: Record<string, unknown>): ReadonlySet<string> => {
  const requires = (entry: Record<string, unknown>): readonly string[] =>
    ["dependencies", "optionalDependencies", "peerDependencies"]
      .flatMap((field) => Object.keys(record(entry[field] ?? {}, field)));
  const locked = Object.entries(record(lock.packages, "bun.lock packages")).map(([path, entry]) => {
    const [id, ...rest] = list(entry, "bun.lock package");
    // The path ends in the name it is required by; the id has the real one, which an alias hides.
    const requiredAs = path.match(/(@[^/]+\/)?[^/]+$/)?.[0];
    const name = text(id, "bun.lock package id").replace(/(?<=.)@.*$/, "");
    return { requiredAs, needs: [name, ...requires(rest.find(isRecord) ?? {})] };
  });
  const reached = new Set(
    Object.values(record(lock.workspaces, "bun.lock workspaces"))
      .flatMap((entry) => requires(record(entry, "bun.lock workspace"))),
  );
  // A Set visits the names added while it is iterated.
  for (const name of reached) {
    locked.filter(({ requiredAs }) => requiredAs === name).forEach(({ needs }) => needs.forEach((need) => reached.add(need)));
  }
  return reached;
};

const runFixtureTest = async (cwd: string): Promise<Readonly<{
  exitCode: number;
  output: string;
}>> => {
  const child = Bun.spawn([process.execPath, "run", "test"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}\n${stderr}` };
};

describe("root verification authority", () => {
  it("delegates to every workspace and repository-owned local TypeScript", () => {
    const manifest = jsonMapping("package.json");
    const scripts = record(manifest.scripts, "package.json scripts");
    expect(scripts.verify).toBe("bash scripts/verify.sh");
    // --parallel: workspace packages resolve each other's types and code from
    // source, so no package's typecheck or test waits on another's.
    expect(scripts.typecheck).toBe(
      "bun run --parallel --filter '*' typecheck && bun run typecheck:scripts",
    );
    expect(scripts["typecheck:scripts"]).toBe(
      "bun ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.scripts.json",
    );
    expect(scripts.test).toBe("bun run --parallel --filter '*' test");
    expect(scripts["test:redis"]).toBe("bash scripts/test-redis.sh");
  });
});

describe("the weekly dependency audit", () => {
  // The audit ignores an advisory everywhere, so its package may not ship.
  const TEST_ONLY_ADVISORIES: Readonly<Record<string, string>> = {
    "GHSA-4r6h-8v6p-xvw6": "xlsx",
    "GHSA-5pgg-2g8v-p4x9": "xlsx",
    "GHSA-2756-j7rr-9464": "unzipper",
  };
  const bunLock = record(Bun.JSONC.parse(readFileSync(resolve(repoRoot, "bun.lock"), "utf8")), "bun.lock");

  it("checks every package in bun.lock but the listed test-only advisories", () => {
    const commands = stepsOf(jobOf(workflow("audit.yml"), "audit")).flatMap(({ run }) => run ?? []);
    expect(commands).toEqual([
      ["bun audit --audit-level=high", ...Object.keys(TEST_ONLY_ADVISORIES).map((id) => `--ignore=${id}`)].join(" "),
    ]);
  });

  it.each(Object.entries(TEST_ONLY_ADVISORIES))("%s: %s is not reachable from what we publish", (_id, name) => {
    expect([...shippedPackages(bunLock)]).not.toContain(name);
  });

  it("follows indirect and peer dependencies, through scoped names, aliases and every version", () => {
    const lock = {
      workspaces: { "packages/a": { dependencies: { "@s/direct": "1" }, peerDependencies: { peer: "1" }, devDependencies: { dev: "1" } } },
      packages: {
        "@s/direct": ["@s/direct@1.0.0", "", { dependencies: { nested: "1", alias: "npm:real@1" } }, "sha"],
        "@s/direct/alias": ["real@1.0.0", "", {}, "sha"],
        nested: ["nested@1.0.0", "", {}, "sha"],
        "@s/direct/nested": ["nested@2.0.0", "", { optionalDependencies: { deep: "1", nested: "2" } }, "sha"],
        deep: ["deep@github:o/deep#abc", { dependencies: {} }, "sha"],
        dev: ["dev@1.0.0", "", { dependencies: { hidden: "1" } }, "sha"],
      },
    };
    expect([...shippedPackages(lock)].sort()).toEqual(["@s/direct", "alias", "deep", "nested", "peer", "real"]);
  });
});

describe("buildable leaf test scope", () => {
  it("keeps every compile-to-dist leaf scoped to source tests", () => {
    const leaves = buildableTestLeaves();
    expect(leaves.length).toBeGreaterThan(0);
    for (const leaf of leaves) {
      expect(leaf.testScript).toBe("bun test --path-ignore-patterns='dist/**'");
    }
  });

  it("ignores a failing compiled dist test but still rejects a failing source test", async () => {
    const leaf = buildableTestLeaves()[0];
    if (leaf === undefined) throw new Error("expected at least one buildable test leaf");

    const fixture = mkdtempSync(join(tmpdir(), "fugue-leaf-test-scope-"));
    try {
      mkdirSync(resolve(fixture, "src"));
      mkdirSync(resolve(fixture, "dist"));
      writeFileSync(
        resolve(fixture, "package.json"),
        JSON.stringify({ private: true, scripts: { test: leaf.testScript } }),
      );
      writeFileSync(
        resolve(fixture, "src/current.test.ts"),
        'import { expect, test } from "bun:test"; test("current source", () => expect(true).toBe(true));\n',
      );
      writeFileSync(
        resolve(fixture, "dist/stale.test.js"),
        'import { expect, test } from "bun:test"; test("stale dist", () => expect(true).toBe(false));\n',
      );

      const staleDistResult = await runFixtureTest(fixture);
      expect(staleDistResult.exitCode).toBe(0);
      expect(staleDistResult.output).not.toContain("stale dist");

      writeFileSync(
        resolve(fixture, "src/current.test.ts"),
        'import { expect, test } from "bun:test"; test("current source", () => expect(true).toBe(false));\n',
      );
      const currentSourceResult = await runFixtureTest(fixture);
      expect(currentSourceResult.exitCode).not.toBe(0);
      expect(currentSourceResult.output).toContain("current source");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

describe("reusable verification workflow", () => {
  it("is workflow_call-only and owns exactly the static, workspace and Oracle gates", () => {
    const verify = workflow("verify.yml");
    expect(Object.keys(record(verify.on, "verify.on"))).toEqual(["workflow_call"]);
    expect(Object.keys(jobsOf(verify)).sort()).toEqual([
      "original-image-oracle-smoke",
      "static-checks",
      "workspace-gate",
    ]);
  });

  it("runs exactly verify.sh's phases, split across the static and workspace jobs", () => {
    const verify = workflow("verify.yml");
    const phaseRuns = (job: string): readonly string[] =>
      stepsOf(jobOf(verify, job))
        .map((step) => step.run)
        .filter((run): run is string => typeof run === "string" && run.startsWith("bun run "));
    const shellPhases = readFileSync(resolve(repoRoot, "scripts/verify.sh"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("bun run "));

    // Static phases need no Redis; the workspace gate owns every phase that
    // needs a Redis server (the script tests probe redis-server too).
    expect(phaseRuns("static-checks")).toEqual([
      "bun run lint",
      "bun run check:dependencies",
      "bun run typecheck",
      "bun run check:docs",
      "bun run check:identity-docs",
      "bun run check:service-exposure",
    ]);
    expect(phaseRuns("workspace-gate")).toEqual([
      "bun run check:verification-prerequisites",
      "bun run test:scripts",
      "bun run test",
    ]);
    expect([...phaseRuns("static-checks"), ...phaseRuns("workspace-gate")].sort())
      .toEqual([...shellPhases].sort());
    expect(setupBunVersion(jobOf(verify, "static-checks"))).toBe(expectedProductionBunVersion());
  });

  it("runs the Redis-backed phases against an authenticated disposable Redis", () => {
    const gate = jobOf(workflow("verify.yml"), "workspace-gate");
    const steps = stepsOf(gate);
    const redisStep = namedStep(gate, "Start disposable Redis");
    const redisStartup = text(redisStep.run, "Start disposable Redis.run");
    const testStep = namedStep(gate, "Package tests");

    expect(setupBunVersion(gate)).toBe(expectedProductionBunVersion());
    expect(redisStartup).toContain("--bind 127.0.0.1");
    expect(redisStartup).toContain("--port 6389");
    expect(redisStartup).toContain("--requirepass 'fugue-ci-test-password'");
    const readiness = "bash scripts/wait-for-redis.sh 'redis://default:fugue-ci-test-password@127.0.0.1:6389'";
    const exportedUrl = "'REDIS_URL=redis://default:fugue-ci-test-password@127.0.0.1:6389'";
    expect(redisStartup).toContain(readiness);
    expect(redisStartup).toContain(exportedUrl);
    expect(redisStartup.indexOf(readiness)).toBeLessThan(redisStartup.indexOf(exportedUrl));
    expect(redisStartup).not.toContain("${{");
    expect(steps.indexOf(redisStep)).toBeLessThan(steps.indexOf(namedStep(gate, "Verification prerequisites")));
    expect(steps.indexOf(redisStep)).toBeLessThan(steps.indexOf(testStep));
    const workflowText = readWorkflowText("verify.yml");
    expect(workflowText).not.toContain("for pkg in");
    expect(workflowText).not.toContain("continue-on-error");
  });

  it("tests the queue on the oldest BullMQ and ioredis the framework accepts, after everything else", () => {
    const steps = stepsOf(jobOf(workflow("verify.yml"), "workspace-gate"));
    const last = steps.at(-1);
    const run = text(last?.run, "Queue tests on the oldest BullMQ and ioredis.run");
    const framework: unknown = JSON.parse(readFileSync(resolve(repoRoot, "packages/framework/package.json"), "utf8"));
    const peers = record(record(framework, "framework").peerDependencies, "framework.peerDependencies");

    expect(last?.name).toBe("Queue tests on the oldest BullMQ and ioredis");
    for (const peer of ["bullmq", "ioredis"]) {
      const oldest = /\^(5\.\d+\.\d+)/.exec(text(peers[peer], `peer ${peer}`))?.[1];
      expect(oldest).toBeDefined();
      expect(run).toContain(`${peer}@${oldest}\n`);
      expect(run).toContain(`= ${oldest}\n`);
    }
    // Once beside the newest ioredis, once beside the oldest.
    expect(run.match(/^queue_checks$/gm)).toHaveLength(2);
    for (const tests of ["packages/framework/src/queue-bullmq", "redis-checkpointer", "redis-cache", "redis-freshness-index"]) {
      expect(run).toContain(` ${tests} `);
    }
  });

  it("preserves the original production-image Oracle smoke", () => {
    const oracle = jobOf(workflow("verify.yml"), "original-image-oracle-smoke");
    expect(stepsOf(oracle).some((step) => step.run === "bun scripts/oracle-driver-smoke.ts")).toBe(true);
  });

  it("runs that smoke again on the oldest oracledb the adapter accepts", () => {
    const peers = record(jsonMapping("packages/adapter-oracle/package.json").peerDependencies, "adapter-oracle.peerDependencies");
    const oldest = /^\^(\d+\.\d+\.\d+)/.exec(text(peers.oracledb, "peer oracledb"))?.[1];
    expect(oldest).toBeDefined();
    const last = stepsOf(jobOf(workflow("verify.yml"), "original-image-oracle-smoke")).at(-1);
    expect(text(last?.run, "last Oracle step").split("\n").filter(Boolean)).toEqual([
      `bun add --dev --exact --cwd packages/adapter-oracle oracledb@${oldest}`,
      `test "$(cd packages/adapter-oracle && bun -p 'require("oracledb/package.json").version')" = ${oldest}`,
      "bun scripts/oracle-driver-smoke.ts",
    ]);
  });

  it("pins every workflow runtime to the production Dockerfile", () => {
    const expected = expectedProductionBunVersion();
    const verify = workflow("verify.yml");
    const release = workflow("release.yaml");
    expect(setupBunVersion(jobOf(workflow("audit.yml"), "audit"))).toBe(expected);
    expect(setupBunVersion(jobOf(verify, "workspace-gate"))).toBe(expected);
    expect(setupBunVersion(jobOf(release, "publish"))).toBe(expected);
    expect(
      record(jobOf(verify, "original-image-oracle-smoke").container, "oracle.container").image,
    ).toBe(`oven/bun:${expected}-alpine`);
  });

  it("pins the Nix shell and every @types/bun to the production Dockerfile", () => {
    const expected = expectedProductionBunVersion();
    const flake = readFileSync(resolve(repoRoot, "flake.nix"), "utf8");
    expect(/bunVersion = "([^"]+)";/.exec(flake)?.[1]).toBe(expected);

    const pins = ["package.json", ...workspaceManifests()].flatMap((path) => {
      const declared = record(jsonMapping(path).devDependencies ?? {}, `${path} devDependencies`)["@types/bun"];
      return declared === undefined ? [] : [[path, declared]];
    });
    expect(pins.length).toBeGreaterThan(1);
    expect(pins.filter(([, version]) => version !== expected)).toEqual([]);
  });
});

describe("verification workflow callers", () => {
  it("keeps CI as a thin caller of the shared workflow", () => {
    const ci = workflow("ci.yml");
    expect(Object.keys(jobsOf(ci))).toEqual(["verification"]);
    expect(jobOf(ci, "verification").uses).toBe("./.github/workflows/verify.yml");
    expect(readWorkflowText("ci.yml")).not.toContain("bun run");
  });

  it("cancels a superseded branch run but never a main run", () => {
    const concurrency = record(workflow("ci.yml").concurrency, "ci.concurrency");
    expect(concurrency.group).toBe("ci-${{ github.ref }}");
    expect(concurrency["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
  });

  it("makes release depend on the same shared verification", () => {
    const release = workflow("release.yaml");
    expect(jobOf(release, "verification").uses).toBe("./.github/workflows/verify.yml");
    expect(jobOf(release, "publish").needs).toBe("verification");
  });

  it("keeps no debug secret-probe workflow", () => {
    expect(existsSync(resolve(repoRoot, ".github/workflows/secret-probe.yml"))).toBe(false);
  });
});

const globPatternOf = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "__DOUBLE_STAR__")
      .replace(/\*/g, "[^/]*")
      .replaceAll("__DOUBLE_STAR__", ".*")}$`,
  );

const pathCovered = (patterns: readonly string[], path: string): boolean =>
  patterns.some((pattern) => globPatternOf(pattern).test(path));

const dockerfileCopySources = (): readonly string[] => {
  const dockerfile = readFileSync(resolve(repoRoot, "packages/host/Dockerfile"), "utf8");
  return dockerfile.split("\n").flatMap((line) => {
    const match = /^COPY\s+(.+)$/.exec(line.trim());
    if (match === null) return [];
    const tokens = match[1]!.split(/\s+/).filter((token) => !token.startsWith("--"));
    return tokens.slice(0, -1);
  });
};

const buildInputPathOf = (source: string): string => {
  if (source === "package.json" || source === "bun.lock" || !source.endsWith("/")) return source;
  return `${source.replace(/\/$/, "")}/src/index.ts`;
};

describe("host image build workflow", () => {
  it("runs on pull requests and main and watches every Dockerfile input", () => {
    const build = workflow("build-host-image.yml");
    const on = record(build.on, "build-host-image.on");
    expect(Object.keys(on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    const push = record(on.push, "build-host-image.on.push");
    const pull = record(on.pull_request, "build-host-image.on.pull_request");
    expect(push.branches).toEqual(["main"]);
    const pathsOf = (trigger: Record<string, unknown>): readonly string[] =>
      list(trigger.paths, "build-host-image.paths").map((path, index) =>
        text(path, `build-host-image.paths[${index}]`),
      );
    const pushPaths = pathsOf(push);
    const pullPaths = pathsOf(pull);
    expect(pullPaths).toEqual(pushPaths);
    for (const source of dockerfileCopySources()) {
      const inputPath = buildInputPathOf(source);
      expect(pathCovered(pushPaths, inputPath), `workflow paths must cover ${inputPath}`).toBe(true);
    }
  });

  it("smokes the built image before optionally pushing, and never pushes from a PR", () => {
    const job = jobOf(workflow("build-host-image.yml"), "build");
    const steps = stepsOf(job);
    const build = namedStep(job, "Build image");
    const buildWith = record(build.with, "Build image.with");
    expect(buildWith.push).toBe(false);
    expect(buildWith.load).toBe(true);
    const hostSmoke = namedStep(job, "Smoke test host image");
    const oracleSmoke = namedStep(job, "Smoke test Oracle driver load");
    const login = namedStep(job, "Log in to GHCR");
    const push = namedStep(job, "Push image");
    expect(text(hostSmoke.run, "host smoke")).toContain("http://127.0.0.1:3000/health");
    expect(text(oracleSmoke.run, "oracle smoke")).toContain("createOracleAdapter");
    expect(login.if).toBe("github.event_name != 'pull_request'");
    expect(push.if).toBe("github.event_name != 'pull_request'");
    expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(hostSmoke));
    expect(steps.indexOf(hostSmoke)).toBeLessThan(steps.indexOf(oracleSmoke));
    expect(steps.indexOf(oracleSmoke)).toBeLessThan(steps.indexOf(login));
    expect(steps.indexOf(login)).toBeLessThan(steps.indexOf(push));
    expect(text(push.run, "Push image.run")).toContain("docker push");
  });
});

describe("release dry-run and artifact gates", () => {
  it("requires a manual release-tag supplied through workflow data", () => {
    const release = workflow("release.yaml");
    const dispatch = record(record(release.on, "release.on").workflow_dispatch, "workflow_dispatch");
    const inputs = record(dispatch.inputs, "workflow_dispatch.inputs");
    const releaseTag = record(inputs["release-tag"], "release-tag");
    expect(releaseTag.required).toBe(true);
    expect(releaseTag.type).toBe("string");
    expect(record(release.env, "release.env").EXPECTED_RELEASE_TAG).toContain("inputs['release-tag']");
    expect(readWorkflowText("release.yaml")).not.toContain("${{ inputs.release-tag }}");
  });

  it("validates every tarball before the separate push-tag-only publish step", () => {
    const release = workflow("release.yaml");
    expect(record(release.env, "release.env").PACKAGES).toBe(
      "framework document-source xlsx adapter-fs adapter-ms-graph adapter-pg adapter-oracle http-auth delegation-client teams-bot host",
    );
    const publishJob = jobOf(release, "publish");
    const steps = stepsOf(publishJob);
    const prepare = namedStep(publishJob, "Prepare and validate all release tarballs");
    const publish = namedStep(
      publishJob,
      "Publish validated tarballs (skip versions already on the registry)",
    );
    expect(steps.indexOf(prepare)).toBeLessThan(steps.indexOf(publish));
    expect(text(prepare.run, "prepare.run")).toContain("bun pm pack");
    expect(text(prepare.run, "prepare.run")).toContain("tar -xzOf");
    expect(text(prepare.run, "prepare.run")).not.toContain("npm publish");
    expect(publish.if).toBe("github.event_name == 'push' && github.ref_type == 'tag'");
    expect(text(publish.run, "publish.run")).toContain("npm view");
    expect(text(publish.run, "publish.run")).toContain("npm publish");
    expect(text(publish.run, "publish.run")).not.toContain("bun pm pack");
  });

  it("keeps every published package in lockstep and listed in the release set", () => {
    const hostVersion = text(jsonMapping("packages/host/package.json").version, "host version");
    const published = workspaceManifests()
      .filter((path) => path.startsWith("packages/"))
      .map((path) => ({ path, manifest: jsonMapping(path) }))
      .filter(({ manifest }) => manifest.private !== true);
    expect(published.length).toBe(11);
    for (const { path, manifest } of published) {
      expect(text(manifest.version, `${path} version`)).toBe(hostVersion);
    }
    const releasePackages = text(
      record(workflow("release.yaml").env, "release.env").PACKAGES,
      "release PACKAGES",
    ).split(" ");
    const publicDirectories = published.map(({ path }) => dirname(path).replace(/^packages\//, ""));
    expect(releasePackages.toSorted()).toEqual(publicDirectories.toSorted());
  });

  it("contains no blanket verification waiver or test-budget override", () => {
    const allWorkflowText = ["verify.yml", "ci.yml", "release.yaml"]
      .map(readWorkflowText)
      .join("\n");
    expect(allWorkflowText).not.toContain("continue-on-error");
    expect(allWorkflowText).not.toContain("--timeout");
    expect(allWorkflowText).not.toContain("test.skip");
  });
});
