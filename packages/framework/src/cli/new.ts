// fugue new — scaffold a compliant DAG (C3), in two modes.
//
//   fugue new <team>/<name> --shape <linear|fan-out|diamond|router|sources>
//             [--llm] [--review] [--owner <owner>] [--dir <root>] [--force]
//   fugue new --from <authored.json> [--owner <owner>] [--dir <root>] [--force]
//
// Shape mode writes the output of the string builders in `new-templates.ts`. `--from` mode
// parses an AuthoredDag file and proves it through the validation gauntlet
// before writing. `--review` adds a human-review gate (ADR-0060), linear shape
// only. Under `--force`, tool-owned artifacts a prior scaffold wrote (the
// `dag.authored.json` sidecar, stale prompts) are reconciled away.
//
// Generates, under `<root>/dags/<team>/<name>/`:
//   * dag.ts      — a lint-clean DAG (from `--from`: stamped with its
//                   `@fugue-integrity` structural hash)
//   * fugue.yaml  — team from the path
//   * README.md   — a stub with the verification loop
//   * prompts/    — `<name>.txt` + a synced `registry.json` (LLM nodes only)
//   * dag.authored.json — `--from` only: the source of truth for regenerating
//                   `dag.ts` (the integrity hash never reads it)
//
// Author errors and environment failures are returned as `{ ok: false, problems }`:
// the bin prints stdout JSON, so they may not escape as a raw throw (a malformed
// template is a framework bug and still throws).

import { mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DAG_SHAPES,
  buildScaffold,
  fugueYaml,
  parseShape,
  readme,
  type PromptFile,
  type Shape,
  type TemplateCtx,
} from "./new-templates.js";
import { parseAuthoredDagJson, type AuthoredDag } from "./authored.js";
import { buildAuthoredScaffold, stampGenerated } from "./authored-codegen.js";
import { runGauntlet, type GauntletResult } from "./gauntlet.js";
import { parseKebab, parseKebabIdent, type Kebab, type KebabIdent } from "./identifiers.js";
import { resolveRoot } from "./paths.js";
import { freshRegistryEntry, serializeRegistry, type RegistryEntry } from "./prompts.js";
import {
  accept,
  all,
  andThenChecked,
  mapChecked,
  noProblems,
  refuse,
  reject,
  scanArgs,
  type Checked,
  type Rejected,
  type ScannedArgs,
} from "./arg-parsing.js";
import { formatLintError, type LintAdvisory, type NewResult } from "./types.js";

export interface NewOptions {
  readonly team: Kebab;
  /** DAG id / directory name; PascalCases into emitted JS identifiers. */
  readonly name: KebabIdent;
  readonly shape: Shape;
  readonly llm: boolean;
  /** Add a human-review gate (ADR-0060). Linear shape only. */
  readonly review: boolean;
  readonly owner?: string;
  /** Root dir that contains dags/; defaults to `process.cwd()`. */
  readonly root?: string;
  /** Overwrite a non-empty target dir. */
  readonly force: boolean;
}

// Runtime ids allow the wider ID_PATTERN; scaffolded names are held to kebab-case.

interface ParsedNewArgs {
  readonly ok: true;
  readonly mode: "shape";
  readonly options: NewOptions;
}
/** `fugue new --from <authored.json>` — everything else comes from the file. */
interface ParsedNewFromArgs {
  readonly ok: true;
  readonly mode: "from";
  readonly from: string;
  readonly owner?: string;
  readonly root?: string;
  readonly force: boolean;
}
const NEW_FLAGS = {
  valueFlags: ["--shape", "--owner", "--dir", "--from"],
  switches: ["--llm", "--review", "--force"],
} as const;

type ScannedNewArgs = ScannedArgs<
  (typeof NEW_FLAGS.valueFlags)[number],
  (typeof NEW_FLAGS.switches)[number]
>;

/** `--owner` / `--dir` as optional `NewOptions` members (absent when not given). */
const ownerAndRoot = (scanned: ScannedNewArgs): { readonly owner?: string; readonly root?: string } => {
  const owner = scanned.value("--owner");
  const root = scanned.value("--dir");
  return { ...(owner !== undefined ? { owner } : {}), ...(root !== undefined ? { root } : {}) };
};

// `--from` mode: shape-mode arguments contradict the authored file.
const parseNewFromMode = (scanned: ScannedNewArgs, from: string): ParsedNewFromArgs | Rejected => {
  const checked = all(
    noProblems(scanned.problems),
    refuse(scanned.positional !== undefined, "--from takes no <team>/<name> argument (name/team come from the authored file)"),
    refuse(scanned.value("--shape") !== undefined, "--from and --shape are mutually exclusive (shape comes from the authored file)"),
    refuse(scanned.isSet("--llm"), "--from and --llm are mutually exclusive (LLM nodes come from the authored file)"),
    refuse(scanned.isSet("--review"), "--from and --review are mutually exclusive (review gates come from the authored file)"),
  );
  if (!checked.ok) return checked;
  return { ok: true, mode: "from", from, force: scanned.isSet("--force"), ...ownerAndRoot(scanned) };
};

const parseTeam = (rawTeam: string): Checked<Kebab> => {
  const team = parseKebab(rawTeam);
  return team === null
    ? reject(`team '${rawTeam}' must be kebab-case (lowercase, digits, single dashes)`)
    : accept(team);
};

const parseName = (rawName: string): Checked<KebabIdent> => {
  const name = parseKebabIdent(rawName);
  return name === null
    ? reject(
        `name '${rawName}' must be kebab-case starting with a letter (lowercase, digits, single dashes — it becomes a JS identifier in the generated dag.ts, so a digit-leading name would not compile)`,
      )
    : accept(name);
};

const parseTarget = (
  target: string | undefined,
): Checked<{ readonly team: Kebab; readonly name: KebabIdent }> => {
  if (target === undefined) {
    return reject("missing <team>/<name> argument (e.g. `fugue new leads/my-dag --shape sources`)");
  }
  const [rawTeam, rawName, ...extra] = target.split("/");
  if (rawTeam === undefined || rawName === undefined || extra.length > 0 || rawTeam === "" || rawName === "") {
    return reject(`'${target}' is not a <team>/<name> path (exactly one '/', both non-empty)`);
  }
  return mapChecked(all(parseTeam(rawTeam), parseName(rawName)), ([team, name]) => ({ team, name }));
};

const parseShapeFlag = (shape: string | undefined): Checked<Shape> => {
  if (shape === undefined) return reject(`missing --shape (one of: ${DAG_SHAPES.join(", ")})`);
  const parsedShape = parseShape(shape);
  return parsedShape === null
    ? reject(`unknown --shape '${shape}' (one of: ${DAG_SHAPES.join(", ")})`)
    : accept(parsedShape);
};

// The scaffold only knows where to place a review gate in a linear chain;
// reject rather than silently drop the flag.
const checkReviewShape = (review: boolean, shape: Shape): Checked<Shape> =>
  review && shape !== "linear"
    ? reject("--review is currently supported only with --shape linear (gate a node in other shapes with withHumanReview)")
    : accept(shape);

/** Parse `fugue new`'s arguments (after the `new` token), reporting every problem. */
export const parseNewArgs = (args: readonly string[]): ParsedNewArgs | ParsedNewFromArgs | Rejected => {
  const scanned = scanArgs(args, NEW_FLAGS);
  const from = scanned.value("--from");
  if (from !== undefined) return parseNewFromMode(scanned, from);

  const review = scanned.isSet("--review");
  const checked = all(
    noProblems(scanned.problems),
    parseTarget(scanned.positional),
    andThenChecked(parseShapeFlag(scanned.value("--shape")), (shape) => checkReviewShape(review, shape)),
  );
  if (!checked.ok) return checked;
  const [, { team, name }, shape] = checked.value;
  return {
    ok: true,
    mode: "shape",
    options: { team, name, shape, llm: scanned.isSet("--llm"), review, force: scanned.isSet("--force"), ...ownerAndRoot(scanned) },
  };
};

/**
 * Under `--force` the generated `prompts/` dir is tool-owned: remove the
 * `<name>.txt` prompts the new scaffold no longer writes (and, when it has
 * none, `registry.json` and the then-empty dir). Never `rm -rf`: non-tool
 * files survive. Makes regen(a) then regen(b, --force) ≡ fresh regen(b).
 * Runs after the write batch.
 */
const reconcilePromptsDir = async (dir: string, keep: ReadonlySet<string>): Promise<void> => {
  const promptsDir = join(dir, "prompts");
  let entries: string[];
  try {
    entries = await readdir(promptsDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
    throw e;
  }
  for (const entry of entries) {
    const stale =
      (entry.endsWith(".txt") && !keep.has(entry)) ||
      (entry === "registry.json" && keep.size === 0);
    if (stale) await rm(join(promptsDir, entry));
  }
  if (keep.size === 0) {
    // Drop the leftover dir only when empty; user files keep it alive.
    try {
      await rmdir(promptsDir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOTEMPTY" && code !== "ENOENT") throw e;
    }
  }
};

const isDirNonEmpty = async (dir: string): Promise<boolean> => {
  try {
    const entries = await readdir(dir);
    return entries.length > 0;
  } catch (e) {
    // Any errno but ENOENT means emptiness could not be verified: never report safe.
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
    throw e;
  }
};

const thrownText = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));

const nonEmptyTarget = (dir: string): NewResult => ({
  ok: false,
  problems: [`${dir} already exists and is not empty — pass --force to overwrite`],
});

const FUGUE_BIN = "node_modules/@fuguejs/framework/bin/fugue.ts";

type ScaffoldWrite = (rel: string, content: string) => Promise<void>;

/** Write a file under `dir` and record its path relative to `relDir`. */
const createScaffoldWriter = (
  dir: string,
  relDir: string,
): { readonly written: string[]; readonly write: ScaffoldWrite } => {
  const written: string[] = [];
  return {
    written,
    write: async (rel, content) => {
      await writeFile(join(dir, rel), content, "utf-8");
      written.push(join(relDir, rel));
    },
  };
};

type ShapeScaffold = ReturnType<typeof buildScaffold>;

// Resolves to `null` when the target is safe to write.
const refuseUnsafeTarget = async (dir: string): Promise<NewResult | null> => {
  let dirNonEmpty: boolean;
  try {
    dirNonEmpty = await isDirNonEmpty(dir);
  } catch (e) {
    return { ok: false, problems: [`cannot verify ${dir} is safe to write: ${thrownText(e)}`] };
  }
  return dirNonEmpty ? nonEmptyTarget(dir) : null;
};

// Prompts plus their registry.json in the same write batch, so
// `fugue prompts check` is green out of the box. Ordering, not crash
// atomicity: a mid-batch IO failure can leave a partial dir behind.
const writeScaffoldPrompts = async (
  dir: string,
  write: ScaffoldWrite,
  prompts: readonly PromptFile[],
): Promise<void> => {
  await mkdir(join(dir, "prompts"), { recursive: true });
  const registry: Record<string, RegistryEntry> = {};
  for (const prompt of prompts) {
    await write(join("prompts", `${prompt.name}.txt`), prompt.body);
    registry[prompt.name] = freshRegistryEntry(prompt.body);
  }
  await write(join("prompts", "registry.json"), serializeRegistry(registry));
};

const reconcileForcedScaffold = async (dir: string, scaffold: ShapeScaffold): Promise<void> => {
  // A leftover sidecar from a prior --from scaffold would resurrect the old
  // DAG on a later `fugue new --from dag.authored.json --force`.
  await rm(join(dir, "dag.authored.json"), { force: true });
  await reconcilePromptsDir(dir, new Set(scaffold.prompt ? [`${scaffold.prompt.name}.txt`] : []));
};

const writeShapeScaffold = async (
  options: NewOptions,
  ctx: TemplateCtx,
  scaffold: ShapeScaffold,
  dir: string,
  relDir: string,
): Promise<readonly string[]> => {
  const { written, write } = createScaffoldWriter(dir, relDir);
  await mkdir(dir, { recursive: true });

  await write("dag.ts", scaffold.dagTs);
  await write("fugue.yaml", fugueYaml(ctx, options.owner));
  await write("README.md", readme(ctx, options.shape));

  if (scaffold.prompt) await writeScaffoldPrompts(dir, write, [scaffold.prompt]);
  if (options.force) await reconcileForcedScaffold(dir, scaffold);
  return written;
};

const shapeNextSteps = (relDir: string, hasPrompt: boolean): readonly string[] => [
  `Fill in the placeholder schemas, fetch, and transforms in ${join(relDir, "dag.ts")}`,
  `bun ${FUGUE_BIN} lint ${join(relDir, "dag.ts")}`,
  `bun ${FUGUE_BIN} describe ${join(relDir, "dag.ts")}`,
  ...(hasPrompt ? [`bun ${FUGUE_BIN} prompts check ${relDir}`] : []),
  "bun test",
  "Add this DAG's row to the repo README table",
];

/**
 * Scaffold a DAG from a shape template. A malformed template is a framework
 * bug, not an author error, so it still propagates.
 */
export const runNew = async (options: NewOptions): Promise<NewResult> => {
  const cwd = process.cwd();
  const root = options.root ?? cwd;
  const absRoot = resolveRoot(root, cwd);
  const relDir = join("dags", options.team, options.name);
  const dir = join(absRoot, relDir);

  if (!options.force) {
    const refusal = await refuseUnsafeTarget(dir);
    if (refusal !== null) return refusal;
  }

  const ctx: TemplateCtx = {
    name: options.name,
    team: options.team,
    llm: options.llm,
    review: options.review,
  };
  const scaffold = buildScaffold(options.shape, ctx);

  let written: readonly string[];
  try {
    written = await writeShapeScaffold(options, ctx, scaffold, dir, relDir);
  } catch (e) {
    return { ok: false, problems: [`write failed: ${thrownText(e)}`] };
  }

  return {
    ok: true,
    dir,
    shape: options.shape,
    team: options.team,
    name: options.name,
    llm: options.llm,
    review: options.review,
    files: written,
    nextSteps: shapeNextSteps(relDir, scaffold.prompt !== undefined),
    advisories: [],
    warnings: [], // no gauntlet ran
  };
};

// ---------------------------------------------------------------------------
// `fugue new --from <authored.json>` — deterministic codegen
// ---------------------------------------------------------------------------

interface NewFromOptions {
  readonly from: string;
  readonly owner?: string;
  /** Root dir that contains dags/; defaults to `process.cwd()`. */
  readonly root?: string;
  readonly force: boolean;
}

const authoredReadme = (dag: AuthoredDag): string => `# ${dag.name}

> Generated deterministically from \`dag.authored.json\` (via \`fugue new
> --from\` or \`fugue compose\`). The STRUCTURE is authoritative in
> \`dag.authored.json\` — edit it and regenerate rather than rewiring
> \`dag.ts\` by hand. Node bodies marked "Placeholder" are yours.

**Team:** ${dag.team}
**Route:** \`/${dag.name}\`
**Shape:** ${dag.structure.shape}

## What it does

${dag.description}

${dag.nodes.map((n) => `- \`${n.id}\` (${n.kind}) — ${n.purpose}`).join("\n")}

## Verify

\`\`\`bash
bun node_modules/@fuguejs/framework/bin/fugue.ts lint      dags/${dag.team}/${dag.name}/dag.ts
bun node_modules/@fuguejs/framework/bin/fugue.ts describe  dags/${dag.team}/${dag.name}/dag.ts
bun node_modules/@fuguejs/framework/bin/fugue.ts visualize dags/${dag.team}/${dag.name}/dag.ts
${dag.nodes.some((n) => n.kind === "llm") ? `bun node_modules/@fuguejs/framework/bin/fugue.ts prompts check dags/${dag.team}/${dag.name}\n` : ""}bun test
\`\`\`
`;

/**
 * Scaffold a DAG from an AuthoredDag file, proven through the validation
 * gauntlet before anything is written; the authored JSON is written back as
 * the `dag.authored.json` sidecar.
 */
export const runNewFrom = async (
  options: NewFromOptions,
  // Injectable: generated code is gauntlet-clean by construction.
  gauntlet: (dag: AuthoredDag, root: string) => Promise<GauntletResult> = runGauntlet,
): Promise<NewResult> => {
  const cwd = process.cwd();
  const fromPath = resolveRoot(options.from, cwd);

  let json: string;
  try {
    json = await readFile(fromPath, "utf-8");
  } catch (e) {
    return { ok: false, problems: [`cannot read ${fromPath}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const parsed = parseAuthoredDagJson(json);
  if (!parsed.ok) {
    return { ok: false, problems: parsed.problems.map((p) => `${fromPath}: ${p}`) };
  }

  const root = options.root ?? cwd;
  const absRoot = resolveRoot(root, cwd);
  let verdict: GauntletResult;
  try {
    verdict = await gauntlet(parsed.dag, absRoot);
  } catch (e) {
    return { ok: false, problems: [`gauntlet failed: ${thrownText(e)}`] };
  }
  if (!verdict.ok) {
    // formatLintError keeps each arm's diagnostic payload: this envelope is the only record.
    return { ok: false, problems: verdict.errors.map(formatLintError) };
  }
  try {
    return await writeAuthoredScaffold(parsed.dag, options, verdict.advisories, verdict.warnings);
  } catch (e) {
    return { ok: false, problems: [`write failed: ${thrownText(e)}`] };
  }
};

/**
 * Write the scaffold for an already-proven AuthoredDag (`runNewFrom`,
 * `fugue compose`). `advisories` and `warnings` are the gauntlet's, required
 * so no caller drops them from the outcome.
 */
export const writeAuthoredScaffold = async (
  authored: AuthoredDag,
  options: Omit<NewFromOptions, "from">,
  advisories: readonly LintAdvisory[],
  warnings: readonly string[],
): Promise<NewResult> => {
  const cwd = process.cwd();
  const root = options.root ?? cwd;
  const absRoot = resolveRoot(root, cwd);
  const relDir = join("dags", authored.team, authored.name);
  const dir = join(absRoot, relDir);

  // A probe throw propagates: both callers fold it into their envelope.
  if (!options.force && (await isDirNonEmpty(dir))) return nonEmptyTarget(dir);

  const scaffold = buildAuthoredScaffold(authored);
  const hasLlm = scaffold.prompts.length > 0;

  const ctx: TemplateCtx = {
    name: authored.name,
    team: authored.team,
    llm: hasLlm,
  };

  await mkdir(dir, { recursive: true });

  const { written, write } = createScaffoldWriter(dir, relDir);

  // The sidecar goes first: a mid-batch failure can leave a partial dir, and
  // everything else regenerates from it with `fugue new --from`.
  await write("dag.authored.json", `${JSON.stringify(authored, null, 2)}\n`);
  await write("dag.ts", stampGenerated(scaffold.dagTs));
  await write("fugue.yaml", fugueYaml(ctx, options.owner));
  await write("README.md", authoredReadme(authored));

  if (hasLlm) await writeScaffoldPrompts(dir, write, scaffold.prompts);
  if (options.force) {
    await reconcilePromptsDir(dir, new Set(scaffold.prompts.map((p) => `${p.name}.txt`)));
  }

  const nextSteps = [
    `Implement the "Placeholder" node bodies in ${join(relDir, "dag.ts")}`,
    `bun ${FUGUE_BIN} lint ${join(relDir, "dag.ts")}`,
    `bun ${FUGUE_BIN} visualize ${join(relDir, "dag.ts")}`,
    ...(hasLlm ? [`bun ${FUGUE_BIN} prompts check ${relDir}`] : []),
    "bun test",
  ];

  return {
    ok: true,
    dir,
    shape: authored.structure.shape,
    team: authored.team,
    name: authored.name,
    llm: hasLlm,
    review: authored.nodes.some((n) => n.kind === "human-review"),
    files: written,
    nextSteps,
    advisories,
    warnings,
  };
};
