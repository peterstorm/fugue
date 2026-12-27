/**
 * runDelegationOf and reauthorizationOf over the wire the host publishes:
 *
 *   - a required header with an audience reads as that presentation, GUIDs
 *     lowercased and the scope `api://<audience>/<scope>`, whatever the letter
 *     case the host sent (case blind: parsing upper and lower agree)
 *   - a refused header reads as no delegation, brokered or unbrokered
 *   - each refusal the host publishes reads as that refusal; capability-unknown
 *     names each refused capability once
 *   - a parked run's open block reads as its presentation and endpoint; an
 *     endpoint that is not the host's own /runs/<id>/delegation path, or whose
 *     id is not one plain path segment (a dot segment, plain or percent-encoded,
 *     or a backslash, either of which a URL resolves elsewhere), is never read
 *     as open; one read as open is kept by a URL exactly as written (no token is
 *     sent anywhere else)
 *   - an open block over a gap, which the host sends with no tenant or scope,
 *     reads as refused naming the gap
 *   - a deadline that is not epoch milliseconds (a fraction, a negative) is unreadable
 *   - an open block's claims challenge rides its presentation; a `claims`
 *     value that is no challenge degrades to none, never an unreadable block
 *     (ADR-0111)
 *   - total: any JSON value parses to a value or a fault, never a throw
 *   - nextPresentation: a 403 refusal naming new claims steps the same
 *     presentation up to carry them; the claims already carried, another
 *     status, no claims or a value that is no challenge ask for nothing, so a
 *     stepped-up presentation refused again is never stepped up again
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { claimsChallengeOf } from "../claims-challenge.js";
import { nextPresentation, reauthorizationOf, runDelegationOf, type DelegatedPresentation } from "../requirement.js";
import { claimsChallengeArb, CONTEXT_CLAIMS, MFA_CLAIMS } from "./fixtures/claims-challenge.js";
import {
  awaitingBody,
  capabilityArb,
  HEADER,
  manifestWith,
  openBlockArb,
  PARKED_NODE,
  refusalBody,
  requiredArb,
  scopeTokenArb,
  STEP_UP_REFUSAL,
} from "./wire.js";

describe("runDelegationOf", () => {
  test("a required header with an audience is that presentation: GUIDs lowercased, the scope api://<audience>/<scope>", async () => {
    await fc.assert(
      fc.property(requiredArb, fc.constantFrom("brokered" as const, "unbrokered" as const), (header, kind) => {
        const audience = header.audience.audience.toLowerCase();
        expect<unknown>(runDelegationOf(manifestWith(header, kind))).toEqual({
          ok: true,
          value: { kind: "delegated", presentation: { tenant: header.tenant.toLowerCase(), audience, scope: `api://${audience}/${header.scope}` } },
        });
      }),
    );
  });

  test("case blind: a manifest read with its GUIDs upper-cased reads as the same presentation", async () => {
    await fc.assert(
      fc.property(requiredArb, (header) => {
        const upper = { ...header, tenant: header.tenant.toUpperCase(), audience: { kind: "audience", audience: header.audience.audience.toUpperCase() } };
        expect(runDelegationOf(manifestWith(upper))).toEqual(runDelegationOf(manifestWith(header)));
      }),
    );
  });

  test("a refused header is no delegation, brokered or unbrokered", () => {
    for (const kind of ["brokered", "unbrokered"] as const) {
      expect<unknown>(runDelegationOf(manifestWith({ kind: "refused" }, kind))).toEqual({ ok: true, value: { kind: "none" } });
    }
  });

  test("the host's refusals read as themselves; capability-unknown names each capability once", async () => {
    expect<unknown>(runDelegationOf(manifestWith({ kind: "delegation-unconfigured" }))).toEqual({ ok: false, error: { kind: "delegation-unconfigured" } });
    await fc.assert(
      fc.property(requiredArb, (header) => {
        const unmapped = { ...header, audience: { kind: "agent-unmapped", agentClientId: "fugue-agent-x" } };
        expect<unknown>(runDelegationOf(manifestWith(unmapped))).toEqual({ ok: false, error: { kind: "agent-unmapped" } });
      }),
    );
    expect<unknown>(runDelegationOf({ authority: { kind: "agent-client-unmapped", dagId: "d" } })).toEqual({ ok: false, error: { kind: "agent-client-unmapped" } });
    await fc.assert(
      fc.property(fc.array(capabilityArb, { minLength: 1, maxLength: 6 }), (capabilities) => {
        const requirements = capabilities.map((capability, i) => ({ nodeId: `n${i}`, capability }));
        const read = runDelegationOf({ authority: { kind: "capability-unknown", requirements } });
        expect(read.ok).toBe(false);
        if (read.ok || read.error.kind !== "capability-unknown") throw new Error("expected capability-unknown");
        expect([...read.error.capabilities].sort()).toEqual([...new Set(capabilities)].sort());
      }),
    );
  });

  test("a header the host does not send, an audience that is no GUID, or a scope that is not one token is unreadable", async () => {
    await fc.assert(
      fc.property(requiredArb, fc.constantFrom("header", "audience", "tenant", "scope"), (header, field) => {
        const broken: Readonly<Record<typeof field, object>> = {
          header: { ...header, header: "Authorization" },
          audience: { ...header, audience: { kind: "audience", audience: "fugue-agent-mail" } },
          tenant: { ...header, tenant: "contoso.onmicrosoft.com" },
          scope: { ...header, scope: "access agent" },
        };
        const read = runDelegationOf(manifestWith(broken[field]));
        expect(read.ok === false && read.error.kind).toBe("unreadable");
      }),
    );
  });

  test("total: any JSON value reads as a value or a fault, never a throw", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (body) => {
        const read = runDelegationOf(body);
        expect(typeof read.ok).toBe("boolean");
      }),
    );
    await fc.assert(fc.property(fc.jsonValue(), (header) => expect(typeof runDelegationOf(manifestWith(header)).ok).toBe("boolean")));
  });
});

describe("reauthorizationOf", () => {
  test("an open block is its presentation and endpoint, with the node, capability, reason and deadline", async () => {
    await fc.assert(
      fc.property(openBlockArb, (block) => {
        const audience = block.audience.toLowerCase();
        expect<unknown>(reauthorizationOf(awaitingBody(block))).toEqual({
          ok: true,
          value: {
            kind: "open",
            presentation: { tenant: block.tenant.toLowerCase(), audience, scope: `api://${audience}/${block.scope}` },
            endpoint: block.endpoint,
            until: 1_800_000_000_000,
            nodeId: PARKED_NODE,
            capability: "msgraph:sites.read",
            reason: "refused",
          },
        });
      }),
    );
  });

  test("an endpoint that is not the host's own /runs/<id>/delegation path is never read as open", async () => {
    const elsewhere = fc.oneof(
      fc.webUrl(),
      fc.string(),
      fc.constantFrom("//evil.example/runs/r/delegation", "/runs/r/delegation?x=1", "/runs/r/approve", "/runs//delegation", "/runs/a/b/delegation", "runs/r/delegation"),
    );
    await fc.assert(
      fc.property(openBlockArb, elsewhere, (block, endpoint) => {
        fc.pre(!/^\/runs\/[^/?#]+\/delegation$/.test(endpoint));
        const read = reauthorizationOf(awaitingBody({ ...block, endpoint }));
        expect(read.ok === false && read.error.kind).toBe("unreadable");
      }),
    );
    // These match the path's shape but resolve elsewhere: /runs/../delegation is /delegation, and URL reads \ as /.
    for (const id of [".", "..", "%2e", "%2E%2e", ".%2e", "%2e.", "..\\admin", "..\\..\\admin\\x", "a\\b", "a b"]) {
      await fc.assert(
        fc.property(openBlockArb, (block) => {
          const read = reauthorizationOf(awaitingBody({ ...block, endpoint: `/runs/${id}/delegation` }));
          expect(read.ok === false && read.error.kind).toBe("unreadable");
        }),
        { numRuns: 5 },
      );
    }
  });

  test("an endpoint read as open is one a URL keeps exactly as written, on the host's own origin", async () => {
    await fc.assert(
      fc.property(openBlockArb, fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.stringMatching(/^[.%2eE\\/a]{1,6}$/)), (block, id) => {
        const endpoint = `/runs/${id}/delegation`;
        const read = reauthorizationOf(awaitingBody({ ...block, endpoint }));
        if (!read.ok || read.value.kind !== "open") return;
        const resolved = new URL(read.value.endpoint, "https://host.example");
        expect(resolved.origin).toBe("https://host.example");
        expect(resolved.pathname).toBe(endpoint);
      }),
    );
  });

  test("a closed window, and an agent the host cannot take a token for, read as themselves", async () => {
    expect<unknown>(reauthorizationOf(awaitingBody({ window: "closed" }))).toEqual({ ok: true, value: { kind: "window-closed", until: 1_800_000_000_000 } });
    await fc.assert(
      fc.property(openBlockArb, fc.constantFrom("agent-unmapped" as const, "delegation-unconfigured" as const), (block, kind) => {
        // As the host sends a gap: the audience's place holds the gap, and there is no tenant or scope.
        const { tenant: _tenant, scope: _scope, ...gap } = block;
        expect<unknown>(reauthorizationOf(awaitingBody({ ...gap, audience: { kind, agentClientId: "a" } }))).toEqual({ ok: true, value: { kind: "refused", refusal: { kind } } });
      }),
    );
  });

  test("a deadline that is not epoch milliseconds is unreadable", async () => {
    await fc.assert(
      fc.property(openBlockArb, fc.oneof(fc.double({ min: 0.001, max: 1e12, noInteger: true }), fc.integer({ max: -1 })), (block, until) => {
        const read = reauthorizationOf({ ok: true, data: { status: "awaiting-reauthorization", reauthorization: { ...awaitingBody(block).data.reauthorization, until } } });
        expect(read.ok === false && read.error.kind).toBe("unreadable");
      }),
    );
  });

  test("any other status is not awaiting, naming it", async () => {
    await fc.assert(
      fc.property(fc.string().filter((s) => s !== "awaiting-reauthorization"), (status) => {
        expect<unknown>(reauthorizationOf({ ok: true, data: { status } })).toEqual({ ok: true, value: { kind: "not-awaiting", status } });
      }),
    );
  });

  test("an awaiting run without its block, or with a block missing the tenant or scope, is unreadable", async () => {
    expect(reauthorizationOf({ ok: true, data: { status: "awaiting-reauthorization" } }).ok).toBe(false);
    await fc.assert(
      fc.property(openBlockArb, fc.constantFrom("tenant", "scope", "header"), (block, field) => {
        const { [field]: _dropped, ...rest } = block;
        expect(reauthorizationOf(awaitingBody(rest)).ok).toBe(false);
      }),
    );
  });

  test("total: any JSON value reads as a value or a fault, never a throw", async () => {
    await fc.assert(fc.property(fc.jsonValue(), (body) => expect(typeof reauthorizationOf(body).ok).toBe("boolean")));
    await fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (block) => expect(typeof reauthorizationOf(awaitingBody(block)).ok).toBe("boolean")));
  });

  test("the header literal is the one the host sends", async () => {
    await fc.assert(fc.property(openBlockArb, scopeTokenArb, (block, other) => {
      fc.pre(other !== HEADER);
      expect(reauthorizationOf(awaitingBody({ ...block, header: other })).ok).toBe(false);
    }));
  });
});

/** A `claims` value the client reads as no challenge: outside the shape, not JSON, past the bound, or no string. */
const nonChallengeArb = fc.oneof(
  fc.constantFrom<unknown>('{"access_token":{"nbf":{"description":"text"}}}', "not json", "", "x".repeat(2049), 42, null, true, [], { access_token: { acrs: null } }),
  fc.string().filter((text) => claimsChallengeOf(text) === undefined),
);

describe("reauthorizationOf: a claims challenge (ADR-0111)", () => {
  test("an open block's claims ride its presentation", async () => {
    await fc.assert(
      fc.property(openBlockArb, fc.constantFrom(MFA_CLAIMS, CONTEXT_CLAIMS), (block, claims) => {
        const read = reauthorizationOf(awaitingBody({ ...block, claims }));
        expect<unknown>(read.ok && read.value.kind === "open" && read.value.presentation.claims).toBe(claims);
      }),
    );
  });

  test("claims that are not a challenge degrade to none: the block still reads as open, its presentation carrying no claims key", async () => {
    await fc.assert(
      fc.property(openBlockArb, nonChallengeArb, (block, claims) => {
        const degraded = reauthorizationOf(awaitingBody({ ...block, claims }));
        expect(degraded).toEqual(reauthorizationOf(awaitingBody(block)));
        if (!degraded.ok || degraded.value.kind !== "open") throw new Error("expected an open block");
        expect(Object.hasOwn(degraded.value.presentation, "claims")).toBe(false);
      }),
    );
  });

  test("a block with no claims names none", async () => {
    await fc.assert(
      fc.property(openBlockArb, (block) => {
        const plain = reauthorizationOf(awaitingBody(block));
        expect(plain.ok && plain.value.kind === "open" && Object.hasOwn(plain.value.presentation, "claims")).toBe(false);
      }),
    );
  });
});

describe("nextPresentation: step up once, never on the claims already carried (ADR-0111)", () => {
  /** A presentation as the client reads one from an open block, carrying a challenge or none. */
  const presentationArb = fc.record({ block: openBlockArb, claims: fc.option(claimsChallengeArb, { nil: undefined }) }).map(({ block, claims }) => {
    const read = reauthorizationOf(awaitingBody(claims === undefined ? block : { ...block, claims }));
    if (!read.ok || read.value.kind !== "open") throw new Error("an open block reads as open");
    return read.value.presentation;
  });
  const stepUp = (claims: unknown) => refusalBody({ ...STEP_UP_REFUSAL, claims });
  const withoutClaims = ({ claims: _claims, ...rest }: DelegatedPresentation) => rest;

  test("a 403 naming new claims is the same presentation stepped up: carrying them, tenant, audience and scope unchanged", async () => {
    await fc.assert(
      fc.property(presentationArb, claimsChallengeArb, (presentation, claims) => {
        fc.pre(claims !== presentation.claims);
        const next = nextPresentation(presentation, 403, stepUp(claims));
        if (next === undefined) throw new Error("new claims step up");
        expect(next.claims).toBe(claims);
        expect(withoutClaims(next)).toEqual(withoutClaims(presentation));
      }),
    );
  });

  test("a 403 naming the claims the presentation already carries asks for nothing: refused again on a step-up, there is no second one", async () => {
    await fc.assert(
      fc.property(presentationArb, claimsChallengeArb, (presentation, claims) => {
        const carrying = nextPresentation(presentation, 403, stepUp(claims)) ?? presentation;
        expect(carrying.claims).toBe(claims);
        expect(nextPresentation(carrying, 403, stepUp(claims))).toBeUndefined();
      }),
    );
  });

  test("any status but 403 asks for nothing, whatever claims the body names", async () => {
    await fc.assert(
      fc.property(presentationArb, claimsChallengeArb, fc.integer({ min: 100, max: 599 }), (presentation, claims, status) => {
        fc.pre(status !== 403);
        expect(nextPresentation(presentation, status, stepUp(claims))).toBeUndefined();
      }),
    );
  });

  test("a 403 naming no claims, or a value that is no challenge, asks for nothing", async () => {
    await fc.assert(
      fc.property(presentationArb, nonChallengeArb, (presentation, claims) => {
        expect(nextPresentation(presentation, 403, refusalBody(STEP_UP_REFUSAL))).toBeUndefined();
        expect(nextPresentation(presentation, 403, stepUp(claims))).toBeUndefined();
      }),
    );
  });

  test("total: any status and JSON body ask for nothing or for new claims on the same presentation, never a throw", async () => {
    await fc.assert(
      fc.property(presentationArb, fc.integer(), fc.jsonValue(), (presentation, status, body) => {
        const next = nextPresentation(presentation, status, body);
        if (next === undefined) return;
        expect(next.claims).not.toBe(presentation.claims);
        expect(withoutClaims(next)).toEqual(withoutClaims(presentation));
      }),
    );
  });
});
