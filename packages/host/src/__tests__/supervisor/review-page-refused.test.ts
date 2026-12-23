/** The real supervisor process, booted with the review page's settings (ADR-0124). */

import { describe, expect, it } from "bun:test";

describe("the multi-tenant supervisor", () => {
  it("refuses to boot with the page, naming the setting", async () => {
    const supervisor = Bun.spawn([process.execPath, `${import.meta.dir}/../../main-supervisor.ts`], {
      env: {
        PATH: process.env.PATH ?? "", DAGS_REPO_URL: "https://example.com/dags.git", REDIS_URL: "redis://127.0.0.1:1",
        ADMIN_TOKEN: "0123456789abcdef-admin-token", LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test", 
        REVIEW_PAGE_CLIENT_ID: "review-page", REALM_JWT_ISSUER: "https://kc.example/realms/r", HITL_APPROVAL_BASE_URL: "https://fugue.example",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, errors, code] = await Promise.all([new Response(supervisor.stdout).text(), new Response(supervisor.stderr).text(), supervisor.exited]);
    expect(code).toBe(1);
    expect(out + errors).toContain("REVIEW_PAGE_CLIENT_ID: the review page works on a single-tenant host only");
  });
});
