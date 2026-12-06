/**
 * Onboarding one agent and the fugue-onboard-agent command (ADR-0109) against
 * the in-memory Entra.
 *
 *   - onboardAgent: check writes nothing; apply writes the plan and reads
 *     again until Entra agrees. A lost answer, a throttle or a replication-lag
 *     refusal is reconciled by reading and planning again, never by repeating
 *     the write blind: a consent whose answer was lost but which landed is not
 *     posted twice. Any other refusal stops at once, naming what was written.
 *     Stale reads past the last round are `unsettled`. A write Graph did not
 *     clearly answer (no answer, a 5xx) is reported as sent; a change whose
 *     read before its write failed is not.
 *   - The model-based property: under any sequence of reconcilable faults on
 *     the writes, landed or not, with reads that lag or not, no second scope
 *     is created, no consent is posted over one a fresh read showed, and
 *     every write that landed is reported applied or unanswered.
 *   - runOnboardCommand: each exit code, the admin token's source and checks
 *     (before every agent), and the token never written to any line.
 */

import { describe, expect, test } from "bun:test";
import { err, ok, type Result } from "@fuguejs/framework";
import * as fc from "fast-check";
import { describeChange, planOnboarding, type ObservedDirectory, type OnboardingChange } from "../../domain/agent-onboarding.js";
import { CAPABILITY_CATALOG } from "../../domain/capability-catalog.js";
import type { DirectoryFault, DirectoryRequest, EntraOnboardingDirectory } from "../../domain/port/entra-onboarding-directory.js";
import { parseEntraPermissionId } from "../../domain/entra-guid.js";
import type { AzureCliFault } from "../../domain/onboard-agent-command.js";
import type { EntraTenantId } from "../../domain/run-authority-contract.js";
import {
  AGENTS,
  freshTenant,
  inMemoryEntra,
  onboardingEnv,
  TENANT,
  targetOf,
  targetsOf,
  type InMemoryEntra,
} from "../../domain/__tests__/onboarding-world.js";
import { unwrap } from "../../domain/__tests__/fixtures.js";
import { onboardAgent, runOnboardCommand, type OnboardCommandIo, type OnboardingDeps } from "../onboard-agent.js";

const ENV = onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"], "dynamics:read": ["user_impersonation"] } });
const MAIL = targetOf(ENV, "fugue-agent-mail");

const SCOPE_ID = unwrap(parseEntraPermissionId("5c1e0000-0000-4000-8000-00000000beef"));

const refusal = (status: number, operation = "write", request: DirectoryRequest = "write"): DirectoryFault => ({
  kind: "refused",
  operation,
  request,
  status,
  code: undefined,
  message: undefined,
});

/**
 * `fault` answered instead of the n-th call of `op` (1-based), or of every
 * write of `change` kind; after the write lands when `landed`.
 */
type Injected = {
  readonly op: "observe" | "apply";
  readonly nth?: number;
  readonly change?: OnboardingChange["kind"];
  readonly fault: DirectoryFault;
  readonly landed?: boolean;
};

const injecting = (entra: InMemoryEntra, faults: readonly Injected[]): EntraOnboardingDirectory => {
  const calls = { observe: 0, apply: 0 };
  const injected = (op: Injected["op"], change?: OnboardingChange) =>
    faults.find((f) => f.op === op && (f.nth === calls[op] || (f.change !== undefined && f.change === change?.kind)));
  return {
    observe: async (target) => {
      calls.observe++;
      const fault = injected("observe");
      return fault === undefined ? entra.observe(target) : err(fault.fault);
    },
    apply: async (target, change) => {
      calls.apply++;
      const fault = injected("apply", change);
      if (fault === undefined) return entra.apply(target, change);
      if (fault.landed === true) await entra.apply(target, change);
      return err(fault.fault);
    },
  };
};

/** A directory whose reads lag its writes: each write is seen only after `lag` further reads. */
const lagging = (entra: InMemoryEntra, lag: number): EntraOnboardingDirectory => {
  let stale: ObservedDirectory | undefined;
  let staleReads = 0;
  return {
    observe: async (target) => {
      if (stale !== undefined && staleReads < lag) {
        staleReads++;
        return ok(stale);
      }
      return entra.observe(target);
    },
    apply: async (target, change) => {
      if (stale === undefined || staleReads >= lag) {
        stale = unwrap(await entra.observe(target));
        staleReads = 0;
      }
      return entra.apply(target, change);
    },
  };
};

const depsOf = (directory: EntraOnboardingDirectory, settleAttempts = 3) => {
  const settled: number[] = [];
  const deps: OnboardingDeps = { directory, newScopeId: () => SCOPE_ID, settle: async (n) => void settled.push(n), settleAttempts };
  return { deps, settled };
};

const writesOf = (entra: InMemoryEntra, kind: OnboardingChange["kind"]) => entra.writes.filter((w) => w.kind === kind).length;

/** A tenant where MAIL is onboarded but its Graph consent also holds Mail.ReadWrite: one PATCH to fix. */
const widened = async () => {
  const entra = freshTenant(MAIL);
  await onboardAgent(depsOf(entra).deps)(MAIL, "apply");
  for (const grant of entra.consents.values()) grant.scopes.push("Mail.ReadWrite");
  return entra;
};

describe("onboardAgent", () => {
  test("check reports the plan and writes nothing", async () => {
    const entra = freshTenant(MAIL);
    const outcome = await onboardAgent(depsOf(entra).deps)(MAIL, "check");
    expect(outcome.kind).toBe("drifted");
    expect(outcome.kind === "drifted" && outcome.plan.map((c) => c.kind)).toEqual([
      "configure-audience",
      "pre-authorize",
      "declare-required-access",
      "grant-consent",
      "declare-inheritable",
    ]);
    expect(entra.writes).toEqual([]);
  });

  test("apply writes the plan, reads again after a settle, and reports it applied; again, it is converged and writes nothing", async () => {
    const entra = freshTenant(MAIL);
    const { deps, settled } = depsOf(entra);
    const applied = await onboardAgent(deps)(MAIL, "apply");
    expect(applied.kind).toBe("applied");
    expect(applied.kind === "applied" && applied.applied).toHaveLength(5);
    expect(settled).toEqual([1]);
    expect(await onboardAgent(deps)(MAIL, "apply")).toEqual({ kind: "converged" });
    expect(entra.writes).toHaveLength(5);
  });

  test("a replication-lag refusal (400) is reconciled: settle, read, plan the rest, write it", async () => {
    const entra = freshTenant(MAIL);
    const directory = injecting(entra, [{ op: "apply", nth: 2, fault: refusal(400, "pre-authorize the clients") }]);
    const { deps, settled } = depsOf(directory);
    const outcome = await onboardAgent(deps)(MAIL, "apply");
    expect(outcome.kind).toBe("applied");
    expect(settled).toEqual([1, 2]);
    expect(writesOf(entra, "configure-audience")).toBe(1);
    expect(unwrap(await entra.observe(MAIL)).application?.preAuthorized).toHaveLength(1);
  });

  test("a consent whose answer was lost but which landed is not posted twice, and is reported applied", async () => {
    const entra = freshTenant(MAIL);
    const directory = injecting(entra, [{ op: "apply", nth: 4, fault: { kind: "unreachable", request: "write", operation: "grant consent on graph", why: "timeout" }, landed: true }]);
    const outcome = await onboardAgent(depsOf(directory).deps)(MAIL, "apply");
    expect(outcome.kind === "applied" && outcome.applied.map((c) => c.kind)).toEqual([
      "configure-audience",
      "pre-authorize",
      "declare-required-access",
      "declare-inheritable",
      "grant-consent",
    ]);
    expect(writesOf(entra, "grant-consent")).toBe(1);
    expect(entra.consents.size).toBe(1);
  });

  test("a lone change whose answer was lost but which landed is applied, never converged", async () => {
    const entra = freshTenant(MAIL);
    await onboardAgent(depsOf(entra).deps)(MAIL, "apply");
    for (const grant of entra.consents.values()) grant.scopes.push("Mail.ReadWrite");
    const directory = injecting(entra, [{ op: "apply", nth: 1, fault: { kind: "unreachable", request: "write", operation: "set consent on graph", why: "reset" }, landed: true }]);
    const outcome = await onboardAgent(depsOf(directory).deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "applied", applied: [{ kind: "set-consent", removed: ["Mail.ReadWrite"] }] });
  });

  test("a change whose answer was lost, stopped by a later refusal, is reported unanswered, apart from the confirmed ones", async () => {
    const entra = freshTenant(MAIL);
    const lost = { kind: "unreachable", request: "write", operation: "grant consent on graph", why: "timeout" } as const;
    const denied = refusal(403, "declare the inheritable permissions");
    const directory = injecting(entra, [
      { op: "apply", nth: 4, fault: lost, landed: true },
      { op: "apply", change: "declare-inheritable", fault: denied },
    ]);
    const outcome = await onboardAgent(depsOf(directory).deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "failed", fault: denied });
    expect(outcome.kind === "failed" && outcome.unanswered.map((c) => c.kind)).toEqual(["grant-consent"]);
    expect(outcome.kind === "failed" && outcome.applied.map((c) => c.kind)).toEqual(["configure-audience", "pre-authorize", "declare-required-access"]);
  });

  test("a 5xx on a write that landed is reported applied, never converged; one stopped by a later refusal is unanswered", async () => {
    const entra = await widened();
    const outage = refusal(504, "set consent on graph");
    const lone = await onboardAgent(depsOf(injecting(entra, [{ op: "apply", nth: 1, fault: outage, landed: true }])).deps)(MAIL, "apply");
    expect(lone).toMatchObject({ kind: "applied", applied: [{ kind: "set-consent", removed: ["Mail.ReadWrite"] }] });
    const fresh = freshTenant(MAIL);
    const denied = refusal(403, "declare the inheritable permissions");
    const stopped = await onboardAgent(
      depsOf(injecting(fresh, [{ op: "apply", nth: 4, fault: refusal(502, "grant consent on graph"), landed: true }, { op: "apply", change: "declare-inheritable", fault: denied }])).deps,
    )(MAIL, "apply");
    expect(stopped.kind === "failed" && stopped.unanswered.map((c) => c.kind)).toEqual(["grant-consent"]);
  });

  test("a change whose read before the write failed sent nothing: it is never reported as sent", async () => {
    const readFault = refusal(503, "pre-authorize the clients", "read");
    const outcome = await onboardAgent(depsOf(injecting(freshTenant(MAIL), [{ op: "apply", change: "pre-authorize", fault: readFault }])).deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "failed", fault: readFault, unanswered: [] });
    const writeFault = refusal(503, "pre-authorize the clients");
    const written = await onboardAgent(depsOf(injecting(freshTenant(MAIL), [{ op: "apply", change: "pre-authorize", fault: writeFault }])).deps)(MAIL, "apply");
    expect(written.kind === "failed" && written.unanswered.map((c) => c.kind)).toEqual(["pre-authorize"]);
  });

  test("any other refusal stops at once, naming what was written before it", async () => {
    const entra = freshTenant(MAIL);
    const fault = refusal(403, "grant consent on graph");
    const directory = injecting(entra, [{ op: "apply", nth: 4, fault }]);
    const { deps, settled } = depsOf(directory);
    const outcome = await onboardAgent(deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "failed", fault });
    expect(outcome.kind === "failed" && outcome.applied.map((c) => c.kind)).toEqual(["configure-audience", "pre-authorize", "declare-required-access"]);
    expect(settled).toEqual([]);
  });

  test("a write that keeps failing transiently fails once the rounds run out", async () => {
    const entra = freshTenant(MAIL);
    const fault = refusal(503, "pre-authorize the clients");
    const directory = injecting(entra, [{ op: "apply", change: "pre-authorize", fault }]);
    const { deps, settled } = depsOf(directory, 3);
    const outcome = await onboardAgent(deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "failed", fault });
    expect(settled).toEqual([1, 2, 3]);
    expect(writesOf(entra, "pre-authorize")).toBe(0);
  });

  test("reads that lag the writes settle within the rounds; past them the outcome is unsettled, naming what still differs", async () => {
    const settles = await onboardAgent(depsOf(lagging(await widened(), 2), 4).deps)(MAIL, "apply");
    expect(settles.kind).toBe("applied");
    const stays = await onboardAgent(depsOf(lagging(await widened(), 10), 2).deps)(MAIL, "apply");
    expect(stays).toMatchObject({ kind: "unsettled", remaining: [{ kind: "set-consent", removed: ["Mail.ReadWrite"] }] });
  });

  test("a create the stale read plans again (409) is reconciled like any lag", async () => {
    const entra = freshTenant(MAIL);
    const outcome = await onboardAgent(depsOf(lagging(entra, 1), 4).deps)(MAIL, "apply");
    expect(outcome.kind).toBe("applied");
    expect(writesOf(entra, "grant-consent")).toBe(2); // the second, planned off the stale read, was refused 409
    expect(entra.consents.size).toBe(1);
  });

  test("404 and 412 from a write are reconciled as replication lag, like 400 and 409", async () => {
    for (const status of [404, 412]) {
      const entra = freshTenant(MAIL);
      const directory = injecting(entra, [{ op: "apply", nth: 2, fault: refusal(status, "pre-authorize the clients") }]);
      expect((await onboardAgent(depsOf(directory).deps)(MAIL, "apply")).kind).toBe("applied");
    }
  });

  test("a throttled read after the writes is read again; one that keeps failing fails, naming the writes", async () => {
    const recovers = injecting(freshTenant(MAIL), [{ op: "observe", nth: 2, fault: refusal(429, "read the audience application", "read") }]);
    expect((await onboardAgent(depsOf(recovers).deps)(MAIL, "apply")).kind).toBe("applied");
    const fault = refusal(503, "read the audience application", "read");
    const down = injecting(freshTenant(MAIL), [2, 3, 4, 5].map((nth) => ({ op: "observe" as const, nth, fault })));
    const outcome = await onboardAgent(depsOf(down, 3).deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "failed", fault });
    expect(outcome.kind === "failed" && outcome.applied).toHaveLength(5);
  });

  test("a throttled read is read again after a settle; a refused read fails", async () => {
    const throttled = injecting(freshTenant(MAIL), [{ op: "observe", nth: 1, fault: refusal(429, "read the audience application", "read") }]);
    expect((await onboardAgent(depsOf(throttled).deps)(MAIL, "check")).kind).toBe("drifted");
    const fault = refusal(403, "read the audience application", "read");
    const denied = injecting(freshTenant(MAIL), [{ op: "observe", nth: 1, fault }]);
    expect(await onboardAgent(depsOf(denied).deps)(MAIL, "check")).toEqual({ kind: "failed", fault, applied: [], unanswered: [] });
  });

  test("a read that keeps failing transiently fails once the rounds run out, naming nothing applied", async () => {
    const fault = refusal(503, "read the audience application", "read");
    const directory = injecting(freshTenant(MAIL), [1, 2, 3, 4].map((nth) => ({ op: "observe" as const, nth, fault })));
    const { deps, settled } = depsOf(directory, 3);
    expect(await onboardAgent(deps)(MAIL, "check")).toEqual({ kind: "failed", fault, applied: [], unanswered: [] });
    expect(settled).toEqual([1, 2, 3]);
  });

  test("a directory that cannot be planned against after a write is faulted, naming what was written", async () => {
    const entra = freshTenant(MAIL);
    const directory: EntraOnboardingDirectory = {
      observe: entra.observe,
      apply: async (target, change) => {
        const written = await entra.apply(target, change);
        entra.principals.delete(target.audience); // the principal vanishes once the first write lands
        return written;
      },
    };
    const outcome = await onboardAgent(depsOf(directory).deps)(MAIL, "apply");
    expect(outcome).toMatchObject({ kind: "faulted", faults: [{ kind: "audience-principal-missing" }] });
    expect(outcome.kind === "faulted" && outcome.applied.length).toBeGreaterThan(0);
  });

  test("the new scope's id is drawn once: a stale re-plan creates no second scope", async () => {
    const entra = freshTenant(MAIL);
    let drawn = 0;
    const deps: OnboardingDeps = {
      directory: lagging(entra, 1),
      newScopeId: () => unwrap(parseEntraPermissionId(`5c1e0000-0000-4000-8000-${String(++drawn).padStart(12, "0")}`)),
      settle: async () => {},
      settleAttempts: 4,
    };
    expect((await onboardAgent(deps)(MAIL, "apply")).kind).toBe("applied");
    expect(drawn).toBe(1);
    expect(entra.applications.get(MAIL.audience)?.scopes).toHaveLength(1);
  });

  test("an applied change listed by more than one round is reported once", async () => {
    const outcome = await onboardAgent(depsOf(lagging(freshTenant(MAIL), 1), 4).deps)(MAIL, "apply");
    expect(outcome.kind === "applied" && outcome.applied.map(describeChange)).toEqual([...new Set(outcome.kind === "applied" ? outcome.applied.map(describeChange) : [])]);
  });

  test("a directory that cannot be planned against is faulted, and nothing is written", async () => {
    const entra = inMemoryEntra();
    expect(await onboardAgent(depsOf(entra).deps)(MAIL, "apply")).toEqual({
      kind: "faulted",
      faults: [{ kind: "audience-application-missing", audience: MAIL.audience }],
      applied: [],
      unanswered: [],
    });
    expect(entra.writes).toEqual([]);
  });
});

describe("onboardAgent under arbitrary reconcilable faults (model-based)", () => {
  /** A fault on the n-th write: one that may land (no answer, a 5xx), or a refusal that does not (a throttle or replication lag). */
  const faultArb = fc.oneof(
    fc.record({ nth: fc.integer({ min: 1, max: 12 }), status: fc.constantFrom(0, 500, 502, 503, 504), landed: fc.boolean() }),
    fc.record({ nth: fc.integer({ min: 1, max: 12 }), status: fc.constantFrom(400, 404, 409, 412, 429), landed: fc.constant(false) }),
  );

  test("no second scope, no consent posted over one a fresh read showed; every landed write reported applied or unanswered; an applied run leaves Entra agreeing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(faultArb, { maxLength: 6 }), fc.constantFrom(0, 1), async (faults, lag) => {
        const entra = freshTenant(MAIL);
        const base = lag === 0 ? entra : lagging(entra, lag);
        const landed: OnboardingChange[] = [];
        let writes = 0;
        let conflicts = 0;
        let drawn = 0;
        const directory: EntraOnboardingDirectory = {
          observe: base.observe,
          apply: async (target, change) => {
            writes++;
            const fault = faults.find((f) => f.nth === writes);
            if (fault === undefined || fault.landed) {
              const written = await base.apply(target, change);
              if (written.ok) landed.push(change);
              else if (written.error.kind === "refused" && written.error.status === 409) conflicts++;
              if (fault === undefined) return written;
            }
            return err<DirectoryFault>(
              fault.status === 0 ? { kind: "unreachable", operation: "write", request: "write", why: "timeout" } : refusal(fault.status),
            );
          },
        };
        // A fresh id per draw: a second scope is reachable if the id were drawn per round.
        const newScopeId = () => unwrap(parseEntraPermissionId(`5c1e0000-0000-4000-8000-${String(++drawn).padStart(12, "0")}`));
        const outcome = await onboardAgent({ directory, newScopeId, settle: async () => {}, settleAttempts: 6 })(MAIL, "apply");
        expect(outcome.kind).not.toBe("converged");
        expect(entra.applications.get(MAIL.audience)?.scopes.length ?? 0).toBeLessThanOrEqual(1);
        // Against reads that never lag, no write is planned over what Entra already holds: no create meets a 409.
        if (lag === 0) expect(conflicts).toBe(0);
        const reported = outcome.kind === "drifted" || outcome.kind === "converged" ? [] : [...outcome.applied, ...("unanswered" in outcome ? outcome.unanswered : [])];
        const keys = new Set(reported.map((c) => JSON.stringify(c)));
        expect(landed.filter((c) => !keys.has(JSON.stringify(c)))).toEqual([]);
        if (outcome.kind === "applied") expect(unwrap(planOnboarding(MAIL, unwrap(await entra.observe(MAIL)), SCOPE_ID))).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });
});

// ── The command ──────────────────────────────────────────────────────────────

const jwt = (claims: Record<string, unknown>): string =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

const NOW = new Date("2026-12-06T12:00:00Z");
const ADMIN_TOKEN = jwt({ tid: TENANT, aud: "https://graph.microsoft.com", exp: NOW.getTime() / 1000 + 3600, secret: "never-shown" });

type Run = { readonly code: number; readonly out: readonly string[]; readonly err: readonly string[]; readonly azAsked: readonly EntraTenantId[]; readonly tokens: readonly string[] };

const run = async (
  argv: readonly string[],
  entra: InMemoryEntra,
  overrides: {
    readonly env?: Record<string, string | undefined>;
    readonly az?: Result<string, AzureCliFault>;
    readonly catalog?: unknown;
    /** The clock, read once per agent for the token's check; NOW when unset. */
    readonly now?: () => Date;
  } = {},
): Promise<Run> => {
  const out: string[] = [];
  const errs: string[] = [];
  const azAsked: EntraTenantId[] = [];
  const tokens: string[] = [];
  const io: OnboardCommandIo = {
    env: overrides.env ?? { ...ENV, GRAPH_ACCESS_TOKEN: ADMIN_TOKEN },
    argv,
    out: (line) => void out.push(line),
    err: (line) => void errs.push(line),
    azureCliToken: async (tenant) => {
      azAsked.push(tenant);
      return overrides.az ?? err({ kind: "cli-failed", exitCode: 1, reason: "Please run 'az login' to setup account." });
    },
    directoryFor: (token) => {
      tokens.push(token);
      return entra;
    },
    now: overrides.now ?? (() => NOW),
    newScopeId: () => SCOPE_ID,
    settle: async () => {},
    settleAttempts: 2,
    ...(overrides.catalog === undefined ? {} : { catalog: overrides.catalog }),
  };
  const code = await runOnboardCommand(io);
  return { code, out, err: errs, azAsked, tokens };
};

const tenantFor = (agents: readonly (keyof typeof AGENTS)[]) => freshTenant(unwrap(targetsOf(ENV, { kind: "agents", agents: [agents[0]!, ...agents.slice(1)] })));

/** No line carries the token's payload (its signature is fake, and its header is not secret). */
const neverShowsToken = (r: Run) => {
  const payload = ADMIN_TOKEN.split(".")[1] ?? ADMIN_TOKEN;
  expect([...r.out, ...r.err].filter((line) => line.includes(payload))).toEqual([]);
};

describe("runOnboardCommand", () => {
  test("--help prints the usage and exits 0; an unknown argument exits 2 with the usage", async () => {
    const help = await run(["--help"], inMemoryEntra());
    expect(help.code).toBe(0);
    expect(help.out.join("\n")).toContain("usage: fugue-onboard-agent");
    const bad = await run(["--agnet", "x"], inMemoryEntra());
    expect(bad.code).toBe(2);
    expect(bad.err[0]).toBe("fugue-onboard-agent: unknown argument '--agnet'");
  });

  test("check exits 3 when Entra differs, apply makes it agree (0), and a second check finds it converged (0)", async () => {
    const entra = tenantFor(["fugue-agent-mail"]);
    const check = await run(["--agent", "fugue-agent-mail"], entra);
    expect(check.code).toBe(3);
    expect(check.out[0]).toContain("5 changes to apply (run with --apply)");
    expect(entra.writes).toEqual([]);
    const apply = await run(["--agent", "fugue-agent-mail", "--apply"], entra);
    expect(apply.code).toBe(0);
    expect(apply.out[0]).toContain("applied 5 changes; Entra now agrees");
    const again = await run(["--agent=fugue-agent-mail"], entra);
    expect(again.code).toBe(0);
    expect(again.out).toHaveLength(1);
    expect(again.out[0]).toContain("Entra agrees with the configuration");
    for (const r of [check, apply, again]) neverShowsToken(r);
  });

  test("--all onboards every delegating agent; one that cannot be onboarded makes the exit 1, the others still run", async () => {
    const entra = tenantFor(["fugue-agent-mail"]);
    const all = await run(["--all", "--apply"], entra);
    expect(all.code).toBe(1);
    expect(all.out.find((l) => l.includes("fugue-agent-mail"))).toContain("applied");
    expect(all.out.find((l) => l.includes("fugue-agent-dynamics"))).toContain("cannot be onboarded");
  });

  test("--all checks an agent that no longer delegates for a delegation left behind; only --offboard --apply withdraws it", async () => {
    const all = { "msgraph:mail.send": ["Mail.Send"], "msgraph:sites.read": ["Sites.Read.All"], "dynamics:read": ["user_impersonation"] } as const;
    const before = onboardingEnv({ delegated: all });
    const entra = freshTenant(unwrap(targetsOf(before)));
    expect((await run(["--all", "--apply"], entra, { env: { ...before, GRAPH_ACCESS_TOKEN: ADMIN_TOKEN } })).code).toBe(0);
    const after = { ...onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"], "dynamics:read": ["user_impersonation"] } }), GRAPH_ACCESS_TOKEN: ADMIN_TOKEN };
    const sitesLine = (r: Run) => r.out.find((l) => l.includes("agent fugue-agent-sites"));
    const check = await run(["--all"], entra, { env: after });
    expect(check.code).toBe(3);
    expect(sitesLine(check)).toContain("offboarding): ");
    expect(sitesLine(check)).toContain("(run with --offboard --apply)");
    const apply = await run(["--all", "--apply"], entra, { env: after });
    expect(apply.code).toBe(3);
    expect(sitesLine(apply)).toContain("(run with --offboard --apply)");
    expect(apply.out.find((l) => l.includes("agent fugue-agent-dynamics"))).toContain("applied");
    expect((await run(["--all", "--offboard", "--apply"], entra, { env: after })).code).toBe(0);
    expect((await run(["--all"], entra, { env: after })).code).toBe(0);
  });

  test("one agent failing and another disagreeing exits 1: failure outranks disagreement", async () => {
    const entra = tenantFor(["fugue-agent-mail"]);
    entra.principals.delete(AGENTS["fugue-agent-dynamics"].blueprint);
    const r = await run(["--agent", "fugue-agent-mail", "--agent", "fugue-agent-dynamics"], entra);
    expect(r.out.find((l) => l.includes("fugue-agent-mail"))).toContain("to apply");
    expect(r.code).toBe(1);
  });

  test("the configuration is refused (2) before Entra or any token is touched", async () => {
    const entra = inMemoryEntra();
    const malformed = await run(["--all"], entra, { env: { ...ENV, AGENT_CLIENT_SCOPES: "{not json" } });
    expect(malformed.code).toBe(2);
    expect(malformed.err[0]).toContain("AGENT_CLIENT_SCOPES");
    const beyond = await run(["--all"], entra, { env: { ...ENV, CAPABILITY_AUTHORITY: '{"msgraph:sites.read":{"authority":"delegated","permissions":["Sites.ReadWrite.All"]}}' } });
    expect(beyond.code).toBe(2);
    expect(beyond.err[0]).toContain("msgraph:sites.read");
    const unmapped = await run(["--agent", "nobody"], entra);
    expect(unmapped.code).toBe(2);
    expect(unmapped.err[0]).toContain("'nobody'");
    for (const r of [malformed, beyond, unmapped]) expect(r.tokens).toEqual([]);
  });

  test("GRAPH_ACCESS_TOKEN is used as given; without it the Azure CLI is asked for the host's tenant", async () => {
    const given = await run(["--agent", "fugue-agent-mail"], tenantFor(["fugue-agent-mail"]));
    expect(given.azAsked).toEqual([]);
    expect(given.tokens).toEqual([ADMIN_TOKEN]);
    const fromAz = await run(["--agent", "fugue-agent-mail"], tenantFor(["fugue-agent-mail"]), { env: ENV, az: ok(ADMIN_TOKEN) });
    expect(fromAz.azAsked).toEqual([TENANT as EntraTenantId]);
    expect(fromAz.tokens).toEqual([ADMIN_TOKEN]);
    const noAz = await run(["--agent", "fugue-agent-mail"], inMemoryEntra(), { env: ENV });
    expect(noAz.code).toBe(2);
    expect(noAz.err).toEqual([
      `fugue-onboard-agent: the Azure CLI gave no Graph token (exit 1: Please run 'az login' to setup account.); sign in with 'az login --tenant ${TENANT}', or set GRAPH_ACCESS_TOKEN`,
    ]);
  });

  test("the token is checked before each agent: the Azure CLI is asked again for every one", async () => {
    const r = await run(["--all"], tenantFor(["fugue-agent-mail"]), { env: ENV, az: ok(ADMIN_TOKEN) });
    expect(r.azAsked).toHaveLength(3);
    expect(r.tokens).toHaveLength(3);
  });

  test("a given token that comes to expire mid-run stops the run before the next agent, naming the agents not reached (2)", async () => {
    const tenMinutes = jwt({ tid: TENANT, aud: "https://graph.microsoft.com", exp: NOW.getTime() / 1000 + 600 });
    let calls = 0;
    const r = await run(["--all"], tenantFor(["fugue-agent-mail"]), {
      env: { ...ENV, GRAPH_ACCESS_TOKEN: tenMinutes },
      now: () => new Date(NOW.getTime() + 7 * 60_000 * calls++),
    });
    expect(r.code).toBe(2);
    expect(r.out.filter((l) => l.startsWith("agent "))).toHaveLength(1);
    expect(r.err).toEqual([
      expect.stringContaining("expires in 3 min"),
      "fugue-onboard-agent: not run: fugue-agent-sites, fugue-agent-dynamics",
    ]);
  });

  test("a token for another tenant, for another resource, or unreadable is refused (2) without being shown", async () => {
    const exp = NOW.getTime() / 1000 + 3600;
    const otherTenant = jwt({ tid: "11111111-1111-4111-8111-111111111111", aud: "https://graph.microsoft.com", exp });
    const notGraph = jwt({ tid: TENANT, aud: "https://management.azure.com", exp });
    const expiring = jwt({ tid: TENANT, aud: "https://graph.microsoft.com", exp: NOW.getTime() / 1000 + 60 });
    for (const [token, says] of [
      [otherTenant, "issued by tenant 11111111-1111-4111-8111-111111111111"],
      [notGraph, "not Microsoft Graph"],
      [expiring, "expires in 1 min"],
      ["not-a-jwt", "not a readable access token"],
    ] as const) {
      const r = await run(["--all"], inMemoryEntra(), { env: { ...ENV, GRAPH_ACCESS_TOKEN: token } });
      expect(r.code).toBe(2);
      expect(r.err[0]).toContain(says);
      expect(r.tokens).toEqual([]);
      expect(r.err.join("\n")).not.toContain(token.split(".")[1] ?? token);
    }
  });

  test("an embedder's catalog is the one the targets are read through", async () => {
    const catalog = { ...CAPABILITY_CATALOG, "msgraph:mail.send": { authority: "delegated", resource: "graph", permissions: ["Mail.Send.Shared"] } };
    const r = await run(["--agent", "fugue-agent-mail"], tenantFor(["fugue-agent-mail"]), {
      env: { ...onboardingEnv({}), GRAPH_ACCESS_TOKEN: ADMIN_TOKEN },
      catalog,
    });
    expect(r.code).toBe(3);
    expect(r.out.join("\n")).toContain("consent on graph: grant Mail.Send.Shared, offline_access");
  });
});
