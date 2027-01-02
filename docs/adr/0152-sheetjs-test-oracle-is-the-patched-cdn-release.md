# ADR-0152: The SheetJS test oracle is the patched 0.19.3 CDN release

## Status
Accepted (2027-01-02, issue #260). Amends 0087 and 0088.

## Context

`@fuguejs/xlsx` uses SheetJS (`xlsx`) only as a differential test oracle; the
published package never imports it (INV-1, ADR-0088). The devDependency was
pinned to `^0.18.5`, the last npm-published release. Dependabot alert 4
(GHSA-4r6h-8v6p-xvw6, high) flags all npm releases through 0.18.5 for prototype
pollution when reading a crafted workbook. SheetJS publishes no vulnerability
fix on npm; the patch is 0.19.3 on `https://cdn.sheetjs.com/`.

0.19.3 is not behaviour-identical to 0.18.5 for strings. It includes the 0.18.7
newline normalization: `_xHHHH_` escapes decoded on an xlsx string path have
CRLF collapsed to LF. The streaming reader mirrors the oracle on every fixture,
so moving the oracle changes the contract the parity suite enforces on xlsx
strings.

0.20.2 fixes a second high advisory, GHSA-5pgg-2g8v-p4x9 (ReDoS), but the 0.20
line also changes date-cell semantics to UTC interpretation. The streaming
reader deliberately preserves the original local-time SheetJS `numdate`
behaviour (ADR-0087), and changing that is a separate, breaking API decision,
not part of closing the prototype-pollution alert.

## Decision

**`packages/xlsx` takes its dev-only SheetJS oracle from the patched 0.19.3 CDN
tarball, and the streaming reader adopts 0.19.3's xlsx string normalization.**

- `packages/xlsx/package.json` declares
  `"xlsx": "https://cdn.sheetjs.com/xlsx-0.19.3/xlsx-0.19.3.tgz"` under
  `devDependencies`; `bun.lock` pins its integrity.
- `decodeXmlEscapes` gains an `xlsx` flag that collapses CRLF to LF after escape
  decoding. Shared strings, inline strings and formula strings (`t="str"`) pass
  `true`, matching SheetJS's `unescapexml(text, true)` call sites; sheet names
  and format codes keep the plain decoding. `decodeXmlEscapes` is unaffected by
  default, so the difference is visible exactly where SheetJS makes it.
- The parity suite and the opt-in real-data differential run against 0.19.3;
  the cell-value property test pins CRLF collapsing on the xlsx-string path and
  the unchanged lone-CR/default behaviour.
- The weekly audit drops its ignore for GHSA-4r6h-8v6p-xvw6. It keeps the
  documented ignore for GHSA-5pgg-2g8v-p4x9 because only the tests use SheetJS
  and 0.20.2 is incompatible with the deliberately frozen date semantics.
- SheetJS remains dev-only, excluded from `files`, and forbidden at runtime by
  INV-1 (ADR-0088).

## Consequences

**Positive:**
- Dependabot alert 4 is closed and the test oracle carries the prototype
  pollution fix. The oracle stays a real upstream release rather than a local
  fork.
- String parity now covers SheetJS 0.19.3's xlsx CRLF normalization, which the
  reader implements explicitly and pins.

**Negative:**
- The oracle is fetched from SheetJS's CDN rather than npm; the lockfile pins
  the tarball integrity, and CI resolves it on install.
- GHSA-5pgg-2g8v-p4x9 (ReDoS) remains unfixed in the dev-only oracle until a
  deliberate 0.20 migration also updates the reader's date semantics. The
  weekly audit's ignore records that reason, and the shipped package cannot
  reach SheetJS.
- `packages/xlsx` README and source comments move their reference version from
  0.18.5 to 0.19.3; the historical ADR-0087 wording stays as the record of the
  original port, amended here.
