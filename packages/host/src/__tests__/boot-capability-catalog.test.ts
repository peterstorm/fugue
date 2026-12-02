/**
 * The boot capability catalog (AS-009, FR-005 boot face, SC-013).
 *
 * createHost parses its capability catalog once, right after the startup
 * sequence: the HostDeps capability catalog when the embedder hands one (a
 * catalog arriving as data), else the code catalog `CAPABILITY_CATALOG`,
 * through the same parser. A data catalog with an entry lacking an authority
 * mode, or declaring a mode outside `app | delegated`, refuses to boot with
 * `capability-catalog-invalid` naming every offending capability, never a
 * value: no capability is connected, no router is built and no server is
 * bound. There is no default mode and no fallback: a refused data catalog is
 * never replaced by the code catalog.
 *
 * The parsed catalog is the one the capability gate classifies against: a DAG
 * requiring a code-catalog key the data catalog omits is refused at run start,
 * where the code catalog would have sent it to the mint path.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createFetchNode, DAG_INPUT, defineDagFromArray, ok } from "@fuguejs/framework";
import type { Capability, CapabilityHandle, DagId } from "@fuguejs/framework";
import { bootCapabilityCatalog, createHost, type HostDeps, type HostInstance } from "../host.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../domain/capability-catalog.js";
import { formatHostError } from "../domain/host-error.js";
import type { DagRegistration } from "../domain/dag-registration.js";
import type { BulkLoadResult, LoadResult, ModuleLoaderPort } from "../ports.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";

let host: HostInstance | undefined;
let socketPath: string | undefined;

afterEach(async () => {
  if (host !== undefined) await host.shutdown();
  host = undefined;
  if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
  socketPath = undefined;
});

/** A capability handle counting its connects: a refused boot connects none. */
const countingCapability = (): { readonly handle: CapabilityHandle; readonly connects: () => number } => {
  let connects = 0;
  return {
    handle: {
      name: "boot-probe" as Capability,
      client: {},
      connect: async () => {
        connects += 1;
      },
      close: async () => {},
    },
    connects: () => connects,
  };
};

type Boot = {
  readonly result: Awaited<ReturnType<typeof createHost>>;
  readonly logs: ReadonlyArray<{ readonly level: string; readonly msg: string }>;
  readonly connects: number;
  readonly socket: string;
};

const boot = async (overrides: Partial<HostDeps> = {}): Promise<Boot> => {
  const socket = join(tmpdir(), `fugue-boot-catalog-${crypto.randomUUID()}.sock`);
  socketPath = socket;
  const redis = fakeRedis();
  const logger = testLogger();
  const capability = countingCapability();
  const result = await createHost({
    config: makeConfig(),
    git: fakeGit(),
    loader: fakeLoader(),
    redis: redis.port,
    sharedInfra: { ...fakeInfra(redis.redis), capabilities: [capability.handle] },
    logger,
    tenant: mkTenant("acme"),
    bind: { unix: socket },
    ...overrides,
  });
  if (result.ok) host = result.value;
  return { result, logs: logger.logs, connects: capability.connects(), socket };
};

/** Refused right after startup: nothing past the catalog parse ran. */
const expectNothingPastTheCatalog = (booted: Boot): void => {
  expect(booted.connects).toBe(0);
  expect(existsSync(booted.socket)).toBe(false);
  // The startup sequence ran; nothing after it logged (no capability connect,
  // no router, no listener, no ready line).
  expect(booted.logs.at(-1)?.msg).toBe("Boot sequence complete");
  expect(booted.logs.some((l) => l.msg.startsWith("HTTP server listening"))).toBe(false);
  expect(booted.logs.some((l) => l.msg.includes("fully booted"))).toBe(false);
};

const refusalOf = (booted: Boot) => {
  expect(booted.result.ok).toBe(false);
  if (booted.result.ok) throw new Error("expected the boot to be refused");
  return booted.result.error;
};

describe("bootCapabilityCatalog — the boot step createHost runs after startup", () => {
  test("AS-009: no data catalog selects the code catalog, parsed by the same parser", () => {
    expect(bootCapabilityCatalog({})).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
    expect(bootCapabilityCatalog({ capabilityCatalog: undefined })).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
    expect(bootCapabilityCatalog({}).ok).toBe(true);
  });

  test("AS-009: a data catalog is parsed as handed, never merged with the code catalog", () => {
    const data = { "msgraph:calendar.read": { authority: "delegated", resource: "graph" } };
    const booted = bootCapabilityCatalog({ capabilityCatalog: data });
    expect(booted).toEqual(loadCapabilityCatalog(data));
    expect(booted).not.toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
  });

  test("AS-009: a null data catalog is refused, never replaced by the code catalog", () => {
    expect(bootCapabilityCatalog({ capabilityCatalog: null })).toEqual({
      ok: false,
      error: { kind: "capability-catalog-invalid", faults: [{ kind: "catalog-not-a-record" }] },
    });
  });

  test("AS-009: an entry without an authority mode is refused, naming the capability", () => {
    expect(bootCapabilityCatalog({ capabilityCatalog: { "msgraph:files.read": { resource: "graph" } } })).toEqual({
      ok: false,
      error: {
        kind: "capability-catalog-invalid",
        faults: [{ kind: "authority-missing", capability: "msgraph:files.read" }],
      },
    });
  });
});

describe("createHost — boot capability catalog (AS-009, FR-005, SC-013)", () => {
  test("AS-009: a data catalog whose entry lacks an authority mode refuses to boot, naming the capability", async () => {
    const booted = await boot({
      capabilityCatalog: {
        "msgraph:mail.send": { authority: "app", resource: "graph" },
        "msgraph:files.read": { resource: "graph" },
      },
    });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "capability-catalog-invalid",
      faults: [{ kind: "authority-missing", capability: "msgraph:files.read" }],
    });
    // The actionable line the entrypoints log names the capability.
    expect(formatHostError(error)).toContain("msgraph:files.read");
    expectNothingPastTheCatalog(booted);
  });

  test("AS-009: a data catalog declaring a mode outside app | delegated refuses to boot, naming the capability, never the value", async () => {
    const booted = await boot({
      capabilityCatalog: { "msgraph:files.write": { authority: "owner-on-behalf", resource: "graph" } },
    });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "capability-catalog-invalid",
      faults: [{ kind: "authority-unknown", capability: "msgraph:files.write" }],
    });
    expect(formatHostError(error)).toContain("msgraph:files.write");
    expect(formatHostError(error)).not.toContain("owner-on-behalf");
    expectNothingPastTheCatalog(booted);
  });

  test("AS-009: every offending capability is named, not the first", async () => {
    const booted = await boot({
      capabilityCatalog: {
        "msgraph:files.read": { resource: "graph" },
        "crm:accounts.read": { authority: "user", resource: "dynamics" },
        "msgraph:sites.read": { authority: "app", resource: "graph" },
      },
    });
    const error = refusalOf(booted);
    expect(error).toEqual({
      kind: "capability-catalog-invalid",
      faults: [
        { kind: "authority-missing", capability: "msgraph:files.read" },
        { kind: "authority-unknown", capability: "crm:accounts.read" },
      ],
    });
    const line = formatHostError(error);
    expect(line).toContain("msgraph:files.read");
    expect(line).toContain("crm:accounts.read");
    expect(line).not.toContain("msgraph:sites.read");
    expectNothingPastTheCatalog(booted);
  });

  test("AS-009: a data catalog that is not a record is refused, never replaced by the code catalog", async () => {
    for (const capabilityCatalog of [null, [], "msgraph:mail.send", 0]) {
      const booted = await boot({ capabilityCatalog });
      expect(refusalOf(booted)).toEqual({
        kind: "capability-catalog-invalid",
        faults: [{ kind: "catalog-not-a-record" }],
      });
      expectNothingPastTheCatalog(booted);
    }
  });

  test("AS-009: with no override the host boots: the code catalog passes the same parser", async () => {
    const booted = await boot();
    expect(booted.result.ok).toBe(true);
    expect(booted.connects).toBe(1);
    expect(existsSync(booted.socket)).toBe(true);
  });

  test("a valid data catalog boots", async () => {
    const booted = await boot({
      capabilityCatalog: {
        "msgraph:mail.send": { authority: "app", resource: "graph" },
        "msgraph:calendar.read": { authority: "delegated", resource: "graph" },
      },
    });
    expect(booted.result.ok).toBe(true);
    expect(booted.connects).toBe(1);
  });
});

// ── The parsed catalog is the one the gate classifies against ────────────────

const MAIL_DAG = "mail-dag";
const MAIL_AGENT = "fugue-agent-mail";

const mailLoader = (): ModuleLoaderPort => {
  const node = createFetchNode({
    id: "send" as never,
    inputSchema: z.object({ to: z.string() }),
    outputSchema: z.object({ sent: z.boolean() }),
    requires: ["msgraph:mail.send"] as const,
    fetch: async () => ok({ sent: true }),
  } as never);
  const dag = defineDagFromArray({
    id: MAIL_DAG,
    nodes: [node],
    edges: [{ from: DAG_INPUT, to: "send" }],
    outputNodeId: "send",
  });
  const registration: DagRegistration = {
    dag,
    inputSchema: z.object({ to: z.string() }),
    config: { timeoutMs: 5_000, maxConcurrent: 2 },
    meta: { description: "sends mail", version: "1.0.0" },
  };
  const loaded: LoadResult = {
    id: dag.id as DagId,
    registration,
    modulePath: `/tmp/test-dags/dags/eng/${MAIL_DAG}/dag.ts`,
    prompts: new Map(),
    team: "eng",
  };
  return {
    loadDagModule: async () => ok(loaded),
    discoverDagPaths: async () => ok([loaded.modulePath]),
    loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
  };
};

const runMailDag = async (capabilityCatalog: unknown): Promise<{ readonly status: number; readonly body: string }> => {
  const config = makeConfig({
    REALM_JWT_ISSUER: "https://kc.example.test/realms/fugue-platform",
    AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL_AGENT }),
    AGENT_CLIENT_SCOPES: JSON.stringify({ [MAIL_AGENT]: ["msgraph:mail.send"] }),
  });
  const booted = await boot({
    config,
    loader: mailLoader(),
    ...(capabilityCatalog === undefined ? {} : { capabilityCatalog }),
  });
  expect(booted.result.ok).toBe(true);
  const res = await fetch(`http://uds.fugue.internal/dags/${MAIL_DAG}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ to: "someone@example.test" }),
    unix: booted.socket,
  } as RequestInit & { unix: string });
  const body = await res.text();
  if (host !== undefined) await host.shutdown();
  host = undefined;
  return { status: res.status, body };
};

describe("createHost hands the parsed catalog to the capability gate", () => {
  test("a valid data catalog still selects the live broker, which warns on an empty scope policy", async () => {
    const booted = await boot({
      config: makeConfig({ REALM_JWT_ISSUER: "https://kc.example.test/realms/fugue-platform" }),
      capabilityCatalog: { "msgraph:mail.send": { authority: "app", resource: "graph" } },
    });
    expect(booted.result.ok).toBe(true);
    expect(booted.logs.some((l) => l.level === "warn" && l.msg.includes("empty scope policy"))).toBe(true);
  });

  test("AS-009: a DAG requiring a key the data catalog omits is refused at run start; the code catalog sends it to the mint path", async () => {
    const underCodeCatalog = await runMailDag(undefined);
    const underDataCatalog = await runMailDag({ "msgraph:sites.read": { authority: "app", resource: "graph" } });

    // The code catalog declares msgraph:mail.send: the broker claims it and the
    // mint path answers, never run-start validation. Its legs are unwired here,
    // so the mint answers authority-unavailable{authority-unconfigured} (503).
    expect(underCodeCatalog.body).not.toContain("capability-unknown");
    expect(underCodeCatalog.status).toBe(503);
    expect(underCodeCatalog.body).toContain("authority-unavailable");
    expect(underCodeCatalog.body).toContain("not configured");
    expect(underCodeCatalog.body).not.toContain("infra-unreachable");
    // The data catalog omits it: run-start admission refuses the DAG
    // run-authority-refused{capability-unknown} (CT-1), naming the key, before any mint.
    expect(underDataCatalog.body).toContain("run-authority-refused");
    expect(underDataCatalog.body).toContain("capability-unknown");
    expect(underDataCatalog.body).toContain("msgraph:mail.send");
    expect(underDataCatalog.body).not.toContain("authority-unavailable");
  });
});
