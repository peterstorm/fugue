// Test helper: narrows a fixture error through the real guard, so a fixture
// can never park on an error a retry would clear.

import { isNonRetriable, type FrameworkError, type NonRetriableError } from "../types/errors.js";

/** `error`, narrowed; throws on a retriable one. */
export const nonRetriable = <E extends FrameworkError>(error: E): E & NonRetriableError => {
  if (!isNonRetriable(error)) throw new Error(`fixture error is retriable: ${error.kind}`);
  return error;
};
