/**
 * FR-004 / AD-1 guard: no run-keyed bearer side channel may be reintroduced.
 * These rows fail if any of these returns from the module named beside it:
 *
 *   - the subject-token-registry adapter module
 *   - withSubjectTokenRelease from `../run-composition.ts`
 *   - markSubjectToken from `../../domain/auth.ts`
 *   - subjectTokenForIdentity from `../../domain/run-context.ts`
 */

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as composition from "../run-composition.js";
import * as auth from "../../domain/auth.js";
import * as runContext from "../../domain/run-context.js";

/** Every path an import of the deleted registry module could resolve to: a source file or a directory module. */
const REGISTRY_SOURCES = [".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"].map((suffix) => `../subject-token-registry${suffix}`);

describe("FR-004: no run-keyed bearer registry survives", () => {
  it("the subject-token registry module is deleted: no file an import of it could resolve to", () => {
    for (const source of REGISTRY_SOURCES) {
      expect(existsSync(join(__dirname, source))).toBe(false);
    }
  });

  it("run composition exports no subject-token teardown wrapper", () => {
    expect(Object.keys(composition)).not.toContain("withSubjectTokenRelease");
  });

  it("the domain exports no subject-token brand producer and no extraction seam", () => {
    expect(Object.keys(auth)).not.toContain("markSubjectToken");
    expect(Object.keys(runContext)).not.toContain("subjectTokenForIdentity");
  });
});
