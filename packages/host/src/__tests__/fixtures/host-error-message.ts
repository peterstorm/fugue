import type { HostError } from "../../domain/host-error.js";

/** The message of an error that carries one. Fails the test on a kind that has none. */
export const hostErrorMessage = (error: HostError): string => {
  if ("message" in error) return error.message;
  throw new Error(`expected a host error with a message, got ${error.kind}`);
};
