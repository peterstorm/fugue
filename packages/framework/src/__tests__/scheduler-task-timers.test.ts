import { describe, expect, it } from "bun:test";
import { createTaskTimers } from "../scheduler/task-timers.js";

describe("createTaskTimers", () => {
  it("arming a task again replaces its timer and leaves other tasks alone", async () => {
    const woken: string[] = [];
    const start = new Date(2026, 6, 15, 12);
    const timers = createTaskTimers(() => start, async (taskId, dueAt) => {
      woken.push(`${taskId} ${dueAt === undefined ? "retry" : dueAt.getTime() - start.getTime()}`);
    });
    timers.armAt("a", new Date(start.getTime() + 5));
    timers.armAt("a", new Date(start.getTime() + 20));
    timers.armAfter("b", 5);
    timers.armAfter("b", 10);
    await Bun.sleep(60);
    expect(woken).toEqual(["b retry", "a 20"]);
    await timers.stop();
  });
});
