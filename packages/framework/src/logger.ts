// Framework-level logger seam for non-fatal failures, so hosts can capture
// them instead of `console.*`. Callers use `fwLogger()`; the host wires
// `setFrameworkLogger` (typically alongside `initTracing`). Defaults to console.

export interface FrameworkLogger {
  debug(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}

const consoleLogger: FrameworkLogger = {
  debug(msg, ...args) {
    console.debug(msg, ...args);
  },
  info(msg, ...args) {
    console.info(msg, ...args);
  },
  warn(msg, ...args) {
    console.warn(msg, ...args);
  },
  error(msg, ...args) {
    console.error(msg, ...args);
  },
};

let _logger: FrameworkLogger = consoleLogger;

/** Install a host-provided logger, replacing the prior one. Rejects null/undefined. */
export const setFrameworkLogger = (logger: FrameworkLogger): void => {
  if (logger == null) {
    throw new TypeError("setFrameworkLogger: logger must not be null or undefined");
  }
  _logger = logger;
};

/**
 * Reset to the console-backed default. Test-only; not on the public barrel.
 */
export const __resetFrameworkLogger = (): void => {
  _logger = consoleLogger;
};

/** The current framework logger; never null. */
export const fwLogger = (): FrameworkLogger => _logger;

/** Emit a diagnostic without allowing a logger transport failure to alter control flow. */
export const logFrameworkWithoutThrowing = (
  level: keyof FrameworkLogger,
  message: string,
  ...args: readonly unknown[]
): void => {
  try {
    fwLogger()[level](message, ...args);
  } catch {
    // Diagnostics are subordinate to the modeled operation outcome.
  }
};
