/** Built-in HTTP capability; nodes declare `requires: ["http"]` to access `ctx.http`. */

import type { z } from "zod";
import type { Result } from "./result.js";
import type { FrameworkError } from "./errors.js";

export interface HttpRequestOpts<T> {
  /** Schema the response body is validated against. */
  readonly schema: z.ZodType<T>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface HttpBodyRequestOpts<T> extends HttpRequestOpts<T> {
  /**
   * Content-Type header override (default `application/json`). The body is
   * always `JSON.stringify`'d; non-JSON bodies need a custom capability.
   */
  readonly contentType?: string;
}

/**
 * Minimal JSON HTTP client: every method returns `Result` (no exceptions
 * escape) and validates the response body against `opts.schema`. Streaming,
 * multipart and WebSockets need a custom capability.
 */
export interface HttpCapability {
  get<T>(url: string, opts: HttpRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  post<T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  put<T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  patch<T>(url: string, body: unknown, opts: HttpBodyRequestOpts<T>): Promise<Result<T, FrameworkError>>;
  delete<T>
(url: string, opts: HttpRequestOpts<T>): Promise<Result<T, FrameworkError>>;
}
