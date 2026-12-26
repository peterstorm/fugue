/** An HTTP body as JSON, `undefined` when it is empty or not JSON: every schema refuses that, so the caller names the fault once. */
export const jsonOf = (text: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
};
