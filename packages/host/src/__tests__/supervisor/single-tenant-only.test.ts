/** The real supervisor process, booted with what only a single-tenant host can serve (ADR-0138). */

import { describe, expect, it } from "bun:test";

describe("the multi-tenant supervisor", () => {
  it.each([
    [
      "reviews in Telegram",
      { HITL_TELEGRAM_BOT_TOKEN: "123:AAsecret", HITL_TELEGRAM_CHATS: '{"sales": 42}', HITL_TELEGRAM_APPROVERS: '{"7": ["sales"]}' },
      "HITL_TELEGRAM_BOT_TOKEN: reviews in Telegram work on a single-tenant host only",
    ],
    [
      "CLI LLM provider",
      { LLM_PROVIDER: "cli", CLI_LLM_DEFAULT_BACKEND: "claude" },
      "LLM_PROVIDER: LLM_PROVIDER='cli' works on a single-tenant host only",
    ],
  ])("refuses to boot with %s, naming the setting", async (_what, settings, refusal) => {
    const supervisor = Bun.spawn([process.execPath, `${import.meta.dir}/../../main-supervisor.ts`], {
      env: {
        PATH: process.env.PATH ?? "", DAGS_REPO_URL: "https://example.com/dags.git", REDIS_URL: "redis://127.0.0.1:1",
        ADMIN_TOKEN: "0123456789abcdef-admin-token", LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test",
        ...settings,
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, errors, code] = await Promise.all([new Response(supervisor.stdout).text(), new Response(supervisor.stderr).text(), supervisor.exited]);
    expect(code).toBe(1);
    expect(out + errors).toContain(refusal);
    expect(out + errors).not.toContain("AAsecret");
  });
});
