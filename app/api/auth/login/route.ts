import { z } from "zod";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookieName } from "@/lib/auth/constants";
import { env } from "@/lib/config/env";
import { logAuditEvent } from "@/lib/observability/audit";
import { generateCsrfToken, getCsrfCookieName } from "@/lib/security/csrf";
import { consumeSharedRateLimit } from "@/lib/security/rate-limit";
import { getClientIp } from "@/lib/security/request";

export const runtime = "nodejs";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function POST(request: NextRequest) {
  const ipAddress = getClientIp(request);

  // Login CSRF: a cross-site HTML form can post a text/plain body that parses
  // as JSON, which would sign the victim in to the attacker's account. Forms
  // cannot send application/json, and a cross-origin fetch that does needs a
  // CORS preflight this app never approves.
  const mediaType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const parsed = loginSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const { email, password } = parsed.data;

  // Rate limit: 20 attempts per 5 minutes per IP+email combo (fail-closed for auth)
  const rate = await consumeSharedRateLimit(`auth:login:${ipAddress}:${email.toLowerCase()}`, 20, 300, { failOpen: false });
  if (!rate.allowed) {
    logAuditEvent({
      action: "auth.login",
      actorId: null,
      actorRole: "anonymous",
      outcome: "failure",
      resource: "auth",
      ipAddress,
      metadata: { reason: "rate_limited" },
    });
    return NextResponse.json(
      { error: "Too many login attempts. Try again later.", retryAfterSeconds: rate.retryAfterSeconds },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  // Call Supabase Auth REST API
  const tokenResponse = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ email, password }),
  });

  if (!tokenResponse.ok) {
    const errorBody = (await tokenResponse.json().catch(() => null)) as { error_code?: string } | null;

    // Supabase validates the password BEFORE the confirmation flag, so
    // `email_not_confirmed` is only returned when the password was correct (a
    // wrong password on an unconfirmed account still yields
    // `invalid_credentials`).  Surfacing it therefore tells an attacker
    // nothing they could not already learn, and it is the only way the account
    // owner discovers that an unclicked confirmation link — not a bad
    // password — is what is blocking them.
    if (errorBody?.error_code === "email_not_confirmed") {
      logAuditEvent({
        action: "auth.login",
        actorId: null,
        actorRole: "anonymous",
        outcome: "failure",
        resource: "auth",
        ipAddress,
        metadata: { reason: "email_not_confirmed", email },
      });
      return NextResponse.json(
        {
          code: "email_not_confirmed",
          error:
            "Please confirm your email address before signing in. Check your inbox for the confirmation link we sent when you signed up — remember to look in your spam folder — then sign in again.",
        },
        { status: 403 },
      );
    }

    logAuditEvent({
      action: "auth.login",
      actorId: null,
      actorRole: "anonymous",
      outcome: "failure",
      resource: "auth",
      ipAddress,
      metadata: { reason: "invalid_credentials", email },
    });
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }

  const tokenData = (await tokenResponse.json()) as {
    access_token: string;
    user: {
      id: string;
      email: string;
      app_metadata?: { role?: string };
    };
  };

  const role = tokenData.user.app_metadata?.role ?? "pending";

  // Check for pending/suspended status
  if (role === "pending") {
    logAuditEvent({
      action: "auth.login",
      actorId: tokenData.user.id,
      actorRole: "pending",
      outcome: "success",
      resource: "auth",
      ipAddress,
      metadata: { status: "pending" },
    });

    const response = NextResponse.json({ status: "pending", redirect: "/pending-approval" });
    // Still set the session cookie so middleware can detect the pending user
    const isProduction = env.NODE_ENV === "production";
    response.cookies.set({
      name: getSessionCookieName(isProduction),
      value: tokenData.access_token,
      httpOnly: true,
      sameSite: "strict",
      secure: isProduction,
      path: "/",
      // no maxAge: session cookie, deleted on browser close
    });
    // Also set the CSRF cookie here (not just on the active-role branch below)
    // so that /api/auth/session already has a valid CSRF cookie to check
    // against once this pending user is later approved and re-hydrates their
    // session from /pending-approval.
    response.cookies.set({
      name: getCsrfCookieName(),
      value: generateCsrfToken(),
      httpOnly: false,
      sameSite: "strict",
      secure: isProduction,
      path: "/",
    });
    return response;
  }

  if (role === "suspended" || role === "rejected") {
    logAuditEvent({
      action: "auth.login",
      actorId: tokenData.user.id,
      actorRole: role,
      outcome: "failure",
      resource: "auth",
      ipAddress,
      metadata: { reason: role === "suspended" ? "account_suspended" : "account_rejected" },
    });
    const message = role === "suspended"
      ? "Your account has been suspended. Contact an administrator."
      : "Your account request has been declined. Contact an administrator.";
    return NextResponse.json({ error: message }, { status: 403 });
  }

  // Successful login with active role
  const isProduction = env.NODE_ENV === "production";
  const csrfToken = generateCsrfToken();

  const response = NextResponse.json({
    status: "ok",
    user: {
      id: tokenData.user.id,
      email: tokenData.user.email,
      role,
    },
    redirect: "/",
  });

  // Set session cookie (no maxAge = session cookie, deleted on browser close)
  response.cookies.set({
    name: getSessionCookieName(isProduction),
    value: tokenData.access_token,
    httpOnly: true,
    sameSite: "strict",
    secure: isProduction,
    path: "/",
  });

  // Set CSRF cookie (no maxAge = session cookie, deleted on browser close)
  response.cookies.set({
    name: getCsrfCookieName(),
    value: csrfToken,
    httpOnly: false,
    sameSite: "strict",
    secure: isProduction,
    path: "/",
  });

  logAuditEvent({
    action: "auth.login",
    actorId: tokenData.user.id,
    actorRole: role as "admin" | "reader",
    outcome: "success",
    resource: "auth",
    ipAddress,
  });

  return response;
}
