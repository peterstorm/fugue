import { describe, test, expect } from "bun:test";
import { nonEmptyString, otelResourceOf, type FiniteNumber } from "@fuguejs/framework";
import type { TokenCredential } from "@azure/identity";
import {
  foundrySinkOver,
  configureShimClient,
  createAppInsightsClient,
  createAppInsightsSink,
  type AppInsightsClient,
  type AppInsightsClientOptions,
  type ShimClientConfig,
} from "../app-insights-sink.js";

/** Who the sink's process is, as the spans name it. */
const RESOURCE = { serviceName: nonEmptyString("fugue-host"), attributes: { "fugue.tenant": "lead" } };

const CREDENTIAL = { getToken: async () => null } as unknown as TokenCredential;

// Brand a literal as a FiniteNumber: the port's numeric channels are FiniteNumber.
const finite = (n: number): FiniteNumber => n as FiniteNumber;

// NO live Azure: the one effectful seam, the TelemetryClient constructor, is a fake.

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

describe("createAppInsightsClient — one isolated client, configured before use", () => {
  /** A recording `newClient` seam: the options each construction received. */
  const recordingNewClient = () => {
    const calls: Array<{ connectionString: string; options: AppInsightsClientOptions }> = [];
    const client: AppInsightsClient = { trackEvent: () => {}, trackMetric: () => {}, flush: () => {} };
    return {
      calls,
      client,
      newClient: (connectionString: string, options: AppInsightsClientOptions) => {
        calls.push({ connectionString, options });
        return client;
      },
    };
  };

  test("entra-id: the isolated client gets the connection's credential", () => {
    const r = recordingNewClient();
    createAppInsightsClient({ auth: "entra-id", connectionString: nonEmptyString("InstrumentationKey=entra"), credential: CREDENTIAL }, RESOURCE, r);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.connectionString).toBe("InstrumentationKey=entra");
    expect(r.calls[0]!.options.useGlobalProviders).toBe(false);
    expect(r.calls[0]!.options.credential).toBe(CREDENTIAL);
  });

  test("connection-string: the isolated client gets no credential", () => {
    const r = recordingNewClient();
    createAppInsightsClient({ auth: "connection-string", connectionString: nonEmptyString("InstrumentationKey=conn") }, RESOURCE, r);
    expect(r.calls[0]!.options.useGlobalProviders).toBe(false);
    expect(r.calls[0]!.options.credential).toBeUndefined();
  });

  test("the client names the service as the spans do, tenant included", () => {
    const r = recordingNewClient();
    createAppInsightsClient({ auth: "connection-string", connectionString: nonEmptyString("InstrumentationKey=x") }, RESOURCE, r);
    expect(r.calls[0]!.options.resource.attributes).toEqual({ "service.name": "fugue-host", "fugue.tenant": "lead" });
  });
});

describe("configureShimClient — where the shim reads its options", () => {
  const options = (credential: TokenCredential | undefined): AppInsightsClientOptions => ({
    useGlobalProviders: false,
    resource: otelResourceOf(RESOURCE),
    credential,
  });

  test("the resource lands in azureMonitorOpenTelemetryOptions, keeping options already there", () => {
    const config: ShimClientConfig = { azureMonitorOpenTelemetryOptions: { enableLiveMetrics: false } };
    configureShimClient(config, options(undefined));
    expect(config.azureMonitorOpenTelemetryOptions?.["enableLiveMetrics"]).toBe(false);
    const resource = config.azureMonitorOpenTelemetryOptions?.["resource"] as { attributes: Record<string, unknown> };
    expect(resource.attributes["service.name"]).toBe("fugue-host");
  });

  test("an entra-id credential lands on aadTokenCredential; without one it stays unset", () => {
    const entra: ShimClientConfig = {};
    configureShimClient(entra, options(CREDENTIAL));
    expect(entra.aadTokenCredential).toBe(CREDENTIAL);

    const conn: ShimClientConfig = {};
    configureShimClient(conn, options(undefined));
    expect("aadTokenCredential" in conn).toBe(false);
  });
});

describe("the real applicationinsights client — the fields the shim reads", () => {
  // Contract with the vendor SDK: its TelemetryClient must still expose a
  // writable `config` whose credential and resource fields its lazy
  // initialize() reads. Constructing it makes no network call; only a track
  // call would, and none is made here.
  test("the default seam writes the credential and the service name where the shim reads them", () => {
    const client = createAppInsightsClient(
      {
        auth: "entra-id",
        connectionString: nonEmptyString("InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://example.invalid/"),
        credential: CREDENTIAL,
      },
      RESOURCE,
    );
    const config = (client as unknown as { config: ShimClientConfig }).config;
    expect(config.aadTokenCredential).toBe(CREDENTIAL);
    const resource = config.azureMonitorOpenTelemetryOptions?.["resource"] as { attributes: Record<string, unknown> } | undefined;
    expect(resource?.attributes["service.name"]).toBe("fugue-host");
  });
});

describe("createAppInsightsSink — production composer", () => {
  test("a sink over the isolated client built for the connection", () => {
    const events: Array<{ name: string }> = [];
    const connectionStrings: string[] = [];
    const sink = createAppInsightsSink({ auth: "connection-string", connectionString: nonEmptyString("InstrumentationKey=compose") }, RESOURCE, {
      newClient: (connectionString) => {
        connectionStrings.push(connectionString);
        return { trackEvent: (e) => { events.push({ name: e.name }); }, trackMetric: () => {}, flush: () => {} };
      },
    });

    expect(connectionStrings).toEqual(["InstrumentationKey=compose"]);
    sink.trackEvent({ name: "composed-event" });
    expect(events).toEqual([{ name: "composed-event" }]);
  });
});
