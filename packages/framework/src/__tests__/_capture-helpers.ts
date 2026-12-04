// Test helpers that capture what a throwing call or a rejecting promise
// produced, so a test can ASSERT on it.
//
// Sharing them removes the failure mode each hand-rolled try/catch copy had:
// forgetting to assert that anything threw at all, which turns a silently
// succeeding call into a passing test. Both throw when nothing failed.

/** The value a rejecting promise rejects with; throws if it resolves. */
export const captureRejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to reject");
};

/** Synchronous twin of `captureRejection`, for constructor/parse boundaries. */
export const captureThrow = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to throw");
};
