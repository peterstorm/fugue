// The options a queue handle passes on to BullMQ, over a plain fake queue.

import { describe, it, expect } from "bun:test";
import type { JobsOptions } from "bullmq";
import type { EnqueueOpts } from "../../queue/types.js";
import { queueHandleOver } from "../queue-handle.js";

/** The options BullMQ receives for one enqueue with `opts`. */
const optionsHandedOver = async (opts?: EnqueueOpts): Promise<JobsOptions | undefined> => {
  let handed: JobsOptions | undefined;
  const handle = queueHandleOver<string, null>(
    { add: async (_id, _data, jobOptions) => { handed = jobOptions; }, drain: async () => {}, close: async () => {} },
    "options-q",
  );
  await handle.enqueue("j1", { state: "pending", context: null }, opts);
  return handed;
};

// BullMQ copies these options over the queue's defaults, so a present
// `attempts: undefined` erases `defaultAttempts`. The strict comparison tells
// an absent key from one that holds `undefined`.
describe("queueHandleOver — BullMQ gets only the options the caller set", () => {
  it("passes no option for an enqueue without options", async () => {
    expect(await optionsHandedOver()).toStrictEqual({});
  });

  it("passes only the option that is set", async () => {
    expect(await optionsHandedOver({ delayMs: 50 })).toStrictEqual({ delay: 50 });
  });

  it("leaves out an option that holds undefined", async () => {
    // A caller may compile without exactOptionalPropertyTypes and forward one.
    const forwarded = { priority: undefined, delayMs: undefined, attempts: undefined, jobId: undefined } as unknown as EnqueueOpts;
    expect(await optionsHandedOver(forwarded)).toStrictEqual({});
  });
});
