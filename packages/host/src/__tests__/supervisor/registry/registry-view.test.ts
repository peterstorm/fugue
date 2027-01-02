/** Registry view indexing: active tenants for user resolution and unique client ids. */

import { describe, expect, it } from "bun:test";
import { markSecretsRef, type TenantId } from "../../../domain/tenant.js";
import { markTeam } from "../../../domain/auth.js";
import { createRegistryView } from "../../../supervisor/registry/registry-view.js";
import { emptyRegistry, register, tenantConfig } from "../../../supervisor/registry/tenant-registry.js";
import { tid } from "../../fixtures/tenant-id.js";

const configOf = (id: string, clientId: string) => {
  const r = tenantConfig({
    id: tid(id),
    team: markTeam(`${id}-team`),
    keycloakClientMapping: { realm: "fugue", clientId, agentClientIdsByDag: {} },
    fsRoot: `/srv/${id}`,
    dagsRoot: `/dags/${id}`,
    secretsRef: markSecretsRef(`/run/secrets/${id}.env`),
    admission: { maxConcurrentRuns: 1, maxQueuedRuns: 1 },
    eagerPin: false,
  });
  if (!r.ok) throw new Error(`test tenant config '${id}' refused`);
  return r.value;
};

const seeded = () =>
  ["a", "b", "c"].reduce(
    (registry, id) => {
      const r = register(registry, configOf(id, id === "solo" ? "solo-client" : id === "c" ? "solo-client" : "shared-client"), 0);
      if (!r.ok) throw new Error(`test tenant '${id}' refused`);
      return r.value;
    },
    emptyRegistry(),
  );

describe("createRegistryView", () => {
  it("indexes every active tenant and refuses to resolve a shared client id", () => {
    const view = createRegistryView(seeded);
    expect(view.tenants().map((t) => t.id).sort()).toEqual(["a", "b", "c"] as TenantId[]);
    expect(view.tenantForClientId("shared-client")).toBeUndefined();
    expect(view.tenantForClientId("solo-client")?.id).toBe(tid("c"));
    expect(view.tenantForTeam(markTeam("a-team"))?.id).toBe(tid("a"));
  });
});
