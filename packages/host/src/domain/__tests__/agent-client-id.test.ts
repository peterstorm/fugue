/**
 * Tests for the AgentClientId brand's one parser (auth.ts): parseAgentClientId,
 * and agentClientIdForDag, which mints through it.
 *
 * - a non-empty client id parses to itself; the empty string is refused
 * - agentClientIdForDag resolves a DAG's own entry through the parser, so a
 *   mapped value the parser refuses is no agent client (fail closed)
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { agentClientIdForDag, parseAgentClientId } from "../auth.js";

describe("parseAgentClientId — the AgentClientId brand's one parser", () => {
  test("every non-empty client id parses to itself", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }), (raw) => {
        expect<unknown>(parseAgentClientId(raw)).toEqual({ ok: true, value: raw });
      }),
    );
  });

  test("the empty string is no agent client id", () => {
    expect(parseAgentClientId("")).toEqual({ ok: false, error: { kind: "agent-client-id-invalid" } });
  });
});

describe("agentClientIdForDag — mints through parseAgentClientId", () => {
  test("a DAG's own entry is its agent client", () => {
    expect<string | undefined>(agentClientIdForDag({ "dag-a": "fugue-agent-mail" }, "dag-a")).toBe("fugue-agent-mail");
  });

  test("a mapped value the parser refuses is no agent client: the DAG fails closed", () => {
    expect(agentClientIdForDag({ "dag-a": "" }, "dag-a")).toBeUndefined();
  });

  test("an unmapped DAG and an inherited prototype name are no agent client", () => {
    expect(agentClientIdForDag({}, "dag-a")).toBeUndefined();
    expect(agentClientIdForDag({}, "constructor")).toBeUndefined();
  });
});
