/**
 * Property tests for the observability plan (domain/observability-plan.ts):
 *
 * - any order of distinct backends, with complete settings, plans exactly those
 *   backends in that order — so MLflow and Foundry compose in either order;
 * - whitespace around entries never changes the plan;
 * - a repeated backend is always refused;
 * - `ignored` names a backend's setting exactly when that setting is present and
 *   its backend is not selected;
 * - no refusal ever echoes a configured value (they can be secrets).
 *
 * Every config is generated as env strings and parsed by the production parser.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { parseHostConfig } from "../config.js";
import { observabilityPlanOf, TRACE_BACKENDS, type TraceBackend } from "../observability-plan.js";

const HOST_ENV = {
  DAGS_REPO_URL: "https://github.com/org/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "test-admin-token-long-enough",
  ANTHROPIC_API_KEY: "sk-ant-test-key",
};

const COMPLETE = {
  MLFLOW_TRACKING_URI: "http://localhost:5000",
  APPLICATIONINSIGHTS_CONNECTION_STRING:
    "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://example.test/",
};

const planOf = (env: Record<string, string>) => {
  const config = parseHostConfig({ ...HOST_ENV, ...env });
  if (!config.ok) throw new Error(`fixture env refused: ${JSON.stringify(config.error)}`);
  return observabilityPlanOf(config.value);
};

/** A non-empty selection of distinct backends, in any order. */
const selection = fc.shuffledSubarray([...TRACE_BACKENDS], { minLength: 1 });
const padding = fc.constantFrom("", " ", "  ", "\t");

describe("observabilityPlanOf — properties", () => {
  it("plans exactly the selected backends, in the order named", async () => {
    await fc.assert(
      fc.property(selection, (backends) => {
        const plan = planOf({ ...COMPLETE, OBSERVABILITY_TRACE_BACKENDS: backends.join(",") });
        expect(plan.ok && plan.value.kind === "exporting" && plan.value.targets.map((t) => t.kind)).toEqual(backends);
      }),
    );
  });

  it("is unchanged by whitespace around entries", async () => {
    await fc.assert(
      fc.property(selection, fc.array(fc.tuple(padding, padding), { minLength: 2, maxLength: 2 }), (backends, pads) => {
        const padded = backends.map((b, i) => `${pads[i]![0]}${b}${pads[i]![1]}`).join(",");
        expect(planOf({ ...COMPLETE, OBSERVABILITY_TRACE_BACKENDS: padded })).toEqual(
          planOf({ ...COMPLETE, OBSERVABILITY_TRACE_BACKENDS: backends.join(",") }),
        );
      }),
    );
  });

  it("always refuses a repeated backend", async () => {
    await fc.assert(
      fc.property(selection, fc.constantFrom<TraceBackend>(...TRACE_BACKENDS), (backends, repeated) => {
        const config = parseHostConfig({
          ...HOST_ENV,
          ...COMPLETE,
          OBSERVABILITY_TRACE_BACKENDS: [...backends, repeated, repeated].join(","),
        });
        expect(config.ok).toBe(false);
      }),
    );
  });

  it("ignores a backend's setting exactly when it is present and its backend is unselected", async () => {
    await fc.assert(
      fc.property(
        fc.subarray([...TRACE_BACKENDS]),
        fc.boolean(),
        fc.boolean(),
        (backends, withMlflowUri, withConnectionString) => {
          const env: Record<string, string> = { OBSERVABILITY_TRACE_BACKENDS: backends.join(",") };
          if (withMlflowUri || backends.includes("mlflow")) env.MLFLOW_TRACKING_URI = COMPLETE.MLFLOW_TRACKING_URI;
          if (withConnectionString || backends.includes("foundry")) {
            env.APPLICATIONINSIGHTS_CONNECTION_STRING = COMPLETE.APPLICATIONINSIGHTS_CONNECTION_STRING;
          }
          const plan = planOf(env);
          expect(plan.ok).toBe(true);
          if (!plan.ok) return;
          const ignored = plan.value.ignored.map((i) => i.setting);
          expect(ignored.includes("MLFLOW_TRACKING_URI")).toBe(withMlflowUri && !backends.includes("mlflow"));
          expect(ignored.includes("APPLICATIONINSIGHTS_CONNECTION_STRING")).toBe(
            withConnectionString && !backends.includes("foundry"),
          );
        },
      ),
    );
  });

  it("never echoes a configured value in a refusal", async () => {
    const secret = fc.stringMatching(/^[A-Za-z0-9]{12,40}$/).map((s) => `secret${s}`);
    await fc.assert(
      fc.property(secret, secret, (uriSecret, connectionSecret) => {
        // A valid selection, so both target refusals (bad URI, no InstrumentationKey) are reached.
        const targets = parseHostConfig({
          ...HOST_ENV,
          OBSERVABILITY_TRACE_BACKENDS: "mlflow,foundry",
          MLFLOW_TRACKING_URI: `ftp://${uriSecret}`,
          APPLICATIONINSIGHTS_CONNECTION_STRING: `IngestionEndpoint=https://${connectionSecret}.test/`,
        });
        // An unknown entry carrying a secret, refused before any target is looked at.
        const entry = parseHostConfig({ ...HOST_ENV, OBSERVABILITY_TRACE_BACKENDS: `mlflow,${uriSecret}` });
        for (const config of [targets, entry]) {
          expect(config.ok).toBe(false);
          if (config.ok) return;
          const message = "message" in config.error ? String(config.error.message) : "";
          expect(message).not.toContain(uriSecret);
          expect(message).not.toContain(connectionSecret);
        }
        const targetMessage = !targets.ok && "message" in targets.error ? String(targets.error.message) : "";
        expect(targetMessage).toContain("MLFLOW_TRACKING_URI");
        expect(targetMessage).toContain("APPLICATIONINSIGHTS_CONNECTION_STRING");
      }),
    );
  });
});
