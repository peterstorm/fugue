/**
 * The observability plan (domain/observability-plan.ts) by example: off unless
 * a backend is named; MLflow and Foundry alone or together; every incomplete
 * selection refused at boot naming the key; settings for an unselected backend
 * reported as ignored.
 */

import { describe, it, expect } from "bun:test";
import { observabilityPlanOf, type ObservabilitySettings } from "../observability-plan.js";
import { parseHostConfig } from "../config.js";

const CONNECTION_STRING =
  "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://swedencentral-0.in.applicationinsights.azure.com/";

const settings = (overrides: Partial<ObservabilitySettings> = {}): ObservabilitySettings => ({
  AZURE_AUTH_MODE: "connection-string",
  TRACE_SAMPLE_RATIO: 1,
  TRACE_CONTENT: "redacted",
  ...overrides,
});

const HOST_ENV = {
  DAGS_REPO_URL: "https://github.com/org/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "test-admin-token-long-enough",
  ANTHROPIC_API_KEY: "sk-ant-test-key",
};

describe("observabilityPlanOf — off", () => {
  it("is off when OBSERVABILITY_TRACE_BACKENDS is unset", () => {
    expect(observabilityPlanOf(settings())).toEqual({ ok: true, value: { kind: "off", ignored: [] } });
  });

  it("is off when OBSERVABILITY_TRACE_BACKENDS is blank", () => {
    expect(observabilityPlanOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "  " }))).toEqual({
      ok: true,
      value: { kind: "off", ignored: [] },
    });
  });

  it("reports backend settings present while their backend is not selected", () => {
    const plan = observabilityPlanOf(
      settings({ MLFLOW_TRACKING_URI: "http://localhost:5000", APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING }),
    );
    expect(plan).toEqual({
      ok: true,
      value: {
        kind: "off",
        ignored: [
          { setting: "MLFLOW_TRACKING_URI", reason: "backend-not-selected" },
          { setting: "APPLICATIONINSIGHTS_CONNECTION_STRING", reason: "backend-not-selected" },
        ],
      },
    });
  });

  it("reports a leftover OTEL_EXPORTER_OTLP_ENDPOINT as no host setting, tracing on or off", () => {
    for (const OBSERVABILITY_TRACE_BACKENDS of [undefined, "mlflow"]) {
      const plan = observabilityPlanOf(
        settings({ OBSERVABILITY_TRACE_BACKENDS, MLFLOW_TRACKING_URI: "http://localhost:5000", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" }),
      );
      expect(plan.ok && plan.value.ignored.filter((i) => i.setting === "OTEL_EXPORTER_OTLP_ENDPOINT")).toEqual([
        { setting: "OTEL_EXPORTER_OTLP_ENDPOINT", reason: "not-a-host-setting" },
      ]);
    }
  });
});

describe("observabilityPlanOf — exporting", () => {
  it("plans MLflow with the default experiment", () => {
    const plan = observabilityPlanOf(
      settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow", MLFLOW_TRACKING_URI: "http://localhost:5000" }),
    );
    expect<unknown>(plan.ok && plan.value.kind === "exporting" && plan.value.targets).toEqual([
      { kind: "mlflow", trackingUri: "http://localhost:5000", experimentId: "0" },
    ]);
  });

  it("plans Foundry with the configured auth mode", () => {
    const plan = observabilityPlanOf(
      settings({
        OBSERVABILITY_TRACE_BACKENDS: "foundry",
        APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING,
        AZURE_AUTH_MODE: "entra-id",
      }),
    );
    expect<unknown>(plan.ok && plan.value.kind === "exporting" && plan.value.targets).toEqual([
      { kind: "foundry", connectionString: CONNECTION_STRING, auth: "entra-id" },
    ]);
  });

  it("plans both backends, MLflow beside Foundry, in the order named", () => {
    const plan = observabilityPlanOf(
      settings({
        OBSERVABILITY_TRACE_BACKENDS: "foundry, mlflow",
        MLFLOW_TRACKING_URI: "https://mlflow.example.test",
        MLFLOW_EXPERIMENT_ID: "7",
        APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING,
        TRACE_SAMPLE_RATIO: 0.25,
        TRACE_CONTENT: "pii-scrubbed",
      }),
    );
    expect<unknown>(plan).toEqual({
      ok: true,
      value: {
        kind: "exporting",
        targets: [
          { kind: "foundry", connectionString: CONNECTION_STRING, auth: "connection-string" },
          { kind: "mlflow", trackingUri: "https://mlflow.example.test", experimentId: "7" },
        ],
        sampleRatio: 0.25,
        content: "pii-scrubbed",
        ignored: [],
      },
    });
  });

  it("reports the unselected backend's setting as ignored", () => {
    const plan = observabilityPlanOf(
      settings({
        OBSERVABILITY_TRACE_BACKENDS: "foundry",
        APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING,
        MLFLOW_TRACKING_URI: "http://localhost:5000",
      }),
    );
    expect(plan.ok && plan.value.ignored).toEqual([{ setting: "MLFLOW_TRACKING_URI", reason: "backend-not-selected" }]);
  });

  it("reports MLFLOW_EXPERIMENT_ID too when mlflow is not selected", () => {
    const plan = observabilityPlanOf(settings({ MLFLOW_EXPERIMENT_ID: "7" }));
    expect(plan.ok && plan.value.ignored).toEqual([{ setting: "MLFLOW_EXPERIMENT_ID", reason: "backend-not-selected" }]);
  });

  it("stores what it checked: padded values reach the target trimmed", () => {
    const plan = observabilityPlanOf(
      settings({
        OBSERVABILITY_TRACE_BACKENDS: "mlflow,foundry",
        MLFLOW_TRACKING_URI: "  http://localhost:5000 ",
        MLFLOW_EXPERIMENT_ID: " 7 ",
        APPLICATIONINSIGHTS_CONNECTION_STRING: ` ${CONNECTION_STRING} `,
      }),
    );
    expect<unknown>(plan.ok && plan.value.kind === "exporting" && plan.value.targets).toEqual([
      { kind: "mlflow", trackingUri: "http://localhost:5000", experimentId: "7" },
      { kind: "foundry", connectionString: CONNECTION_STRING, auth: "connection-string" },
    ]);
  });
});

describe("observabilityPlanOf — refused", () => {
  const fieldsOf = (s: ObservabilitySettings) => {
    const plan = observabilityPlanOf(s);
    return plan.ok ? [] : plan.error.map((issue) => issue.field);
  };

  it("refuses mlflow without a tracking URI", () => {
    expect(fieldsOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow" }))).toEqual(["MLFLOW_TRACKING_URI"]);
  });

  it("refuses a tracking URI that is not http(s)", () => {
    expect(
      fieldsOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow", MLFLOW_TRACKING_URI: "file:///tmp/mlruns" })),
    ).toEqual(["MLFLOW_TRACKING_URI"]);
  });

  it("refuses foundry without a connection string, under both auth modes", () => {
    for (const AZURE_AUTH_MODE of ["connection-string", "entra-id"] as const) {
      expect(fieldsOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "foundry", AZURE_AUTH_MODE }))).toEqual([
        "APPLICATIONINSIGHTS_CONNECTION_STRING",
      ]);
    }
  });

  it("refuses a connection string without an InstrumentationKey", () => {
    expect(
      fieldsOf(
        settings({
          OBSERVABILITY_TRACE_BACKENDS: "foundry",
          APPLICATIONINSIGHTS_CONNECTION_STRING: "IngestionEndpoint=https://example.test/;InstrumentationKey=",
        }),
      ),
    ).toEqual(["APPLICATIONINSIGHTS_CONNECTION_STRING"]);
  });

  it("names every offender, not the first", () => {
    expect(fieldsOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow,foundry" }))).toEqual([
      "MLFLOW_TRACKING_URI",
      "APPLICATIONINSIGHTS_CONNECTION_STRING",
    ]);
  });

  it("refuses a blank, unknown or repeated backend entry", () => {
    expect(fieldsOf(settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow,,jaeger,mlflow" }))).toEqual([
      "OBSERVABILITY_TRACE_BACKENDS",
      "OBSERVABILITY_TRACE_BACKENDS",
      "OBSERVABILITY_TRACE_BACKENDS",
    ]);
  });

  it("refuses an out-of-range sample ratio a hand-built settings object carries", () => {
    expect(
      fieldsOf(
        settings({ OBSERVABILITY_TRACE_BACKENDS: "mlflow", MLFLOW_TRACKING_URI: "http://localhost:5000", TRACE_SAMPLE_RATIO: 2 }),
      ),
    ).toEqual(["TRACE_SAMPLE_RATIO"]);
  });
});

describe("parseHostConfig — observability", () => {
  it("defaults to tracing off, every trace kept and content redacted", () => {
    const config = parseHostConfig(HOST_ENV);
    expect(config.ok).toBe(true);
    if (!config.ok) return;
    expect(config.value.OBSERVABILITY_TRACE_BACKENDS).toBeUndefined();
    expect(config.value.AZURE_AUTH_MODE).toBe("connection-string");
    expect(config.value.TRACE_SAMPLE_RATIO).toBe(1);
    expect(config.value.TRACE_CONTENT).toBe("redacted");
  });

  it("refuses the boot when foundry is selected without a connection string, naming the key but not echoing values", () => {
    const config = parseHostConfig({ ...HOST_ENV, OBSERVABILITY_TRACE_BACKENDS: "foundry" });
    expect(config.ok).toBe(false);
    if (config.ok) return;
    expect(config.error.kind).toBe("config-invalid");
    expect("message" in config.error && config.error.message).toContain("APPLICATIONINSIGHTS_CONNECTION_STRING");
  });

  it("accepts MLflow and Foundry together", () => {
    const config = parseHostConfig({
      ...HOST_ENV,
      OBSERVABILITY_TRACE_BACKENDS: "mlflow,foundry",
      MLFLOW_TRACKING_URI: "http://localhost:5000",
      APPLICATIONINSIGHTS_CONNECTION_STRING: CONNECTION_STRING,
    });
    expect(config.ok).toBe(true);
  });

  it("refuses a sample ratio outside 0–1 or not a number, and an unknown content mode", () => {
    expect(parseHostConfig({ ...HOST_ENV, TRACE_SAMPLE_RATIO: "1.5" }).ok).toBe(false);
    expect(parseHostConfig({ ...HOST_ENV, TRACE_SAMPLE_RATIO: "abc" }).ok).toBe(false);
    expect(parseHostConfig({ ...HOST_ENV, TRACE_CONTENT: "everything" }).ok).toBe(false);
  });

  it("reads a blank sample ratio as unset (every trace kept), never as 0", () => {
    for (const blank of ["", "  "]) {
      const config = parseHostConfig({ ...HOST_ENV, TRACE_SAMPLE_RATIO: blank });
      expect(config.ok && config.value.TRACE_SAMPLE_RATIO).toBe(1);
    }
  });

  it("carries the plan it decided, so nothing downstream decides again", () => {
    const config = parseHostConfig({
      ...HOST_ENV,
      OBSERVABILITY_TRACE_BACKENDS: "mlflow",
      MLFLOW_TRACKING_URI: "http://localhost:5000",
    });
    expect(config.ok && config.value.observability.kind).toBe("exporting");
    const off = parseHostConfig(HOST_ENV);
    expect(off.ok && off.value.observability).toEqual({ kind: "off", ignored: [] });
  });
});
