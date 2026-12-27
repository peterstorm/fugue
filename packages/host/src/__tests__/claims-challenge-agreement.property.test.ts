/**
 * The host and the browser client read a claims challenge alike (ADR-0111).
 *
 * The framework's `parseClaimsChallenge` writes the challenge the host
 * publishes; @fuguejs/delegation-client takes no framework runtime, so it
 * reads that challenge with its own copy of the bounds (`claimsChallengeOf`).
 * Neither package may import the other's source (the lint boundaries), so the
 * two parsers meet in a golden corpus, as the wire contract does:
 * `packages/delegation-client/src/__tests__/fixtures/claims-agreement.json`,
 * each case a text and the framework's reading of it (the challenge, or null).
 * This test requires the framework to read every case as the corpus says; the
 * client's `claims-challenge.property.test.ts` requires its own parser to read
 * every case the same. So the two parsers agree on the whole corpus, or one
 * suite fails.
 *
 * The corpus (regenerate with `UPDATE_WIRE_GOLDEN=1 bun test claims-challenge-agreement`,
 * from fixed seeds):
 *   - each bound at its edge and one past it: a value of 128 and 129
 *     characters, 8 and 9 claims, 16 and 17 values, a claim name of 64 and 65
 *     characters, and text of 2048 and 2049 characters
 *   - challenges within the bounds, texts outside them, any string and any
 *     JSON text, sampled from their arbitraries. The seeds give other values in
 *     another fast-check (version 5 samples plainer JSON than the version 4 that
 *     wrote the file), so regenerate it when the bounds change, not on an upgrade.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { z } from "zod";
import { CLAIMS_CHALLENGE_MAX_LENGTH, parseClaimsChallenge } from "@fuguejs/framework";
import { CA_CLAIMS_TEXT, claimsChallengeArb, nonChallengeArb } from "../domain/__tests__/fixtures/claims-challenge.js";

const GOLDEN = join(import.meta.dir, "../../../delegation-client/src/__tests__/fixtures/claims-agreement.json");

const accessTokenClaims = (claims: Readonly<Record<string, unknown>>): string => JSON.stringify({ access_token: claims });
const claimsNamed = (count: number): Readonly<Record<string, null>> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${i}`, null]));
const policyIds = (count: number): readonly string[] => Array.from({ length: count }, (_, i) => `p${i}`);
/** `text` padded with trailing whitespace (the same JSON) to exactly `length` characters. */
const paddedTo = (text: string, length: number): string => text.padEnd(length, " ");

/** Each bound at its edge (a challenge) and one past it (none). */
const BOUND_EDGES = [
  {
    bound: "a value of 128 characters",
    edge: accessTokenClaims({ acrs: { value: "v".repeat(128) } }),
    past: accessTokenClaims({ acrs: { value: "v".repeat(129) } }),
  },
  { bound: "8 claims per token", edge: accessTokenClaims(claimsNamed(8)), past: accessTokenClaims(claimsNamed(9)) },
  { bound: "16 values per claim", edge: accessTokenClaims({ capolids: { values: policyIds(16) } }), past: accessTokenClaims({ capolids: { values: policyIds(17) } }) },
  {
    bound: "a claim name of 64 characters",
    edge: accessTokenClaims({ [`a${"b".repeat(63)}`]: null }),
    past: accessTokenClaims({ [`a${"b".repeat(64)}`]: null }),
  },
  {
    bound: `text of ${CLAIMS_CHALLENGE_MAX_LENGTH} characters`,
    edge: paddedTo(CA_CLAIMS_TEXT, CLAIMS_CHALLENGE_MAX_LENGTH),
    past: paddedTo(CA_CLAIMS_TEXT, CLAIMS_CHALLENGE_MAX_LENGTH + 1),
  },
] as const;

const SAMPLED = 100;
const sampled = async (arb: fc.Arbitrary<string>, seed: number): Promise<readonly string[]> =>
  await fc.sample(arb, { numRuns: SAMPLED, seed });

/** The corpus's texts, by family, each sampled from a fixed seed. */
const corpusTexts = async (): Promise<readonly { readonly family: string; readonly text: string }[]> => [
  ...BOUND_EDGES.flatMap(({ edge, past }) => [
    { family: "bound-edge", text: edge },
    { family: "bound-past", text: past },
  ]),
  ...(await sampled(claimsChallengeArb, 111)).map((text) => ({ family: "challenge", text })),
  ...(await sampled(nonChallengeArb, 222)).map((text) => ({ family: "non-challenge", text })),
  ...(await sampled(fc.string(), 333)).map((text) => ({ family: "string", text })),
  ...(await sampled(fc.json(), 444)).map((text) => ({ family: "json", text })),
];

/** The framework's reading of `text`, as the corpus records it. */
const frameworkReading = (text: string): string | null => parseClaimsChallenge(text) ?? null;

const corpusSchema = z.object({
  cases: z.array(z.object({ family: z.string(), text: z.string(), challenge: z.string().nullable() })).min(1),
});

describe("the claims-challenge corpus both parsers are held to", () => {
  test("each bound is a challenge at its edge and none one past it", () => {
    for (const { edge, past } of BOUND_EDGES) {
      expect(parseClaimsChallenge(edge)).toBeDefined();
      expect(parseClaimsChallenge(past)).toBeUndefined();
    }
  });

  test("the framework reads every case as the corpus records it", async () => {
    if (process.env["UPDATE_WIRE_GOLDEN"] === "1") {
      const cases = (await corpusTexts()).map(({ family, text }) => ({ family, text, challenge: frameworkReading(text) }));
      writeFileSync(GOLDEN, `${JSON.stringify({ cases }, null, 2)}\n`);
    }
    const { cases } = corpusSchema.parse(JSON.parse(readFileSync(GOLDEN, "utf8")));
    for (const { text, challenge } of cases) expect(frameworkReading(text)).toBe(challenge);
  });

  test("the corpus holds every bound's edge and the case past it, and challenges as well as texts that are none", () => {
    const { cases } = corpusSchema.parse(JSON.parse(readFileSync(GOLDEN, "utf8")));
    const texts = new Set(cases.map((c) => c.text));
    for (const { edge, past } of BOUND_EDGES) {
      expect(texts.has(edge)).toBe(true);
      expect(texts.has(past)).toBe(true);
    }
    for (const family of ["challenge", "non-challenge", "string", "json"]) {
      expect(cases.filter((c) => c.family === family).length).toBeGreaterThan(0);
    }
    expect(cases.some((c) => c.challenge !== null)).toBe(true);
    expect(cases.some((c) => c.challenge === null)).toBe(true);
  });
});
