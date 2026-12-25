/**
 * `authority-unavailable` (AD-8, FR-015): the framework kind an identity
 * subsystem fails a capability acquisition with when the agent's authority for
 * a scope cannot be had — a missing federation grant, an unconfigured
 * authority leg, a federation rejection, a re-authorization the initiator
 * owes, a capability the run was never admitted for, or an admitted authority
 * the host no longer matches.
 *
 * Pinned here, through the public barrel where the surface is public:
 *   - the kinds list and the standalone kind marker know the kind;
 *   - every cause round-trips through the persisted wire schema, and the parse
 *     re-establishes the cause's own domain (closed reasons, a non-empty change
 *     list, `scope` = the first change's capability for `authority-changed`);
 *   - it is non-retriable for every cause;
 *   - the formatted text names the scope, agent client and cause, and never
 *     carries an injected sentinel or a credential field name (INV-3).
 */

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
  asFrameworkError,
  authorityChangedError,
  callerSafeAuthorityUnavailable,
  CUSTODY_REAUTHORIZATION_REASONS,
  FEDERATION_REJECTION_REASONS,
  federationRejectedCause,
  formatFrameworkError,
  isFrameworkError,
  isFrameworkErrorKind,
  parseAadstsCode,
  parseClaimsChallenge,
  PersistedFrameworkErrorSchema,
  REAUTHORIZATION_REASONS,
  type AadstsCode,
  type ClaimsChallenge,
  type AuthorityChangedCapability,
  type AuthorityUnavailableCause,
  type AuthorityUnavailableError,
  type CallerSafeAuthorityUnavailable,
  type CallerSafeAuthorityUnavailableCause,
  type FrameworkError,
} from "../index.js";
import { omitAadsts } from "../types/aadsts-code.js";
import { FRAMEWORK_ERROR_KINDS, messageOf, retriabilityOf } from "../types/errors.js";

// ---------------------------------------------------------------------------
// Generators — valid domain values only (property-testing.md).
// ---------------------------------------------------------------------------

/**
 * Capability, grant, key and client names. The alphabet has no upper case and
 * no underscore, so a name can never spell the sentinel or a credential field
 * name below: an occurrence in the formatted text can only be a leak.
 */
const nameArb = fc.stringMatching(/^[a-z][a-z0-9.:-]{0,23}$/);
/** A non-empty list: a cause naming nothing is unrepresentable. */
const nonEmptyArb = <T,>(item: fc.Arbitrary<T>): fc.Arbitrary<readonly [T, ...T[]]> =>
  fc.tuple(item, fc.array(item, { maxLength: 3 })).map(([first, rest]): readonly [T, ...T[]] => [first, ...rest]);
const namesArb = nonEmptyArb(nameArb);

const changeArb: fc.Arbitrary<AuthorityChangedCapability> = fc.record({
  capability: nameArb,
  change: fc.constantFrom("mode-changed", "removed", "newly-brokered", "resource-changed", "permissions-changed"),
});
const changesArb = nonEmptyArb(changeArb);

/** Claims challenges as Entra writes them, through the one parser. */
const claimsArb: fc.Arbitrary<ClaimsChallenge> = fc
  .constantFrom(
    '{"access_token":{"capolids":{"essential":true,"values":["c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11"]}}}',
    '{"access_token":{"acrs":{"essential":true,"value":"c1"}}}',
    '{"access_token":{"nbf":{"essential":true,"value":"1702682181"}}}',
  )
  .map((text) => parseClaimsChallenge(text) as ClaimsChallenge);

/** AADSTS codes as Entra reports them, through the one parser: positive safe integers. */
const aadstsArb: fc.Arbitrary<AadstsCode> = fc
  .integer({ min: 1, max: Number.MAX_SAFE_INTEGER })
  .map((code) => parseAadstsCode(code) as AadstsCode);

/** federationRejectedCause's arguments: every reason, with a code or none. */
const federationArgsArb = fc.record({
  reason: fc.constantFrom(...FEDERATION_REJECTION_REASONS),
  aadsts: fc.option(aadstsArb, { nil: undefined }),
});

const causeArb: fc.Arbitrary<AuthorityUnavailableCause> = fc.oneof(
  namesArb.map((grants) => ({ kind: "federation-grant-missing" as const, grants })),
  namesArb.map((missing) => ({ kind: "authority-unconfigured" as const, missing })),
  federationArgsArb.map(({ reason, aadsts }) => federationRejectedCause(reason, aadsts)),
  // Every reason, from the one runtime list; a refusal may also carry claims.
  fc.constantFrom(...REAUTHORIZATION_REASONS).map((reason) => ({ kind: "reauthorization-required" as const, reason })),
  claimsArb.map((claims) => ({ kind: "reauthorization-required" as const, reason: "refused" as const, claims })),
  fc.constant({ kind: "capability-not-admitted" as const }),
  changesArb.map((changes) => ({ kind: "authority-changed" as const, changes })),
);

/** A well-formed error: an `authority-changed` cause is built through its owner. */
const errorArb: fc.Arbitrary<AuthorityUnavailableError> = fc
  .tuple(nameArb, nameArb, causeArb)
  .map(([scope, agentClientId, cause]) =>
    cause.kind === "authority-changed"
      ? authorityChangedError(agentClientId, cause.changes)
      : { kind: "authority-unavailable", scope, agentClientId, cause });

const SENTINEL = "SENTINEL-CREDENTIAL-7f3a";
const CREDENTIAL_FIELDS = [
  "access_token",
  "refresh_token",
  "id_token",
  "client_assertion",
  "client_secret",
  "accessToken",
  "refreshToken",
  "clientAssertion",
] as const;

const viaWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** One example per cause, in declaration order. */
const examples: readonly AuthorityUnavailableError[] = [
  { kind: "authority-unavailable", scope: "graph:mail.send", agentClientId: "agent-a", cause: { kind: "federation-grant-missing", grants: ["entra-exchange", "graph:mail.send"] } },
  { kind: "authority-unavailable", scope: "graph:mail.send", agentClientId: "agent-a", cause: { kind: "authority-unconfigured", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] } },
  { kind: "authority-unavailable", scope: "graph:mail.send", agentClientId: "agent-a", cause: federationRejectedCause("subject") },
  { kind: "authority-unavailable", scope: "graph:mail.send", agentClientId: "agent-a", cause: { kind: "reauthorization-required", reason: "custody-expired" } },
  { kind: "authority-unavailable", scope: "graph:mail.send", agentClientId: "agent-a", cause: { kind: "capability-not-admitted" } },
  authorityChangedError("agent-a", [
    { capability: "graph:mail.send", change: "mode-changed" },
    { capability: "dynamics:accounts.read", change: "removed" },
  ]),
];

describe("authority-unavailable: the kinds list", () => {
  it("is a kind of the compiler-checked taxonomy and a valid standalone kind marker", () => {
    expect(FRAMEWORK_ERROR_KINDS).toContain("authority-unavailable");
    expect(isFrameworkErrorKind("authority-unavailable")).toBe(true);
  });

  it("the examples cover every cause kind exactly once", () => {
    expect(examples.map((e) => e.cause.kind)).toEqual([
      "federation-grant-missing",
      "authority-unconfigured",
      "federation-rejected",
      "reauthorization-required",
      "capability-not-admitted",
      "authority-changed",
    ]);
  });
});

describe("authority-unavailable: retriability", () => {
  it("is non-retriable for every cause (a settled authority answer; replay re-derives it)", () => {
    fc.assert(fc.property(errorArb, (e) => retriabilityOf(e) === "non-retriable"));
  });
});

describe("authority-unavailable: persisted wire schema", () => {
  it("every cause round-trips through JSON and the persisted schema unchanged", () => {
    fc.assert(
      fc.property(errorArb, (e) => {
        const parsed = PersistedFrameworkErrorSchema.safeParse(viaWire(e));
        expect(parsed.success).toBe(true);
        if (parsed.success) expect(parsed.data).toEqual(e);
        // The in-hand value is already a FrameworkError, and recovery from the
        // wire gives back the same data.
        expect(isFrameworkError(e)).toBe(true);
        expect(asFrameworkError(viaWire(e))).toEqual(e);
      }),
    );
  });

  it("a federation rejection keeps Entra's AADSTS code through the persisted schema, and its formatted line names it (#73)", () => {
    const wire: unknown = {
      kind: "authority-unavailable",
      scope: "msgraph:sites.read",
      agentClientId: "agent-a",
      cause: { kind: "federation-rejected", reason: "audience", aadsts: 700212 },
    };
    expect<unknown>(PersistedFrameworkErrorSchema.parse(wire)).toEqual(wire);
    const recovered = asFrameworkError(wire);
    expect<unknown>(recovered).toEqual(wire);
    if (recovered === undefined) throw new Error("the rejection recovers");
    expect(formatFrameworkError(recovered)).toContain("the identity provider rejected the federation (audience, AADSTS700212)");
    // With no code: no own key at all, and the line as it was.
    const bare = federationRejectedCause("audience");
    expect(Object.keys(bare)).toEqual(["kind", "reason"]);
    expect(formatFrameworkError({ kind: "authority-unavailable", scope: "s", agentClientId: "a", cause: bare })).toContain(
      "the identity provider rejected the federation (audience)",
    );
  });

  it("a refusal with an own `claims: undefined` is not canonical: it is no FrameworkError as it stands, and recovery drops the key", () => {
    const refusal = { kind: "authority-unavailable", scope: "s", agentClientId: "a" };
    const own: unknown = { ...refusal, cause: { kind: "reauthorization-required", reason: "refused", claims: undefined } };
    expect(isFrameworkError(own)).toBe(false);
    const recovered = asFrameworkError(own);
    expect(recovered?.kind === "authority-unavailable" && Object.hasOwn(recovered.cause, "claims")).toBe(false);
    expect<unknown>(recovered).toEqual({ ...refusal, cause: { kind: "reauthorization-required", reason: "refused" } });
  });

  it("a federation rejection with an own `aadsts: undefined` is not canonical: it is no FrameworkError as it stands, and recovery drops the key (#73)", () => {
    const own: unknown = {
      kind: "authority-unavailable",
      scope: "s",
      agentClientId: "a",
      cause: { kind: "federation-rejected", reason: "audience", aadsts: undefined },
    };
    expect(isFrameworkError(own)).toBe(false);
    const recovered = asFrameworkError(own);
    expect(recovered?.kind === "authority-unavailable" && Object.hasOwn(recovered.cause, "aadsts")).toBe(false);
    expect<unknown>(recovered).toEqual({ kind: "authority-unavailable", scope: "s", agentClientId: "a", cause: { kind: "federation-rejected", reason: "audience" } });
  });

  it("a custody record that could not be opened persists as custody-unopenable, never as custody-absent (#73)", () => {
    const unopenable: FrameworkError = {
      kind: "authority-unavailable",
      scope: "msgraph:sites.read",
      agentClientId: "agent-a",
      cause: { kind: "reauthorization-required", reason: "custody-unopenable" },
    };
    expect(asFrameworkError(viaWire(unopenable))).toEqual(unopenable);
    expect(isFrameworkError(unopenable)).toBe(true);
    expect(formatFrameworkError(unopenable)).toContain("re-authorize the delegation (custody-unopenable)");
  });

  /**
   * A wire record in the `authority-unavailable` envelope with `cause`, so a
   * row shows only its defect. `overrides` replaces or (as `undefined`) drops
   * an envelope field; `cause` may itself be `undefined` to drop it.
   */
  const record = (
    cause: unknown,
    overrides: Readonly<{ scope?: string | undefined; agentClientId?: string | undefined }> = {},
  ): Record<string, unknown> => {
    const fields: Record<string, unknown> = { kind: "authority-unavailable", scope: "s", agentClientId: "a", cause, ...overrides };
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  };

  const refused: ReadonlyArray<readonly [string, unknown]> = [
    ["an unknown cause kind", record({ kind: "made-up" })],
    ["a federation-rejected reason outside the closed set", record({ kind: "federation-rejected", reason: "expired" })],
    ["a fractional AADSTS code", record({ kind: "federation-rejected", reason: "audience", aadsts: 700212.5 })],
    ["a zero AADSTS code", record({ kind: "federation-rejected", reason: "audience", aadsts: 0 })],
    ["a negative AADSTS code", record({ kind: "federation-rejected", reason: "audience", aadsts: -700212 })],
    ["an AADSTS code past the safe integers", record({ kind: "federation-rejected", reason: "audience", aadsts: 2 ** 53 })],
    ["an AADSTS code written as text", record({ kind: "federation-rejected", reason: "audience", aadsts: "700212" })],
    ["a reauthorization-required reason outside the closed set", record({ kind: "reauthorization-required", reason: "timeout" })],
    ["an authority-changed cause with no change", record({ kind: "authority-changed", changes: [] })],
    ["an authority-changed change outside the closed set", record({ kind: "authority-changed", changes: [{ capability: "s", change: "renamed" }] })],
    ["an authority-changed scope that is not the first change's capability", record({ kind: "authority-changed", changes: [{ capability: "s", change: "removed" }] }, { scope: "other" })],
    ["a missing agent client", record({ kind: "capability-not-admitted" }, { agentClientId: undefined })],
    ["a missing scope", record({ kind: "capability-not-admitted" }, { scope: undefined })],
    ["a missing cause", record(undefined)],
    ["a federation-grant-missing cause naming no grant", record({ kind: "federation-grant-missing", grants: [] })],
    ["an authority-unconfigured cause naming no key", record({ kind: "authority-unconfigured", missing: [] })],
    ["a non-string grant", record({ kind: "federation-grant-missing", grants: [1] })],
    ["a non-string missing key", record({ kind: "authority-unconfigured", missing: [null] })],
  ];
  for (const [label, record] of refused) {
    it(`refuses ${label}`, () => {
      expect(PersistedFrameworkErrorSchema.safeParse(record).success).toBe(false);
      expect(isFrameworkError(record)).toBe(false);
    });
  }

  it("drops a credential field smuggled onto a cause, so recovery never carries it forward", () => {
    fc.assert(
      fc.property(errorArb, fc.constantFrom(...CREDENTIAL_FIELDS), (e, field) => {
        const smuggled = { ...e, cause: Object.assign({}, e.cause, { [field]: SENTINEL }) };
        const recovered = asFrameworkError(viaWire(smuggled));
        expect(recovered).toEqual(e);
        expect(JSON.stringify(recovered)).not.toContain(SENTINEL);
        // The source is not the canonical value, so it does not narrow.
        expect(isFrameworkError(smuggled)).toBe(false);
      }),
    );
  });
});

describe("authority-unavailable: formatFrameworkError", () => {
  it("renders one distinct line per cause, naming the scope, the agent client and the cause's facts", () => {
    const lines = examples.map(formatFrameworkError);
    expect(new Set(lines).size).toBe(examples.length);
    for (const line of lines) {
      expect(line).toContain("'graph:mail.send'");
      expect(line).toContain("'agent-a'");
      expect(line).not.toContain("\n");
    }
    const [grant, unconfigured, rejected, reauth, notAdmitted, changed] = lines;
    expect(grant).toContain("entra-exchange, graph:mail.send");
    expect(unconfigured).toContain("ENTRA_TENANT_ID, ENTRA_AGENT_IDENTITIES");
    expect(rejected).toContain("subject");
    expect(reauth).toContain("custody-expired");
    expect(notAdmitted).toContain("not admitted");
    expect(changed).toContain("graph:mail.send (mode-changed)");
    expect(changed).toContain("dynamics:accounts.read (removed)");
  });

  it("never renders an injected sentinel or a credential field name, whatever the cause (INV-3)", () => {
    fc.assert(
      fc.property(errorArb, fc.constantFrom(...CREDENTIAL_FIELDS), (e, field) => {
        const smuggled: FrameworkError = Object.assign({}, e, {
          [field]: SENTINEL,
          cause: Object.assign({}, e.cause, { [field]: SENTINEL }),
        });
        const line = formatFrameworkError(smuggled);
        expect(line).not.toContain(SENTINEL);
        for (const name of CREDENTIAL_FIELDS) expect(line).not.toContain(name);
        expect(line).toContain(`'${e.scope}'`);
        expect(line).toContain(`'${e.agentClientId}'`);
      }),
    );
  });

  it("messageOf keeps the whole structured payload (retry-exhausted lastError)", () => {
    for (const e of examples) expect(messageOf(e)).toBe(JSON.stringify(e));
  });
});

describe("the types make a malformed failure unrepresentable", () => {
  it("an empty grant or key list is refused, a hand-written authority-changed scope does not compile, and a mismatched scope does not parse", () => {
    // @ts-expect-error a federation-grant-missing cause names at least one grant
    const noGrant: AuthorityUnavailableCause = { kind: "federation-grant-missing", grants: [] };
    // @ts-expect-error an authority-unconfigured cause names at least one key
    const noKey: AuthorityUnavailableCause = { kind: "authority-unconfigured", missing: [] };
    // @ts-expect-error an authority-changed scope is derived from the first change, never written
    const mismatched: AuthorityUnavailableError = { kind: "authority-unavailable", scope: "other", agentClientId: "a", cause: { kind: "authority-changed", changes: [{ capability: "s", change: "removed" }] } };
    // @ts-expect-error even a matching literal is refused: only authorityChangedError mints the scope
    const handWritten: AuthorityUnavailableError = { kind: "authority-unavailable", scope: "s", agentClientId: "a", cause: { kind: "authority-changed", changes: [{ capability: "s", change: "removed" }] } };

    for (const cause of [noGrant, noKey]) {
      const record = { kind: "authority-unavailable", scope: "s", agentClientId: "a", cause };
      expect(PersistedFrameworkErrorSchema.safeParse(record).success).toBe(false);
    }
    expect(PersistedFrameworkErrorSchema.safeParse(mismatched).success).toBe(false);
    // The one deliberate exception to "does not parse": a hand-written record
    // whose scope MATCHES its first change cannot be written in typed code, but
    // read from the wire it is valid and is recovered as the one construction
    // builds it.
    expect(asFrameworkError(viaWire(handWritten))).toEqual(authorityChangedError("a", [{ capability: "s", change: "removed" }]));
  });
});

describe("authorityChangedError — the one construction of an authority-changed failure", () => {
  it("takes its scope from the first change, and is a well-formed FrameworkError", () => {
    fc.assert(
      fc.property(nameArb, changesArb, (agent, changes) => {
        const e = authorityChangedError(agent, changes);
        expect(e.scope).toBe(changes[0].capability);
        expect(e.agentClientId).toBe(agent);
        expect(e.cause).toEqual({ kind: "authority-changed", changes });
        expect(isFrameworkError(e)).toBe(true);
      }),
    );
  });
});

describe("authority-unavailable: a refusal's claims challenge (ADR-0111)", () => {
  const challenge = parseClaimsChallenge('{"access_token":{"acrs":{"essential":true,"value":"c1"}}}') as ClaimsChallenge;
  const refused = (claims: unknown): unknown => ({
    kind: "authority-unavailable",
    scope: "graph:mail.send",
    agentClientId: "agent-a",
    cause: { kind: "reauthorization-required", reason: "refused", claims },
  });

  it("round-trips on a refusal, parsed again on the way back", () => {
    expect(asFrameworkError(viaWire(refused(challenge)))).toEqual(refused(challenge) as FrameworkError);
    expect(isFrameworkError(refused(challenge))).toBe(true);
  });

  it("refuses a record whose claims are not a challenge, so no raw text is recovered", () => {
    for (const claims of ["not json", '{"access_token":{"nbf":{"description":"text"}}}', 42, null]) {
      expect(asFrameworkError(refused(claims))).toBeUndefined();
    }
  });

  it("never survives on custody expiry, absence or an unopenable record: the cause strips it", () => {
    for (const reason of CUSTODY_REAUTHORIZATION_REASONS) {
      const smuggled = { kind: "authority-unavailable", scope: "s", agentClientId: "a", cause: { kind: "reauthorization-required", reason, claims: challenge } };
      expect(isFrameworkError(smuggled)).toBe(false);
      expect(asFrameworkError(smuggled)).toEqual({ kind: "authority-unavailable", scope: "s", agentClientId: "a", cause: { kind: "reauthorization-required", reason } } as FrameworkError);
    }
  });

  it("is not rendered: the formatted text names the reason only", () => {
    const text = formatFrameworkError(refused(challenge) as FrameworkError);
    expect(text).toContain("re-authorize the delegation (refused)");
    expect(text).not.toContain("acrs");
  });
});

describe("parseAadstsCode — the one AadstsCode builder (#73)", () => {
  it("a positive safe integer is a code, and parses to itself", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (code) => {
        const parsed = parseAadstsCode(code);
        expect<number | undefined>(parsed).toBe(code);
        expect(parsed === undefined ? undefined : parseAadstsCode(parsed)).toBe(parsed);
      }),
    );
  });

  it("anything else is no code", () => {
    for (const notACode of [0, -1, 700212.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(parseAadstsCode(notACode)).toBeUndefined();
    }
  });
});

describe("federationRejectedCause — the one builder of a federation-rejected cause (#73)", () => {
  it("writes an own aadsts key exactly when there is a code, and every cause it builds is canonical", () => {
    fc.assert(
      fc.property(federationArgsArb, ({ reason, aadsts }) => {
        const cause = federationRejectedCause(reason, aadsts);
        expect(Object.hasOwn(cause, "aadsts")).toBe(aadsts !== undefined);
        expect<unknown>(cause).toEqual(aadsts === undefined ? { kind: "federation-rejected", reason } : { kind: "federation-rejected", reason, aadsts });
        const e: FrameworkError = { kind: "authority-unavailable", scope: "s", agentClientId: "a", cause };
        expect(isFrameworkError(e)).toBe(true);
        expect(asFrameworkError(viaWire(e))).toEqual(e);
      }),
    );
  });
});

describe("callerSafeAuthorityUnavailable — the caller-safe view, by omission (#73)", () => {
  it("drops exactly a federation rejection's aadsts and keeps every other field of every cause as it is", () => {
    fc.assert(
      fc.property(errorArb, (e) => {
        const safe = callerSafeAuthorityUnavailable(e);
        const expected = e.cause.kind === "federation-rejected" ? { ...e, cause: { kind: e.cause.kind, reason: e.cause.reason } } : e;
        expect<unknown>(safe).toEqual(expected);
        expect(Object.hasOwn(safe.cause, "aadsts")).toBe(false);
        // Idempotent: the view of a view is itself.
        expect<unknown>(callerSafeAuthorityUnavailable(safe)).toEqual(safe);
      }),
    );
  });

  it("drops aadsts from every cause, whatever its kind: a code smuggled onto a cause that never carries one never reaches a caller", () => {
    fc.assert(
      fc.property(errorArb, aadstsArb, (e, code) => {
        const smuggled = { ...e, cause: Object.assign({}, e.cause, { aadsts: code }) } as AuthorityUnavailableError;
        for (const source of [e, smuggled]) {
          const safe = callerSafeAuthorityUnavailable(source);
          expect({ kind: source.cause.kind, carriesCode: Object.hasOwn(safe.cause, "aadsts") }).toEqual({ kind: source.cause.kind, carriesCode: false });
        }
      }),
    );
  });

  it("omits by key, never by rebuild: a field it does not name rides along", () => {
    const withExtra = { ...federationRejectedCause("issuer", parseAadstsCode(700211)), note: "kept" };
    expect<unknown>(omitAadsts(withExtra)).toEqual({ kind: "federation-rejected", reason: "issuer", note: "kept" });
  });
});

/**
 * Compile-time pins, never called (`void` keeps them used; each
 * `@ts-expect-error` fails the build, TS2578, once its line compiles):
 *   - the caller-safe federation cause has no aadsts key;
 *   - a caller-safe value is a proof: neither a full error nor its cause, nor
 *     a literal of a cause that never carried a code, is caller-safe; only
 *     callerSafeAuthorityUnavailable mints one, and what it mints is still an
 *     error a host can format;
 *   - a federation-rejected cause is minted only by federationRejectedCause,
 *     so an own `aadsts: undefined` cannot be written (nor any literal).
 */
const causePins = (e: AuthorityUnavailableError, code: AadstsCode): void => {
  type SafeFederation = Extract<CallerSafeAuthorityUnavailableCause, { readonly kind: "federation-rejected" }>;
  const noCode: "aadsts" extends keyof SafeFederation ? false : true = true;
  // @ts-expect-error a full error's cause, code and all, is not caller-safe: only callerSafeAuthorityUnavailable mints one
  const leakedCause: CallerSafeAuthorityUnavailableCause = e.cause;
  // @ts-expect-error a full error is not a caller-safe one
  const leakedError: CallerSafeAuthorityUnavailable = e;
  // @ts-expect-error even a cause that never carries a code is caller-safe only through the builder
  const literal: CallerSafeAuthorityUnavailableCause = { kind: "reauthorization-required", reason: "refused" };
  const safe: CallerSafeAuthorityUnavailable = callerSafeAuthorityUnavailable(e);
  const stillAnError: AuthorityUnavailableError = safe;
  // @ts-expect-error an own `aadsts: undefined` cannot be written: the cause is minted only by federationRejectedCause
  const ownUndefined: AuthorityUnavailableCause = { kind: "federation-rejected", reason: "audience", aadsts: undefined };
  // @ts-expect-error nor a literal with a code
  const literalWithCode: AuthorityUnavailableCause = { kind: "federation-rejected", reason: "audience", aadsts: code };
  void [noCode, leakedCause, leakedError, literal, stillAnError, ownUndefined, literalWithCode];
};
void causePins;
