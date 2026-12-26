import type { LogPort } from "./ports.js";

/** One line of the host's structured log. Throws when `data` cannot be put into JSON. */
export const jsonLogLine = (
  level: keyof LogPort,
  message: string,
  data: Record<string, unknown> | undefined,
  now: () => Date,
): string => JSON.stringify({ level, msg: message, ...data, ts: now().toISOString() });
