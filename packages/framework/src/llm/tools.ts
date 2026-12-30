// Runtime smart constructors for the `ToolName` / `ToolDef` types in `types/llm.ts`.

import { repeatProblem } from "../shared/repeat-declaration.js";
import type { AnyToolDef, ToolDef, ToolName } from "../types/llm.js";
import type { KeyedToolSideEffects, SideEffectKind, ToolSideEffects, UnkeyedToolSideEffects } from "../types/side-effects.js";

const TOOL_NAME_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export function assertValidToolName(name: string): asserts name is ToolName {
  if (!TOOL_NAME_REGEX.test(name)) {
    throw new Error(
      `Invalid tool name "${name}": must match ${TOOL_NAME_REGEX.source}`,
    );
  }
}

/** Smart constructor for `ToolName`; throws at definition time on a name the model APIs reject. */
export function toolName(name: string): ToolName {
  assertValidToolName(name);
  return name;
}

/** Authoring shape for `tool()`: `ToolDef` with a raw `name: string`. */
export interface ToolDefInput<I, O, S extends ToolSideEffects<I> = ToolSideEffects<I>>
  extends Omit<ToolDef<I, O, S>, "name"> {
  readonly name: string;
}

export function ensureToolNames(tools: readonly Pick<AnyToolDef, "name">[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    assertValidToolName(tool.name);
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate tool name "${tool.name}"`);
    }
    seen.add(tool.name);
  }
}

const KINDS: Readonly<Record<SideEffectKind, true>> = { none: true, reads: true, writes: true, "external-call": true };

/** Throws when a tool does not say what it does outside, or what a repeat of its effect does (ADR-0140). */
export function ensureToolEffects(tools: readonly Pick<AnyToolDef, "name" | "sideEffects">[]): void {
  for (const { name, sideEffects } of tools) {
    // Untyped callers can leave it out.
    const declared: Readonly<Record<string, unknown>> = { ...sideEffects };
    if (!Object.hasOwn(KINDS, String(declared.kind))) {
      throw new Error(`Tool "${name}" must declare sideEffects with kind ${Object.keys(KINDS).join(", ")}`);
    }
    const problem = repeatProblem(declared);
    if (problem !== undefined) throw new Error(`Tool "${name}" ${problem}`);
  }
}

/**
 * Smart constructor for `ToolDef`. With an `idempotencyKey` in `sideEffects`,
 * `run` reads the scoped key as `ctx.idempotencyKey`. The checks at the loop
 * boundary stay for tools assembled without this constructor.
 */
export function tool<I, O>(def: ToolDefInput<I, O, KeyedToolSideEffects<I>>): ToolDef<I, O, KeyedToolSideEffects<I>>;
export function tool<I, O>(def: ToolDefInput<I, O, UnkeyedToolSideEffects>): ToolDef<I, O, UnkeyedToolSideEffects>;
export function tool<I, O>(def: ToolDefInput<I, O>): ToolDef<I, O>;
export function tool<I, O, S extends ToolSideEffects<I>>(def: ToolDefInput<I, O, S>): ToolDef<I, O, S> {
  const branded = toolName(def.name);
  ensureToolEffects([{ name: branded, sideEffects: def.sideEffects }]);
  return { ...def, name: branded };
}
