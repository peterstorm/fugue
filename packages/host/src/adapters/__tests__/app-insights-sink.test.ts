import { describe, test, expect } from "bun:test";
import { asNonEmptyString, type FiniteNumber } from "@fuguejs/framework";
import {
  foundrySinkOver,
  createAppInsightsClient,
  createAppInsightsSink,
  type AppInsightsClient,
  type AppInsightsClientSeams,
} from "../app-insights-sink.js";
import type { FoundryAuthMode, TraceTarget } from "../../domain/observability-plan.js";

/** Who the sink's process is, as the spans name it. */
const RESOURCE = { serviceName: asNonEmptyString("fugue-host")!, attributes: { "fugue.tenant": "lead" } };

/** A planned Foundry target over a known non-blank connection string. */
const foundry = (auth: FoundryAuthMode, connectionString: string): Extract<TraceTarget, { kind: "foundry" }> => ({
  kind: "foundry",
  auth,
  connectionString: asNonEmptyString(connectionString)!,
});

// Brand a literal as a FiniteNumber: the port's numeric channels are FiniteNumber.
const finite = (n: number): FiniteNumber => n as FiniteNumber;

// ---------------------------------------------------------------------------
// NO live Azure: every effectful seam (credential, credential application,
// TelemetryClient ctor) is a fake.
// ---------------------------------------------------------------------------

describe("foundrySinkOver — Application Insights adapter", () => {
  const fakeClient = () => {
    const tracked: Array<{ kind: string; payload: unknown }> = [];
    let flushed = 0;
    const client: AppInsightsClient = {
      trackEvent: (t) => tracked.push({ kind: "event", payload: t }),
      trackMetric: (t) => tracked.push({ kind: "metric", payload: t }),
      flush: async () => { flushed++; },
    };
    return { client, tracked, get flushed() { return flushed; } };
  };

  test("trackEvent forwards name + properties + measurements", () => {
    const f = fakeClient();
    const sink = foundrySinkOver(f.client);
    sink.trackEvent({ name: "e", properties: { a: "1" }, measurements: { m: finite(2) } });
    expect(f.tracked).toEqual([
      { kind: "event", payload: { name: "e", properties: { a: "1" }, measurements: { m: 2 } } },
    ]);
  });

  test("trackMetric forwards name + value + properties", () => {
    const f = fakeClient();
    const sink = foundrySinkOver(f.client);
    sink.trackMetric({ name: "m", value: finite(3), properties: { dagId: "d" } });
    expect(f.tracked).toEqual([
      { kind: "metric", payload: { name: "m", value: 3, properties: { dagId: "d" } } },
    ]);
  });

  test("flush delegates to the client", async () => {
    const f = fakeClient();
    const sink = foundrySinkOver(f.client);
    await sink.flush();
    expect(f.flushed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// createAppInsightsClient — auth translation (FR-022 / FR-023)
// BOTH modes build an ISOLATED client (useGlobalProviders:false); entra-id adds
// a credential via config.aadTokenCredential — NO global useAzureMonitor distro,
// so the sink never collides with the framework's global TracerProvider.
// NO live Azure: every effectful seam (credential, credential application,
// TelemetryClient ctor) is a fake.
// ---------------------------------------------------------------------------
describe("createAppInsightsClient — auth translation", () => {
  /** Recording seams capturing which branch ran and with what args. */
  const recordingSeams = () => {
    const credentialCalls: number[] = [];
    const fakeCredential = { getToken: async () => null } as unknown as ReturnType<
      AppInsightsClientSeams["credentialFactory"]
    >;
    const credentialApplications: Array<{ toFakeClient: boolean; credentialIsFake: boolean }> = [];
    const clientCalls: Array<{ connectionString: string; options: { useGlobalProviders: boolean } }> = [];
    const resourceApplications: Array<{ toFakeClient: boolean; attributes: Record<string, unknown> }> = [];
    const fakeClient: AppInsightsClient = {
      trackEvent: () => {},
      trackMetric: () => {},
      flush: () => {},
    };
    const seams: AppInsightsClientSeams = {
      credentialFactory: () => {
        credentialCalls.push(1);
        return fakeCredential;
      },
      newClient: (connectionString, options) => {
        clientCalls.push({ connectionString, options });
        return fakeClient;
      },
      applyCredential: (client, credential) => {
        credentialApplications.push({
          toFakeClient: client === fakeClient,
          credentialIsFake: credential === fakeCredential,
        });
      },
      applyResource: (client, resource) => {
        resourceApplications.push({ toFakeClient: client === fakeClient, attributes: resource.attributes });
      },
    };
    return {
      seams,
      get credentialInvocations() { return credentialCalls.length; },
      credentialApplications,
      resourceApplications,
      clientCalls,
    };
  };

  test("entra-id mode: isolated client + credential applied to it", () => {
    const r = recordingSeams();
    createAppInsightsClient(
      foundry("entra-id", "InstrumentationKey=entra"), RESOURCE,
      r.seams,
    );
    // The credential factory IS invoked (FR-023).
    expect(r.credentialInvocations).toBe(1);
    // The credential is applied to the SAME isolated client (config.aadTokenCredential),
    // not configured through a global pipeline.
    expect(r.credentialApplications.length).toBe(1);
    expect(r.credentialApplications[0]).toEqual({ toFakeClient: true, credentialIsFake: true });
    // The client is ISOLATED — useGlobalProviders:false even for entra-id.
    expect(r.clientCalls.length).toBe(1);
    expect(r.clientCalls[0]!.options).toEqual({ useGlobalProviders: false });
    expect(r.clientCalls[0]!.connectionString).toBe("InstrumentationKey=entra");
  });

  test("connection-string mode: NO credential, isolated client", () => {
    const r = recordingSeams();
    createAppInsightsClient(
      foundry("connection-string", "InstrumentationKey=conn"), RESOURCE,
      r.seams,
    );
    // credentialFactory must NOT be invoked (no Entra path).
    expect(r.credentialInvocations).toBe(0);
    // No credential is applied.
    expect(r.credentialApplications.length).toBe(0);
    // Isolated client: useGlobalProviders:false MUST be passed (regression guard).
    expect(r.clientCalls.length).toBe(1);
    expect(r.clientCalls[0]!.options).toEqual({ useGlobalProviders: false });
    expect(r.clientCalls[0]!.connectionString).toBe("InstrumentationKey=conn");
  });

  test("swapping the two modes would fail: branches are distinct", () => {
    const entra = recordingSeams();
    createAppInsightsClient(foundry("entra-id", "x"), RESOURCE, entra.seams);
    const conn = recordingSeams();
    createAppInsightsClient(foundry("connection-string", "x"), RESOURCE, conn.seams);

    // entra-id applies a credential; connection-string never does.
    expect(entra.credentialApplications.length).toBe(1);
    expect(conn.credentialApplications.length).toBe(0);
    // BOTH isolate the client — neither registers a global provider.
    expect(entra.clientCalls[0]!.options).toEqual({ useGlobalProviders: false });
    expect(conn.clientCalls[0]!.options).toEqual({ useGlobalProviders: false });
  });

  test("both modes name the service on the client: the spans' resource, tenant included", () => {
    for (const mode of ["entra-id", "connection-string"] as const) {
      const r = recordingSeams();
      createAppInsightsClient(foundry(mode, "InstrumentationKey=x"), RESOURCE, r.seams);
      expect(r.resourceApplications).toEqual([
        { toFakeClient: true, attributes: { "service.name": "fugue-host", "fugue.tenant": "lead" } },
      ]);
    }
  });

  test("default applyResource lands the resource where the shim reads it, keeping other options", () => {
    const client = {
      config: { azureMonitorOpenTelemetryOptions: { enableLiveMetrics: false } } as {
        azureMonitorOpenTelemetryOptions: { enableLiveMetrics?: boolean; resource?: { attributes: Record<string, unknown> } };
      },
      trackEvent: () => {},
      trackMetric: () => {},
      flush: () => {},
    };
    createAppInsightsClient(foundry("connection-string", "InstrumentationKey=x"), RESOURCE, {
      newClient: () => client as unknown as AppInsightsClient,
    });
    expect(client.config.azureMonitorOpenTelemetryOptions.enableLiveMetrics).toBe(false);
    expect(client.config.azureMonitorOpenTelemetryOptions.resource?.attributes["service.name"]).toBe("fugue-host");
  });

  test("default applyCredential lands the credential on config.aadTokenCredential", () => {
    // Override ONLY credentialFactory + newClient; let the REAL default
    // applyCredential run so we assert the actual wiring that replaces the
    // global useAzureMonitor distro: an isolated client authenticates via AAD
    // purely through config.aadTokenCredential (which the shim forwards to its
    // Azure Monitor exporter on lazy initialize()).
    const fakeCredential = { getToken: async () => null } as unknown as ReturnType<
      AppInsightsClientSeams["credentialFactory"]
    >;
    const client = {
      config: {} as { aadTokenCredential?: unknown },
      trackEvent: () => {},
      trackMetric: () => {},
      flush: () => {},
    };
    createAppInsightsClient(
      foundry("entra-id", "InstrumentationKey=entra"), RESOURCE,
      {
        credentialFactory: () => fakeCredential,
        newClient: () => client as unknown as AppInsightsClient,
      },
    );
    expect(client.config.aadTokenCredential).toBe(fakeCredential);
  });
});

// ---------------------------------------------------------------------------
// createAppInsightsSink — production composer (createAppInsightsClient → foundrySinkOver)
// The two constituents are covered above; this asserts the one-line wiring:
// the target's auth reaches createAppInsightsClient, the seams pass through, and
// the returned value is a working FoundryTelemetrySink over that client.
// ---------------------------------------------------------------------------
describe("createAppInsightsSink — production composer", () => {
  test("wires the target + seams through to a sink over the isolated client", () => {
    const events: Array<{ name: string }> = [];
    // A real shim client always has a `config`; the default applyResource writes to it.
    const fakeClient = {
      config: {},
      trackEvent: (e: { name: string }) => {
        events.push({ name: e.name });
      },
      trackMetric: () => {},
      flush: () => {},
    } as AppInsightsClient;
    const clientCalls: Array<{ connectionString: string; options: { useGlobalProviders: boolean } }> = [];
    const seams: Partial<AppInsightsClientSeams> = {
      newClient: (connectionString, options) => {
        clientCalls.push({ connectionString, options });
        return fakeClient;
      },
    };

    const sink = createAppInsightsSink(
      foundry("connection-string", "InstrumentationKey=compose"), RESOURCE,
      seams,
    );

    // The target's connection string reached the (isolated) client constructor.
    expect(clientCalls).toEqual([
      { connectionString: "InstrumentationKey=compose", options: { useGlobalProviders: false } },
    ]);
    // The returned sink forwards onto that exact client.
    sink.trackEvent({ name: "composed-event" });
    expect(events).toEqual([{ name: "composed-event" }]);
  });
});

// ---------------------------------------------------------------------------
// Fix 3 — run-summary sink failures are swallowed AND logged (silent-failure #4a)
