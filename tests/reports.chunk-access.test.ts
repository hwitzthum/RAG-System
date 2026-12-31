import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";

process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_ANON_KEY ??= "anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "service-role-key";
process.env.SUPABASE_JWT_SECRET = "test-jwt-secret-test-jwt-secret-32";
process.env.OPENAI_API_KEY ??= "test-openai-key";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const HISTORY_ID = "22222222-2222-4222-8222-222222222222";
const OWN_DOC = "33333333-3333-4333-8333-333333333333";
const FOREIGN_DOC = "44444444-4444-4444-8444-444444444444";
const OWN_CHUNK = "55555555-5555-4555-8555-555555555555";
const FOREIGN_CHUNK = "66666666-6666-4666-8666-666666666666";

const CHUNKS = [
  { id: OWN_CHUNK, document_id: OWN_DOC, page_number: 1, section_title: "", content: "own" },
  { id: FOREIGN_CHUNK, document_id: FOREIGN_DOC, page_number: 1, section_title: "", content: "secret" },
];

/** Applies a PostgREST `column=in.(a,b)` filter; an absent filter matches all. */
function matchesIn(url: URL, column: string, value: string): boolean {
  const filter = url.searchParams.get(column);
  return !filter || filter.slice("in.(".length, -1).split(",").includes(value);
}

// RLS lets a user write their own query_history row, so its citations can pair
// a document they may read with a chunk that belongs to somebody else.
test("a report never loads chunks outside the accessible cited documents", async () => {
  const servedChunkIds: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    switch (url.pathname) {
      case "/rest/v1/rpc/consume_rate_limit":
        return Response.json([{ allowed: true, remaining: 9, retry_after_seconds: 0 }]);
      case "/rest/v1/query_history":
        return Response.json({
          id: HISTORY_ID,
          user_id: USER_ID,
          query: "q",
          answer: "a",
          created_at: "2026-01-01T00:00:00Z",
          citations: [
            { documentId: OWN_DOC, pageNumber: 1, chunkId: OWN_CHUNK },
            { documentId: OWN_DOC, pageNumber: 1, chunkId: FOREIGN_CHUNK },
          ],
        });
      case "/rest/v1/documents":
        return Response.json([{ id: OWN_DOC, title: "Own" }]);
      case "/rest/v1/document_chunks": {
        const rows = CHUNKS.filter(
          (c) => matchesIn(url, "id", c.id) && matchesIn(url, "document_id", c.document_id),
        );
        servedChunkIds.push(...rows.map((c) => c.id));
        return Response.json(rows);
      }
      default:
        throw new Error(`Unexpected request: ${url.pathname}`);
    }
  };

  try {
    const token = await new SignJWT({ app_metadata: { role: "reader" }, email: "reader@example.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(USER_ID)
      .setAudience("authenticated")
      .setIssuer(`${process.env.SUPABASE_URL}/auth/v1`)
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(process.env.SUPABASE_JWT_SECRET));

    const { POST } = await import("../app/api/reports/route");
    const response = await POST(
      new NextRequest("https://app.example/api/reports", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ queryHistoryId: HISTORY_ID, format: "docx" }),
      }),
    );

    assert.equal(response.status, 200);
    assert.deepEqual(servedChunkIds, [OWN_CHUNK]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
