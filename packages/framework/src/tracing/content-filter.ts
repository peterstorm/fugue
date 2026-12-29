/**
 * Content filters transform string content before it is attached to span
 * events, typically scrubbing PII. No filter (`null`/`undefined`) fully redacts;
 * `IDENTITY_FILTER` passes content through.
 */

export type { ContentFilter } from "../types/content-filter.js";
import type { ContentFilter } from "../types/content-filter.js";

/** Pass-through filter — includes content unmodified. */
export const IDENTITY_FILTER: ContentFilter = (s) => s;

/** Patterns matched by the built-in PII scrubber. Order matters — more specific patterns first. */
const PII_PATTERNS: readonly { regex: RegExp; replacement: string }[] = [
  // Credit card numbers (13-19 digits, optionally separated by dashes/spaces).
  // Not the digits of a fraction such as the score 0.8571428571428571: that would break the JSON around it.
  { regex: /(?<!\b0\.(?=\d{13}))\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{1,7}\b/g, replacement: "[CREDIT_CARD]" },
  // Email addresses
  { regex: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, replacement: "[EMAIL]" },
  // US Social Security Numbers (XXX-XX-XXXX, with or without dashes)
  { regex: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: "[SSN]" },
  // Danish CPR numbers (DDMMYY-XXXX) — date-validated: DD=01-31, MM=01-12, YY=00-99
  { regex: /\b(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d{2}-?\d{4}\b/g, replacement: "[CPR]" },
  // IP addresses (v4)
  { regex: /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, replacement: "[IP]" },
  // Phone numbers (international and common formats)
  { regex: /\+\d{1,3}[-.\s]?\(?\d{2,4}\)?[-.\s]?\d{2,4}[-.\s]?\d{2,4}/g, replacement: "[PHONE]" },
  { regex: /\(\d{3}\)\s?\d{3}[-.\s]?\d{4}/g, replacement: "[PHONE]" },
];

const scrubOnce: ContentFilter = (content) =>
  PII_PATTERNS.reduce((text, { regex, replacement }) => text.replace(regex, replacement), content);

/**
 * Built-in regex PII scrubber. Not exhaustive — for medical/financial data,
 * consider a purpose-built NER-based scrubber.
 *
 * Repeats until nothing changes: one replacement can uncover the next, as with
 * an IP address written straight after a phone number. It ends because each
 * replacement removes a digit or an `@` and adds neither.
 */
export const piiScrubber: ContentFilter = (content) => {
  let text = content;
  let scrubbed = scrubOnce(text);
  while (scrubbed !== text) {
    text = scrubbed;
    scrubbed = scrubOnce(text);
  }
  return text;
};

/**
 * Compose filters left-to-right: `composeFilters(a, b)` applies `a` first. The
 * composition must be idempotent as a whole ({@link ContentFilter}), which
 * idempotent parts do not guarantee: put the scrubber last.
 */
export const composeFilters = (...filters: ContentFilter[]): ContentFilter =>
  (content: string) => filters.reduce((acc, f) => f(acc), content);

/** The effective content filter, or `null` when content should be fully redacted. */
export const resolveContentFilter = (opts: {
  contentFilter?: ContentFilter | null | undefined;
}): ContentFilter | null => opts.contentFilter ?? null;
