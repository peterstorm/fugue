import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import { enqueueReadyDependents } from "../scheduler/dependents.js";
import { markerCompletedKey, markerFiredKey } from "../scheduler/markers.js";
import type { TaskConfig, TaskRegistry } from "../scheduler/types.js";

const AT = new Date("2026-07-15T12:00:00Z");
const UP: TaskConfig = { id: "up", cron: "0 5 * * *", validForMs: 90_000 };
const DEP: TaskConfig = { id: "dep", cron: "0 6 * * *", validForMs: 30_000, dependsOn: ["up"] };
const registry: TaskRegistry = new Map([[UP.id, UP], [DEP.id, DEP]]);

/** Markers as a map of key to TTL; an operation named in `broken` rejects. */
const world = (initial: readonly string[] = [], broken: readonly string[] = []) => {
  const ttls = new Map<string, number>(initial.map((key) => [key, 1]));
  const enqueued: string[] = [];
  const guard = (op: string): void => {
    if (broken.includes(op)) throw new Error(`${op} is down`);
  };
  return {
    ttls,
    enqueued,
    ports: {
      enqueue: async (task: TaskConfig) => { enqueued.push(task.id); },
      markers: {
        set: async (key: string, ttl: number) => { guard(`set ${key}`); ttls.set(key, ttl); },
        exists: async (key: string) => { guard(`exists ${key}`); return ttls.has(key); },
        delete: async (key: string) => { ttls.delete(key); },
      },
    },
  };
};

describe("enqueueReadyDependents", () => {
  let errors: string[] = [];
  beforeEach(() => {
    errors = [];
    setFrameworkLogger({ debug() {}, info() {}, warn() {}, error(msg: string) { errors.push(msg); } });
  });
  afterEach(__resetFrameworkLogger);

  it("keeps each marker for the task's validity and a minute, or an hour for an unknown task", async () => {
    const w = world();
    await enqueueReadyDependents(w.ports, registry, "up", AT);
    await enqueueReadyDependents(w.ports, registry, "stranger", AT);
    expect(Object.fromEntries(w.ttls)).toEqual({
      [markerCompletedKey("up")]: 150,
      [markerFiredKey("dep")]: 90,
      [markerCompletedKey("stranger")]: 3600,
    });
    expect(w.enqueued).toEqual(["dep"]);
  });

  it("enqueues nothing when the completion cannot be recorded, even if an earlier one still stands", async () => {
    const w = world([markerCompletedKey("up")], [`set ${markerCompletedKey("up")}`]);
    await enqueueReadyDependents(w.ports, registry, "up", AT);
    expect(w.enqueued).toEqual([]);
    expect(errors.at(-1)).toContain('permanently failed for task "up"');
  });

  it("does not enqueue, and says so, when it cannot tell whether the dependent fired", async () => {
    const w = world([], [`exists ${markerFiredKey("dep")}`]);
    await enqueueReadyDependents(w.ports, registry, "up", AT);
    expect(w.enqueued).toEqual([]);
    expect(errors).toEqual([expect.stringContaining('markers.exists(fired) failed for "dep"')]);
  });

  it("says that an enqueued dependent could not be marked as fired", async () => {
    const w = world([], [`set ${markerFiredKey("dep")}`]);
    await enqueueReadyDependents(w.ports, registry, "up", AT);
    expect(w.enqueued).toEqual(["dep"]);
    expect(errors.at(-1)).toContain('permanently failed for dependent "dep" (upstream "up", job already enqueued)');
  });
});
