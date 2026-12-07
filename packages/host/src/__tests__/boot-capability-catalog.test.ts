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
import { existsSync } from "node:fs";
import { bootCapabilityCatalog } from "../host.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../domain/capability-catalog.js";
import { formatHostError } from "../domain/host-error.js";
import {
  bootHarness,
  expectRefusedBeforeBuild,
  MAIL_AGENT,
  MAIL_CAPABILITY,
  MAIL_DAG,
  MAIL_INPUT,
  mailDagLoader,
  postAsAdmin,
  REALM_ISSUER as ISSUER,
  refusalOf,
  warningsOf,
} from "./fixtures/boot-harness.js";

const harness = bootHarness("fugue-boot-catalog");
afterEach(harness.teardown);

const boot = harness.boot;

describe("bootCapabilityCatalog — the boot step createHost runs after startup", () => {
  test("AS-009: no data catalog selects the code catalog, parsed by the same parser", () => {
    expect(bootCapabilityCatalog({})).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
    expect(bootCapabilityCatalog({ capabilityCatalog: undefined })).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
    expect(bootCapabilityCatalog({}).ok).toBe(true);
  });

  test("AS-009: a data catalog is parsed as handed, never merged with the code catalog", () => {
    const data = { "msgraph:calendar.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] } };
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

  test("ADR-0108: CAPABILITY_AUTHORITY applies over the catalog the boot selects; unset, the catalog stands", () => {
    const overrides = { "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.Read.All"] } };
    expect(bootCapabilityCatalog({}, overrides)).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG, overrides));
    expect(bootCapabilityCatalog({}, undefined)).toEqual(loadCapabilityCatalog(CAPABILITY_CATALOG));
    const data = { "msgraph:sites.read": { authority: "app", resource: "graph" } };
    expect(bootCapabilityCatalog({ capabilityCatalog: data }, overrides)).toEqual(loadCapabilityCatalog(data, overrides));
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
    expectRefusedBeforeBuild(booted);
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
    expectRefusedBeforeBuild(booted);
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
    expectRefusedBeforeBuild(booted);
  });

  test("AS-009: a data catalog that is not a record is refused, never replaced by the code catalog", async () => {
    for (const capabilityCatalog of [null, [], "msgraph:mail.send", 0]) {
      const booted = await boot({ capabilityCatalog });
      expect(refusalOf(booted)).toEqual({
        kind: "capability-catalog-invalid",
        faults: [{ kind: "catalog-not-a-record" }],
      });
      expectRefusedBeforeBuild(booted);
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
        "msgraph:calendar.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
      },
    });
    expect(booted.result.ok).toBe(true);
    expect(booted.connects).toBe(1);
  });
});

// ── The parsed catalog is the one the gate classifies against ────────────────

/** Boot a brokered host mapping the mail DAG's granted agent over `capabilityCatalog` (the code catalog when undefined), and run it once as the admin. */
const runMailDag = async (capabilityCatalog: unknown): Promise<{ readonly status: number; readonly body: string }> => {
  const booted = await boot({
    env: {
      REALM_JWT_ISSUER: ISSUER,
      AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL_AGENT }),
      AGENT_CLIENT_SCOPES: JSON.stringify({ [MAIL_AGENT]: [MAIL_CAPABILITY] }),
    },
    loader: mailDagLoader().loader,
    ...(capabilityCatalog === undefined ? {} : { capabilityCatalog }),
  });
  expect(booted.result.ok).toBe(true);
  const res = await postAsAdmin(booted, `/dags/${MAIL_DAG}/run`, MAIL_INPUT);
  const body = await res.text();
  await harness.teardown();
  return { status: res.status, body };
};

describe("createHost hands the parsed catalog to the capability gate", () => {
  test("a valid data catalog still selects the live broker, which warns on an empty scope policy", async () => {
    const booted = await boot({
      env: { REALM_JWT_ISSUER: ISSUER },
      capabilityCatalog: { "msgraph:mail.send": { authority: "app", resource: "graph" } },
    });
    expect(booted.result.ok).toBe(true);
    expect(warningsOf(booted).some((msg) => msg.includes("empty scope policy"))).toBe(true);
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
