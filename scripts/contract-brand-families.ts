// The contract-brand-single-minter-* lint rules (#73), declared once: one row
// per brand family (the owner file that alone may cast to its brands, the
// brands, the Brand labels whose literal `Brand<…, "X">` cast is refused, and
// what the rule protects), and the one renderer of a row's rule file. Pure.
//
// `bun run generate:brand-rules` (scripts/generate-contract-brand-rules.ts)
// writes `.claude/linter/rules/<rule>.json` from each row;
// scripts/__tests__/contract-brand-rules.test.ts pins every committed rule file
// to the renderer's output byte for byte, so a hand edit fails, and lints
// fixtures through the public lint entry to prove each rule refuses what its
// row says. A rule is a line-at-a-time regex: a cast split across lines is
// held by review, and each description says so.

export const FAMILY_PREFIX = "contract-brand-single-minter-";

/** The exclusions every rule of the family carries for the tests; its one other exclusion is its owner. */
export const TEST_EXCLUSIONS = [".test.ts", "__tests__/"] as const;

/** Where the rule files live, relative to the repository root. */
export const RULES_DIR = ".claude/linter/rules";

/** One brand family: the rule that keeps its brands' casts in their owner file. */
export type BrandFamily = {
  /** The rule's name after FAMILY_PREFIX: its file is `<FAMILY_PREFIX><key>.json`. */
  readonly key: string;
  /** The one production file the brands may be cast in. */
  readonly owner: string;
  /** The type names a cast to which is refused. */
  readonly brands: readonly [string, ...string[]];
  /** The brands built on the contract's Brand, whose literal `Brand<…, "label">` cast is refused too: empty for a brand on a module-private symbol. */
  readonly labels: readonly string[];
  /** What the family's brands prove, who mints them, and what the rule refuses: the description before the shared sentences. */
  readonly summary: string;
  /** The rule's fix hint: how to build the value instead. */
  readonly fixHint: string;
};

/** A row, its labels checked against its brands at the type: a label that names no brand of the row does not compile. */
const familyOf = <const B extends string>(family: {
  readonly key: string;
  readonly owner: string;
  readonly brands: readonly [B, ...B[]];
  readonly labels: readonly NoInfer<B>[];
  readonly summary: string;
  readonly fixHint: string;
}): BrandFamily => family;

export const BRAND_FAMILIES: readonly BrandFamily[] = [
  familyOf({
    key: "aadsts-code",
    owner: "packages/framework/src/types/aadsts-code.ts",
    brands: ["AadstsCode"],
    labels: [],
    summary:
      "AadstsCode is minted only in packages/framework/src/types/aadsts-code.ts, by parseAadstsCode (a positive safe integer), which the persisted schema (aadstsCodeSchema) reads through. A cast elsewhere would let a fractional, non-positive or unsafe number ride a federation-rejected cause; this rule refuses a cast to AadstsCode outside its owner file and the tests. Its brand is a module-private unique symbol, not the host contract's Brand, so it has no Brand literal form.",
    fixHint: "Read the code with parseAadstsCode(code) from @fuguejs/framework (undefined when it is no code); a persisted cause's code is read by the framework's own schema.",
  }),
  familyOf({
    key: "admitted-run",
    owner: "packages/host/src/adapters/run-authority-admission.ts",
    brands: ["AdmittedRun"],
    labels: ["AdmittedRun"],
    summary:
      "AdmittedRun (CT-1) is minted only in packages/host/src/adapters/run-authority-admission.ts, by admittedRunOf after both admission passes. AdmittedRun is distributive over its plan, so a holder narrows it by matching the plan, never by a cast; this rule refuses a cast to AdmittedRun outside its owner file and the tests.",
    fixHint: "Take the AdmittedRun admitRunAuthority answered; narrow it with a ts-pattern match on its plan's kind (bindAdmission's shape).",
  }),
  familyOf({
    key: "authority-cause",
    owner: "packages/framework/src/types/authority-unavailable.ts",
    brands: ["FederationRejectedCause", "CallerSafeAuthorityUnavailableCause", "CallerSafeAuthorityUnavailable"],
    labels: [],
    summary:
      "the authority-unavailable cause's two brands are minted only in packages/framework/src/types/authority-unavailable.ts. FederationRejectedCause is minted by federationRejectedCause, which writes an own aadsts key exactly when there is a code (never an own aadsts: undefined, which isFrameworkError's exact own-data comparison would refuse); CallerSafeAuthorityUnavailable and CallerSafeAuthorityUnavailableCause are minted by callerSafeAuthorityUnavailable, which omits Entra's AADSTS code, so a caller-safe value is a proof that the code was dropped. A cast elsewhere would forge either proof; this rule refuses a cast to any of the three outside the owner file and the tests. The brands are module-private unique symbols, not the host contract's Brand, so they have no Brand literal form.",
    fixHint:
      "Build a federation rejection's cause with federationRejectedCause(reason, aadsts?), and a caller's view of an authority-unavailable failure with callerSafeAuthorityUnavailable(error), both from @fuguejs/framework.",
  }),
  familyOf({
    key: "bound-authority",
    owner: "packages/host/src/domain/bound-authority.ts",
    brands: ["BoundAuthority"],
    labels: ["BoundAuthority"],
    summary:
      "BoundAuthority (CT-1, IN-6) is minted only in packages/host/src/domain/bound-authority.ts, by the one module-private cast its source-specific binders share (boundFromAdmission, boundFromEstablishment, boundFromRenewal, boundFromRecord). A cast elsewhere would pair an authority with any run id; this rule refuses a cast to BoundAuthority outside its owner file and the tests.",
    fixHint:
      "Bind through bound-authority.ts by where the pair comes from: boundFromAdmission(admitted) for a decided admission, boundFromEstablishment(admitted, t, window, maxSec) and boundFromRenewal(bound, t, maxSec) for delegation, each opening or renewing the window itself, boundFromRecord(record) for a run record the run store read. Narrow a bound you hold with a ts-pattern match on its authority, never by re-pairing.",
  }),
  familyOf({
    key: "capability-gate",
    owner: "packages/host/src/domain/capability-gate.ts",
    brands: ["ResourceAudience", "GatedCapability"],
    labels: ["ResourceAudience", "GatedCapability"],
    summary:
      "the gate brands CT-2 declares are minted only in packages/host/src/domain/capability-gate.ts, each by one module-private cast: ResourceAudience in audienceAs, which only the per-resource audience rows call (a table typed by resource, so the compiler checks each row answers its own resource's audience; audienceOfResource looks the row up with no cast), and GatedCapability in gatedOf, which brands the GatedPairing<R> gateAdmitted builds per resource: a match on the admitted capability's resource narrows it to R and asks audienceOfResource for that R, so the compiler checks that the pairing holds a ResourceAudience<R>, and the brand adds only that the gate passed. A cast elsewhere would pair a capability with another resource's audience; this rule refuses a cast to either outside their owner file and the tests.",
    fixHint:
      "Gate the admitted capability with gateAdmitted(capability, assigned, dynamicsOrgHost) from domain/capability-gate.ts and take its `gated`; read a resource's audience with audienceOfResource(resource, dynamicsOrgHost).",
  }),
  familyOf({
    key: "catalog",
    owner: "packages/host/src/domain/capability-catalog.ts",
    brands: ["CapabilityScope", "CapabilityCatalog", "AdmittedCapability", "DelegatedPermissions", "BrokeredNamespaces"],
    labels: ["CapabilityScope", "CapabilityCatalog", "AdmittedCapability", "DelegatedPermissions", "BrokeredNamespaces"],
    summary:
      "the catalog brands CT-1 declares (CapabilityScope, CapabilityCatalog, AdmittedCapability, DelegatedPermissions, BrokeredNamespaces) are minted only in packages/host/src/domain/capability-catalog.ts, each by one module-private cast (scopeOf, catalogOf, admittedCapabilityFrom, parseDelegatedPermissions, brokeredNamespacesOf). TypeScript compiles a cast to a brand wherever the value has the unbranded shape, so moving or exporting the brand cannot stop a second minter: this rule refuses a cast to any of the five outside its owner file and the tests. One rule per owner file, so a brand is excluded only in its own owner.",
    fixHint:
      "Build the value through capability-catalog.ts: parseCapabilityCatalog / loadCapabilityCatalog for a catalog and its scopes, admittedCapabilityOf(scope) or admittedCapabilityFrom(name, resource) for an AdmittedCapability, parseDelegatedPermissions for permissions, brokeredNamespacesOf(catalog) for the namespaces.",
  }),
  familyOf({
    key: "custody-keyring",
    owner: "packages/host/src/domain/custody-keyring.ts",
    brands: ["CustodyKeyring", "CustodyKid"],
    labels: ["CustodyKeyring", "CustodyKid"],
    summary:
      "CustodyKeyring and CustodyKid (CT-1) are minted only in packages/host/src/domain/custody-keyring.ts, by parseCustodyKeyring, which proves every key 32 bytes and the active kid one of them, carries the active key beside its kid, and mints a CustodyKid for each kid it holds. A cast elsewhere would skip that proof; this rule refuses a cast to either outside its owner file and the tests. A stored record's kid stays a plain string, which keyOf looks up.",
    fixHint: "Parse the keyring with parseCustodyKeyring({ active, keys }) from domain/custody-keyring.ts (tests: adapters/__tests__/fixtures/custody-keyring.ts).",
  }),
  familyOf({
    key: "dynamics-org-host",
    owner: "packages/host/src/domain/dynamics-org-host.ts",
    brands: ["DynamicsOrgHost"],
    labels: ["DynamicsOrgHost"],
    summary:
      "DynamicsOrgHost is minted only in packages/host/src/domain/dynamics-org-host.ts, by parseDynamicsOrgHost, which proves a bare DNS host name (RFC 1123) so a dynamics capability's audience is exactly https://<host>. A cast elsewhere would skip that grammar; this rule refuses a cast to DynamicsOrgHost outside its owner file and the tests.",
    fixHint: "Parse the host with parseDynamicsOrgHost(raw) from domain/dynamics-org-host.ts; config parses DYNAMICS_ORG_HOST through it at boot and carries the parsed value on.",
  }),
  familyOf({
    key: "recorded-run",
    owner: "packages/host/src/hitl/adapters/run-record-codec.ts",
    brands: ["RecordedRun", "RunRecord", "RunMetadata"],
    labels: ["RecordedRun"],
    summary:
      "RecordedRun (CT-1) is minted only in packages/host/src/hitl/adapters/run-record-codec.ts, the pure run record codec both run stores import, by its module-private parseRecordedMeta, the run metadata schema's parse of the store's own encoding of a record. hitl's RunRecord and RunMetadata carry the brand, so a cast to any of the three would hand the record binder (boundFromRecord) and delegatedBoundOf a run id and authority no store read; this rule refuses a cast to RecordedRun, RunRecord or RunMetadata outside the owner file and the tests. A store is handed RunRecordFields (QueuedRunRecord at create) to write, never a branded record.",
    fixHint:
      "Read the record through the run store (RunStorePort.get / getMetadata) and bind it with boundFromRecord or delegatedBoundOf; build what a store writes as RunRecordFields or QueuedRunRecord. Tests: recordedAs in domain/__tests__/fixtures/admitted-run.ts.",
  }),
  familyOf({
    key: "run-access",
    owner: "packages/host/src/domain/run-access.ts",
    brands: ["RunAccess", "AppAccess", "DelegatingAccess", "UnbrokeredAccess", "AdmittedAccess"],
    labels: ["RunAccess", "UnbrokeredAccess"],
    summary:
      "a run's access (CT-1, AD-5) is minted only in packages/host/src/domain/run-access.ts, by appAccessOf, delegatingAccessOf and unbrokeredAccessWith, which prove that no name appears twice across its maps and its passed-through names (AD-12) and that every entry is keyed by its own capability's name (IN-4), and freeze a copy. A cast elsewhere would skip those proofs, and routeRequirement would resolve an inconsistent access by map precedence; this rule refuses a cast to RunAccess, AppAccess, DelegatingAccess, UnbrokeredAccess or AdmittedAccess outside the owner file and the tests.",
    fixHint:
      "Build the access through run-access.ts: resolveAccess(requirements, brokered) or accessOf(requirements) on a brokered host, unbrokeredAccessOf(requirements) on an unbrokered one, accessFromWire / parseRunAccess for a stored one. Narrow an access you hold by its kind.",
  }),
];

/** The rule's name: the family prefix and the row's key. */
export const ruleNameOf = ({ key }: BrandFamily): string => `${FAMILY_PREFIX}${key}`;

/** The rule's file name under RULES_DIR. */
export const ruleFileNameOf = (family: BrandFamily): string => `${ruleNameOf(family)}.json`;

const alternativesOf = (names: readonly string[]): string => `(?:${names.join("|")})`;

/**
 * The rule's pattern: `as X` (which also catches `as unknown as X`), the
 * angle-bracket `<X>x` (followed by what can start an expression, so a generic
 * argument `f<X>(x)` is no cast), and, for each label, the literal
 * `as Brand<…, "X">` / `<Brand<…, "X">>x`.
 */
export const patternOf = ({ brands, labels }: BrandFamily): string => {
  const cast = String.raw`\bas\s+${alternativesOf(brands)}\b`;
  const angle = String.raw`(?<![\w$])<\s*${alternativesOf(brands)}\s*>\s*[\w$(\[{<]`;
  const brandLiteral = String.raw`(?:\bas\s+|(?<![\w$])<\s*)Brand<.*[\"'](?:${labels.join("|")})[\"']`;
  return labels.length > 0 ? `${cast}|${angle}|${brandLiteral}` : `${cast}|${angle}`;
};

/** The sentence naming each cast form the rule refuses: the Brand literal only where the row has labels. */
const castFormsOf = ({ labels }: BrandFamily): string =>
  labels.length > 0
    ? "Every cast form is refused: `as X` (which also catches `as unknown as X`), the angle-bracket `<X>x`, and, for a brand built on the contract's Brand, the literal `as Brand<..., \"X\">`."
    : "Every cast form is refused: `as X` (which also catches `as unknown as X`) and the angle-bracket `<X>x`.";

export const descriptionOf = (family: BrandFamily): string =>
  [
    `#73: ${family.summary}`,
    castFormsOf(family),
    "The linter reads one line at a time, so a cast split across lines is held by review.",
    "(the contract-brand-single-minter-* family, generated from scripts/contract-brand-families.ts by `bun run generate:brand-rules` and table-tested by scripts/__tests__/contract-brand-rules.test.ts).",
  ].join(" ");

/** The rule file's exact bytes: the rule as two-space JSON, ending in a newline. */
export const ruleFileOf = (family: BrandFamily): string =>
  `${JSON.stringify(
    {
      kind: "regex",
      name: ruleNameOf(family),
      description: descriptionOf(family),
      extensions: [".ts", ".tsx"],
      pattern: patternOf(family),
      flags: "",
      excludePatterns: [family.owner, ...TEST_EXCLUSIONS],
      fixHint: family.fixHint,
      enabled: true,
    },
    null,
    2,
  )}\n`;
