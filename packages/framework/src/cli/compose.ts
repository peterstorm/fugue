// fugue compose — conversational DAG authoring.
//
// interview → draft → validate → present → refine/accept. The model's only
// channel is a `ComposeTurn`: clarifying questions or an AuthoredDag draft;
// code is always generated deterministically, and every draft is proven
// through the gauntlet before the user sees its Mermaid render. Violations
// feed back to the model as JSON diagnostics.
//
// The draft crosses the wire as `unknown` and is parsed inside the loop, so a
// schema-invalid draft enters the repair loop instead of failing the transport.

import { z } from "zod";
import type { LlmClient } from "../types/llm.js";
import { formatFrameworkError } from "../types/errors.js";
import { nodeId } from "../types/ids.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";
import { parseAuthoredDag, type AuthoredDag } from "./authored.js";
import { resolveRoot } from "./paths.js";
import { runGauntlet, type GauntletResult } from "./gauntlet.js";
import {
  NODE_FACTORY_NAME,
  SHAPE_HELPER_NAME,
  parseKebab,
  type AuthoredNodeKind,
  type Kebab,
} from "./identifiers.js";
import { describedToMermaid } from "./visualize.js";
import { writeAuthoredScaffold } from "./new.js";
import { DEFAULT_MODEL } from "./new-templates.js";
import { CONFIDENCE_BUCKET } from "./vocabulary.js";
import {
  accept,
  all,
  noProblems,
  reject,
  scanArgs,
  type Checked,
  type Rejected,
} from "./arg-parsing.js";
import { formatLintError, type LintError, type NewResult } from "./types.js";

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

/**
 * `closed` means the input stream is gone (Ctrl-C / Ctrl-D / stdin exhausted):
 * every ask site aborts instead of paying for rounds against a dead terminal.
 */
export type ComposeAnswer =
  | { readonly kind: "answer"; readonly text: string }
  | { readonly kind: "closed" };

export interface ComposeIo {
  readonly ask: (question: string) => Promise<ComposeAnswer>;
  readonly say: (message: string) => void;
}

/** The natural-language pipeline description, non-empty after trimming. */
export type Intent = string & { readonly __brand: "Intent" };

export const parseIntent = (raw: string): Intent | null => {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : (trimmed as Intent);
};

export interface ComposeOptions {
  readonly intent: Intent;
  readonly team: Kebab;
  readonly model?: string;
  /** Root dir that contains dags/ and resolvable node_modules. */
  readonly root?: string;
  readonly owner?: string;
  readonly force?: boolean;
  /**
   * Max clarifying-question rounds before the model must draft. Default 2.
   * A non-negative safe integer; `runCompose` throws otherwise.
   */
  readonly maxQuestionRounds?: number;
  /**
   * Max repair rounds per draft (schema and gauntlet failures both count;
   * resets on refinement; `rounds.repairs` stays cumulative). Default 3.
   * A non-negative safe integer; `runCompose` throws otherwise.
   */
  readonly maxRepairRounds?: number;
}

/** Loop telemetry, carried on every outcome arm. */
interface ComposeRounds {
  readonly questions: number;
  readonly repairs: number;
  readonly refinements: number;
}

type ComposeOutcome =
  | {
      readonly ok: true;
      readonly result: Extract<NewResult, { ok: true }>;
      readonly rounds: ComposeRounds;
    }
  // Each failure arm states whether the user's work product (`draft`,
  // replayable via `fugue new --from`) rides along. `draft?` is the most
  // recent gauntlet-proven draft, absent only when none was proven yet.
  | {
      readonly ok: false;
      /** An explicit "abort" answer: a decision, so no draft and no problems. */
      readonly reason: "aborted";
      readonly cause: "user";
      readonly rounds: ComposeRounds;
    }
  | {
      readonly ok: false;
      /** The input stream died: a wall, not a decision. */
      readonly reason: "aborted";
      readonly cause: "input-closed";
      readonly rounds: ComposeRounds;
      readonly draft?: AuthoredDag;
    }
  | {
      readonly ok: false;
      readonly reason: "llm-error" | "repair-exhausted";
      readonly problems: readonly string[];
      readonly rounds: ComposeRounds;
      readonly draft?: AuthoredDag;
    }
  | {
      readonly ok: false;
      /**
       * An environment-class failure of the proving machinery: the gauntlet
       * threw, or its verdict carried errors outside the repairable allowlist
       * (`problems` lists those first, then any co-occurring repairable ones).
       */
      readonly reason: "gauntlet-failed";
      readonly cause: "threw" | "unrepairable-errors";
      readonly problems: readonly string[];
      readonly rounds: ComposeRounds;
      /** The draft in flight when proving failed (not proven). */
      readonly draft: AuthoredDag;
    }
  | {
      readonly ok: false;
      /** The accepted draft could not be written: the writer threw, or refused. */
      readonly reason: "write-failed";
      readonly cause: "threw" | "rejected";
      readonly problems: readonly string[];
      readonly rounds: ComposeRounds;
      /** The accepted draft; the user's work product. */
      readonly draft: AuthoredDag;
    };

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

interface ParsedComposeArgs {
  readonly ok: true;
  readonly options: ComposeOptions;
}

const COMPOSE_FLAGS = {
  valueFlags: ["--team", "--model", "--owner", "--dir"],
  switches: ["--force"],
} as const;

const parseIntentArg = (intent: string | undefined): Checked<Intent> => {
  if (intent === undefined) {
    return reject('missing intent string (e.g. `fugue compose "Process refunds…" --team payments`)');
  }
  const parsed = parseIntent(intent);
  return parsed === null ? reject("intent must be non-empty") : accept(parsed);
};

const parseTeamFlag = (team: string | undefined): Checked<Kebab> => {
  if (team === undefined) return reject("missing --team <team>");
  const parsed = parseKebab(team);
  return parsed === null
    ? reject(`--team '${team}' must be kebab-case (lowercase, digits, single dashes)`)
    : accept(parsed);
};

/** Parse `fugue compose`'s arguments (after the `compose` token), reporting every problem. */
export const parseComposeArgs = (args: readonly string[]): ParsedComposeArgs | Rejected => {
  const scanned = scanArgs(args, COMPOSE_FLAGS);
  const checked = all(
    noProblems(scanned.problems),
    parseIntentArg(scanned.positional),
    parseTeamFlag(scanned.value("--team")),
  );
  if (!checked.ok) return checked;
  const [, intent, team] = checked.value;
  const model = scanned.value("--model");
  const owner = scanned.value("--owner");
  const root = scanned.value("--dir");
  return {
    ok: true,
    options: {
      intent,
      team,
      force: scanned.isSet("--force"),
      ...(model !== undefined ? { model } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(root !== undefined ? { root } : {}),
    },
  };
};

// ---------------------------------------------------------------------------
// The LLM turn contract (closed)
// ---------------------------------------------------------------------------

/**
 * The envelope is validated by `sendStructured`; the draft stays `unknown`
 * so `parseAuthoredDag`, its only consumer, can feed the repair loop.
 */
const ComposeTurnSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("questions"),
    questions: z.array(z.string().min(1)).min(1).max(5),
  }),
  z.object({
    action: z.literal("draft"),
    dag: z.unknown(),
  }),
]);
export type ComposeTurn = z.infer<typeof ComposeTurnSchema>;

// The system prompt's kind/shape vocabulary is derived from the identifiers.ts
// catalogues; the `satisfies` Records make an untaught kind or shape a compile error.

/** One-clause drafting guidance per node kind (rendered `kind (guidance)`). */
const NODE_KIND_GUIDANCE = {
  fetch: "external read",
  transform: "pure mapping",
  llm: "model call — a confidence bucket is added automatically",
  "human-review": "approval gate; NO output field; linear shape only, never first",
  source: "context-only read; sources shape only",
  map: "bounded runtime fan over an inline static child; NO output field; collect gather only",
} satisfies Record<AuthoredNodeKind, string>;

/** Structure syntax + guidance per shape (rendered as the shape table). */
const SHAPE_GUIDANCE = {
  linear: "{order:[...≥2]}                    — a chain",
  "fan-out": "{source,branches:[...≥2],join?}    — parallel branches, optional join",
  diamond: "{source,branches:[...≥2],join}     — parallel branches, required join",
  router:
    "{classifier,cases:[{label,when:{field,equals},to}],default}\n" +
    "           — when.field must be an enum field of the classifier output and\n" +
    "             when.equals one of its values; default is REQUIRED",
  sources: '{sources:[...≥2],join,assemble}    — sources are kind "source"',
} satisfies Record<keyof typeof SHAPE_HELPER_NAME, string>;

const NODE_KIND_LINES = (Object.keys(NODE_FACTORY_NAME) as readonly AuthoredNodeKind[])
  .map((kind) => `${kind} (${NODE_KIND_GUIDANCE[kind]})`)
  .join(", ");

const SHAPE_LINES = (Object.keys(SHAPE_HELPER_NAME) as ReadonlyArray<keyof typeof SHAPE_HELPER_NAME>)
  .map((shape) => `  ${shape.padEnd(8)} ${SHAPE_GUIDANCE[shape]}`)
  .join("\n");

/** Exported for the vocabulary-coverage test — never edited outside compose. */
export const SYSTEM_PROMPT = `You are the drafting half of \`fugue compose\`. You NEVER write code —
you emit or edit a single AuthoredDag JSON document; deterministic codegen
turns it into a validated Fugue DAG.

Respond with exactly one action:
- {"action":"questions","questions":[...]} — at most 5, only when the intent
  is genuinely ambiguous about data sources, decisions, or human gates.
- {"action":"draft","dag":{...}} — a complete AuthoredDag.

AuthoredDag rules (closed vocabulary — the schema rejects anything else):
- fugueAuthored: 1. name/team/node ids/case labels: kebab-case (name and
  node ids must start with a letter).
- input + node outputs are field lists; field types are
  {"kind":"string"|"number"|"boolean"}, {"kind":"enum","values":[...≥2]},
  or {"kind":"array","element":{"fields":[...]}}.
- A map node is one node inside an existing structure. It has widthFrom (one
  direct array field), positive maxWidth, an inline child {id,nodes,structure},
  and gather:{kind:"collect",field}. It omits output; collect derives it.
  Child nodes exclude map and human-review; a child fan-out requires a join.
- Field names must be valid JS identifiers. Node ids must not be JS reserved
  words and must not collide with the identifiers codegen derives from them —
  reserved ids: "dag", "input", "opts", "registration", "z", "confidence",
  plus any id that camelCases to a framework import/const
  (e.g. "create-fetch-node" → createFetchNode, "define-router" →
  defineRouter). Also avoid "<x>-node" ids that
  would shadow a sibling llm node named "<x>" (e.g. "llm-node" collides only
  when a sibling llm node "llm" exists).
- purpose and description fields are single-line (no newlines).
- purpose, description, field descriptions and enum values must not contain
  "{{" (the runtime prompt-placeholder opener).
- Node kinds: ${NODE_KIND_LINES}.
- The auto-injected llm confidence bucket CANNOT be used as a router
  predicate field — declare it explicitly on the classifier output as
  {"kind":"enum","values":${JSON.stringify(CONFIDENCE_BUCKET)}} if you route on it.
- structure is one shape:
${SHAPE_LINES}
- Every node appears in the structure exactly once. Node input schemas are
  DERIVED from the topology — never author them.
- Prefer the simplest shape that fits. Human gates only where the user asked
  for approval.`;

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

const COMPOSE_NODE_ID = nodeId("fugue-compose");

// The LintError kinds fixable by editing the AuthoredDag JSON. Everything else
// is environment/framework-class: re-drafting would burn identical paid rounds,
// so it short-circuits to `gauntlet-failed`. An allowlist, so a new kind
// defaults to the safe short-circuit; `Set<LintError["kind"]>` makes a renamed
// kind a compile error.
const REPAIRABLE_KINDS: ReadonlySet<LintError["kind"]> = new Set<LintError["kind"]>([
  "dag-definition-error",
  "fan-in-key-mismatch",
  "edge-schema-mismatch",
]);

const isRepairable = (e: LintError): boolean => REPAIRABLE_KINDS.has(e.kind);

/** Accept/abort words match case-insensitively; anything else is a refinement request. */
export type AnswerClass =
  | { readonly kind: "accept" }
  | { readonly kind: "abort" }
  | { readonly kind: "refine"; readonly text: string };

/** Trims itself, so "  yes  " can never become a paid refinement round. */
export const classifyAnswer = (text: string): AnswerClass => {
  const trimmed = text.trim();
  if (/^(yes|y|accept)$/i.test(trimmed)) return { kind: "accept" };
  if (/^(abort|no|quit|exit)$/i.test(trimmed)) return { kind: "abort" };
  return { kind: "refine", text: trimmed };
};

/** The one "input stream died" outcome, shared by both prompt sites. */
const inputClosed = (
  rounds: ComposeRounds,
  lastProven: AuthoredDag | null,
): ComposeOutcome => ({
  ok: false,
  reason: "aborted",
  cause: "input-closed",
  rounds,
  ...(lastProven !== null ? { draft: lastProven } : {}),
});

/**
 * NaN/infinity disable comparisons, fractions shift the bound, unsafe counters
 * saturate. A malformed budget is a caller bug, so this throws.
 */
const requireRoundBudget = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer within the safe range, got ${value}`);
  }
  return value;
};

/** Total rendering for any value rejected by an injected compose collaborator. */
const caughtProblem = (cause: unknown): string =>
  safeErrorStack(cause) ?? safeErrorMessage(cause);

/** Render untrusted model values without adding an exception channel to repair. */
const promptJson = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch (cause) {
    return `[unserializable value omitted: ${safeErrorMessage(cause)}]`;
  }
};

const summarize = (dag: AuthoredDag): string =>
  [
    `${dag.name} (${dag.structure.shape}) — ${dag.description}`,
    ...dag.nodes.map((n) => `  - ${n.id} (${n.kind}): ${n.purpose}`),
  ].join("\n");

export const runCompose = async (
  options: ComposeOptions,
  llm: LlmClient,
  io: ComposeIo,
  // Injectable: the schema makes a real gauntlet-failing draft nearly unrepresentable.
  gauntlet: (dag: AuthoredDag, root: string) => Promise<GauntletResult> = runGauntlet,
): Promise<ComposeOutcome> => {
  const model = options.model ?? DEFAULT_MODEL;
  const root = options.root !== undefined
    ? resolveRoot(options.root, process.cwd())
    : process.cwd();
  const maxQuestions = requireRoundBudget(options.maxQuestionRounds ?? 2, "maxQuestionRounds");
  const maxRepairs = requireRoundBudget(options.maxRepairRounds ?? 3, "maxRepairRounds");

  const rounds = { questions: 0, repairs: 0, refinements: 0 };
  // Per-draft repair budget, reset by each refinement.
  let draftRepairs = 0;

  const conversation: string[] = [
    `Team: ${options.team}`,
    `Intent: ${options.intent}`,
  ];

  let lastProven: AuthoredDag | null = null;
  const failClosed = (
    reason: "llm-error" | "repair-exhausted",
    problems: readonly string[],
  ): Extract<ComposeOutcome, { reason: "llm-error" | "repair-exhausted" }> => ({
    ok: false,
    reason,
    problems,
    rounds,
    ...(lastProven !== null ? { draft: lastProven } : {}),
  });

  const turn = async (extra?: string): Promise<ComposeTurn | { readonly error: string }> => {
    const user = [...conversation, ...(extra !== undefined ? [extra] : [])].join("\n\n");
    try {
      const res = await llm.sendStructured({
        system: SYSTEM_PROMPT,
        user,
        model,
        schema: ComposeTurnSchema,
        nodeId: COMPOSE_NODE_ID,
        // Structured edits of a closed document: as reproducible as the provider allows.
        temperature: 0,
      });
      if (!res.ok) return { error: formatFrameworkError(res.error) };
      return res.value.output;
    } catch (cause) {
      return { error: caughtProblem(cause) };
    }
  };

  type DraftAttempt =
    | { readonly ok: true; readonly dag: AuthoredDag }
    | { readonly ok: false; readonly outcome: Extract<ComposeOutcome, { ok: false }> };

  // Schema gate. A schema failure is a repair round like a gauntlet failure
  // (mutual recursion with `correctedDraftTurn`, bounded by the budget).
  // `--team` is enforced here: it reaches the model only as prose, and a
  // drifting draft would otherwise write to `dags/<the model's team>/`.
  const parseDraftWithRepairs = async (first: Extract<ComposeTurn, { action: "draft" }>): Promise<DraftAttempt> => {
    const parsed = parseAuthoredDag(first.dag);
    if (parsed.ok && parsed.dag.team === options.team) return { ok: true, dag: parsed.dag };
    const problems = parsed.ok
      ? [`team must be '${options.team}' (from --team), got '${parsed.dag.team}'`]
      : parsed.problems;
    if (draftRepairs >= maxRepairs) {
      return { ok: false, outcome: failClosed("repair-exhausted", problems) };
    }
    draftRepairs++;
    rounds.repairs++;
    return correctedDraftTurn(
      `Your draft failed schema validation. Problems:\n${promptJson(problems)}\n` +
        `Current draft:\n${promptJson(first.dag)}\n` +
        `Return a corrected {"action":"draft","dag":{...}}.`,
    );
  };

  // Send a repair/refinement prompt; fail closed on a transport error or a
  // questions turn, else push the draft through the schema gate.
  const correctedDraftTurn = async (
    prompt: string,
    expected: "corrected" | "refined" = "corrected",
  ): Promise<DraftAttempt> => {
    const t = await turn(prompt);
    if ("error" in t) return { ok: false, outcome: failClosed("llm-error", [t.error]) };
    if (t.action !== "draft") {
      return {
        ok: false,
        outcome: failClosed("llm-error", [`expected a ${expected} draft, got questions`]),
      };
    }
    return parseDraftWithRepairs(t);
  };

  // --- interview → first draft ---
  let draft: AuthoredDag | null = null;
  while (draft === null) {
    const mustDraft = rounds.questions >= maxQuestions;
    const t = await turn(mustDraft ? "No more questions — produce the draft now." : undefined);
    if ("error" in t) return failClosed("llm-error", [t.error]);
    if (t.action === "questions" && !mustDraft) {
      rounds.questions++;
      for (const q of t.questions) {
        const answer = await io.ask(q);
        if (answer.kind === "closed") return inputClosed(rounds, lastProven);
        conversation.push(`Q: ${q}\nA: ${answer.text}`);
      }
      continue;
    }
    if (t.action !== "draft") {
      return failClosed("llm-error", ["model kept asking questions past the round limit"]);
    }
    const attempt = await parseDraftWithRepairs(t);
    if (!attempt.ok) return attempt.outcome;
    draft = attempt.dag;
  }

  // A gauntlet throw is an environment failure; fail closed with the draft.
  type Proven =
    | { readonly ok: true; readonly verdict: GauntletResult }
    | { readonly ok: false; readonly outcome: Extract<ComposeOutcome, { ok: false }> };
  const prove = async (d: AuthoredDag): Promise<Proven> => {
    try {
      return { ok: true, verdict: await gauntlet(d, root) };
    } catch (e) {
      return {
        ok: false,
        outcome: {
          ok: false,
          reason: "gauntlet-failed",
          cause: "threw",
          problems: [caughtProblem(e)],
          rounds,
          draft: d,
        },
      };
    }
  };

  // --- validate → present → refine, until accept/abort ---
  for (;;) {
    let proven = await prove(draft);
    if (!proven.ok) return proven.outcome;
    let verdict = proven.verdict;
    while (!verdict.ok) {
      const unrepairable = verdict.errors.filter((e) => !isRepairable(e));
      if (unrepairable.length > 0) {
        const repairable = verdict.errors.filter(isRepairable);
        return {
          ok: false,
          reason: "gauntlet-failed",
          cause: "unrepairable-errors",
          problems: [...unrepairable, ...repairable].map(formatLintError),
          rounds,
          draft,
        };
      }
      if (draftRepairs >= maxRepairs) {
        return failClosed("repair-exhausted", verdict.errors.map(formatLintError));
      }
      draftRepairs++;
      rounds.repairs++;
      const attempt = await correctedDraftTurn(
        `Your draft failed validation. Structured violations:\n${promptJson(verdict.errors)}\n` +
          `Current draft:\n${promptJson(draft)}\n` +
          `Return a corrected {"action":"draft","dag":{...}}.`,
      );
      if (!attempt.ok) return attempt.outcome;
      draft = attempt.dag;
      proven = await prove(draft);
      if (!proven.ok) return proven.outcome;
      verdict = proven.verdict;
    }
    lastProven = draft;

    // Rendered from the generated code's DescribedDag: the user approves the real thing.
    io.say(`\n${summarize(draft)}\n\n${describedToMermaid(verdict.described)}\n`);
    if (verdict.warnings.length > 0) {
      io.say(`Warnings:\n${verdict.warnings.map((warning) => `  - ${warning}`).join("\n")}`);
    }
    if (verdict.advisories.length > 0) {
      io.say(`Advisories:\n${verdict.advisories.map((a) => `  - ${a.kind}: ${a.message}`).join("\n")}`);
    }

    // A blank answer is re-asked locally, not sent as a paid refinement.
    let answer = "";
    for (;;) {
      const res = await io.ask('Accept this DAG? ("yes" to write, "abort", or describe a refinement)');
      if (res.kind === "closed") return inputClosed(rounds, lastProven);
      answer = res.text.trim();
      if (answer.length > 0) break;
      io.say('Please answer "yes" to write, "abort" to quit, or describe a refinement.');
    }
    const classified = classifyAnswer(answer);
    if (classified.kind === "accept") {
      let result: NewResult;
      try {
        result = await writeAuthoredScaffold(
          draft,
          {
            root,
            force: options.force ?? false,
            ...(options.owner !== undefined ? { owner: options.owner } : {}),
          },
          verdict.advisories,
          verdict.warnings,
        );
      } catch (e) {
        return {
          ok: false,
          reason: "write-failed",
          cause: "threw",
          problems: [caughtProblem(e)],
          rounds,
          draft,
        };
      }
      if (!result.ok) {
        return {
          ok: false,
          reason: "write-failed",
          cause: "rejected",
          problems: result.problems,
          rounds,
          draft,
        };
      }
      return { ok: true, result, rounds };
    }
    if (classified.kind === "abort") {
      return { ok: false, reason: "aborted", cause: "user", rounds };
    }

    rounds.refinements++;
    draftRepairs = 0; // a refinement is a new draft — fresh repair budget
    conversation.push(`Refinement request: ${classified.text}`);
    const attempt = await correctedDraftTurn(
      `Current accepted-so-far draft:\n${promptJson(draft)}\n` +
        `Apply the refinement above and return {"action":"draft","dag":{...}}.`,
      "refined",
    );
    if (!attempt.ok) return attempt.outcome;
    draft = attempt.dag;
  }
};
