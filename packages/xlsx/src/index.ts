/**
 * @fuguejs/xlsx — streaming workbook parsing for Fugue DAGs.
 *
 * `parseWorkbook` turns `.xlsx` bytes into Zod-validated typed rows: a pure
 * transform, deterministic within one process. Across processes, date cells
 * differ: like SheetJS, `serialToDate` uses the local time zone, so another
 * `TZ` gives different instants. Fetching bytes is the `documents` capability's
 * job (ADR-0052).
 *
 * The reader never materialises a sheet. The workbook-level parts are inflated
 * once per `openWorkbook`; the selected sheet is inflated in compressed slices
 * through saxes into a row assembler, and each row is projected, validated and
 * folded. Peak memory is the shared strings plus one row (a SheetJS full load
 * peaked at ~570 MB on one measured 25k-row export).
 *
 * Cell semantics are SheetJS 0.18.5's (`XLSX.read(buf, { type: "buffer",
 * cellDates: true })`), held by a differential test suite with SheetJS as a
 * dev-only oracle: formula → cached result, rich text / hyperlink → text, dates
 * (by number format) → `Date`, error cells → `null`.
 *
 * ```ts
 * import { z } from "zod";
 * import { openWorkbook, foldRows, parseWorkbook } from "@fuguejs/xlsx";
 *
 * const RowSchema = z.object({ customerId: z.string(), revenue: z.coerce.number() });
 *
 * // inside a createFetchNode `fetch`, after ctx.documents.getContent(ref):
 * const parsed = await parseWorkbook(bytes, RowSchema);   // Result<{ rows }, FrameworkError>
 *
 * // Large sheets: fold rows without collecting them; one load serves many sheets.
 * const wb = openWorkbook(bytes);
 * if (wb.ok) {
 *   const total = await foldRows(wb.value, RowSchema, { sheet: "Data" }, 0, (sum, row) => sum + row.revenue);
 * }
 * ```
 *
 * Rows are objects keyed by the header-row cells. Pair numeric or date columns
 * with `z.coerce.*` if your source stores them as text.
 */

import type { z } from "zod";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import {
  DEFAULT_MAX_ENTRY_BYTES,
  findEntry,
  inflateEntry,
  inflateSlices,
  readZip,
  type ZipArchive,
  type ZipEntry,
} from "./zip.js";
import { createXmlFeed, decodeUtf8, type XmlFeed } from "./xml.js";
import {
  parseContentTypes,
  parseRelationships,
  parseWorkbookXml,
  resolveSheetParts,
  selectSheet,
  workbookRelsPath,
  type SheetPart,
} from "./workbook-parts.js";
import { createSharedStringsFeed, type SharedStrings } from "./shared-strings.js";
import { isDateStyle, parseStyles, UNFORMATTED, type DateStyles } from "./styles.js";
import { createSheetReader } from "./sheet-stream.js";
import { foldRow, startFold, xlsxCrash, type RowFold } from "./rows.js";

export { xlsxErrorRow } from "./rows.js";
export { normalizeCell } from "./normalize-cell.js";

export interface ParseWorkbookOpts {
  /** Worksheet to read: name (string) or 1-based index (number). Default: first sheet. */
  readonly sheet?: string | number;
  /** 1-based row holding the column headers. Default: 1. */
  readonly headerRow?: number;
}

export interface FoldOpts extends ParseWorkbookOpts {
  /** Yield to the event loop after this many bytes of compressed sheet input. Default 16 KiB. */
  readonly yieldEveryBytes?: number;
}

declare const WorkbookBrand: unique symbol;

/**
 * A loaded workbook: opaque and immutable. Its parts (workbook, rels, styles,
 * shared strings) were read once by `openWorkbook`; every `foldRows` over it,
 * on any sheet, reuses them.
 */
export interface WorkbookHandle {
  readonly [WorkbookBrand]: true;
  /** Sheet names in workbook order. */
  readonly sheetNames: readonly string[];
}

interface LoadedWorkbook {
  readonly archive: ZipArchive;
  readonly sheets: readonly SheetPart[];
  readonly sst: SharedStrings;
  readonly styles: DateStyles;
}

/** Written once per `openWorkbook`, never mutated after. */
const loaded = new WeakMap<WorkbookHandle, LoadedWorkbook>();

/**
 * Small because each yield is also the GC's chance to run: on one measured
 * 25k-row export, 16 KiB peaked ~13 MB lower than 64 KiB for ~100 extra
 * macrotask hops (one measurement, not a guarantee).
 */
const DEFAULT_YIELD_EVERY_BYTES = 16 * 1024;

/**
 * Compressed bytes per step (at most `yieldEveryBytes`); small slices keep
 * per-step garbage small (~20 MB lower peak than 64 KiB on the same export).
 */
const SLICE_BYTES = 16 * 1024;

const failedToParse = (message: string): FrameworkError => xlsxCrash(`failed to parse workbook: ${message}`);

/** `null` when the part is absent. */
const readPart = (archive: ZipArchive, path: string): Result<string | null, FrameworkError> => {
  const entry = findEntry(archive, path);
  if (entry === undefined) return ok(null);
  const bytes = inflateEntry(archive, entry, DEFAULT_MAX_ENTRY_BYTES);
  return bytes.ok ? ok(decodeUtf8(bytes.value)) : err(failedToParse(bytes.error.message));
};

const loadPart = <T>(
  archive: ZipArchive,
  path: string | null,
  parse: (xml: string) => Result<T, string>,
  fallback: T,
): Result<T, FrameworkError> => {
  if (path === null) return ok(fallback);
  const xml = readPart(archive, path);
  if (!xml.ok) return xml;
  if (xml.value === null) return ok(fallback);
  const parsed = parse(xml.value);
  return parsed.ok ? parsed : err(failedToParse(`${path}: ${parsed.error}`));
};

/**
 * Stream sharedStrings.xml in compressed slices through the SAX reader, so the
 * raw XML is never inflated whole: only the table it yields is retained, under
 * the same per-entry cap as every other part.
 */
const loadSharedStrings = (archive: ZipArchive, path: string | null): Result<SharedStrings, FrameworkError> => {
  if (path === null) return ok(Object.freeze([]));
  const entry = findEntry(archive, path);
  if (entry === undefined) return ok(Object.freeze([]));
  const feed = createSharedStringsFeed();
  const decoder = new TextDecoder();
  for (const slice of inflateSlices(archive, entry, { sliceBytes: SLICE_BYTES, maxBytes: DEFAULT_MAX_ENTRY_BYTES })) {
    if (!slice.ok) return err(failedToParse(slice.error.message));
    const written = feed.write(decoder.decode(slice.value, { stream: true }));
    if (!written.ok) return err(failedToParse(`${path}: ${written.error}`));
  }
  const tail = feed.write(decoder.decode());
  if (!tail.ok) return err(failedToParse(`${path}: ${tail.error}`));
  const parsed = feed.close();
  return parsed.ok ? ok(parsed.value) : err(failedToParse(`${path}: ${parsed.error}`));
};

const hasZipSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

const loadWorkbook = (bytes: Uint8Array): Result<LoadedWorkbook, FrameworkError> => {
  if (!hasZipSignature(bytes)) {
    return err(failedToParse("not a valid .xlsx file (missing ZIP signature)"));
  }
  const zip = readZip(bytes);
  if (!zip.ok) return err(failedToParse(zip.error.message));
  const archive = zip.value;

  const contentTypes = readPart(archive, "[Content_Types].xml");
  if (!contentTypes.ok) return contentTypes;
  if (contentTypes.value === null) return err(failedToParse("Unsupported ZIP file"));
  const locations = parseContentTypes(contentTypes.value);
  if (!locations.ok) return err(failedToParse(`[Content_Types].xml: ${locations.error}`));

  const workbookPath =
    locations.value.workbook ?? (findEntry(archive, "xl/workbook.xml") !== undefined ? "xl/workbook.xml" : null);
  if (workbookPath === null) return err(failedToParse("Could not find workbook"));
  if (workbookPath.toLowerCase().endsWith(".bin")) {
    return err(failedToParse("binary (.xlsb) workbooks are not supported"));
  }

  const sst = loadSharedStrings(archive, locations.value.sharedStrings);
  if (!sst.ok) return sst;
  const styles = loadPart(archive, locations.value.styles, parseStyles, UNFORMATTED);
  if (!styles.ok) return styles;

  const workbookXml = readPart(archive, workbookPath);
  if (!workbookXml.ok) return workbookXml;
  if (workbookXml.value === null) return err(failedToParse("Could not find workbook"));
  const sheets = parseWorkbookXml(workbookXml.value);
  if (!sheets.ok) return err(failedToParse(`${workbookPath}: ${sheets.error}`));

  const preferredRels = workbookRelsPath(workbookPath);
  const relsPath = findEntry(archive, preferredRels) !== undefined ? preferredRels : "xl/_rels/workbook.xml.rels";
  const rels = loadPart(archive, relsPath, (xml) => parseRelationships(xml), null);
  if (!rels.ok) return rels;

  return ok(
    Object.freeze({
      archive,
      sheets: resolveSheetParts({
        sheets: sheets.value,
        rels: rels.value,
        relsPath,
        exists: (path) => findEntry(archive, path) !== undefined,
      }),
      sst: sst.value,
      styles: styles.value,
    }),
  );
};

/**
 * Load a workbook once: read the ZIP directory and the workbook-level parts.
 * Bytes that are not a readable `.xlsx` → non-retriable `node-crash`.
 */
export const openWorkbook = (bytes: Uint8Array): Result<WorkbookHandle, FrameworkError> => {
  const workbook = loadWorkbook(bytes);
  if (!workbook.ok) return workbook;
  // The brand is a compile-time fiction; this cast is the handle's only constructor.
  const handle = Object.freeze({
    sheetNames: Object.freeze(workbook.value.sheets.map((s) => s.name)),
  }) as unknown as WorkbookHandle;
  loaded.set(handle, workbook.value);
  return ok(handle);
};

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const worksheetNotFound = (sheet: string | number | undefined): FrameworkError =>
  xlsxCrash(`worksheet not found: ${sheet ?? "(first)"}`);

/**
 * Feed the sheet's slices through `feed`, yielding every `yieldEveryBytes`,
 * until the input ends or `stop()`. Returns the feed's last result.
 */
const feedSheet = async (
  archive: ZipArchive,
  entry: ZipEntry,
  feed: XmlFeed,
  yieldEveryBytes: number,
  stop: () => boolean,
): Promise<Result<void, string>> => {
  const decoder = new TextDecoder();
  const sliceBytes = Math.min(SLICE_BYTES, yieldEveryBytes);
  let sinceYield = 0;
  for (const slice of inflateSlices(archive, entry, { sliceBytes, maxBytes: DEFAULT_MAX_ENTRY_BYTES })) {
    if (!slice.ok) return err(slice.error.message);
    const written = feed.write(decoder.decode(slice.value, { stream: true }));
    if (!written.ok || stop()) return written;
    sinceYield += sliceBytes;
    if (sinceYield >= yieldEveryBytes) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  }
  const tail = feed.write(decoder.decode());
  return tail.ok ? feed.close() : tail;
};

/**
 * Stream one sheet's rows through `step` in strictly ascending worksheet order,
 * without materialising the sheet. `rowNumber` is the 1-based worksheet row.
 *
 * With a valid `<dimension>`, the fold stops reading at the first row past its
 * last row, so malformed XML in later slices goes unreported; malformed XML in
 * any parsed slice is always a node-crash.
 *
 * Returns:
 * - non-retriable `node-crash` when:
 *   - the handle is not from `openWorkbook`;
 *   - `yieldEveryBytes` is not a positive safe integer;
 *   - the sheet is absent, by name or by 1-based index;
 *   - the sheet part is corrupt or would inflate past the per-entry cap
 *     (64 MiB, the zip-bomb guard);
 *   - the sheet XML is malformed or truncated (within the parsed range above);
 *   - a cell addresses a row that has already been emitted (rows out of
 *     ascending order);
 *   - a cell references a shared string index that is not in the table;
 *   - the header row holds a duplicate non-blank header.
 * - `validation` when a row does not match `rowSchema` (`row <n>: …`; recover
 *   `n` with `xlsxErrorRow`). The fold stops at the first failing row.
 * - `ok(acc)` otherwise.
 *
 * The accumulator belongs to this one call: `step` may push into it rather than
 * copy it, and the caller freezes what it keeps.
 */
export const foldRows = async <T, A>(
  workbook: WorkbookHandle,
  rowSchema: z.ZodType<T>,
  opts: FoldOpts,
  init: A,
  step: (acc: A, row: T, rowNumber: number) => A,
): Promise<Result<A, FrameworkError>> => {
  const wb = loaded.get(workbook);
  if (wb === undefined) return err(xlsxCrash("not a workbook handle: use openWorkbook to obtain one"));
  const yieldEveryBytes = opts.yieldEveryBytes ?? DEFAULT_YIELD_EVERY_BYTES;
  if (!Number.isSafeInteger(yieldEveryBytes) || yieldEveryBytes <= 0) {
    return err(xlsxCrash(`yieldEveryBytes must be a positive integer, got ${yieldEveryBytes}`));
  }

  const part = selectSheet(wb.sheets, opts.sheet);
  if (part === undefined || part.kind === "unreadable") return err(worksheetNotFound(opts.sheet));
  const entry = findEntry(wb.archive, part.path);
  if (entry === undefined) return err(worksheetNotFound(opts.sheet));
  if (part.kind === "cellless") return ok(init);

  // Imperative shell: the SAX callbacks advance a pure fold (`foldRow`); this
  // closure owns the only mutable state and stops at the first failure.
  const malformed = (message: string): FrameworkError => xlsxCrash(`failed to parse worksheet '${part.name}': ${message}`);
  let fold: RowFold<A> = startFold(opts.headerRow ?? 1, init);
  let failure: FrameworkError | null = null;
  let done = false;
  const reader = createSheetReader(
    { sst: wb.sst, isDateStyle: (s) => isDateStyle(wb.styles, s) },
    {
      dimension: (bounds) => {
        fold = { ...fold, bounds };
      },
      row: (rowIndex, cells) => {
        if (failure !== null || done) return;
        const next = foldRow(fold, rowIndex, cells, rowSchema, step);
        if (!next.ok) failure = next.error;
        else {
          fold = next.value.fold;
          done = next.value.kind === "done";
        }
      },
      fail: (message) => {
        failure ??= malformed(message);
      },
    },
  );
  const fed = await feedSheet(wb.archive, entry, createXmlFeed(reader), yieldEveryBytes, () => failure !== null || done);
  // A row or sheet failure precedes the XML error that stopped the parse; an
  // XML error in a parsed slice outranks `done`.
  if (failure !== null) return err(failure);
  return fed.ok ? ok(fold.acc) : err(malformed(fed.error));
};

/**
 * Parse `.xlsx` bytes into rows validated against `rowSchema`: `openWorkbook`
 * followed by a collecting `foldRows`, with their failures — a non-retriable
 * `node-crash` for unreadable bytes (no ZIP signature, corrupt archive, missing
 * or malformed parts, `.xlsb`) or any `foldRows` crash, and `validation` for a
 * row that fails `rowSchema`.
 *
 * Rows whose cells all normalise to empty are skipped, including all-error rows
 * (`#REF!`, `#DIV/0!` map to `null`); a row mixing an error cell with real
 * values is kept and fails validation unless that column is nullable.
 */
export const parseWorkbook = async <T>(
  bytes: Uint8Array,
  rowSchema: z.ZodType<T>,
  opts: ParseWorkbookOpts = {},
): Promise<Result<{ rows: readonly T[] }, FrameworkError>> => {
  const workbook = openWorkbook(bytes);
  if (!workbook.ok) return workbook;
  const rows = await foldRows(workbook.value, rowSchema, opts, [] as T[], (acc, row) => {
    acc.push(row);
    return acc;
  });
  return rows.ok ? ok({ rows: rows.value }) : rows;
};
