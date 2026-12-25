/** A valid admin request body registering tenant `id`. */
export const validTenantBody = (id: string) => ({
  team: `${id}-team`,
  keycloakClientMapping: { realm: "fugue", clientId: `${id}-c`, agentClientIdsByDag: {} },
  fsRoot: `/srv/${id}`,
  dagsRoot: `/dags/${id}`,
  secretsRef: `vault://${id}`,
  admission: { maxConcurrentRuns: 2, maxQueuedRuns: 4 },
  eagerPin: false,
});
