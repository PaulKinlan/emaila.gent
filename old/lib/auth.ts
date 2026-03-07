/**
 * Magic-link authentication helpers.
 *
 * Flow:
 * 1. User enters email on /login
 * 2. We generate a token, store it, email a magic link
 * 3. User clicks link → /auth/verify?token=...
 * 4. We validate the token, create a session, set a cookie
 * 5. Subsequent requests check the session cookie
 */

import { sqlite } from "https://esm.town/v/std/sqlite/main.ts";
import { email as sendEmail } from "https://esm.town/v/std/email";
import { type UserV2, getUserByEmailV2 } from "../db/schema-v2.ts";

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
): Promise<{ success: boolean; error?: string }> {
  // Search by exact match first, then by LIKE for RFC 5322 formatted addresses
  // (e.g. "Paul Kinlan <paulkinlan@google.com>")
  let user = await getUserByEmailV2(userEmail);
  if (!user) {
    // Try matching the email portion inside angle brackets
    const result = await sqlite.execute({
      sql: `SELECT * FROM users WHERE email LIKE ? COLLATE NOCASE`,
      args: [`%<${userEmail.toLowerCase()}>%`],
    });
    if (result.rows.length > 0) {
      const row = result.rows[0] as Record<string, unknown>;
      user = {
        id: row.id as number,
        email: row.email as string,
        name: row.name as string | null,
        status: (row.status as "pending_verification" | "verified") || "verified",
        volume_slug: row.volume_slug as string | null,
        volume_id: row.volume_id as string | null,
        volume_region: (row.volume_region as string) || "ord",
        sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
        sandbox_id: (row.sandbox_id as string) || null,
        created_at: row.created_at as string,
        updated_at: row.updated_at as string,
      };
    }
  }

  if (!user) {
    // Don't reveal whether the email exists — just silently succeed
    return { success: true };
  }

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 min

  await sqlite.execute({
    sql: `INSERT INTO magic_tokens (user_id, token, expires_at) VALUES (?, ?, ?)`,
    args: [user.id, token, expiresAt],
  });

  // Extract the bare email address for sending (handles "Name <email>" format)
  const bareEmail = extractEmail(user.email);
  const magicUrl = `${baseUrl}/auth/verify?token=${token}`;

  try {
    await sendEmail({
      to: bareEmail,
      subject: "Sign in to Email Agent",
      replyTo: "memory-do@valtown.email",
      text: `Click here to sign in to your Email Agent dashboard:\n\n${magicUrl}\n\nThis link expires in 15 minutes.\n\nIf you didn't request this, just ignore this email.`,
      html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">📧 Email Agent</h2>
  <p>Click the button below to sign in to your dashboard:</p>
  <a href="${magicUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; margin: 16px 0;">Sign In</a>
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

/**
 * Extract a bare email address from an RFC 5322 formatted string.
 * e.g. "Paul Kinlan <paulkinlan@google.com>" → "paulkinlan@google.com"
 * e.g. "paulkinlan@google.com" → "paulkinlan@google.com"
 */
export function extractEmail(raw: string): string {
  const match = raw.match(/<([^>]+)>/);
  if (match) return match[1].trim().toLowerCase();
  return raw.trim().toLowerCase();
}

/** Verify a magic link token and create a session. Returns a session token or null. */
export async function verifyMagicToken(
  token: string,
): Promise<{ sessionToken: string; user: UserV2 } | null> {
  const now = new Date().toISOString();

  const result = await sqlite.execute({
    sql: `SELECT mt.*, u.* FROM magic_tokens mt
          JOIN users u ON mt.user_id = u.id
          WHERE mt.token = ? AND mt.used_at IS NULL AND mt.expires_at > ?`,
    args: [token, now],
  });

  if (result.rows.length === 0) return null;

  const row = result.rows[0] as Record<string, unknown>;
  const userId = row.user_id as number;

  // Mark token as used
  await sqlite.execute({
    sql: `UPDATE magic_tokens SET used_at = datetime('now') WHERE token = ?`,
    args: [token],
  });

  // Create session (30 days)
  const sessionToken = generateToken();
  const sessionExpires = new Date(
    Date.now() + 30 * 24 * 60 * 60 * 1000,
  ).toISOString();

  await sqlite.execute({
    sql: `INSERT INTO sessions (user_id, token, expires_at) VALUES (?, ?, ?)`,
    args: [userId, sessionToken, sessionExpires],
  });

  const user: UserV2 = {
    id: userId,
    email: row.email as string,
    name: row.name as string | null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: (row.is_admin as number) === 1,
    volume_slug: row.volume_slug as string | null,
    volume_id: row.volume_id as string | null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };

  return { sessionToken, user };
}

/** Get the authenticated user from a request's session cookie. Returns null if not authenticated. */
export async function getSessionUser(
  req: Request,
): Promise<UserV2 | null> {
  const cookieHeader = req.headers.get("cookie") || "";
  const match = cookieHeader.match(/session=([a-f0-9]+)/);
  if (!match) return null;

  const token = match[1];
  const now = new Date().toISOString();

  const result = await sqlite.execute({
    sql: `SELECT u.* FROM sessions s
          JOIN users u ON s.user_id = u.id
          WHERE s.token = ? AND s.expires_at > ?`,
    args: [token, now],
  });

  if (result.rows.length === 0) return null;

  const row = result.rows[0] as Record<string, unknown>;
  return {
    id: row.id as number,
    email: row.email as string,
    name: row.name as string | null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: (row.is_admin as number) === 1,
    volume_slug: row.volume_slug as string | null,
    volume_id: row.volume_id as string | null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/** Create a Set-Cookie header value for a session token. */
export function sessionCookie(token: string, maxAgeDays = 30): string {
  return `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeDays * 86400}`;
}

/** Create a Set-Cookie header that clears the session. */
export function clearSessionCookie(): string {
  return `session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** Clean up expired tokens and sessions. Call periodically. */
export async function cleanupExpiredAuth() {
  await sqlite.batch([
    {
      sql: `DELETE FROM magic_tokens WHERE expires_at < datetime('now')`,
    },
    {
      sql: `DELETE FROM sessions WHERE expires_at < datetime('now')`,
    },
    {
      sql: `DELETE FROM email_verification_tokens WHERE expires_at < datetime('now')`,
    },
  ]);
}
