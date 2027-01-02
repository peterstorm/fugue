/** Logging and error-text helpers shared by the bot modules. No framework dependency. */

export type TeamsBotLogger = {
  readonly info?: (msg: string, data?: Record<string, unknown>) => void;
  readonly warn?: (msg: string, data?: Record<string, unknown>) => void;
  readonly error?: (msg: string, data?: Record<string, unknown>) => void;
};

const UNPRINTABLE_ERROR = "<unprintable error>";

const safelyStringCoerce = (value: unknown): string | null => {
  try {
    return String(value);
  } catch {
    // unread-failure: a value refusing coercion falls through to the tag
    return null;
  }
};

const safelyObjectTag = (value: object): string | null => {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    // unread-failure: a hostile proxy refusing introspection is unprintable
    return null;
  }
};

/** Total human message for an arbitrary caught value, preferring a string `message`. */
export const safeErrorMessage = (error: unknown): string => {
  if (typeof error === "string") return error;
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    try {
      const message: unknown = Reflect.get(error, "message");
      if (typeof message === "string") return message;
    } catch {
      // unread-failure: a hostile getter falls through to coercion and tag
    }
    const coerced = safelyStringCoerce(error);
    if (coerced !== null) return coerced;
    const tag = safelyObjectTag(error);
    return tag ?? UNPRINTABLE_ERROR;
  }
  return safelyStringCoerce(error) ?? UNPRINTABLE_ERROR;
};

export const logSafely = (
  logger: TeamsBotLogger | undefined,
  level: "info" | "warn" | "error",
  message: string,
  data: Record<string, unknown>,
): void => {
  const method = logger?.[level];
  if (method === undefined) return;
  try {
    method(message, data);
  } catch {
    // unread-failure: diagnostic logging must not alter the bot's result
  }
};

/** A thrown value's `name`, else its type; never its message. */
export const thrownNameOf = (thrown: unknown): string => {
  if (typeof thrown === "object" && thrown !== null) {
    try {
      const name: unknown = Reflect.get(thrown, "name");
      if (typeof name === "string") return name;
    } catch {
      // unread-failure: an unreadable name falls back to the value's type
    }
  }
  return thrown === null ? "null" : typeof thrown;
};

export const tryCatch = <T>(
  work: () => T,
  describe: (error: unknown) => string = safeErrorMessage,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string } => {
  try {
    return { ok: true, value: work() };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
};
