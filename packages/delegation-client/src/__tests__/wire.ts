/**
 * Test arbitraries for the host's published wire: GUIDs in any letter case,
 * scope tokens, manifest authority blocks and run status bodies, each built
 * in the shape the host serves (domain/manifest-authority.ts,
 * http/handlers/runs.ts), and a realm JWT.
 */

import * as fc from "fast-check";

export const guidArb = fc.uuid().chain((id) => fc.constantFrom(id, id.toUpperCase()));
/** One OAuth scope token: printable ASCII but space, `"` and `\`. */
export const scopeTokenArb = fc.stringMatching(/^[\x21\x23-\x5B\x5D-\x7E]{1,16}$/);
export const HEADER = "X-Fugue-Delegated-Authorization";

export type RequiredWire = { kind: "required"; header: string; tenant: string; audience: { kind: "audience"; audience: string }; scope: string };

export const requiredArb: fc.Arbitrary<RequiredWire> = fc.record({
  kind: fc.constant("required" as const),
  header: fc.constant(HEADER),
  tenant: guidArb,
  audience: guidArb.map((audience) => ({ kind: "audience" as const, audience })),
  scope: scopeTokenArb,
});

export const capabilityArb = fc.stringMatching(/^[a-z]{1,8}:[a-z.]{1,10}$/);

/** A brokered or unbrokered manifest carrying `delegatedHeader`, with the describe fields beside it. */
export const manifestWith = (delegatedHeader: unknown, kind: "brokered" | "unbrokered" = "brokered") => ({
  id: "e2e-sites",
  team: "e2e",
  authority: kind === "brokered" ? { kind, capabilities: [], delegatedHeader } : { kind, delegatedHeader },
});

/** The parked node as the host's run status names it: wire JSON, where an id is a plain string. */
export const PARKED_NODE = "read-site";

export const awaitingBody = (reauthorization: Record<string, unknown>) => ({
  ok: true,
  data: {
    status: "awaiting-reauthorization",
    reauthorization: { nodeId: PARKED_NODE, capability: "msgraph:sites.read", reason: "refused", until: 1_800_000_000_000, ...reauthorization },
  },
});

/** The refusal a step-up answers: Conditional Access refused the delegated grant (http/run-authority-refused-response.ts). */
export const STEP_UP_REFUSAL = { kind: "delegation-not-established", reason: "refused" } as const;

/** A host error body carrying `details.refusal`, as the host refuses a presented token; `error` the host's kind. */
export const refusalBody = (refusal: Readonly<Record<string, unknown>>, error = "run-authority-refused") => ({
  ok: false,
  error,
  message: "delegated authority could not be established: 'refused'",
  details: { refusal },
});

export const openBlockArb = fc.record({
  window: fc.constant("open"),
  header: fc.constant(HEADER),
  tenant: guidArb,
  audience: guidArb,
  scope: scopeTokenArb,
  endpoint: fc.stringMatching(/^[a-z0-9-]{1,20}$/).map((id) => `/runs/${id}/delegation`),
});

const base64Url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

/** A compact JWT whose payload is `claims`; header and signature are placeholders the client never reads. */
export const jwtOf = (claims: unknown): string => `${base64Url('{"alg":"RS256"}')}.${base64Url(JSON.stringify(claims))}.c2ln`;
