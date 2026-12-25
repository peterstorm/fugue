/** A capturing logger, tracer and audit sink. */

import type { Tracer } from "@fuguejs/framework";
import type { LogPort } from "../../../ports.js";
import type { RecordedCall } from "./in-memory-redis.js";

export type CapturedLogLine = {
  readonly level: "info" | "warn" | "error";
  readonly msg: string;
  readonly data?: Record<string, unknown>;
};

export type CapturingLogger = LogPort & { readonly lines: readonly CapturedLogLine[] };

export const createCapturingLogger = (): CapturingLogger => {
  const lines: CapturedLogLine[] = [];
  const at = (level: CapturedLogLine["level"]) => (msg: string, data?: Record<string, unknown>) => {
    lines.push(data === undefined ? { level, msg } : { level, msg, data });
  };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
};

export type CapturedSpan = { readonly name: string; readonly spanType: string };

export type CapturingTracer = Tracer & { readonly spans: readonly CapturedSpan[] };

export const createCapturingTracer = (): CapturingTracer => {
  const spans: CapturedSpan[] = [];
  return {
    spans,
    withSpan: async (name, spanType, fn) => {
      spans.push({ name, spanType });
      return fn();
    },
  };
};

/** The audit channel's levels: the wiring's audit port is a LogPort (CT-2's AuditPort brands one). */
type AuditLevel = keyof LogPort;

/**
 * One call the audit sink received, typed by the production audit port: a
 * LogPort level, its message (the record's tag, e.g. `hitl-decision`) and its
 * structured payload. A drift in that port's shape fails to compile here.
 */
export type AuditCall = RecordedCall<AuditLevel, Readonly<Parameters<LogPort[AuditLevel]>>>;

/** An audit sink recording every call on the wiring's audit channel, a LogPort, in call order. */
export type CapturingAuditSink = {
  readonly sink: LogPort;
  readonly records: readonly AuditCall[];
};

export const createCapturingAuditSink = (): CapturingAuditSink => {
  const records: AuditCall[] = [];
  const at =
    (method: AuditLevel): LogPort[AuditLevel] =>
    (...args) => {
      records.push({ method, args });
    };
  return { sink: { info: at("info"), warn: at("warn"), error: at("error") }, records };
};

/**
 * The structured payload of an audit record tagged `tag`, or undefined for any
 * other record. The production audit channel writes each record as one LogPort
 * call whose message is its tag and whose data is its payload
 * (`audit.info("hitl-decision", payload)`), so the message alone decides. A
 * tagged record without data answers `{}`, which no record schema accepts.
 */
export const auditPayloadTagged = (call: AuditCall, tag: string): Readonly<Record<string, unknown>> | undefined => {
  const [message, payload] = call.args;
  return message === tag ? (payload ?? {}) : undefined;
};
