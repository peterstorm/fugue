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
import { err, ok, type Result } from "../types/result.js";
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

type Gauntlet = (dag: AuthoredDag, root: string) => Promise<GauntletResult>;

type FailedOutcome = Extract<ComposeOutcome, { ok: false }>;

/** One conversation: its fixed collaborators and budgets, and what it has used so far. */
interface ComposeSession {
  readonly options: ComposeOptions;
  readonly llm: LlmClient;
  readonly io: ComposeIo;
  readonly gauntlet: Gauntlet;
  readonly model: string;
  readonly root: string;
  readonly maxQuestions: number;
  readonly maxRepairs: number;
  readonly rounds: { questions: number; repairs: number; refinements: number };
  readonly conversation: string[];
  /** Per-draft repair budget, reset by each refinement. */
  draftRepairs: number;
  lastProven: AuthoredDag | null;
}

const startSession = (options: ComposeOptions, llm: LlmClient, io: ComposeIo, gauntlet: Gauntlet): ComposeSession => ({
  options,
  llm,
  io,
  gauntlet,
  model: options.model ?? DEFAULT_MODEL,
  root: options.root !== undefined ? resolveRoot(options.root, process.cwd()) : process.cwd(),
  maxQuestions: requireRoundBudget(options.maxQuestionRounds ?? 2, "maxQuestionRounds"),
  maxRepairs: requireRoundBudget(options.maxRepairRounds ?? 3, "maxRepairRounds"),
  rounds: { questions: 0, repairs: 0, refinements: 0 },
  conversation: [`Team: ${options.team}`, `Intent: ${options.intent}`],
  draftRepairs: 0,
  lastProven: null,
});

/** What every outcome after a proven draft hands back to the user. */
const provenDraft = ({ lastProven }: ComposeSession): { readonly draft?: AuthoredDag } =>
  lastProven !== null ? { draft: lastProven } : {};

/** The one "input stream died" outcome, shared by both prompt sites. */
const inputClosed = (session: ComposeSession): FailedOutcome => ({
  ok: false,
  reason: "aborted",
  cause: "input-closed",
  rounds: session.rounds,
  ...provenDraft(session),
});

const failClosed = (
  session: ComposeSession,
  reason: "llm-error" | "repair-exhausted",
  problems: readonly string[],
): FailedOutcome => ({ ok: false, reason, problems, rounds: session.rounds, ...provenDraft(session) });

/** One paid round: the conversation so far, plus `extra` for this round only. */
const askModel = async (
  { llm, model, conversation }: ComposeSession,
  extra?: string,
): Promise<Result<ComposeTurn, string>> => {
  try {
    const res = await llm.sendStructured({
      system: SYSTEM_PROMPT,
      user: [...conversation, ...(extra !== undefined ? [extra] : [])].join("\n\n"),
      model,
      schema: ComposeTurnSchema,
      // No temperature: `--model` may name a current Claude model, which refuses one.
      nodeId: COMPOSE_NODE_ID,
    });
    return res.ok ? ok(res.value.output) : err(formatFrameworkError(res.error));
  } catch (cause) {
    return err(caughtProblem(cause));
  }
};

/** Take one repair round from the draft's budget; `false` when none is left. */
const takeRepair = (session: ComposeSession): boolean => {
  if (session.draftRepairs >= session.maxRepairs) return false;
  session.draftRepairs++;
  session.rounds.repairs++;
  return true;
};

/**
 * Schema gate. A schema failure is a repair round like a gauntlet failure
 * (mutual recursion with `correctedDraft`, bounded by the budget). `--team` is
 * enforced here: it reaches the model only as prose, and a drifting draft would
 * otherwise write to `dags/<the model's team>/`.
 */
const parseDraftWithRepairs = async (
  session: ComposeSession,
  first: Extract<ComposeTurn, { action: "draft" }>,
): Promise<Result<AuthoredDag, FailedOutcome>> => {
  const { team } = session.options;
  const parsed = parseAuthoredDag(first.dag);
  if (parsed.ok && parsed.dag.team === team) return ok(parsed.dag);
  const problems = parsed.ok
    ? [`team must be '${team}' (from --team), got '${parsed.dag.team}'`]
    : parsed.problems;
  if (!takeRepair(session)) return err(failClosed(session, "repair-exhausted", problems));
  return correctedDraft(
    session,
    `Your draft failed schema validation. Problems:\n${promptJson(problems)}\n` +
      `Current draft:\n${promptJson(first.dag)}\n` +
      `Return a corrected {"action":"draft","dag":{...}}.`,
  );
};

/**
 * Send a repair/refinement prompt; fail closed on a transport error or a
 * questions turn, else push the draft through the schema gate.
 */
const correctedDraft = async (
  session: ComposeSession,
  prompt: string,
  expected: "corrected" | "refined" = "corrected",
): Promise<Result<AuthoredDag, FailedOutcome>> => {
  const turn = await askModel(session, prompt);
  if (!turn.ok) return err(failClosed(session, "llm-error", [turn.error]));
  return turn.value.action === "draft"
    ? parseDraftWithRepairs(session, turn.value)
    : err(failClosed(session, "llm-error", [`expected a ${expected} draft, got questions`]));
};

/** Ask the model's questions, up to the limit, until it drafts. */
const interview = async (session: ComposeSession): Promise<Result<AuthoredDag, FailedOutcome>> => {
  for (;;) {
    const mustDraft = session.rounds.questions >= session.maxQuestions;
    const turn = await askModel(session, mustDraft ? "No more questions — produce the draft now." : undefined);
    if (!turn.ok) return err(failClosed(session, "llm-error", [turn.error]));
    if (turn.value.action === "draft") return parseDraftWithRepairs(session, turn.value);
    if (mustDraft) {
      return err(failClosed(session, "llm-error", ["model kept asking questions past the round limit"]));
    }
    session.rounds.questions++;
    for (const question of turn.value.questions) {
      const answer = await session.io.ask(question);
      if (answer.kind === "closed") return err(inputClosed(session));
      session.conversation.push(`Q: ${question}\nA: ${answer.text}`);
    }
  }
};

/** Run the gauntlet once. A throw or an error no redraft can fix is an environment failure. */
const prove = async (
  { gauntlet, root, rounds }: ComposeSession,
  draft: AuthoredDag,
): Promise<Result<GauntletResult, FailedOutcome>> => {
  const failed = (cause: "threw" | "unrepairable-errors", problems: readonly string[]) =>
    err<FailedOutcome>({ ok: false, reason: "gauntlet-failed", cause, problems, rounds, draft });
  let verdict: GauntletResult;
  try {
    verdict = await gauntlet(draft, root);
  } catch (e) {
    return failed("threw", [caughtProblem(e)]);
  }
  if (verdict.ok || verdict.errors.every(isRepairable)) return ok(verdict);
  const unrepairable = verdict.errors.filter((e) => !isRepairable(e));
  return failed("unrepairable-errors", [...unrepairable, ...verdict.errors.filter(isRepairable)].map(formatLintError));
};

interface ProvenDraft {
  readonly draft: AuthoredDag;
  readonly verdict: Extract<GauntletResult, { ok: true }>;
}

/** Prove a draft, letting the model repair it within the budget. */
const proveWithRepairs = async (
  session: ComposeSession,
  first: AuthoredDag,
): Promise<Result<ProvenDraft, FailedOutcome>> => {
  let draft = first;
  for (;;) {
    const proven = await prove(session, draft);
    if (!proven.ok) return proven;
    const verdict = proven.value;
    if (verdict.ok) {
      session.lastProven = draft;
      return ok({ draft, verdict });
    }
    if (!takeRepair(session)) {
      return err(failClosed(session, "repair-exhausted", verdict.errors.map(formatLintError)));
    }
    const repaired = await correctedDraft(
      session,
      `Your draft failed validation. Structured violations:\n${promptJson(verdict.errors)}\n` +
        `Current draft:\n${promptJson(draft)}\n` +
        `Return a corrected {"action":"draft","dag":{...}}.`,
    );
    if (!repaired.ok) return repaired;
    draft = repaired.value;
  }
};

/** Rendered from the generated code's DescribedDag: the user approves the real thing. */
const present = (io: ComposeIo, { draft, verdict }: ProvenDraft): void => {
  io.say(`\n${summarize(draft)}\n\n${describedToMermaid(verdict.described)}\n`);
  if (verdict.warnings.length > 0) {
    io.say(`Warnings:\n${verdict.warnings.map((warning) => `  - ${warning}`).join("\n")}`);
  }
  if (verdict.advisories.length > 0) {
    io.say(`Advisories:\n${verdict.advisories.map((a) => `  - ${a.kind}: ${a.message}`).join("\n")}`);
  }
};

/** A blank answer is re-asked locally, not sent as a paid refinement. */
const askApproval = async (session: ComposeSession): Promise<Result<AnswerClass, FailedOutcome>> => {
  for (;;) {
    const res = await session.io.ask('Accept this DAG? ("yes" to write, "abort", or describe a refinement)');
    if (res.kind === "closed") return err(inputClosed(session));
    if (res.text.trim().length > 0) return ok(classifyAnswer(res.text));
    session.io.say('Please answer "yes" to write, "abort" to quit, or describe a refinement.');
  }
};

const writeAccepted = async (
  { options, root, rounds }: ComposeSession,
  { draft, verdict }: ProvenDraft,
): Promise<ComposeOutcome> => {
  const failed = (cause: "threw" | "rejected", problems: readonly string[]): ComposeOutcome =>
    ({ ok: false, reason: "write-failed", cause, problems, rounds, draft });
  try {
    const result = await writeAuthoredScaffold(
      draft,
      { root, force: options.force ?? false, ...(options.owner !== undefined ? { owner: options.owner } : {}) },
      verdict.advisories,
      verdict.warnings,
    );
    return result.ok ? { ok: true, result, rounds } : failed("rejected", result.problems);
  } catch (e) {
    return failed("threw", [caughtProblem(e)]);
  }
};

/** A refinement is a new draft, so it gets a fresh repair budget. */
const refine = (session: ComposeSession, draft: AuthoredDag, request: string): Promise<Result<AuthoredDag, FailedOutcome>> => {
  session.rounds.refinements++;
  session.draftRepairs = 0;
  session.conversation.push(`Refinement request: ${request}`);
  return correctedDraft(
    session,
    `Current accepted-so-far draft:\n${promptJson(draft)}\n` +
      `Apply the refinement above and return {"action":"draft","dag":{...}}.`,
    "refined",
  );
};

export const runCompose = async (
  options: ComposeOptions,
  llm: LlmClient,
  io: ComposeIo,
  // Injectable: the schema makes a real gauntlet-failing draft nearly unrepresentable.
  gauntlet: Gauntlet = runGauntlet,
): Promise<ComposeOutcome> => {
  const session = startSession(options, llm, io, gauntlet);
  let drafted = await interview(session);
  for (;;) {
    if (!drafted.ok) return drafted.error;
    const proven = await proveWithRepairs(session, drafted.value);
    if (!proven.ok) return proven.error;
    present(io, proven.value);
    const answer = await askApproval(session);
    if (!answer.ok) return answer.error;
    if (answer.value.kind === "accept") return writeAccepted(session, proven.value);
    if (answer.value.kind === "abort") {
      return { ok: false, reason: "aborted", cause: "user", rounds: session.rounds };
    }
    drafted = await refine(session, proven.value.draft, answer.value.text);
  }
};
