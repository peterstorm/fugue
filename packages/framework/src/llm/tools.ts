// Runtime smart constructors for the `ToolName` / `ToolDef` types in `types/llm.ts`.

import type { ToolDef, ToolName } from "../types/llm.js";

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
export interface ToolDefInput<I, O> extends Omit<ToolDef<I, O>, "name"> {
  readonly name: string;
}

export function ensureToolNames(tools: readonly ToolDef<unknown, unknown>[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    assertValidToolName(tool.name);
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate tool name "${tool.name}"`);
    }
    seen.add(tool.name);
  }
}

/**
 * Smart constructor for `ToolDef`. The `ensureToolNames` check at the loop
 * boundary stays for tools assembled without this constructor.
 */
export const tool = <I, O>(def: ToolDefInput<I, O>): ToolDef<I, O> => {
  const branded = toolName(def.name);
  return { ...def, name: branded };
};
