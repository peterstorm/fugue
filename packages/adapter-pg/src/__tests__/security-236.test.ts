import { describe, expect, test } from "bun:test";
import { mapPgError } from "../index.js";

describe("pg error mapping never embeds SQL", () => {
  test("a query error carries only the driver's message, not the SQL text or embedded credentials", () => {
    const sql = "SELECT * FROM users WHERE password = 'hunter2'";
    const mapped = mapPgError(new Error("plain failure"), sql);
    expect(mapped.kind).toBe("node-crash");
    if (mapped.kind === "node-crash") {
      expect(mapped.retriability).toBe("non-retriable");
      expect(mapped.message).toBe("PG error: plain failure");
      expect(mapped.message).not.toContain("hunter2");
      expect(mapped.message).not.toContain("SELECT");
    }
  });
});
