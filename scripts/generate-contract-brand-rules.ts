#!/usr/bin/env bun
// Writes the contract-brand-single-minter-* rule files (#73) from their one
// table, scripts/contract-brand-families.ts: one `.claude/linter/rules/<rule>.json`
// per row, and removes a family rule file no row names. Idempotent: a second
// run writes the same bytes. Run it after editing the table
// (`bun run generate:brand-rules`); scripts/__tests__/contract-brand-rules.test.ts
// fails while a committed rule file differs from its row's rendering.

import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BRAND_FAMILIES, FAMILY_PREFIX, RULES_DIR, ruleFileNameOf, ruleFileOf } from "./contract-brand-families.ts";

const rulesDir = join(resolve(import.meta.dir, ".."), RULES_DIR);
const generated = new Set(BRAND_FAMILIES.map(ruleFileNameOf));

for (const family of BRAND_FAMILIES) writeFileSync(join(rulesDir, ruleFileNameOf(family)), ruleFileOf(family));
const stale = readdirSync(rulesDir).filter((file) => file.startsWith(FAMILY_PREFIX) && file.endsWith(".json") && !generated.has(file));
for (const file of stale) rmSync(join(rulesDir, file));

console.log(`contract-brand rules: wrote ${generated.size}${stale.length > 0 ? `, removed ${stale.join(", ")}` : ""}`);
