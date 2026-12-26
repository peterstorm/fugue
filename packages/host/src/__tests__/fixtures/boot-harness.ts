/**
 * One createHost boot as the boot tests drive it (boot-identity-refusal,
 * boot-capability-catalog, broker-selection, handlers/manifest-authority).
 *
 * A harness owns the hosts and sockets it booted: register its `teardown` as
 * the file's after-each hook and no test file keeps a module-level host or
 * socket. Every boot
 * runs over the host-boot-fakes port stack, binds a fresh unix socket under
 * the harness's prefix and adds one probe capability counting its connects, so
 * a refused boot can be shown to have built nothing past startup
 * (`expectRefusedBeforeBuild`). `postAsAdmin` / `getAsAdmin` reach a booted
 * host over its socket as the admin of the config it booted with.
 *
 * `mailDagLoader` is the one registered DAG whose only node requires
 * `msgraph:mail.send`, counting its executions. The realm issuer, the agent-id
 * blueprint and the mail agent's Entra identity the boot tests configure are
 * defined once here.
 */

import { expect } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createFetchNode, DAG_INPUT, defineDagFromArray, ok } from "@fuguejs/framework";
import type { Capability, CapabilityHandle, DagId } from "@fuguejs/framework";
import { createHost, type HostDeps, type HostInstance } from "../../host.js";
import type { HostConfig } from "../../domain/config.js";
import type { DagRegistration } from "../../domain/dag-registration.js";
import type { BulkLoadResult, LoadResult, LogPort, ModuleLoaderPort } from "../../ports.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfig, mkTenant, testLogger } from "./host-boot-fakes.js";
import { TEST_TOKEN_STORE_KEYS } from "./team-token.js";

export type BootLog = { readonly level: string; readonly msg: string; readonly data?: unknown };

/** What one boot left behind: its answer, the config it booted with, its log, the probe's connects and its socket. */
export type Boot = {
  readonly result: Awaited<ReturnType<typeof createHost>>;
  readonly config: HostConfig;
  readonly logs: readonly BootLog[];
  readonly connects: number;
  readonly socket: string;
};

/**
 * A boot's inputs: the env `makeConfig` parses, the static capabilities beside
 * the probe, the log its audit records go to (silent unless given), and any
 * HostDeps port to substitute. The config, shared infra,
 * logger, tenant and bind are the harness's own.
 */
export type BootRequest = Omit<Partial<HostDeps>, "config" | "sharedInfra" | "logger" | "tenant" | "bind"> & {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly capabilities?: readonly CapabilityHandle[];
  readonly auditLogger?: LogPort;
};

export type BootHarness = {
  readonly boot: (request?: BootRequest) => Promise<Boot>;
  /** Shut down every host this harness booted and remove every socket it bound. */
  readonly teardown: () => Promise<void>;
};

/**
 * A capability handle counting its connects. Its name is deliberately outside
 * the capability registry (no DAG can require it), which the handle type
 * cannot express, hence the one assertion; nothing reads its client.
 */
const probeCapability = (): { readonly handle: CapabilityHandle; readonly connects: () => number } => {
  let connects = 0;
  const handle = {
    name: "boot-probe" as Capability,
    client: {},
    connect: async () => {
      connects += 1;
    },
    close: async () => {},
  } as CapabilityHandle;
  return { handle, connects: () => connects };
};

export const bootHarness = (socketPrefix: string): BootHarness => {
  const hosts: HostInstance[] = [];
  const sockets: string[] = [];

  const boot = async ({ env = {}, capabilities = [], auditLogger, ...deps }: BootRequest = {}): Promise<Boot> => {
    const socket = join(tmpdir(), `${socketPrefix}-${crypto.randomUUID()}.sock`);
    sockets.push(socket);
    const redis = fakeRedis();
    const infra = fakeInfra(redis.redis);
    const logger = testLogger();
    const probe = probeCapability();
    // A production worker carries a token-store keyring; a test that boots an
    // unkeyed host sets FUGUE_TOKEN_STORE_KEYS: undefined.
    const config = makeConfig({ FUGUE_TOKEN_STORE_KEYS: TEST_TOKEN_STORE_KEYS, ...env });
    const result = await createHost({
      config,
      git: fakeGit(),
      loader: fakeLoader(),
      redis: redis.port,
      sharedInfra: { ...infra, logger: auditLogger ?? infra.logger, capabilities: [probe.handle, ...capabilities] },
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socket },
      ...deps,
    });
    if (result.ok) hosts.push(result.value);
    return { result, config, logs: logger.logs, connects: probe.connects(), socket };
  };

  const teardown = async (): Promise<void> => {
    for (const host of hosts.splice(0)) await host.shutdown();
    for (const socket of sockets.splice(0)) if (existsSync(socket)) rmSync(socket, { force: true });
  };

  return { boot, teardown };
};

/** The boot's refusal; a boot that came up fails the test. */
export const refusalOf = (booted: Boot) => {
  if (booted.result.ok) throw new Error("expected the boot to be refused");
  return booted.result.error;
};

/** The booted host; a refused boot fails the test, naming its refusal. */
export const hostOf = (booted: Boot): HostInstance => {
  if (!booted.result.ok) throw new Error(`boot refused: ${JSON.stringify(booted.result.error)}`);
  return booted.result.value;
};

/**
 * Refused right after the startup sequence: no capability connected, no
 * router, no listener, no ready line. The startup sequence's own last line is
 * the last thing logged.
 */
export const expectRefusedBeforeBuild = (booted: Boot): void => {
  expect(booted.result.ok).toBe(false);
  expect(booted.connects).toBe(0);
  expect(existsSync(booted.socket)).toBe(false);
  expect(booted.logs.at(-1)?.msg).toBe("Boot sequence complete");
  expect(booted.logs.some((l) => l.msg.startsWith("HTTP server listening"))).toBe(false);
  expect(booted.logs.some((l) => l.msg.includes("fully booted"))).toBe(false);
};

/** Every warning the boot (and anything served since) logged, by message. */
export const warningsOf = (booted: Boot): readonly string[] => booted.logs.filter((l) => l.level === "warn").map((l) => l.msg);

const UDS_ORIGIN = "http://uds.fugue.internal";

/** POST a JSON body to `path` on the booted host's socket, as the admin of the config it booted with. */
export const postAsAdmin = (booted: Boot, path: string, body: unknown): Promise<Response> =>
  fetch(`${UDS_ORIGIN}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${booted.config.ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    unix: booted.socket,
  } as RequestInit & { unix: string });

/** GET `path` on the booted host's socket, as the admin of the config it booted with. */
export const getAsAdmin = (booted: Boot, path: string): Promise<Response> =>
  fetch(`${UDS_ORIGIN}${path}`, {
    headers: { Authorization: `Bearer ${booted.config.ADMIN_TOKEN}` },
    unix: booted.socket,
  } as RequestInit & { unix: string });

// ── The identity deployment the boot tests configure ─────────────────────────

/** The realm issuer a brokered boot sets as REALM_JWT_ISSUER. */
export const REALM_ISSUER = "https://kc.example.test/realms/fugue-platform";
/** The mail agent's own Agent ID blueprint client: its ENTRA_AGENT_BLUEPRINTS entry under agent-id. */
export const ENTRA_BLUEPRINT = "b1e2c3d4-5f60-4718-a9b0-c1d2e3f4a5b6";

// ── The mail DAG ─────────────────────────────────────────────────────────────

export const MAIL_DAG = "mail-dag";
export const MAIL_AGENT = "fugue-agent-mail";
export const MAIL_CAPABILITY = "msgraph:mail.send";
/** The mail agent client's Entra identity: its ENTRA_AGENT_IDENTITIES entry. */
export const MAIL_ENTRA = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

/** The mail DAG's run input. */
export const MAIL_INPUT = { to: "someone@example.test" } as const;

/** One registered DAG whose only node requires `msgraph:mail.send`, counting its executions. */
export const mailDagLoader = (): { readonly loader: ModuleLoaderPort; readonly executions: () => number } => {
  let executions = 0;
  const node = createFetchNode({
    id: "send",
    inputSchema: z.object({ to: z.string() }),
    outputSchema: z.object({ sent: z.boolean() }),
    requires: [MAIL_CAPABILITY] as const,
    fetch: async () => {
      executions += 1;
      return ok({ sent: true });
    },
  });
  const dag = defineDagFromArray({ id: MAIL_DAG, nodes: [node], edges: [{ from: DAG_INPUT, to: "send" }], outputNodeId: "send" });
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
  const loader: ModuleLoaderPort = {
    loadDagModule: async () => ok(loaded),
    discoverDagPaths: async () => ok([loaded.modulePath]),
    loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
  };
  return { loader, executions: () => executions };
};
