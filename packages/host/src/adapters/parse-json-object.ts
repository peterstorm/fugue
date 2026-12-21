/**
 * A response body as a JSON object; empty, non-JSON (an HTML 502 page) or
 * non-object bodies become `{}`, so callers classify by status.
 */
export const parseJsonObject = (body: string): Record<string, unknown> => {
  const trimmed = body.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};
