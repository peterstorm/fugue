/**
 * The fugue-onboard-agent command's pure part (ADR-0109): the argument
 * grammar, the admin token's checks, the report and the exit code.
 *
 *   - parseOnboardArgs, over any arguments built from its grammar: an agent
 *     list selects exactly those agents in order, --all every agent, never
 *     both; --apply and --offboard set the mode and intent wherever they
 *     appear; --help wins. Any other argument is refused, naming it.
 *   - checkAdminToken: a Graph token from the host's tenant, compared case
 *     blind; another tenant, another audience or no readable claims refused,
 *     and no refusal carries the token.
 *   - exitCodeOf: failure (1) outranks disagreement (3), which outranks
 *     agreement (0), whatever the order of the outcomes.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { OnboardingChange } from "../agent-onboarding.js";
import {
  ADMIN_TOKEN_MARGIN_S,
  checkAdminToken,
  describeArgsRefusal,
  describeAzureCliFault,
  describeAdminTokenRefusal,
  exitCodeOf,
  parseOnboardArgs,
  reportLines,
  type OnboardingOutcome,
} from "../onboard-agent-command.js";
import type { EntraTenantId } from "../run-authority-contract.js";
import { applicationObjectId, onboardingEnv, TENANT, targetOf } from "./onboarding-world.js";

const agentIdArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);
const flagArb = fc.constantFrom("--apply", "--offboard");

describe("parseOnboardArgs", () => {
  test("an agent list selects exactly those agents, in order; the flags set mode and intent wherever they appear", async () => {
    await fc.assert(
      fc.property(fc.array(agentIdArb, { minLength: 1, maxLength: 4 }), fc.array(flagArb, { maxLength: 3 }), fc.boolean(), (agents, flags, inline) => {
        const agentArgs = agents.flatMap((a) => (inline ? [`--agent=${a}`] : ["--agent", a]));
        const argv = [...flags.slice(0, 1), ...agentArgs, ...flags.slice(1)];
        expect<unknown>(parseOnboardArgs(argv)).toEqual({
          ok: true,
          value: {
            kind: "onboard",
            selection: { kind: "agents", agents },
            mode: flags.includes("--apply") ? "apply" : "check",
            intent: flags.includes("--offboard") ? "offboard" : "delegate",
          },
        });
      }),
    );
  });

  test("--all selects every agent; with an agent list too it is refused", () => {
    expect(parseOnboardArgs(["--all", "--apply"])).toEqual({ ok: true, value: { kind: "onboard", selection: { kind: "all" }, mode: "apply", intent: "delegate" } });
    expect(parseOnboardArgs(["--all", "--agent", "a"])).toEqual({ ok: false, error: { kind: "selection-conflict" } });
  });

  test("no selection, a missing or empty id, and any unknown argument are refused", async () => {
    expect(parseOnboardArgs([])).toEqual({ ok: false, error: { kind: "selection-missing" } });
    expect(parseOnboardArgs(["--agent"])).toEqual({ ok: false, error: { kind: "agent-id-missing" } });
    expect(parseOnboardArgs(["--agent", "--apply"])).toEqual({ ok: false, error: { kind: "agent-id-missing" } });
    expect(parseOnboardArgs(["--agent= "])).toEqual({ ok: false, error: { kind: "agent-id-missing" } });
    await fc.assert(
      fc.property(fc.string().filter((s) => !["--all", "--apply", "--offboard", "--help", "-h", "--agent"].includes(s) && !s.startsWith("--agent=")), (arg) => {
        expect(parseOnboardArgs(["--all", arg])).toEqual({ ok: false, error: { kind: "unknown-argument", argument: arg } });
        expect(describeArgsRefusal({ kind: "unknown-argument", argument: arg })).toBe(`unknown argument '${arg}'`);
      }),
    );
  });

  test("--help (or -h) wins over everything else that parses", () => {
    expect(parseOnboardArgs(["--agent", "a", "--apply", "--help"])).toEqual({ ok: true, value: { kind: "help" } });
    expect(parseOnboardArgs(["-h"])).toEqual({ ok: true, value: { kind: "help" } });
  });
});

const jwt = (claims: unknown): string => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const tenant = TENANT as EntraTenantId;
const NOW = new Date("2026-12-06T12:00:00Z");
const IN_AN_HOUR = NOW.getTime() / 1000 + 3600;

describe("checkAdminToken", () => {
  test("a Graph token from the host's tenant passes, by URI (with or without the slash) or app id, tenant case blind; it is the token, branded", () => {
    for (const aud of ["https://graph.microsoft.com", "https://graph.microsoft.com/", "00000003-0000-0000-c000-000000000000"]) {
      const token = jwt({ tid: TENANT.toUpperCase(), aud, exp: IN_AN_HOUR });
      expect<unknown>(checkAdminToken(token, tenant, NOW)).toEqual({ ok: true, value: token });
    }
  });

  test("a token valid for less than the margin, or expired, is refused token-expiring", () => {
    const at = (exp: number) => checkAdminToken(jwt({ tid: TENANT, aud: "https://graph.microsoft.com", exp }), tenant, NOW);
    const t = NOW.getTime() / 1000;
    expect(at(t + ADMIN_TOKEN_MARGIN_S).ok).toBe(true);
    expect(at(t + ADMIN_TOKEN_MARGIN_S - 1)).toEqual({ ok: false, error: { kind: "token-expiring", secondsLeft: ADMIN_TOKEN_MARGIN_S - 1 } });
    expect(describeAdminTokenRefusal({ kind: "token-expiring", secondsLeft: 300 })).toContain("expires in 5 min");
    // Never the margin it falls short of: rounded down, or in seconds under two minutes.
    expect(describeAdminTokenRefusal({ kind: "token-expiring", secondsLeft: ADMIN_TOKEN_MARGIN_S - 1 })).toContain("expires in 3 min, less than the 4 min");
    expect(describeAdminTokenRefusal({ kind: "token-expiring", secondsLeft: 90 })).toContain("expires in 90 s");
    expect(describeAdminTokenRefusal({ kind: "token-expiring", secondsLeft: -5 })).toContain("has expired");
  });

  test("another tenant, another resource, or no readable claims is refused, and the refusal never carries the token", () => {
    const cases = [
      [jwt({ tid: "11111111-1111-4111-8111-111111111111", aud: "https://graph.microsoft.com", exp: IN_AN_HOUR }), "token-wrong-tenant"],
      [jwt({ tid: TENANT, aud: "https://management.azure.com", exp: IN_AN_HOUR }), "token-not-for-graph"],
      [jwt({ tid: TENANT, aud: "https://graph.microsoft.com" }), "token-unreadable"],
      [jwt({ tid: TENANT }), "token-unreadable"],
      [jwt([TENANT]), "token-unreadable"],
      ["e30.!!!.sig", "token-unreadable"],
      ["opaque", "token-unreadable"],
    ] as const;
    for (const [token, kind] of cases) {
      const checked = checkAdminToken(token, tenant, NOW);
      expect(checked.ok === false && checked.error.kind).toBe(kind);
      const said = checked.ok ? "" : `${JSON.stringify(checked.error)} ${describeAdminTokenRefusal(checked.error)}`;
      expect(said.includes(token)).toBe(false);
    }
  });
});

const target = targetOf(onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } }), "fugue-agent-mail");
const change: OnboardingChange = { kind: "withdraw-inheritable", application: applicationObjectId("obj"), resource: "dynamics" };
const OUTCOMES: Readonly<Record<OnboardingOutcome["kind"], OnboardingOutcome>> = {
  converged: { kind: "converged" },
  drifted: { kind: "drifted", plan: [change] },
  applied: { kind: "applied", applied: [change] },
  unsettled: { kind: "unsettled", applied: [change], unanswered: [], remaining: [change] },
  faulted: { kind: "faulted", faults: [{ kind: "resource-principal-missing", resource: "dynamics" }], applied: [change], unanswered: [] },
  failed: {
    kind: "failed",
    fault: { kind: "refused", operation: "read the audience application", request: "read", status: 403, code: "Denied", message: "no" },
    applied: [change],
    unanswered: [],
  },
};

describe("the report and the exit code", () => {
  test("every outcome reads as a heading naming the agent, its model and audience, then its details", () => {
    const head = `agent fugue-agent-mail (agent-id, audience ${target.audience}, delegating)`;
    expect(reportLines(target, OUTCOMES.converged)).toEqual([`${head}: Entra agrees with the configuration`]);
    expect(reportLines(target, OUTCOMES.drifted)).toEqual([`${head}: 1 change to apply (run with --apply)`, "  - inheritable on dynamics: withdraw"]);
    expect(reportLines(target, OUTCOMES.unsettled)[0]).toContain("still differs; run again once it has replicated");
    expect(reportLines(target, OUTCOMES.applied)).toEqual([`${head}: applied 1 change; Entra now agrees`, "  - inheritable on dynamics: withdraw"]);
    expect(reportLines(target, OUTCOMES.faulted)).toEqual([
      `${head}: cannot be onboarded`,
      "  - the dynamics resource has no service principal in this tenant (is the service provisioned?)",
      "  applied before it stopped:",
      "  - inheritable on dynamics: withdraw",
    ]);
    expect(reportLines(target, { kind: "faulted", faults: [{ kind: "resource-principal-missing", resource: "dynamics" }], applied: [], unanswered: [] })).toHaveLength(2);
    expect(reportLines(target, OUTCOMES.failed)).toEqual([
      `${head}: could not read the audience application: Graph answered 403 Denied: no`,
      "  applied before it stopped:",
      "  - inheritable on dynamics: withdraw",
    ]);
  });

  test("a change whose answer was lost is named apart from the confirmed ones", () => {
    const fault = { kind: "unreachable", request: "write", operation: "revoke consent on dynamics", why: "timeout" } as const;
    expect(reportLines(target, { kind: "failed", fault, applied: [], unanswered: [change] }).slice(1)).toEqual([
      "  sent, but Graph did not say whether it landed:",
      "  - inheritable on dynamics: withdraw",
    ]);
  });

  test("an offboarding target's plan is applied with --offboard --apply", () => {
    const offboarding = targetOf(onboardingEnv({}), "fugue-agent-mail", "offboard");
    expect(reportLines(offboarding, OUTCOMES.drifted)[0]).toContain("offboarding): 1 change to apply (run with --offboard --apply)");
  });

  test("an Azure CLI fault names the cause and the way to sign in, never stdout", () => {
    for (const fault of [
      { kind: "cli-failed", exitCode: 1, reason: "Please run 'az login'" },
      { kind: "cli-timed-out", afterSeconds: 60 },
      { kind: "cli-unrunnable", why: "ENOENT" },
    ] as const) {
      expect(describeAzureCliFault(fault, tenant)).toContain(`az login --tenant ${TENANT}`);
    }
  });

  test("failure outranks disagreement, which outranks agreement, whatever the order", async () => {
    const rank = { converged: 0, applied: 0, drifted: 3, unsettled: 1, faulted: 1, failed: 1 } as const;
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...(Object.keys(OUTCOMES) as OnboardingOutcome["kind"][]))), (kinds) => {
        const codes = kinds.map((k) => rank[k]);
        const expected = codes.includes(1) ? 1 : codes.includes(3) ? 3 : 0;
        expect(exitCodeOf(kinds.map((k) => OUTCOMES[k]))).toBe(expected);
      }),
    );
  });
});
