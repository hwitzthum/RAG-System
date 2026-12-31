import { z } from "zod";
import { NextResponse, type NextRequest } from "next/server";
import { requireAuthWithCsrf } from "@/lib/auth/request-auth";
import { listAccessibleDocumentIds } from "@/lib/ingestion/runtime/effective-documents";
import { logAuditEvent } from "@/lib/observability/audit";
import { generateDocxReport } from "@/lib/reports/docx-generator";
import { generatePdfReport } from "@/lib/reports/pdf-generator";
import type { ReportChunk, ReportInput } from "@/lib/reports/types";
import { consumeSharedRateLimit } from "@/lib/security/rate-limit";
import { getClientIp } from "@/lib/security/request";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const maxDuration = 60;

const reportRequestSchema = z.object({
  queryHistoryId: z.string().uuid(),
  format: z.enum(["docx", "pdf"]),
});

export async function POST(request: NextRequest) {
  const authResult = await requireAuthWithCsrf(request, ["reader", "admin"]);
  const ipAddress = getClientIp(request);

  if (!authResult.ok) {
    logAuditEvent({
      action: "report.generate",
      actorId: null,
      actorRole: "anonymous",
      outcome: "failure",
      resource: "report",
      ipAddress,
      metadata: { reason: "unauthorized" },
    });
    return authResult.response;
  }

  // Rate limit: 10 reports per 15 minutes per user
  const rl = await consumeSharedRateLimit(`report:generate:${authResult.user.id}`, 10, 900, { failOpen: false });
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many report requests" },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } },
    );
  }

  const parsed = reportRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid report request" }, { status: 400 });
  }

  const { queryHistoryId, format } = parsed.data;
  const supabase = getSupabaseAdminClient();

  // Fetch query history entry.
  const { data: historyRow, error: historyError } = await supabase
    .from("query_history")
    .select("id, query, answer, citations, created_at, user_id")
    .eq("id", queryHistoryId)
    .eq("user_id", authResult.user.id)
    .single();

  if (historyError || !historyRow) {
    return NextResponse.json({ error: "Query history entry not found" }, { status: 404 });
  }

  const citations = (historyRow.citations ?? []) as Array<{ documentId: string; pageNumber: number; chunkId: string }>;
  const allDocIds = [...new Set(citations.map((c) => c.documentId))];

  // Defense-in-depth: verify that all cited documents are accessible to the
  // requesting user.  The citations column is NOT trustworthy: RLS lets users
  // insert and update their own query_history rows through PostgREST, so both
  // documentId and chunkId may be forged.
  // listAccessibleDocumentIds returns [] for admins (all docs allowed).
  let uniqueDocIds: string[];
  if (authResult.user.role === "admin") {
    uniqueDocIds = allDocIds;
  } else {
    const accessibleIds = await listAccessibleDocumentIds(supabase, { user: authResult.user });
    const accessibleSet = new Set(accessibleIds);
    uniqueDocIds = allDocIds.filter((id) => accessibleSet.has(id));
  }

  // Keep only chunk IDs whose claimed document passed the access check above.
  // The claim itself may be false, so the chunk query below also filters by the
  // chunk's real document_id.
  const accessibleDocSet = new Set(uniqueDocIds);
  const chunkIds = citations
    .filter((c) => accessibleDocSet.has(c.documentId))
    .map((c) => c.chunkId);

  // Fetch chunks and document titles in parallel (independent queries).
  const [chunkResult, docResult] = await Promise.all([
    chunkIds.length > 0
      ? supabase
          .from("document_chunks")
          .select("id, document_id, page_number, section_title, content")
          .in("id", chunkIds)
          .in("document_id", uniqueDocIds)
      : Promise.resolve({ data: null }),
    uniqueDocIds.length > 0
      ? supabase.from("documents").select("id, title").in("id", uniqueDocIds)
      : Promise.resolve({ data: null }),
  ]);

  const chunks: ReportChunk[] = (chunkResult.data ?? []).map((row) => ({
    chunkId: row.id,
    documentId: row.document_id,
    pageNumber: row.page_number,
    sectionTitle: row.section_title ?? "",
    content: row.content,
  }));

  const documentTitles: Record<string, string> = {};
  if (docResult.data) {
    for (const row of docResult.data) {
      documentTitles[row.id] = row.title ?? "Untitled";
    }
  }

  const reportInput: ReportInput = {
    query: historyRow.query,
    answer: historyRow.answer,
    citations,
    chunks,
    documentTitles,
    timestamp: new Date(historyRow.created_at).toISOString(),
    language: "EN",
  };

  try {
    let buffer: Buffer;
    let contentType: string;
    let extension: string;

    if (format === "docx") {
      buffer = await generateDocxReport(reportInput);
      contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      extension = "docx";
    } else {
      buffer = await generatePdfReport(reportInput);
      contentType = "application/pdf";
      extension = "pdf";
    }

    logAuditEvent({
      action: "report.generate",
      actorId: authResult.user.id,
      actorRole: authResult.user.role,
      outcome: "success",
      resource: "report",
      ipAddress,
      metadata: { queryHistoryId, format },
    });

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="report-${queryHistoryId.slice(0, 8)}.${extension}"`,
        "Content-Length": String(buffer.length),
        // Security headers — Next.js global headers() config does not apply to
        // manually constructed Response objects returned from route handlers.
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown_error";
    logAuditEvent({
      action: "report.generate",
      actorId: authResult.user.id,
      actorRole: authResult.user.role,
      outcome: "failure",
      resource: "report",
      ipAddress,
      metadata: { queryHistoryId, format, reason: message },
    });

    return NextResponse.json({ error: "Report generation failed" }, { status: 500 });
  }
}
