// runtime-node-inventory.test.ts — the bounded execution inventory's public surface.

import { describe, expect, it } from "bun:test";
import { runtimeNodeInventory } from "../index.js";
import { runtimeNodeInventory as sharedRuntimeNodeInventory } from "../shared/runtime-node-inventory.js";

describe("framework barrel", () => {
  it("exports runtimeNodeInventory, the same function the runtime preflight uses", () => {
    expect(runtimeNodeInventory).toBe(sharedRuntimeNodeInventory);
  });
});
