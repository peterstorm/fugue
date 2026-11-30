/**
 * Tests for entra-guid.ts: the one Entra GUID grammar and the only parsers of
 * EntraTenantId, EntraClientId and EntraObjectId.
 *
 * - each parser accepts a GUID in any letter case and returns its lowercase
 *   spelling, so two spellings of one id are one brand value (Entra GUIDs are
 *   case-insensitive; a token's tid is lowercase)
 * - each parser refuses a non-string, and any string that is not exactly the
 *   8-4-4-4-12 hex shape (anchored: no prefix, suffix, braces or whitespace)
 * - each refusal names its own brand, and a brand paired with another brand's
 *   refusal does not compile
 * - property: a parser accepts iff an independent oracle sees the GUID shape,
 *   and then yields the lowercase spelling; parsing a parsed value changes nothing
 * - validateEntraUserTokenClaims reads oid and tid through these parsers: a
 *   claim outside the grammar is malformed, the principal's oid is the
 *   lowercase value the parser yields, and an upper-case tid of the expected
 *   tenant is that tenant
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Result } from "@fuguejs/framework";
import { epochMsOf } from "../duration.js";
import { parseEntraClientId, parseEntraObjectId, parseEntraTenantId } from "../entra-guid.js";
import { issuerFor, validateEntraUserTokenClaims } from "../entra-user-token.js";
import type {
  ClaimRefusal,
  DelegatedScope,
  DelegatedTokenExpectation,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  NonEmptyReadonlySet,
} from "../run-authority-contract.js";

const GUID = "1111abcd-2222-4333-8444-555555555555";

/** Each parser, read as a plain string Result so an outcome compares with a literal. */
type Parser = Readonly<{ name: string; parse: (raw: unknown) => Result<string, string>; error: string }>;

const PARSERS: Parser[] = [
  { name: "parseEntraTenantId", parse: parseEntraTenantId, error: "entra-tenant-id-invalid" },
  { name: "parseEntraClientId", parse: parseEntraClientId, error: "entra-client-id-invalid" },
  { name: "parseEntraObjectId", parse: parseEntraObjectId, error: "entra-object-id-invalid" },
];

const NOT_STRINGS: readonly unknown[] = [undefined, null, 0, 42, true, {}, [GUID], { toString: () => GUID }];

const NOT_GUIDS: readonly string[] = [
  "",
  "not-a-guid",
  `${GUID} `,
  ` ${GUID}`,
  `x${GUID}`,
  `${GUID}x`,
  `${GUID}\n`,
  `{${GUID}}`,
  GUID.replaceAll("-", ""),
  "1111abcd-2222-4333-8444-55555555555", // last group one short
  "1111abcd-2222-4333-8444-5555555555555", // last group one long
  "1111abc-2222-4333-8444-555555555555", // first group one short
  "1111abcd-222-4333-8444-555555555555", // second group one short
  "1111abcd-2222-433-8444-555555555555", // third group one short
  "1111abcd-2222-4333-844-555555555555", // fourth group one short
  "1111abcg-2222-4333-8444-555555555555", // a non-hex letter
  "1111abcd_2222_4333_8444_555555555555",
  `${GUID}-${GUID}`,
];

/** The GUID shape, decided without a regular expression. */
const HEX = new Set("0123456789abcdefABCDEF");
const isGuidShape = (value: string): boolean => {
  const groups = value.split("-");
  return (
    groups.map((group) => group.length).join(",") === "8,4,4,4,12" &&
    groups.every((group) => [...group].every((char) => HEX.has(char)))
  );
};

/** Strings near the GUID shape: real UUIDs in any case, hex-and-hyphen noise, and arbitrary text. */
const nearGuid = fc.oneof(
  fc.uuid(),
  fc.uuid().map((uuid) => uuid.toUpperCase()),
  fc.string({ unit: fc.constantFrom(..."0123456789abcdefABCDEFgG-{} "), minLength: 30, maxLength: 40 }),
  fc.string(),
);

/** A UUID respelt with each letter's case chosen independently. */
const respeltUuid = fc
  .tuple(fc.uuid(), fc.array(fc.boolean(), { minLength: 36, maxLength: 36 }))
  .map(([uuid, upper]) => ({ uuid, respelt: [...uuid].map((char, i) => (upper[i] ? char.toUpperCase() : char)).join("") }));

describe.each(PARSERS)("$name", ({ parse, error }) => {
  test("accepts a lowercase GUID and returns it unchanged", () => {
    expect(parse(GUID)).toEqual({ ok: true, value: GUID });
  });

  test("accepts an uppercase or mixed-case GUID as its lowercase spelling: Entra's GUIDs are case-insensitive", () => {
    expect(parse(GUID.toUpperCase())).toEqual({ ok: true, value: GUID });
    expect(parse("1111ABCD-2222-4333-8444-555555555555")).toEqual({ ok: true, value: GUID });
  });

  test("refuses every non-string, naming its brand", () => {
    for (const raw of NOT_STRINGS) expect(parse(raw)).toEqual({ ok: false, error });
  });

  test("refuses every string that is not exactly the GUID shape, naming its brand", () => {
    for (const raw of NOT_GUIDS) expect(parse(raw)).toEqual({ ok: false, error });
  });

  test("property: accepts iff the value is a string of the 8-4-4-4-12 hex shape, yielding its lowercase spelling", () => {
    fc.assert(
      fc.property(nearGuid, (raw) => {
        const parsed = parse(raw);
        expect(parsed).toEqual(isGuidShape(raw) ? { ok: true, value: raw.toLowerCase() } : { ok: false, error });
      }),
    );
  });

  test("property: two spellings of one GUID are one value, and parsing a parsed value changes nothing", () => {
    fc.assert(
      fc.property(respeltUuid, ({ uuid, respelt }) => {
        const parsed = parse(respelt);
        expect(parsed).toEqual(parse(uuid));
        expect(parsed.ok && parse(parsed.value)).toEqual(parsed);
      }),
    );
  });
});

// ── Each brand is paired with its own refusal ────────────────────────────────

describe("each parser's brand and refusal are one pairing", () => {
  type Parses<Id, Refusal> = (raw: unknown) => Result<Id, Refusal>;

  test("each parser has exactly its brand's type, and a mismatched pairing does not compile", () => {
    const tenant: Parses<EntraTenantId, "entra-tenant-id-invalid"> = parseEntraTenantId;
    const client: Parses<EntraClientId, "entra-client-id-invalid"> = parseEntraClientId;
    const object: Parses<EntraObjectId, "entra-object-id-invalid"> = parseEntraObjectId;
    // @ts-expect-error a tenant id never carries the client id's refusal
    const tenantWithClientRefusal: Parses<EntraTenantId, "entra-client-id-invalid"> = parseEntraTenantId;
    // @ts-expect-error a client id parser never yields an object id
    const clientAsObject: Parses<EntraObjectId, "entra-client-id-invalid"> = parseEntraClientId;
    // @ts-expect-error an object id parser never yields a tenant id
    const objectAsTenant: Parses<EntraTenantId, "entra-object-id-invalid"> = parseEntraObjectId;
    const all = [tenant, client, object, tenantWithClientRefusal, clientAsObject, objectAsTenant];
    const outcomes: readonly unknown[] = all.map((parse) => parse(GUID));
    expect(outcomes).toEqual(all.map(() => ({ ok: true, value: GUID })));
  });
});

// ── The Entra user-token validator reads oid and tid through this grammar ────

describe("validateEntraUserTokenClaims reads oid and tid through the GUID grammar", () => {
  /** A fixture id, minted through its parser: no cast to an Entra brand outside entra-guid.ts. */
  const fixture = <Id>(parsed: Result<Id, string>): Id => {
    if (!parsed.ok) throw new Error(`fixture refused: ${parsed.error}`);
    return parsed.value;
  };

  const TENANT = fixture(parseEntraTenantId("1111abcd-1111-4111-8111-111111111111"));
  const AUDIENCE = fixture(parseEntraClientId("22222222-2222-4222-8222-222222222222"));
  const CLIENT = fixture(parseEntraClientId("33333333-3333-4333-8333-333333333333"));
  const OID = fixture(parseEntraObjectId("5555abcd-5555-4555-8555-555555555555"));
  const NOW_SEC = 1_800_000_000;

  /** A test-built expectation; production builds it only through expectationFor. */
  const EXPECT = {
    tenant: TENANT,
    audience: AUDIENCE,
    clients: new Set([CLIENT]) as unknown as NonEmptyReadonlySet<EntraClientId>,
    scope: "access_agent" as DelegatedScope,
  } as DelegatedTokenExpectation;

  const claimsWith = (overrides: Readonly<Record<string, unknown>>): Record<string, unknown> => ({
    ver: "2.0",
    iss: issuerFor(TENANT),
    tid: TENANT,
    aud: AUDIENCE,
    azp: CLIENT,
    oid: OID,
    scp: "access_agent",
    nbf: NOW_SEC - 30,
    exp: NOW_SEC + 3600,
    ...overrides,
  });

  const validate = (claims: unknown) => validateEntraUserTokenClaims(claims, EXPECT, epochMsOf(NOW_SEC * 1000));
  const refused = (reason: ClaimRefusal["reason"]): Result<never, ClaimRefusal> => ({
    ok: false,
    error: { kind: "delegated-token-invalid", reason },
  });
  const malformed = refused("malformed");

  test("a non-object claim set is malformed", () => {
    for (const claims of [null, undefined, "claims", 42, [claimsWith({})]]) expect(validate(claims)).toEqual(malformed);
  });

  test("an oid or tid outside the GUID grammar is malformed", () => {
    for (const raw of [undefined, 7, "", "not-a-guid", `${OID} `, `{${TENANT}}`]) {
      expect(validate(claimsWith({ oid: raw }))).toEqual(malformed);
      expect(validate(claimsWith({ tid: raw }))).toEqual(malformed);
    }
  });

  test("a GUID tid of another tenant is refused as tenant, not malformed", () => {
    expect(validate(claimsWith({ tid: "99999999-9999-4999-8999-999999999999" }))).toEqual(refused("tenant"));
  });

  test("the principal carries the oid the grammar accepted, and the expected tenant", () => {
    const validated = validate(claimsWith({}));
    expect(validated.ok && validated.value.principal).toEqual({ oid: OID, tid: TENANT });
  });

  test("an upper-case oid is carried as its lowercase spelling: one user, one principal", () => {
    const validated = validate(claimsWith({ oid: OID.toUpperCase() }));
    expect(validated.ok && validated.value.principal).toEqual({ oid: OID, tid: TENANT });
  });

  test("an upper-case tid of the expected tenant is that tenant, not another", () => {
    const validated = validate(claimsWith({ tid: TENANT.toUpperCase() }));
    expect(validated.ok && validated.value.principal).toEqual({ oid: OID, tid: TENANT });
  });
});
