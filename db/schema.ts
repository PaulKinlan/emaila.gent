/**
 * Database schema — PostgreSQL version for Deno Deploy.
 *
 * Migrated from SQLite (Val Town) to PostgreSQL.
 * Same thin routing/scheduling layer — user content lives on sandbox volumes.
 *
 * Tables: users, pending_emails, email_verification_tokens,
 *         scheduled_tasks, sandbox_executions, magic_tokens, sessions, email_dedup
 */

import sql from "./client.ts";

export async function initDatabase() {
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      status TEXT DEFAULT 'pending_verification',
      is_admin BOOLEAN DEFAULT FALSE,
      volume_slug TEXT UNIQUE,
      volume_id TEXT,
      volume_region TEXT DEFAULT 'ord',
      sandbox_snapshot TEXT DEFAULT 'agent-toolchain-v1',
      sandbox_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS pending_emails (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      subject TEXT,
      body TEXT NOT NULL,
      attachments_json TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      next_run_at TIMESTAMPTZ NOT NULL,
      schedule_description TEXT,
      is_recurring BOOLEAN DEFAULT FALSE,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS sandbox_executions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      trigger_type TEXT NOT NULL,
      trigger_id TEXT,
      status TEXT DEFAULT 'started',
      turns INTEGER,
      cost_usd REAL,
      elapsed_ms INTEGER,
      error_message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS magic_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS email_dedup (
      fingerprint TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      status TEXT DEFAULT 'processing'
    )
  `;

  // Create indexes (IF NOT EXISTS is implicit with CREATE INDEX ... ON ... if using DO blocks,
  // but simpler to just catch errors or use a migration tool. For now, use a safe approach.)
  const indexes = [
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    `CREATE INDEX IF NOT EXISTS idx_magic_tokens_token ON magic_tokens(token)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)`,
    `CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_token ON email_verification_tokens(token)`,
    `CREATE INDEX IF NOT EXISTS idx_pending_emails_user ON pending_emails(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(next_run_at) WHERE status = 'pending'`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user ON scheduled_tasks(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sandbox_executions_user ON sandbox_executions(user_id, created_at DESC)`,
  ];

  for (const idx of indexes) {
    await sql.unsafe(idx);
  }

  console.log("💾 Database schema initialized (PostgreSQL)");
}

// ============ HELPERS ============

/**
 * Extract a bare email address from an RFC 5322 formatted string.
 * e.g. "Paul Kinlan <paulkinlan@google.com>" → "paulkinlan@google.com"
 */
export function extractEmail(raw: string): string {
  const match = raw.match(/<([^>]+)>/);
  if (match) return match[1].trim().toLowerCase();
  return raw.trim().toLowerCase();
}

/**
 * Extract the display name from an RFC 5322 formatted string.
 */
function extractName(raw: string): string | null {
  const match = raw.match(/^(.+?)\s*<[^>]+>$/);
  if (match) return match[1].trim();
  return null;
}

// ============ USER TYPES & QUERIES ============

export interface UserV2 {
  id: number;
  email: string;
  name: string | null;
  status: "pending_verification" | "verified";
  is_admin: boolean;
  volume_slug: string | null;
  volume_id: string | null;
  volume_region: string;
  sandbox_snapshot: string;
  sandbox_id: string | null;
  created_at: string;
  updated_at: string;
}

function rowToUser(row: Record<string, unknown>): UserV2 {
  return {
    id: row.id as number,
    email: row.email as string,
    name: (row.name as string) || null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: row.is_admin === true,
    volume_slug: (row.volume_slug as string) || null,
    volume_id: (row.volume_id as string) || null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Get or create a user. New users start as 'pending_verification'.
 */
export async function getOrCreateUserV2(
  rawEmail: string,
  name?: string,
): Promise<{ user: UserV2; isNew: boolean }> {
  const bareEmail = extractEmail(rawEmail);
  const derivedName = name || extractName(rawEmail);

  const existing = await sql`SELECT * FROM users WHERE email = ${bareEmail}`;

  if (existing.length > 0) {
    const row = existing[0];
    if (derivedName && row.name !== derivedName) {
      await sql`UPDATE users SET name = ${derivedName}, updated_at = NOW() WHERE id = ${row.id}`;
    }
    return { user: rowToUser(row), isNew: false };
  }

  const result = await sql`
    INSERT INTO users (email, name, status)
    VALUES (${bareEmail}, ${derivedName || null}, 'pending_verification')
    RETURNING *
  `;

  return { user: rowToUser(result[0]), isNew: true };
}

export async function verifyUser(userId: number) {
  await sql`UPDATE users SET status = 'verified', updated_at = NOW() WHERE id = ${userId}`;
}

export async function getUserV2(userId: number): Promise<UserV2 | undefined> {
  const result = await sql`SELECT * FROM users WHERE id = ${userId}`;
  if (result.length === 0) return undefined;
  return rowToUser(result[0]);
}

export async function getUserByEmailV2(email: string): Promise<UserV2 | undefined> {
  const result = await sql`SELECT * FROM users WHERE email = ${email.toLowerCase()}`;
  if (result.length === 0) return undefined;
  return rowToUser(result[0]);
}

export async function updateUserVolume(
  userId: number,
  volumeSlug: string,
  volumeId: string,
  region: string,
) {
  await sql`
    UPDATE users
    SET volume_slug = ${volumeSlug}, volume_id = ${volumeId},
        volume_region = ${region}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

export async function updateUserSandboxId(
  userId: number,
  sandboxId: string | null,
) {
  await sql`
    UPDATE users SET sandbox_id = ${sandboxId}, updated_at = NOW() WHERE id = ${userId}
  `;
}

// ============ PENDING EMAIL QUERIES ============

export interface PendingEmail {
  id: number;
  user_id: number;
  subject: string | null;
  body: string;
  attachments_json: string | null;
  created_at: string;
}

export async function storePendingEmail(opts: {
  userId: number;
  subject: string | null;
  body: string;
  attachmentsJson?: string;
}): Promise<number> {
  const result = await sql`
    INSERT INTO pending_emails (user_id, subject, body, attachments_json)
    VALUES (${opts.userId}, ${opts.subject}, ${opts.body}, ${opts.attachmentsJson || null})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function getPendingEmails(userId: number): Promise<PendingEmail[]> {
  const rows = await sql`
    SELECT * FROM pending_emails WHERE user_id = ${userId} ORDER BY created_at ASC
  `;
  return rows.map((row) => ({
    id: row.id as number,
    user_id: row.user_id as number,
    subject: (row.subject as string) || null,
    body: row.body as string,
    attachments_json: (row.attachments_json as string) || null,
    created_at: String(row.created_at),
  }));
}

export async function deletePendingEmails(userId: number) {
  await sql`DELETE FROM pending_emails WHERE user_id = ${userId}`;
}

// ============ EMAIL VERIFICATION TOKEN QUERIES ============

export async function createEmailVerificationToken(userId: number): Promise<string> {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  const token = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  await sql`
    INSERT INTO email_verification_tokens (user_id, token, expires_at)
    VALUES (${userId}, ${token}, ${expiresAt})
  `;

  return token;
}

export async function verifyEmailToken(token: string): Promise<number | null> {
  const result = await sql`
    SELECT * FROM email_verification_tokens
    WHERE token = ${token} AND used_at IS NULL AND expires_at > NOW()
  `;

  if (result.length === 0) return null;

  const userId = result[0].user_id as number;

  await sql`
    UPDATE email_verification_tokens SET used_at = NOW() WHERE token = ${token}
  `;

  return userId;
}

// ============ SCHEDULED TASK QUERIES ============

export interface ScheduledTask {
  id: number;
  user_id: number;
  title: string;
  description: string;
  next_run_at: string;
  schedule_description: string | null;
  is_recurring: boolean;
  status: string;
  created_at: string;
  updated_at: string;
}

export async function addScheduledTask(opts: {
  userId: number;
  title: string;
  description: string;
  nextRunAt: string;
  scheduleDescription?: string;
  isRecurring?: boolean;
}): Promise<number> {
  const result = await sql`
    INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring)
    VALUES (${opts.userId}, ${opts.title}, ${opts.description}, ${opts.nextRunAt},
            ${opts.scheduleDescription || null}, ${opts.isRecurring ?? false})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function getScheduledTasksDue(): Promise<
  (ScheduledTask & { user_email: string; user_name: string | null; volume_slug: string | null })[]
> {
  const rows = await sql`
    SELECT st.*, u.email as user_email, u.name as user_name, u.volume_slug
    FROM scheduled_tasks st
    JOIN users u ON st.user_id = u.id
    WHERE st.status = 'pending' AND st.next_run_at <= NOW()
    ORDER BY st.next_run_at ASC
    LIMIT 20
  `;
  return rows.map((row) => ({
    id: row.id as number,
    user_id: row.user_id as number,
    title: row.title as string,
    description: row.description as string,
    next_run_at: String(row.next_run_at),
    schedule_description: (row.schedule_description as string) || null,
    is_recurring: row.is_recurring === true,
    status: row.status as string,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    user_email: row.user_email as string,
    user_name: (row.user_name as string) || null,
    volume_slug: (row.volume_slug as string) || null,
  }));
}

export async function updateScheduledTaskStatus(taskId: number, status: string) {
  await sql`UPDATE scheduled_tasks SET status = ${status}, updated_at = NOW() WHERE id = ${taskId}`;
}

export async function rescheduleTask(taskId: number, nextRunAt: string) {
  await sql`
    UPDATE scheduled_tasks SET status = 'pending', next_run_at = ${nextRunAt}, updated_at = NOW()
    WHERE id = ${taskId}
  `;
}

// ============ SANDBOX EXECUTION LOG ============

export async function logSandboxExecution(opts: {
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin";
  triggerId?: string;
}): Promise<number> {
  const result = await sql`
    INSERT INTO sandbox_executions (user_id, trigger_type, trigger_id)
    VALUES (${opts.userId}, ${opts.triggerType}, ${opts.triggerId || null})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function completeSandboxExecution(
  executionId: number,
  result: {
    status: "success" | "failure" | "timeout";
    turns?: number;
    costUsd?: number;
    elapsedMs?: number;
    errorMessage?: string;
  },
) {
  await sql`
    UPDATE sandbox_executions
    SET status = ${result.status},
        turns = ${result.turns ?? null},
        cost_usd = ${result.costUsd ?? null},
        elapsed_ms = ${result.elapsedMs ?? null},
        error_message = ${result.errorMessage ?? null},
        completed_at = NOW()
    WHERE id = ${executionId}
  `;
}

// ============ EMAIL DEDUP ============

/**
 * Check/claim a fingerprint for deduplication.
 * Returns true if this email should be processed (first time seen).
 */
export async function claimEmailProcessing(fingerprint: string): Promise<boolean> {
  // Clean up old entries (older than 1 hour)
  await sql`DELETE FROM email_dedup WHERE created_at < NOW() - INTERVAL '1 hour'`;

  // Try to insert — if fingerprint already exists, this is a duplicate
  try {
    await sql`INSERT INTO email_dedup (fingerprint) VALUES (${fingerprint})`;
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.includes("unique") || errMsg.includes("duplicate") || errMsg.includes("23505")) {
      return false;
    }
    console.warn(`⚠️ Dedup check error (allowing processing): ${errMsg}`);
    return true;
  }
}
