/**
 * Runtime of CT-1's RedactedSecret (FR-022, INV-3): a credential held without
 * exposure.
 *
 * The value lives in a private class field, so the secret has no own property
 * at all: Object.keys, spread, JSON and structuredClone find nothing to copy.
 * Every rendering an observable surface could apply (toJSON, toString, hence
 * String() and template literals, and the inspect hook Bun.inspect,
 * console.log and node:util share) yields "[redacted]". The instance and its
 * prototype are frozen, so no rendering can be patched afterwards.
 *
 * revealSecret is the only reader. Its callers are the Entra form-body
 * builders, the custody cipher's seal and the user-token verifier.
 */

import type { RedactedSecret } from "./run-authority-contract.js";

const REDACTED = "[redacted]";

/** Bun.inspect.custom and node:util's inspect.custom are this one registered symbol. */
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

class Redacted {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }

  toJSON(): typeof REDACTED {
    return REDACTED;
  }

  toString(): typeof REDACTED {
    return REDACTED;
  }

  [inspectCustom](): typeof REDACTED {
    return REDACTED;
  }

  /** A structured clone or a cast object carries no value: reading one is a defect, never an empty credential. */
  static reveal(secret: object): string {
    if (!(#value in secret)) {
      throw new TypeError("revealSecret: the value was not built by redactSecret");
    }
    return secret.#value;
  }
}

Object.freeze(Redacted.prototype);

/** The only RedactedSecret builder. The cast adds the type-only brand symbol, which has no runtime value. */
export const redactSecret = (value: string): RedactedSecret => new Redacted(value) as unknown as RedactedSecret;

/** The only reader of a RedactedSecret's value. */
export const revealSecret = (secret: RedactedSecret): string => Redacted.reveal(secret);
