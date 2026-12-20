import { isAbsolute, resolve } from "node:path";

/** Resolve a possibly-relative path against `cwd`; the caller reads `process.cwd()`. */
export const resolveRoot = (p: string, cwd: string): string =>
  isAbsolute(p) ? p : resolve(cwd, p);
