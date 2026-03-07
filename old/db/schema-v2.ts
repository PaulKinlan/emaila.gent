/**
 * Database schema v2 — Simplified for sandbox-based architecture.
 *
 * With user state living on persistent volumes (memories, todos, ideas as files),
 * SQLite becomes a thin routing/scheduling layer:
 *
 * - **users**: email → user mapping + volume tracking
 * - **scheduled_tasks**: lightweight polling table for the task runner interval
 *
 * The heavy lifting (entries, FTS, entry_links, attachments) is replaced by
 * the filesystem on each user's Deno Sandbox volume, managed by Claude directly.
 */

import { sqlite } from "https://esm.town/v/std/sqlite/main.ts";

export async function initDatabaseV2() {
  // Core tables
  await sqlite.batch([
    // Users — each unique sender email, with their sandbox volume info
    {
      sql: `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        status TEXT DEFAULT 'pending_verification',
        volume_slug TEXT UNIQUE,
        volume_id TEXT,
        volume_region TEXT DEFAULT 'ord',
        sandbox_snapshot TEXT DEFAULT 'agent-toolchain-v1',
        sandbox_id TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`,
    },

    // Pending emails — stored before the user has verified their email address
    {
      sql: `CREATE TABLE IF NOT EXISTS pending_emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        attachments_json TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Email verification tokens — separate from web login magic tokens
    {
      sql: `CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Scheduled tasks — just enough for the task runner to poll.
    {
      sql: `CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        next_run_at TEXT NOT NULL,
        schedule_description TEXT,
        is_recurring INTEGER DEFAULT 0,
        status TEXT DEFAULT 'pending',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Sandbox execution log — track every sandbox boot for cost/debugging
    {
      sql: `CREATE TABLE IF NOT EXISTS sandbox_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        trigger_type TEXT NOT NULL,
        trigger_id TEXT,
        status TEXT DEFAULT 'started',
        turns INTEGER,
        cost_usd REAL,
        elapsed_ms INTEGER,
        error_message TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        completed_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Magic link tokens for passwordless login
    {
      sql: `CREATE TABLE IF NOT EXISTS magic_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Sessions for authenticated users
    {
      sql: `CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`,
    },

    // Indexes
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_magic_tokens_token ON magic_tokens(token)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_token ON email_verification_tokens(token)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_pending_emails_user ON pending_emails(user_id)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
            ON scheduled_tasks(next_run_at)
            WHERE status = 'pending'`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user
            ON scheduled_tasks(user_id)`,
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_sandbox_executions_user
            ON sandbox_executions(user_id, created_at DESC)`,
    },
  ]);

  // Migrate existing users table: add v2 columns if they don't exist.
  // SQLite doesn't have ADD COLUMN IF NOT EXISTS, so we catch errors.
  const newColumns = [
    { name: "status", def: "TEXT DEFAULT 'verified'" }, // existing users default to verified
    { name: "is_admin", def: "INTEGER DEFAULT 0" },
    { name: "volume_slug", def: "TEXT" },
    { name: "volume_id", def: "TEXT" },
    { name: "volume_region", def: "TEXT DEFAULT 'ord'" },
    { name: "sandbox_snapshot", def: "TEXT DEFAULT 'agent-toolchain-v1'" },
    { name: "sandbox_id", def: "TEXT" },
    { name: "updated_at", def: "TEXT DEFAULT (datetime('now'))" },
  ];
  for (const col of newColumns) {
    try {
      await sqlite.execute({
        sql: `ALTER TABLE users ADD COLUMN ${col.name} ${col.def}`,
        args: [],
      });
      console.log(`  ✅ Added column users.${col.name}`);
    } catch {
      // Column already exists — that's fine
    }
  }

  console.log("💾 Database schema v2 initialized");
}

// ============ HELPERS ============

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

/**
 * Extract the display name from an RFC 5322 formatted string.
 * e.g. "Paul Kinlan <paulkinlan@google.com>" → "Paul Kinlan"
 * e.g. "paulkinlan@google.com" → null
 */
function extractName(raw: string): string | null {
  const match = raw.match(/^(.+?)\s*<[^>]+>$/);
  if (match) return match[1].trim();
  return null;
}

// ============ USER QUERIES ============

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

/**
 * Get or create a user. New users start as 'pending_verification'.
 * Returns { user, isNew } so callers can decide whether to send verification.
 */
export async function getOrCreateUserV2(
  rawEmail: string,
  name?: string,
): Promise<{ user: UserV2; isNew: boolean }> {
  // Normalize: extract bare email from "Name <email>" format
  const bareEmail = extractEmail(rawEmail);
  const derivedName = name || extractName(rawEmail);

  const existing = await sqlite.execute({
    sql: `SELECT * FROM users WHERE email = ?`,
    args: [bareEmail],
  });

  if (existing.rows.length > 0) {
    const row = existing.rows[0] as Record<string, unknown>;
    if (derivedName && row.name !== derivedName) {
      await sqlite.execute({
        sql: `UPDATE users SET name = ?, updated_at = datetime('now') WHERE id = ?`,
        args: [derivedName, row.id as number],
      });
    }
    return { user: parseUserRow(row), isNew: false };
  }

  const result = await sqlite.execute({
    sql: `INSERT INTO users (email, name, status) VALUES (?, ?, 'pending_verification')`,
    args: [bareEmail, derivedName || null],
  });

  return {
    user: {
      id: Number(result.lastInsertRowid),
      email: bareEmail,
      name: derivedName || null,
      status: "pending_verification",
      is_admin: false,
      volume_slug: null,
      volume_id: null,
      volume_region: "ord",
      sandbox_snapshot: "agent-toolchain-v1",
      sandbox_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    isNew: true,
  };
}

/** Mark a user as verified. */
export async function verifyUser(userId: number) {
  await sqlite.execute({
    sql: `UPDATE users SET status = 'verified', updated_at = datetime('now') WHERE id = ?`,
    args: [userId],
  });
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

/** Store an email for later processing (pre-verification). */
export async function storePendingEmail(opts: {
  userId: number;
  subject: string | null;
  body: string;
  attachmentsJson?: string;
}): Promise<number> {
  const result = await sqlite.execute({
    sql: `INSERT INTO pending_emails (user_id, subject, body, attachments_json) VALUES (?, ?, ?, ?)`,
    args: [opts.userId, opts.subject, opts.body, opts.attachmentsJson || null],
  });
  return Number(result.lastInsertRowid);
}

/** Get all pending emails for a user. */
export async function getPendingEmails(userId: number): Promise<PendingEmail[]> {
  const result = await sqlite.execute({
    sql: `SELECT * FROM pending_emails WHERE user_id = ? ORDER BY created_at ASC`,
    args: [userId],
  });
  return (result.rows as Record<string, unknown>[]).map((row) => ({
    id: row.id as number,
    user_id: row.user_id as number,
    subject: row.subject as string | null,
    body: row.body as string,
    attachments_json: row.attachments_json as string | null,
    created_at: row.created_at as string,
  }));
}

/** Delete all pending emails for a user (after they've been processed). */
export async function deletePendingEmails(userId: number) {
  await sqlite.execute({
    sql: `DELETE FROM pending_emails WHERE user_id = ?`,
    args: [userId],
  });
}

// ============ EMAIL VERIFICATION TOKEN QUERIES ============

/** Create an email verification token. Returns the token string. */
export async function createEmailVerificationToken(userId: number): Promise<string> {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  const token = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours

  await sqlite.execute({
    sql: `INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES (?, ?, ?)`,
    args: [userId, token, expiresAt],
  });

  return token;
}

/** Verify an email verification token. Returns the user ID if valid, null otherwise. */
export async function verifyEmailToken(token: string): Promise<number | null> {
  const now = new Date().toISOString();

  const result = await sqlite.execute({
    sql: `SELECT * FROM email_verification_tokens
          WHERE token = ? AND used_at IS NULL AND expires_at > ?`,
    args: [token, now],
  });

  if (result.rows.length === 0) return null;

  const row = result.rows[0] as Record<string, unknown>;
  const userId = row.user_id as number;

  // Mark token as used
  await sqlite.execute({
    sql: `UPDATE email_verification_tokens SET used_at = datetime('now') WHERE token = ?`,
    args: [token],
  });

  return userId;
}

export async function getUserV2(userId: number): Promise<UserV2 | undefined> {
  const result = await sqlite.execute({
    sql: `SELECT * FROM users WHERE id = ?`,
    args: [userId],
  });
  if (result.rows.length === 0) return undefined;
  return parseUserRow(result.rows[0] as Record<string, unknown>);
}

export async function getUserByEmailV2(email: string): Promise<UserV2 | undefined> {
  const result = await sqlite.execute({
    sql: `SELECT * FROM users WHERE email = ?`,
    args: [email.toLowerCase()],
  });
  if (result.rows.length === 0) return undefined;
  return parseUserRow(result.rows[0] as Record<string, unknown>);
}

export async function updateUserVolume(
  userId: number,
  volumeSlug: string,
  volumeId: string,
  region: string,
) {
  await sqlite.execute({
    sql: `UPDATE users SET volume_slug = ?, volume_id = ?, volume_region = ?, updated_at = datetime('now') WHERE id = ?`,
    args: [volumeSlug, volumeId, region, userId],
  });
}

export async function updateUserSandboxId(
  userId: number,
  sandboxId: string | null,
) {
  await sqlite.execute({
    sql: `UPDATE users SET sandbox_id = ?, updated_at = datetime('now') WHERE id = ?`,
    args: [sandboxId, userId],
  });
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
  const result = await sqlite.execute({
    sql: `INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      opts.userId,
      opts.title,
      opts.description,
      opts.nextRunAt,
      opts.scheduleDescription || null,
      opts.isRecurring ? 1 : 0,
    ],
  });
  return Number(result.lastInsertRowid);
}

export async function getScheduledTasksDue(): Promise<
  (ScheduledTask & { user_email: string; user_name: string | null; volume_slug: string | null })[
  ]
> {
  const now = new Date().toISOString().replace("T", " ").replace("Z", "");
  const result = await sqlite.execute({
    sql: `SELECT st.*, u.email as user_email, u.name as user_name, u.volume_slug
          FROM scheduled_tasks st
          JOIN users u ON st.user_id = u.id
          WHERE st.status = 'pending'
          AND REPLACE(REPLACE(st.next_run_at, 'T', ' '), 'Z', '') <= ?
          ORDER BY st.next_run_at ASC
          LIMIT 20`,
    args: [now],
  });
  return (result.rows as Record<string, unknown>[]).map((row) => ({
    ...parseScheduledTaskRow(row),
    user_email: row.user_email as string,
    user_name: row.user_name as string | null,
    volume_slug: row.volume_slug as string | null,
  }));
}

export async function updateScheduledTaskStatus(
  taskId: number,
  status: string,
) {
  await sqlite.execute({
    sql: `UPDATE scheduled_tasks SET status = ?, updated_at = datetime('now') WHERE id = ?`,
    args: [status, taskId],
  });
}

export async function rescheduleTask(taskId: number, nextRunAt: string) {
  await sqlite.execute({
    sql: `UPDATE scheduled_tasks SET status = 'pending', next_run_at = ?, updated_at = datetime('now') WHERE id = ?`,
    args: [nextRunAt, taskId],
  });
}

// ============ SANDBOX EXECUTION LOG ============

export async function logSandboxExecution(opts: {
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin";
  triggerId?: string;
}): Promise<number> {
  const result = await sqlite.execute({
    sql: `INSERT INTO sandbox_executions (user_id, trigger_type, trigger_id)
          VALUES (?, ?, ?)`,
    args: [opts.userId, opts.triggerType, opts.triggerId || null],
  });
  return Number(result.lastInsertRowid);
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
  await sqlite.execute({
    sql: `UPDATE sandbox_executions
          SET status = ?, turns = ?, cost_usd = ?, elapsed_ms = ?, error_message = ?, completed_at = datetime('now')
          WHERE id = ?`,
    args: [
      result.status,
      result.turns || null,
      result.costUsd || null,
      result.elapsedMs || null,
      result.errorMessage || null,
      executionId,
    ],
  });
}

// ============ HELPERS ============

function parseUserRow(row: Record<string, unknown>): UserV2 {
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

function parseScheduledTaskRow(row: Record<string, unknown>): ScheduledTask {
  return {
    id: row.id as number,
    user_id: row.user_id as number,
    title: row.title as string,
    description: row.description as string,
    next_run_at: row.next_run_at as string,
    schedule_description: row.schedule_description as string | null,
    is_recurring: (row.is_recurring as number) === 1,
    status: row.status as string,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}
