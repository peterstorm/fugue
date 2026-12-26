// Test helper for the kernel's transition ordinal.
// Mints through the real parser, so a fixture can never hold an ordinal the
// wire boundary would refuse.

import { parseTransitionOrdinal, type TransitionOrdinal } from "../state-machine/transition-ordinal.js";

/** Parse a fixture ordinal; throws on a value the boundary would refuse. */
export const T = (n: number): TransitionOrdinal => {
  const parsed = parseTransitionOrdinal(n);
  if (!parsed.ok) throw new Error(`fixture transition ordinal: ${parsed.error.message}`);
  return parsed.value;
};
