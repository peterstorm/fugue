/**
 * Self-test of the capability-authority world (capability-world.ts): what its
 * suites take on trust. A run's origin reaches the credential scan, which would
 * otherwise pass over nothing, and each reader fails the testcase, naming what
 * is wrong, when it is handed something other than what it reads.
 */

import { describe, expect, test } from "bun:test";
import { err, nodeId, ok } from "@fuguejs/framework";
import type { FrameworkError, ScopedCapabilityHandle } from "@fuguejs/framework";
import { AGENT_CLIENT, MAIL_SEND, TEAM_IDENTITY } from "./acceptance-world.js";
import {
  brokeredCapabilityOf,
  clientOf,
  createWorld,
  expectFailure,
  expectHandle,
  inRun,
  presentedCredential,
  USER,
  wiredWorld,
} from "./capability-world.js";
import type { World } from "./capability-world.js";

/** A handle no broker types allow, for the binding a wrong broker could answer. */
const handleOf = (clientKind: string, client: unknown): ScopedCapabilityHandle =>
  ({ [MAIL_SEND]: { clientKind, client } }) as unknown as ScopedCapabilityHandle;

const MAIL_RUN = { dag: "mailApp", identity: TEAM_IDENTITY } as const;

describe("a run of the capability-authority world", () => {
  test("its origin is recorded, in order, for the credential scan", async () => {
    const world = await wiredWorld("agent-id");
    const originOfRun = () => inRun(world, MAIL_RUN, async (run) => run.minting.origin);
    const origins = [await originOfRun(), await originOfRun()];
    expect(world.origins).toEqual(origins);
  });

  test("one established without brokering fails the testcase before its body runs", async () => {
    const world = await wiredWorld("agent-id");
    const unbrokered = {
      ...world.wiring.lifecycle,
      withEstablishedAuthority: async (_admitted: unknown, _window: unknown, body: (run: unknown, deadlineMs: number) => Promise<unknown>) => body({ kind: "unbrokered" }, 0),
    };
    const broken: World = { ...world, wiring: { ...world.wiring, lifecycle: unbrokered as unknown as World["wiring"]["lifecycle"] } };
    let ran = false;
    await expect(inRun(broken, MAIL_RUN, async () => { ran = true; })).rejects.toThrow("expected a brokered run, got unbrokered");
    expect(ran).toBe(false);
  });

  test("a dark Entra leg has no audience to issue a user token for", async () => {
    const world = await createWorld({ kind: "dark", presence: "none" });
    await expect(world.entraUserToken(USER, AGENT_CLIENT)).rejects.toThrow("no delegated audience to issue a user token for");
  });
});

describe("the readers of a mint", () => {
  const failure: FrameworkError = { kind: "validation", nodeId: nodeId("send"), message: "refused" };
  const handle = handleOf("non-llm", {});

  test("a handle is expected of a mint that made one, a failure of one that did not", () => {
    expect(expectHandle(ok(handle))).toBe(handle);
    expect(() => expectHandle(err(failure))).toThrow("expected a handle, got");
    expect(expectFailure(err(failure))).toBe(failure);
    expect(() => expectFailure(ok(handle))).toThrow(`expected a typed failure, got a handle for ${MAIL_SEND}`);
  });

  test("a client is read from a non-llm binding, and from no other", () => {
    const client = {};
    expect<unknown>(clientOf(handleOf("non-llm", client), MAIL_SEND)).toBe(client);
    expect(() => clientOf(handleOf("llm", client), MAIL_SEND)).toThrow();
    expect(() => clientOf({}, MAIL_SEND)).toThrow(`the handle carries no ${MAIL_SEND}`);
  });

  test("a handle key is read as a brokered capability only when it is one", () => {
    expect(brokeredCapabilityOf(MAIL_SEND)).toBe(MAIL_SEND);
    expect(() => brokeredCapabilityOf("llm:chat")).toThrow("the handle carries llm:chat, which no DAG here declares");
  });

  test("a presented credential is one the Entra fake issued, on a request the handle made", async () => {
    const world = await wiredWorld("agent-id");
    const silent = handleOf("non-llm", { sendMail: async () => undefined });
    await expect(presentedCredential(world, silent, MAIL_SEND)).rejects.toThrow(`${MAIL_SEND} made no downstream request`);

    world.respond.entra = () => ({ status: 200, json: { token_type: "Bearer", access_token: "never-issued", expires_in: 3_600 } });
    await inRun(world, MAIL_RUN, async (run) => {
      const minted = expectHandle(await run.mint("send", [MAIL_SEND]));
      await expect(presentedCredential(world, minted, MAIL_SEND)).rejects.toThrow(`${MAIL_SEND} presented a bearer the Entra fake never issued`);
    });
  });
});
