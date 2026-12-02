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

/** Held in a `string` so the compiler does not resolve the deleted module. */
const DELETED_REGISTRY: string = "../subject-token-registry.js";

describe("FR-004: no run-keyed bearer registry survives", () => {
  it("the subject-token registry module is deleted: no source file, and its import is module-not-found", async () => {
    for (const source of ["../subject-token-registry.ts", "../subject-token-registry.js"]) {
      expect(existsSync(join(__dirname, source))).toBe(false);
    }
    // Any other rejection (a module that exists but throws as it loads) is not a deletion.
    await expect(import(DELETED_REGISTRY)).rejects.toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });
  });

  it("run composition exports no subject-token teardown wrapper", () => {
    expect(Object.keys(composition)).not.toContain("withSubjectTokenRelease");
  });

  it("the domain exports no subject-token brand producer and no extraction seam", () => {
    expect(Object.keys(auth)).not.toContain("markSubjectToken");
    expect(Object.keys(runContext)).not.toContain("subjectTokenForIdentity");
  });
});
