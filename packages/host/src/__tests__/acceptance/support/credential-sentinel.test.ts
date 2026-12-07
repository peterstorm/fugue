/**
 * Self-test of the FR-022 scan every contract's acceptance relies on: a
 * sentinel planted on any surface, in any forbidden form, is found and the
 * failure names the surface, the kind and the form, never the credential.
 */

import { describe, expect, test } from "bun:test";
import {
  CREDENTIAL_KINDS,
  MIN_JWT_SEGMENT_LENGTH,
  SURFACE_NAMES,
  assertCustodyCiphertextOnly,
  assertNoCredentialMaterial,
  capturedSurfaces,
  createCredentialLedger,
  findCredentialMaterial,
} from "./credential-sentinel.js";
import type { CredentialKind, CredentialLedger, CustodyOpenCheck, CustodyRecordAtRest, SurfaceName } from "./credential-sentinel.js";

const b64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

/** A JWT-shaped credential carrying the kind's sentinel as its jti; recorded in the ledger as a concrete credential. */
const recordedJwtOf = (ledger: CredentialLedger, kind: CredentialKind): string => {
  const signature = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const jwt = [
    b64url(JSON.stringify({ alg: "RS256", kid: "self-test" })),
    b64url(JSON.stringify({ sub: "self-test", jti: ledger.sentinels[kind] })),
    signature,
  ].join(".");
  ledger.record(kind, jwt);
  return jwt;
};

type PlantedForm = "raw" | "base64" | "base64url" | "hex" | "jwt-signature-segment" | "jwt-payload-segment";

/** The text planted on a surface for a kind, and the form name the scan must report for it. */
const plantedText = (
  ledger: CredentialLedger,
  kind: CredentialKind,
  form: PlantedForm,
): { readonly text: string; readonly reported: string } => {
  const sentinel = Buffer.from(ledger.sentinels[kind], "utf8");
  switch (form) {
    case "raw":
      return { text: ledger.sentinels[kind], reported: "raw" };
    case "base64":
      return { text: sentinel.toString("base64"), reported: "base64" };
    case "base64url":
      return { text: sentinel.toString("base64url"), reported: "base64url" };
    case "hex":
      // Case-insensitive: an upper-cased hex dump is still the credential.
      return { text: sentinel.toString("hex").toUpperCase(), reported: "hex" };
    case "jwt-signature-segment": {
      const segment = recordedJwtOf(ledger, kind).split(".")[2] as string;
      return { text: segment, reported: "jwt-segment-2" };
    }
    case "jwt-payload-segment": {
      const segment = recordedJwtOf(ledger, kind).split(".")[1] as string;
      return { text: segment, reported: "jwt-segment-1" };
    }
    default:
      return assertNeverForm(form);
  }
};

const assertNeverForm = (form: never): never => {
  throw new Error(`unreachable form: ${String(form)}`);
};

const PLANTED_FORMS: readonly PlantedForm[] = [
  "raw",
  "base64",
  "base64url",
  "hex",
  "jwt-signature-segment",
  "jwt-payload-segment",
];

/** Every surface filled with credential-free values, so a planted leak is the only one. */
const cleanSurfaces = (): Partial<Record<SurfaceName, readonly unknown[]>> =>
  Object.fromEntries(
    SURFACE_NAMES.map((surface) => [
      surface,
      [{ surface, message: "run admitted", status: 200, at: 1_700_000_000_000 }, `plain ${surface} line`],
    ]),
  );

const thrownBy = (run: () => void): Error => {
  try {
    run();
  } catch (e) {
    if (e instanceof Error) return e;
    throw new Error(`threw a non-Error: ${String(e)}`);
  }
  throw new Error("expected the call to throw, and it did not");
};

const rejectionOf = async (run: () => Promise<void>): Promise<Error> => {
  try {
    await run();
  } catch (e) {
    if (e instanceof Error) return e;
    throw new Error(`rejected with a non-Error: ${String(e)}`);
  }
  throw new Error("expected the call to reject, and it resolved");
};

describe("assertNoCredentialMaterial", () => {
  test("passes when every surface is clean", () => {
    const ledger = createCredentialLedger();
    for (const kind of CREDENTIAL_KINDS) recordedJwtOf(ledger, kind);
    expect(() => assertNoCredentialMaterial(capturedSurfaces(cleanSurfaces()), ledger.needles())).not.toThrow();
  });

  test("passes when every surface is empty", () => {
    expect(() => assertNoCredentialMaterial(capturedSurfaces({}), createCredentialLedger().needles())).not.toThrow();
  });

  for (const surface of SURFACE_NAMES) {
    for (const form of PLANTED_FORMS) {
      test(`finds every kind's sentinel planted on ${surface} as ${form}, naming the surface and never the value`, () => {
        for (const kind of CREDENTIAL_KINDS) {
          const ledger = createCredentialLedger();
          const planted = plantedText(ledger, kind, form);
          const surfaces = capturedSurfaces({
            ...cleanSurfaces(),
            [surface]: [{ surface, message: "run admitted" }, { nested: { detail: `before ${planted.text} after` } }],
          });

          const error = thrownBy(() => assertNoCredentialMaterial(surfaces, ledger.needles()));

          expect(error.message).toContain(`${surface}[1]`);
          expect(error.message).toContain(`${kind} as ${planted.reported}`);
          expect(error.message).not.toContain(`${surface}[0]`);
          expect(error.message).not.toContain(planted.text);
          expect(error.message).not.toContain(ledger.sentinels[kind]);
        }
      });
    }
  }

  /**
   * A credential inside a larger payload (a Basic-auth `id:secret`, a base64
   * JSON blob) encodes at whatever byte alignment its prefix leaves it, and is
   * followed by more bytes, so neither its standalone encoding nor its padding
   * appears. Prefixes of 0, 1, 2 and 3+ bytes cover every alignment.
   */
  const EMBEDDINGS: readonly { readonly name: string; readonly wrap: (sentinel: string) => string }[] = [
    { name: "aligned, followed by more bytes", wrap: (s) => `${s}:trailing-bytes` },
    { name: "one byte in", wrap: (s) => `x${s}!` },
    { name: "two bytes in", wrap: (s) => `xy${s}!!` },
    { name: "a Basic-auth id:secret", wrap: (s) => `fugue-agent-mail:${s}` },
    { name: "a JSON blob", wrap: (s) => JSON.stringify({ grant: "refresh_token", refresh_token: s, scope: "offline_access" }) },
  ];

  for (const encoding of ["base64", "base64url"] as const) {
    for (const embedding of EMBEDDINGS) {
      test(`finds every kind's sentinel embedded ${embedding.name} inside a larger ${encoding} payload, never naming the value`, () => {
        for (const kind of CREDENTIAL_KINDS) {
          const ledger = createCredentialLedger();
          const payload = Buffer.from(embedding.wrap(ledger.sentinels[kind]), "utf8").toString(encoding);
          const surfaces = capturedSurfaces({ logs: [`Authorization: Basic ${payload}`] });

          const error = thrownBy(() => assertNoCredentialMaterial(surfaces, ledger.needles()));

          expect(error.message).toContain("logs[0]");
          expect(error.message).toContain(`${kind} as ${encoding}@offset-`);
          expect(error.message).not.toContain(payload);
          expect(error.message).not.toContain(ledger.sentinels[kind]);
        }
      });
    }
  }

  test("an encoded core shorter than 16 characters is not scanned for: a short recorded value never matches unrelated base64", () => {
    const ledger = createCredentialLedger();
    ledger.record("obo-access-token", "abcdef");
    const unrelated = Buffer.from("zzabcdefzz", "utf8").toString("base64");
    const leaks = findCredentialMaterial(capturedSurfaces({ logs: [unrelated] }), ledger.needles());
    expect(leaks.filter((l) => l.form.includes("@offset-"))).toEqual([]);
  });

  test("a JWT segment under 16 characters is not credential material on its own, while its 16+ character segment is", () => {
    const ledger = createCredentialLedger();
    // A JWT whose own header (`{}`) and signature are short: the segments the length floor exists to ignore.
    const header = b64url("{}");
    const signature = b64url("sig");
    const payload = b64url(JSON.stringify({ sub: "self-test", jti: ledger.sentinels["entra-user-token"] }));
    ledger.record("entra-user-token", [header, payload, signature].join("."));
    expect(header.length).toBeLessThan(MIN_JWT_SEGMENT_LENGTH);
    expect(signature.length).toBeLessThan(MIN_JWT_SEGMENT_LENGTH);

    const shortLeaks = findCredentialMaterial(capturedSurfaces({ logs: [`header ${header}`, `signature ${signature}`] }), ledger.needles());
    expect(shortLeaks.filter((l) => l.form.startsWith("jwt-segment-"))).toEqual([]);

    // The control: the same JWT's long payload segment is found, so the JWT is scanned for its segments at all.
    const payloadLeaks = findCredentialMaterial(capturedSurfaces({ logs: [`payload ${payload}`] }), ledger.needles());
    expect(payloadLeaks.filter((l) => l.kind === "entra-user-token").map((l) => l.form)).toContain("jwt-segment-1");
  });
});

// ── The three renderings and their fallbacks ─────────────────────────────────

describe("findCredentialMaterial renderings", () => {
  test("a sentinel JSON.stringify cannot see (a Map entry, a toJSON that drops the field) is still found, under the string or inspect rendering", () => {
    const ledger = createCredentialLedger();
    const sentinel = ledger.sentinels["refresh-token"];
    const inMap = new Map([["credential", sentinel]]);
    const hiddenFromJson = { credential: sentinel, toJSON: () => ({}) };
    const stringOnly = { toString: () => `carrier ${sentinel}`, toJSON: () => ({}) };

    const leaks = findCredentialMaterial(capturedSurfaces({ logs: [inMap, hiddenFromJson, stringOnly] }), ledger.needles());
    const renderingsAt = (index: number): readonly string[] =>
      leaks.filter((l) => l.index === index && l.kind === "refresh-token" && l.form === "raw").map((l) => l.rendering);

    // JSON renders a Map as {} and honours toJSON, so these leaks are reachable only through the other two renderings.
    expect(renderingsAt(0)).not.toContain("json");
    expect(renderingsAt(0)).toContain("inspect");
    expect(renderingsAt(1)).not.toContain("json");
    expect(renderingsAt(1)).toContain("inspect");
    expect(renderingsAt(2)).not.toContain("json");
    expect(renderingsAt(2)).toContain("string");
  });

  test("a circular value, a bigint and a throwing toJSON are scanned without the scan throwing, and a sentinel inside each is still found", () => {
    const ledger = createCredentialLedger();
    const sentinel = ledger.sentinels["t1-token"];
    const circular: { self?: unknown; readonly credential: string } = { credential: sentinel };
    circular.self = circular;
    const withBigint = { size: 10n ** 30n, credential: sentinel };
    const throwingToJson = {
      credential: sentinel,
      toJSON: (): never => {
        throw new TypeError("not serializable");
      },
    };
    const values: readonly unknown[] = [circular, withBigint, throwingToJson, 42n];

    const leaks = findCredentialMaterial(capturedSurfaces({ errors: values }), ledger.needles());
    const renderingsAt = (index: number): readonly string[] =>
      leaks.filter((l) => l.index === index && l.kind === "t1-token" && l.form === "raw").map((l) => l.rendering);

    expect(leaks.some((l) => l.index === 3)).toBe(false);
    // The circular reference and the bigint still render as JSON, so their leak is found there too.
    expect(renderingsAt(0)).toContain("json");
    expect(renderingsAt(1)).toContain("json");
    // The throwing toJSON leaves its JSON rendering as a placeholder, so its leak is found by inspect.
    expect(renderingsAt(2)).not.toContain("json");
    expect(renderingsAt(2)).toContain("inspect");
  });
});

// ── The ledger ───────────────────────────────────────────────────────────────

describe("createCredentialLedger", () => {
  test("records a concrete credential once under its kind; recording it again under the same kind is a no-op", () => {
    const ledger = createCredentialLedger();
    ledger.record("obo-access-token", "issued-credential-1");
    ledger.record("obo-access-token", "issued-credential-1");
    expect(ledger.needles().filter((n) => n.value === "issued-credential-1")).toEqual([{ kind: "obo-access-token", value: "issued-credential-1" }]);
  });

  test("refuses an empty value: its raw form would match every rendering and fail every scan with a false leak", () => {
    const ledger = createCredentialLedger();
    const error = thrownBy(() => ledger.record("refresh-token", ""));
    expect(error.message).toContain("refresh-token");
    expect(ledger.needles()).toHaveLength(CREDENTIAL_KINDS.length);
  });

  test("refuses a value already recorded under another kind, naming both kinds and never the value", () => {
    const ledger = createCredentialLedger();
    ledger.record("obo-access-token", "shared-credential-value");
    const error = thrownBy(() => ledger.record("refresh-token", "shared-credential-value"));
    expect(error.message).toContain("refresh-token");
    expect(error.message).toContain("obo-access-token");
    expect(error.message).not.toContain("shared-credential-value");
    expect(ledger.needles().filter((n) => n.value === "shared-credential-value")).toEqual([{ kind: "obo-access-token", value: "shared-credential-value" }]);
  });

  test("refuses to build over an empty sentinel, which would match every rendering, naming the kind", () => {
    const sentinels = { ...createCredentialLedger().sentinels, "t1-token": "" };
    const error = thrownBy(() => createCredentialLedger(sentinels));
    expect(error.message).toContain("t1-token");
  });

  test("refuses to build over two kinds sharing one sentinel, which would mislabel a leak, naming both kinds and never the value", () => {
    const fresh = createCredentialLedger().sentinels;
    const shared = fresh["refresh-token"];
    const sentinels = { ...fresh, "redeem-refresh-token": shared };
    const error = thrownBy(() => createCredentialLedger(sentinels));
    expect(error.message).toContain("refresh-token");
    expect(error.message).toContain("redeem-refresh-token");
    expect(error.message).not.toContain(shared);
  });

  test("refuses a value that is another kind's sentinel, and takes a kind's own sentinel as a no-op", () => {
    const ledger = createCredentialLedger();
    const error = thrownBy(() => ledger.record("t1-token", ledger.sentinels["entra-app-access-token"]));
    expect(error.message).toContain("t1-token");
    expect(error.message).toContain("entra-app-access-token");
    expect(error.message).not.toContain(ledger.sentinels["entra-app-access-token"]);
    ledger.record("t1-token", ledger.sentinels["t1-token"]);
    expect(ledger.needles()).toHaveLength(CREDENTIAL_KINDS.length);
  });
});

// ── Custody at rest ──────────────────────────────────────────────────────────

const SEALED = { kid: "k1", iv: "aXYtYnl0ZXM", ciphertext: "c2VhbGVkLWJ5dGVz" } as const;

const heldRecord = (key: string): CustodyRecordAtRest => ({ key, value: JSON.stringify({ kind: "held", sealed: SEALED }) });

type OpenVerdict = { readonly ownBinding: boolean; readonly foreignBinding: boolean };

const OPENS_ONLY_OWN: OpenVerdict = { ownBinding: true, foreignBinding: false };

/** An opens() check answering `verdicts[key]` (a record opening only under its own binding otherwise), recording each key it was asked to open. */
const opensWith = (verdicts: Readonly<Record<string, OpenVerdict>> = {}): { readonly opens: CustodyOpenCheck; readonly asked: readonly string[] } => {
  const asked: string[] = [];
  const opens: CustodyOpenCheck = async (record, sealed) => {
    asked.push(record.key);
    expect(sealed).toEqual(SEALED);
    return verdicts[record.key] ?? OPENS_ONLY_OWN;
  };
  return { opens, asked };
};

type RejectedCustodyRow = {
  readonly name: string;
  readonly record: CustodyRecordAtRest;
  readonly verdict: OpenVerdict;
  readonly problem: string;
};

const REJECTED_CUSTODY: readonly RejectedCustodyRow[] = [
  {
    name: "a record that is not JSON",
    record: { key: "custody:not-json", value: "held:k1:c2VhbGVk" },
    verdict: OPENS_ONLY_OWN,
    problem: "custody:not-json: not a sealed refresh credential or a revoked marker",
  },
  {
    name: "a sealed record with an extra key beside the sealed bytes",
    record: { key: "custody:extra-key", value: JSON.stringify({ kind: "held", sealed: SEALED, oid: "user-oid" }) },
    verdict: OPENS_ONLY_OWN,
    problem: "custody:extra-key: not a sealed refresh credential or a revoked marker",
  },
  {
    name: "a revoked marker that kept its sealed bytes",
    record: { key: "custody:revoked-sealed", value: JSON.stringify({ kind: "revoked", reason: "refused", sealed: SEALED }) },
    verdict: OPENS_ONLY_OWN,
    problem: "custody:revoked-sealed: not a sealed refresh credential or a revoked marker",
  },
  {
    name: "a sealed record that does not open under its own binding",
    record: heldRecord("custody:own-closed"),
    verdict: { ownBinding: false, foreignBinding: false },
    problem: "custody:own-closed: does not open under its own binding",
  },
  {
    name: "a sealed record that opens under a foreign binding",
    record: heldRecord("custody:foreign-open"),
    verdict: { ownBinding: true, foreignBinding: true },
    problem: "custody:foreign-open: opens under a foreign binding",
  },
];

describe("assertCustodyCiphertextOnly", () => {
  test("passes a sealed record that opens only under its own binding, and a revoked marker, which it never opens", async () => {
    const check = opensWith();
    const records = [heldRecord("custody:run-1"), { key: "custody:run-2", value: JSON.stringify({ kind: "revoked", reason: "refused" }) }];
    await assertCustodyCiphertextOnly(records, createCredentialLedger().needles(), check.opens);
    expect(check.asked).toEqual(["custody:run-1"]);
  });

  for (const row of REJECTED_CUSTODY) {
    test(`throws on ${row.name}, naming the key and the problem, never the stored bytes`, async () => {
      const error = await rejectionOf(() =>
        assertCustodyCiphertextOnly([heldRecord("custody:clean"), row.record], createCredentialLedger().needles(), opensWith({ [row.record.key]: row.verdict }).opens),
      );
      expect(error.message).toContain(row.problem);
      expect(error.message).not.toContain("custody:clean:");
      expect(error.message).not.toContain(row.record.value);
    });
  }

  test("throws on a record holding the raw refresh credential, naming the surface, kind and form and never the value, before opening anything", async () => {
    const ledger = createCredentialLedger();
    const refresh = ledger.sentinels["refresh-token"];
    const plaintext = { key: "custody:plaintext", value: JSON.stringify({ kind: "held", refreshToken: refresh }) };
    const check = opensWith();
    const error = await rejectionOf(() => assertCustodyCiphertextOnly([heldRecord("custody:clean"), plaintext], ledger.needles(), check.opens));
    expect(error.message).toContain("custodyAtRest[1]");
    expect(error.message).toContain("refresh-token as raw");
    expect(error.message).not.toContain("custodyAtRest[0]");
    expect(error.message).not.toContain(refresh);
    expect(check.asked).toEqual([]);
  });
});
