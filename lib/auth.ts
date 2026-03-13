/**
 * Magic-link authentication helpers.
 *
 * Flow:
 * 1. User enters email on /login
 * 2. We generate a token, store it, email a magic link
 * 3. User clicks link → /auth/verify?token=...
 * 4. We validate the token, create a session, set a cookie
 * 5. Subsequent requests check the session cookie
 *
 * Migrated from Val Town SQLite + std/email to PostgreSQL + Resend.
 */

import sql from "../db/client.ts";
import { sendEmail } from "./email.ts";
import { type UserV2, type Tenant, getUserByEmailV2, extractEmail, tenantFromAddress, tenantDefaultAgentAddress } from "../db/schema.ts";

/** Generate a random hex token */
function generateToken(bytes = 32): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Create a magic link token and email it to the user. */
export async function sendMagicLink(
  userEmail: string,
  baseUrl: string,
  tenant: Tenant,
): Promise<{ success: boolean; error?: string }> {
  const emailFrom = tenantFromAddress(tenant);
  const replyTo = tenantDefaultAgentAddress(tenant);

  let user = await getUserByEmailV2(userEmail);
  if (!user) {
    // Try matching the email portion inside angle brackets
    const result = await sql`
      SELECT * FROM users WHERE LOWER(email) LIKE ${`%<${userEmail.toLowerCase()}>%`}
    `;
    if (result.length > 0) {
      const row = result[0];
      user = {
        id: row.id as number,
        email: row.email as string,
        name: (row.name as string) || null,
        status: (row.status as "pending_verification" | "verified") || "verified",
        is_admin: row.is_admin === true,
        tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
        max_agents: row.max_agents != null ? Number(row.max_agents) : null,
        rate_limit_per_hour: row.rate_limit_per_hour != null ? Number(row.rate_limit_per_hour) : null,
        daily_spend_limit_usd: row.daily_spend_limit_usd != null ? Number(row.daily_spend_limit_usd) : null,
        volume_slug: (row.volume_slug as string) || null,
        volume_id: (row.volume_id as string) || null,
        volume_region: (row.volume_region as string) || "ord",
        sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
        sandbox_id: (row.sandbox_id as string) || null,
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
      };
    }
  }

  if (!user) {
    // Don't reveal whether the email exists — just silently succeed
    return { success: true };
  }

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  await sql`
    INSERT INTO magic_tokens (user_id, token, expires_at)
    VALUES (${user.id}, ${token}, ${expiresAt})
  `;

  const bareEmail = extractEmail(user.email);
  const magicUrl = `${baseUrl}/auth/verify?token=${token}`;

  try {
    await sendEmail({
      from: emailFrom,
      to: bareEmail,
      subject: `Sign in to ${tenant.display_name}`,
      replyTo,
      text: `Click here to sign in to your ${tenant.display_name} dashboard:\n\n${magicUrl}\n\nThis link expires in 15 minutes.\n\nIf you didn't request this, just ignore this email.`,
      html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">${tenant.display_name}</h2>
  <p>Click the button below to sign in to your dashboard:</p>
  <a href="${magicUrl}" style="display: inline-block; background: ${tenant.brand_color}; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Sign In</a>
  <p style="color: #666; font-size: 0.9em;">This link expires in 15 minutes.<br>If you didn't request this, just ignore this email.</p>
</body>
</html>`,
    });
    return { success: true };
  } catch (err) {
    console.error("Failed to send magic link:", err);
    return { success: false, error: "Failed to send email" };
  }
}

export { extractEmail };

/** Verify a magic link token and create a session. */
export async function verifyMagicToken(
  token: string,
): Promise<{ sessionToken: string; user: UserV2 } | null> {
  const result = await sql`
    SELECT mt.user_id, mt.token, mt.expires_at, mt.used_at,
           u.id, u.email, u.name, u.status, u.is_admin,
           u.volume_slug, u.volume_id, u.volume_region,
           u.sandbox_snapshot, u.sandbox_id, u.created_at, u.updated_at
    FROM magic_tokens mt
    JOIN users u ON mt.user_id = u.id
    WHERE mt.token = ${token} AND mt.used_at IS NULL AND mt.expires_at > NOW()
  `;

  if (result.length === 0) return null;

  const row = result[0];
  const userId = row.user_id as number;

  // Mark token as used
  await sql`UPDATE magic_tokens SET used_at = NOW() WHERE token = ${token}`;

  // Create session (30 days)
  const sessionToken = await createSession(userId);

  const user: UserV2 = {
    id: userId,
    email: row.email as string,
    name: (row.name as string) || null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: row.is_admin === true,
    tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
    max_agents: row.max_agents != null ? Number(row.max_agents) : null,
    rate_limit_per_hour: row.rate_limit_per_hour != null ? Number(row.rate_limit_per_hour) : null,
    daily_spend_limit_usd: row.daily_spend_limit_usd != null ? Number(row.daily_spend_limit_usd) : null,
    volume_slug: (row.volume_slug as string) || null,
    volume_id: (row.volume_id as string) || null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };

  return { sessionToken, user };
}

/**
 * In-memory session cache (per-isolate, resets on recycle).
 * Stores session expiry so expired/revoked sessions aren't served from cache.
 * Capped at MAX_CACHE_SIZE to prevent unbounded memory growth.
 */
interface CachedSession {
  user: UserV2;
  cachedAt: number;
  expiresAt: number; // session expiry from DB (ms since epoch)
}
const sessionCache = new Map<string, CachedSession>();
const SESSION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_SIZE = 500;

/** Prune expired and stale entries when cache exceeds size limit. */
function pruneSessionCache() {
  const now = Date.now();
  for (const [key, entry] of sessionCache) {
    if (now > entry.expiresAt || (now - entry.cachedAt) >= SESSION_CACHE_TTL_MS) {
      sessionCache.delete(key);
    }
  }
  // If still over limit after pruning, drop oldest entries
  if (sessionCache.size > MAX_CACHE_SIZE) {
    const entries = [...sessionCache.entries()]
      .sort((a, b) => a[1].cachedAt - b[1].cachedAt);
    const toRemove = entries.slice(0, sessionCache.size - MAX_CACHE_SIZE);
    for (const [key] of toRemove) {
      sessionCache.delete(key);
    }
  }
}

/** Get the authenticated user from a request's session cookie. */
export async function getSessionUser(req: Request): Promise<UserV2 | null> {
  const cookieHeader = req.headers.get("cookie") || "";
  const match = cookieHeader.match(/session=([a-f0-9]+)/);
  if (!match) return null;

  const token = match[1];
  const now = Date.now();

  // Check cache — validate both TTL and session expiry
  const cached = sessionCache.get(token);
  if (cached) {
    if (now > cached.expiresAt) {
      // Session has expired — evict and reject
      sessionCache.delete(token);
      return null;
    }
    if ((now - cached.cachedAt) < SESSION_CACHE_TTL_MS) {
      return cached.user;
    }
  }

  const result = await sql`
    SELECT u.*, s.expires_at AS session_expires_at FROM sessions s
    JOIN users u ON s.user_id = u.id
    WHERE s.token = ${token} AND s.expires_at > NOW()
  `;

  if (result.length === 0) {
    sessionCache.delete(token);
    return null;
  }

  const row = result[0];
  const user: UserV2 = {
    id: row.id as number,
    email: row.email as string,
    name: (row.name as string) || null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: row.is_admin === true,
    tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
    max_agents: row.max_agents != null ? Number(row.max_agents) : null,
    rate_limit_per_hour: row.rate_limit_per_hour != null ? Number(row.rate_limit_per_hour) : null,
    daily_spend_limit_usd: row.daily_spend_limit_usd != null ? Number(row.daily_spend_limit_usd) : null,
    volume_slug: (row.volume_slug as string) || null,
    volume_id: (row.volume_id as string) || null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };

  // Enforce cache size limit before inserting
  if (sessionCache.size >= MAX_CACHE_SIZE) {
    pruneSessionCache();
  }

  sessionCache.set(token, {
    user,
    cachedAt: now,
    expiresAt: new Date(String(row.session_expires_at)).getTime(),
  });
  return user;
}

/** Create a session for a user and return the session token. */
export async function createSession(userId: number): Promise<string> {
  const sessionToken = generateToken();
  const sessionExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  await sql`
    INSERT INTO sessions (user_id, token, expires_at)
    VALUES (${userId}, ${sessionToken}, ${sessionExpires})
  `;

  return sessionToken;
}

/** Create a Set-Cookie header value for a session token. */
export function sessionCookie(token: string, maxAgeDays = 30): string {
  return `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeDays * 86400}`;
}

/** Create a Set-Cookie header that clears the session. */
export function clearSessionCookie(): string {
  return `session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** Clean up expired tokens and sessions. */
export async function cleanupExpiredAuth() {
  await sql`DELETE FROM magic_tokens WHERE expires_at < NOW()`;
  await sql`DELETE FROM sessions WHERE expires_at < NOW()`;
  await sql`DELETE FROM email_verification_tokens WHERE expires_at < NOW()`;
}
