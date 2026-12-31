import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_ANON_KEY ??= "anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "service-role-key";
process.env.SUPABASE_JWT_SECRET ??= "test-jwt-secret-test-jwt-secret-32";
process.env.OPENAI_API_KEY ??= "test-openai-key";

async function login(contentType: string) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (pathname === "/rest/v1/rpc/consume_rate_limit") {
      return Response.json([{ allowed: true, remaining: 9, retry_after_seconds: 0 }]);
    }
    if (pathname === "/auth/v1/token") {
      return Response.json({
        access_token: "token",
        user: { id: "user-1", email: "a@example.com", app_metadata: { role: "reader" } },
      });
    }
    throw new Error(`Unexpected request: ${pathname}`);
  };
  try {
    const { POST } = await import("../app/api/auth/login/route");
    return await POST(
      new NextRequest("https://app.example/api/auth/login", {
        method: "POST",
        headers: { "content-type": contentType },
        // The shape an HTML form with enctype=text/plain produces.
        body: '{"email":"a@example.com","password":"pw","z":"="}',
      }),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("login refuses content types an HTML form can send and sets no cookie", async () => {
  for (const type of [
    "text/plain",
    "text/plain; x=application/json",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
  ]) {
    const response = await login(type);
    assert.equal(response.status, 415, type);
    assert.equal(response.headers.get("set-cookie"), null, type);
  }
});

test("login still accepts JSON", async () => {
  for (const type of ["application/json", "application/json; charset=utf-8"]) {
    const response = await login(type);
    assert.equal(response.status, 200, type);
    assert.ok(response.headers.get("set-cookie"), type);
  }
});
