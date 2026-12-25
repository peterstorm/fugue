/** One recorded call through a fake's port: its method name and arguments, as passed. */
export type RecordedCall<M extends string = string, A extends readonly unknown[] = readonly unknown[]> = {
  readonly method: M;
  readonly args: A;
};
