/**
 * RedactedSecret (FR-022, INV-3): a credential held without exposure.
 *
 * Every serialisation a log line, an audit record, an error message or an
 * HTTP body could apply renders "[redacted]", never the value: JSON.stringify,
 * String(), a template literal, string concatenation, Bun.inspect (what
 * console.log prints) and node:util's inspect. Object.keys, spread and
 * structuredClone find no own property to copy. revealSecret is the only
 * reader, and it reads back exactly what redactSecret was given.
 */

import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import * as fc from "fast-check";
import { redactSecret, revealSecret } from "../redacted-secret.js";

const REDACTED = "[redacted]";

/**
 * Credential-shaped values: any string longer than every fixed rendering
 * below, so "the rendering does not contain the value" is a real check rather
 * than a coincidence of a short value being a substring of "[redacted]".
 */
const credential = fc.string({ minLength: 32, maxLength: 512, unit: "binary" });

/** The renderings an observable surface could produce from a secret. */
const renderingsOf = (secret: ReturnType<typeof redactSecret>): readonly string[] => [
  JSON.stringify(secret),
  JSON.stringify({ token: secret, nested: [secret] }),
  String(secret),
  `${secret}`,
  "token: " + secret,
  Bun.inspect(secret),
  Bun.inspect({ token: secret }),
  inspect(secret),
  inspect({ token: secret }, { showHidden: true, depth: 10 }),
  JSON.stringify(Object.keys(secret)),
  JSON.stringify({ ...secret }),
  JSON.stringify(structuredClone(secret)),
  Bun.inspect(structuredClone(secret)),
  new Error(`refused: ${secret}`).message,
];

describe("redactSecret", () => {
  test("no rendering of a RedactedSecret ever contains the value", async () => {
    await fc.assert(
      fc.property(credential, (value) => {
        const secret = redactSecret(value);
        for (const rendering of renderingsOf(secret)) {
          expect(rendering.includes(value)).toBe(false);
        }
      }),
    );
  });

  test("toJSON, toString, String(), template literals and inspection render exactly [redacted]", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary" }), (value) => {
        const secret = redactSecret(value);
        expect(secret.toJSON()).toBe(REDACTED);
        expect(secret.toString()).toBe(REDACTED);
        expect(JSON.stringify(secret)).toBe(JSON.stringify(REDACTED));
        expect(JSON.stringify({ token: secret })).toBe(`{"token":"${REDACTED}"}`);
        expect(String(secret)).toBe(REDACTED);
        expect(`${secret}`).toBe(REDACTED);
        expect(Bun.inspect(secret)).toBe(REDACTED);
        expect(inspect(secret)).toBe(REDACTED);
      }),
    );
  });

  test("has no own property, enumerable or not, and nothing to spread or clone", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary" }), (value) => {
        const secret = redactSecret(value);
        expect(Object.keys(secret)).toEqual([]);
        expect(Reflect.ownKeys(secret)).toEqual([]);
        expect(Object.entries({ ...secret })).toEqual([]);
        expect(Reflect.ownKeys(structuredClone(secret))).toEqual([]);
      }),
    );
  });

  test("is frozen, its rendering included", () => {
    const secret = redactSecret("s3cr3t-bearer-token-value-0123456789");
    expect(Object.isFrozen(secret)).toBe(true);
    expect(Object.isFrozen(Object.getPrototypeOf(secret))).toBe(true);
    expect(() => {
      Object.defineProperty(secret, "value", { value: "leak", enumerable: true });
    }).toThrow(TypeError);
  });

  test("no rendering can be patched, on the prototype or the instance: strict-mode assignment throws and the rendering stays [redacted]", () => {
    // An ES module is strict code, so assigning to a frozen object's property throws rather than failing silently.
    const value = "s3cr3t-bearer-token-value-0123456789";
    const secret = redactSecret(value);
    const prototype: Record<PropertyKey, unknown> = Object.getPrototypeOf(secret);
    const instance = secret as unknown as Record<PropertyKey, unknown>;
    const leak = (): string => value;
    const renderings = ["toString", "toJSON", Symbol.for("nodejs.util.inspect.custom"), Bun.inspect.custom] as const;

    for (const rendering of renderings) {
      expect(() => {
        prototype[rendering] = leak;
      }).toThrow(TypeError);
      expect(() => {
        instance[rendering] = leak;
      }).toThrow(TypeError);
      expect(() => {
        Object.defineProperty(prototype, rendering, { value: leak });
      }).toThrow(TypeError);
    }

    expect(String(secret)).toBe(REDACTED);
    expect(JSON.stringify(secret)).toBe(JSON.stringify(REDACTED));
    expect(Bun.inspect(secret)).toBe(REDACTED);
    expect(inspect(secret)).toBe(REDACTED);
  });
});

describe("revealSecret", () => {
  test("reads back exactly the value redactSecret was given", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary" }), (value) => {
        expect(revealSecret(redactSecret(value))).toBe(value);
      }),
    );
  });

  test("keeps each secret's value separate", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const first = redactSecret(a);
        const second = redactSecret(b);
        expect(revealSecret(first)).toBe(a);
        expect(revealSecret(second)).toBe(b);
      }),
    );
  });

  test("refuses a structured clone, which carries no value: a defect, never an empty credential", () => {
    const clone = structuredClone(redactSecret("s3cr3t-bearer-token-value-0123456789"));
    expect(() => revealSecret(clone)).toThrow(TypeError);
    expect(() => revealSecret(clone)).toThrow("revealSecret: the value was not built by redactSecret");
  });
});
