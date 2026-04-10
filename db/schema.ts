/**
 * Database schema — PostgreSQL version for Deno Deploy.
 *
 * Migrated from SQLite (Val Town) to PostgreSQL.
 * Same thin routing/scheduling layer — user content lives on sandbox volumes.
 *
 * Tables: users, pending_emails, email_verification_tokens,
 *         scheduled_tasks, sandbox_executions, magic_tokens, sessions, email_dedup,
 *         agent_webhooks
 */

import sql from "./client.ts";

// Current schema version — bump this when adding new migrations.
const SCHEMA_VERSION = 13;

// Module-level flag: skip DB checks after first successful init (per-isolate).
// Resets naturally when Deno Deploy recycles the isolate.
let dbInitialized = false;

export async function initDatabase() {
  if (dbInitialized) {
    console.log("💾 initDatabase: already initialized (skipping)");
    return;
  }
  console.log("💾 initDatabase: checking schema version...");
  // Bootstrap the version tracking table (this one CREATE is unavoidable).
  const schemaStart = Date.now();
  await sql`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  console.log(
    `💾 initDatabase: schema_version table ensured in ${
      Date.now() - schemaStart
    }ms`,
  );

  // Check current version — skip full migration if already up to date.
  const [row] =
    await sql`SELECT MAX(version) AS current_version FROM schema_version`;
  const currentVersion = row?.current_version as number | null;
  console.log(
    `💾 initDatabase: current schema version=${currentVersion}, target=${SCHEMA_VERSION}`,
  );

  if (currentVersion !== null && currentVersion >= SCHEMA_VERSION) {
    dbInitialized = true;
    console.log("💾 initDatabase: schema up to date, no migration needed");
    return;
  }

  // Run the entire migration in a single transaction so that:
  // 1. All queries use the same pool connection (sql.begin pins to one)
  // 2. pg_advisory_xact_lock auto-releases when the transaction ends
  // 3. SET LOCAL auto-reverts when the transaction ends
  // Without this, each `sql` call could hit a different pool connection,
  // meaning the advisory lock, SET, and migration queries wouldn't share state.
  await sql.begin(async (tx) => {
    // Serialize concurrent callers with a transaction-scoped advisory lock.
    await tx`SELECT pg_advisory_xact_lock(8675309)`;

    // Re-check after acquiring lock (another instance may have already migrated).
    const [recheck] =
      await tx`SELECT MAX(version) AS current_version FROM schema_version`;
    const recheckedVersion = recheck?.current_version as number | null;
    if (recheckedVersion !== null && recheckedVersion >= SCHEMA_VERSION) {
      dbInitialized = true;
      return;
    }

    // Suppress PostgreSQL NOTICE messages ("already exists, skipping") during
    // migration — they clutter logs and make real errors hard to find.
    // SET LOCAL is transaction-scoped: automatically reverts on commit/rollback.
    await tx`SET LOCAL client_min_messages = 'WARNING'`;

    await migrateSchema(tx);

    // Record this version (each version gets its own row for history).
    await tx`
      INSERT INTO schema_version (version) VALUES (${SCHEMA_VERSION})
      ON CONFLICT (version) DO NOTHING
    `;

    console.log(
      "💾 Database schema initialized (PostgreSQL) — version",
      SCHEMA_VERSION,
    );
    dbInitialized = true;
  });
}

async function migrateSchema(tx: typeof sql) {
  await tx`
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

  await tx`
    CREATE TABLE IF NOT EXISTS pending_emails (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      subject TEXT,
      body TEXT NOT NULL,
      attachments_json TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await tx`
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await tx`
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

  await tx`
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

  await tx`
    CREATE TABLE IF NOT EXISTS magic_tokens (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await tx`
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  await tx`
    CREATE TABLE IF NOT EXISTS email_dedup (
      fingerprint TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      status TEXT DEFAULT 'processing'
    )
  `;

  // Agents table — each user can have multiple agents, one per @emaila.gent address
  await tx`
    CREATE TABLE IF NOT EXISTS agents (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      agent_address TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      is_default BOOLEAN DEFAULT FALSE,
      volume_slug TEXT UNIQUE,
      volume_id TEXT,
      volume_region TEXT DEFAULT 'ord',
      sandbox_snapshot TEXT DEFAULT 'agent-toolchain-v1',
      sandbox_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, agent_address)
    )
  `;

  // V9: Voice intake rate-limiting log (tracks Haiku calls for rate + spend limiting)
  await tx`
    CREATE TABLE IF NOT EXISTS voice_intake_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      cost_usd REAL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await tx`CREATE INDEX IF NOT EXISTS idx_voice_intake_user_time ON voice_intake_log (user_id, created_at)`;

  // V13: Agent webhooks — external services POST to trigger agent executions
  await tx`
    CREATE TABLE IF NOT EXISTS agent_webhooks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      agent_id INTEGER NOT NULL REFERENCES agents(id),
      name TEXT NOT NULL,
      token TEXT UNIQUE NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      last_triggered_at TIMESTAMPTZ,
      trigger_count INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  // Note: token already has a UNIQUE constraint which creates an implicit index
  await tx`CREATE INDEX IF NOT EXISTS idx_agent_webhooks_agent ON agent_webhooks(agent_id)`;

  // Add agent_id columns to existing tables (nullable for backward compat)
  // NOTE: Do NOT wrap these in try/catch — in PostgreSQL, a failed statement
  // inside a transaction aborts the entire transaction. JavaScript catch does
  // NOT fix the PG transaction state, so all subsequent queries silently fail.
  // ADD COLUMN IF NOT EXISTS is inherently safe and never throws.
  await tx`ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`;
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`;
  await tx`ALTER TABLE pending_emails ADD COLUMN IF NOT EXISTS agent_address TEXT DEFAULT 'agent@emaila.gent'`;
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS log_output TEXT`;
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS rate_limit_per_hour INTEGER`;
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS max_agents INTEGER`;
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_spend_limit_usd REAL DEFAULT 5.0`;
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS execution_timeout_seconds INTEGER`;
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS max_turns_per_execution INTEGER`;

  // V11: Custom API key per user (admin-set, falls back to ANTHROPIC_API_KEY env var)
  await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_anthropic_api_key TEXT`;
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS task_title TEXT`;
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS task_description TEXT`;

  // V8: Worker state columns on agents table
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS worker_pid INTEGER`;
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS worker_status TEXT DEFAULT 'idle'`;
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS worker_session_id TEXT`;
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS worker_started_at TIMESTAMPTZ`;
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS worker_last_heartbeat_at TIMESTAMPTZ`;
  // V8: Execution tracking columns
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS sandbox_id TEXT`;
  await tx`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS stop_reason TEXT`;

  // Backfill worker_status for existing agents
  await tx`UPDATE agents SET worker_status = 'idle' WHERE worker_status IS NULL`;

  // V11: Sandbox snapshot management
  await tx`
    CREATE TABLE IF NOT EXISTS sandbox_snapshots (
      id SERIAL PRIMARY KEY,
      snapshot_slug TEXT UNIQUE NOT NULL,
      snapshot_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'creating',
      is_default BOOLEAN DEFAULT FALSE,
      install_script TEXT,
      region TEXT DEFAULT 'ord',
      created_by_email TEXT,
      staging_volume_slug TEXT,
      staging_sandbox_id TEXT,
      error_message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      finalized_at TIMESTAMPTZ
    )
  `;

  // V11: System-wide configuration key-value store
  await tx`
    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // V12: Agent template column
  await tx`ALTER TABLE agents ADD COLUMN IF NOT EXISTS template TEXT`;

  // V7: Update all verified accounts with new default timeout (1200s/20min) and max turns (100)
  // Only update rows that actually need bumping to avoid unnecessary writes
  await tx`
    UPDATE users
    SET execution_timeout_seconds = GREATEST(COALESCE(execution_timeout_seconds, 0), 1200),
        max_turns_per_execution = GREATEST(COALESCE(max_turns_per_execution, 0), 100),
        updated_at = NOW()
    WHERE status = 'verified'
      AND (COALESCE(execution_timeout_seconds, 0) < 1200
           OR COALESCE(max_turns_per_execution, 0) < 100)
  `;

  // V10: Migrate ALL remaining user volume/sandbox data into agents table
  // before dropping the columns. Run unconditionally — migrateUsersToAgents()
  // is idempotent (INSERT ... ON CONFLICT DO NOTHING) and guards against
  // already-dropped columns via information_schema check.
  await migrateUsersToAgents(tx);

  // V10: Drop legacy volume/sandbox columns from users table.
  // These have been migrated to the agents table and are no longer used.
  await tx`ALTER TABLE users DROP COLUMN IF EXISTS volume_slug`;
  await tx`ALTER TABLE users DROP COLUMN IF EXISTS volume_id`;
  await tx`ALTER TABLE users DROP COLUMN IF EXISTS volume_region`;
  await tx`ALTER TABLE users DROP COLUMN IF EXISTS sandbox_snapshot`;
  await tx`ALTER TABLE users DROP COLUMN IF EXISTS sandbox_id`;

  // Create indexes
  const indexes = [
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    `CREATE INDEX IF NOT EXISTS idx_magic_tokens_token ON magic_tokens(token)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)`,
    `CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_token ON email_verification_tokens(token)`,
    `CREATE INDEX IF NOT EXISTS idx_pending_emails_user ON pending_emails(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(next_run_at) WHERE status = 'pending'`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user ON scheduled_tasks(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sandbox_executions_user ON sandbox_executions(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_agents_user ON agents(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_agents_address ON agents(agent_address)`,
    `CREATE INDEX IF NOT EXISTS idx_agents_worker_status ON agents(worker_status) WHERE worker_status IN ('starting', 'running', 'stopping')`,
    `CREATE INDEX IF NOT EXISTS idx_sandbox_executions_active ON sandbox_executions(status) WHERE status IN ('queued', 'started', 'running')`,
    `CREATE INDEX IF NOT EXISTS idx_sandbox_executions_completed ON sandbox_executions(completed_at) WHERE completed_at IS NOT NULL`,
    // V11: Ensure only one default snapshot (partial unique index)
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_snapshots_default ON sandbox_snapshots (is_default) WHERE is_default = TRUE`,
  ];

  for (const idx of indexes) {
    await tx.unsafe(idx);
  }
}

// ============ MIGRATION: Users → Agents ============

/**
 * Migrate existing users with volume data into the agents table.
 * Idempotent — only creates agent rows that don't already exist.
 */
async function migrateUsersToAgents(tx: typeof sql) {
  // Guard: skip if legacy columns have already been dropped (v10+)
  const [{ col_exists }] = await tx`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'volume_slug'
    ) AS col_exists
  `;
  if (!col_exists) {
    console.log(
      `🔄 migrateUsersToAgents: legacy columns already dropped, skipping`,
    );
    return;
  }

  const usersWithVolumes = await tx`
    SELECT id, volume_slug, volume_id, volume_region, sandbox_snapshot, sandbox_id
    FROM users
    WHERE volume_slug IS NOT NULL
  `;

  for (const u of usersWithVolumes) {
    const insertedAgents = await tx`
      INSERT INTO agents (user_id, agent_address, agent_name, is_default, volume_slug, volume_id, volume_region, sandbox_snapshot, sandbox_id)
      VALUES (${u.id}, 'agent@emaila.gent', 'Agent', true,
              ${u.volume_slug}, ${u.volume_id}, ${u.volume_region}, ${u.sandbox_snapshot}, ${u.sandbox_id})
      ON CONFLICT (user_id, agent_address) DO NOTHING
      RETURNING id
    `;
    if (insertedAgents.length > 0) {
      console.log(`🔄 Migrated user ${u.id} volume to agents table`);
    }
  }

  // Backfill agent_id on scheduled_tasks
  await tx`
    UPDATE scheduled_tasks st
    SET agent_id = a.id
    FROM agents a
    WHERE st.user_id = a.user_id AND a.is_default = true AND st.agent_id IS NULL
  `;

  // Backfill agent_id on sandbox_executions
  await tx`
    UPDATE sandbox_executions se
    SET agent_id = a.id
    FROM agents a
    WHERE se.user_id = a.user_id AND a.is_default = true AND se.agent_id IS NULL
  `;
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
  max_agents: number | null;
  rate_limit_per_hour: number | null;
  daily_spend_limit_usd: number | null;
  execution_timeout_seconds: number | null;
  max_turns_per_execution: number | null;
  custom_anthropic_api_key: string | null;
  created_at: string;
  updated_at: string;
}

export function rowToUser(row: Record<string, unknown>): UserV2 {
  return {
    id: row.id as number,
    email: row.email as string,
    name: (row.name as string) || null,
    status: (row.status as "pending_verification" | "verified") || "verified",
    is_admin: row.is_admin === true,
    max_agents: row.max_agents != null ? Number(row.max_agents) : null,
    rate_limit_per_hour: row.rate_limit_per_hour != null
      ? Number(row.rate_limit_per_hour)
      : null,
    daily_spend_limit_usd: row.daily_spend_limit_usd != null
      ? Number(row.daily_spend_limit_usd)
      : null,
    execution_timeout_seconds: row.execution_timeout_seconds != null
      ? Number(row.execution_timeout_seconds)
      : null,
    max_turns_per_execution: row.max_turns_per_execution != null
      ? Number(row.max_turns_per_execution)
      : null,
    custom_anthropic_api_key: (row.custom_anthropic_api_key as string) || null,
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

export async function getUserByEmailV2(
  email: string,
): Promise<UserV2 | undefined> {
  const result =
    await sql`SELECT * FROM users WHERE email = ${email.toLowerCase()}`;
  if (result.length === 0) return undefined;
  return rowToUser(result[0]);
}

/**
 * Update a user's per-hour email rate limit. Pass null to reset to default.
 */
export async function updateUserRateLimit(
  userId: number,
  rateLimitPerHour: number | null,
) {
  await sql`
    UPDATE users SET rate_limit_per_hour = ${rateLimitPerHour}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

/**
 * Update a user's daily spend limit in USD. Pass null to remove the limit.
 */
export async function updateUserDailySpendLimit(
  userId: number,
  dailySpendLimitUsd: number | null,
) {
  await sql`
    UPDATE users SET daily_spend_limit_usd = ${dailySpendLimitUsd}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

/**
 * Update a user's execution timeout in seconds. Pass null to reset to default.
 */
export async function updateUserExecutionTimeout(
  userId: number,
  timeoutSeconds: number | null,
) {
  await sql`
    UPDATE users SET execution_timeout_seconds = ${timeoutSeconds}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

/**
 * Update a user's max turns per execution. Pass null to reset to default.
 */
export async function updateUserMaxTurns(
  userId: number,
  maxTurns: number | null,
) {
  await sql`
    UPDATE users SET max_turns_per_execution = ${maxTurns}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

export async function updateUserMaxAgents(
  userId: number,
  maxAgents: number | null,
) {
  await sql`
    UPDATE users SET max_agents = ${maxAgents}, updated_at = NOW() WHERE id = ${userId}
  `;
}

/**
 * Update a user's custom Anthropic API key. Pass null to revert to system default.
 */
export async function updateUserCustomApiKey(
  userId: number,
  apiKey: string | null,
) {
  await sql`
    UPDATE users SET custom_anthropic_api_key = ${apiKey}, updated_at = NOW()
    WHERE id = ${userId}
  `;
}

/**
 * Get the effective Anthropic API key for a user.
 * Returns the per-user custom key if set, otherwise the system ANTHROPIC_API_KEY env var.
 */
export function getEffectiveApiKey(user: UserV2): string {
  return user.custom_anthropic_api_key || Deno.env.get("ANTHROPIC_API_KEY") ||
    "";
}

/**
 * Get the effective agent limit for a user.
 * Returns the per-user override if set, otherwise the system default.
 */
export function getEffectiveMaxAgents(
  user: { max_agents: number | null },
): number {
  return user.max_agents ?? MAX_AGENTS_PER_USER;
}

// ============ PENDING EMAIL QUERIES ============

export interface PendingEmail {
  id: number;
  user_id: number;
  subject: string | null;
  body: string;
  attachments_json: string | null;
  agent_address: string;
  created_at: string;
}

export async function storePendingEmail(opts: {
  userId: number;
  subject: string | null;
  body: string;
  attachmentsJson?: string;
  agentAddress?: string;
}): Promise<number> {
  const result = await sql`
    INSERT INTO pending_emails (user_id, subject, body, attachments_json, agent_address)
    VALUES (${opts.userId}, ${opts.subject}, ${opts.body}, ${
    opts.attachmentsJson || null
  }, ${opts.agentAddress || "agent@emaila.gent"})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function getPendingEmails(
  userId: number,
): Promise<PendingEmail[]> {
  const rows = await sql`
    SELECT * FROM pending_emails WHERE user_id = ${userId} ORDER BY created_at ASC
  `;
  return rows.map((row) => ({
    id: row.id as number,
    user_id: row.user_id as number,
    subject: (row.subject as string) || null,
    body: row.body as string,
    attachments_json: (row.attachments_json as string) || null,
    agent_address: (row.agent_address as string) || "agent@emaila.gent",
    created_at: String(row.created_at),
  }));
}

export async function deletePendingEmails(userId: number) {
  await sql`DELETE FROM pending_emails WHERE user_id = ${userId}`;
}

// ============ EMAIL VERIFICATION TOKEN QUERIES ============

export async function createEmailVerificationToken(
  userId: number,
): Promise<string> {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  const token = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  await sql`
    INSERT INTO email_verification_tokens (user_id, token, expires_at)
    VALUES (${userId}, ${token}, NOW() + INTERVAL '24 hours')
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
  agentId?: number;
}): Promise<number> {
  // Check for existing task with same title for this user+agent that is still active.
  // This prevents duplicate crons when the agent outputs the same schedule.json on every execution.
  const existing = await sql`
    SELECT id FROM scheduled_tasks
    WHERE user_id = ${opts.userId}
      AND agent_id ${
    opts.agentId != null ? sql`= ${opts.agentId}` : sql`IS NULL`
  }
      AND title = ${opts.title}
      AND status IN ('pending', 'running')
    LIMIT 1
  `;
  if (existing.length > 0) {
    // Update the existing task instead of creating a duplicate
    const existingId = existing[0].id as number;
    await sql`
      UPDATE scheduled_tasks
      SET description = ${opts.description},
          next_run_at = ${opts.nextRunAt},
          schedule_description = ${opts.scheduleDescription || null},
          is_recurring = ${opts.isRecurring ?? false},
          updated_at = NOW()
      WHERE id = ${existingId}
    `;
    console.log(
      `⏰ Deduplicated scheduled task "${opts.title}" (updated existing id=${existingId})`,
    );
    return existingId;
  }

  const result = await sql`
    INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring, agent_id)
    VALUES (${opts.userId}, ${opts.title}, ${opts.description}, ${opts.nextRunAt},
            ${opts.scheduleDescription || null}, ${
    opts.isRecurring ?? false
  }, ${opts.agentId ?? null})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function getScheduledTasksDue(): Promise<
  (ScheduledTask & {
    user_email: string;
    user_name: string | null;
    agent_id: number | null;
    agent_address: string | null;
    agent_name: string | null;
  })[]
> {
  // Atomically claim due tasks by setting status to 'running' in a single query.
  // This prevents concurrent cron invocations from picking up the same tasks.
  const rows = await sql`
    UPDATE scheduled_tasks
    SET status = 'running', updated_at = NOW()
    WHERE id IN (
      SELECT st.id FROM scheduled_tasks st
      WHERE st.status = 'pending' AND st.next_run_at <= NOW()
      ORDER BY st.next_run_at ASC
      LIMIT 20
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *,
      (SELECT email FROM users WHERE id = scheduled_tasks.user_id) as user_email,
      (SELECT name FROM users WHERE id = scheduled_tasks.user_id) as user_name,
      (SELECT agent_address FROM agents WHERE id = scheduled_tasks.agent_id) as agent_address,
      (SELECT agent_name FROM agents WHERE id = scheduled_tasks.agent_id) as agent_name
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
    agent_id: (row.agent_id as number) || null,
    agent_address: (row.agent_address as string) || null,
    agent_name: (row.agent_name as string) || null,
  }));
}

export async function updateScheduledTaskStatus(
  taskId: number,
  status: string,
) {
  await sql`UPDATE scheduled_tasks SET status = ${status}, updated_at = NOW() WHERE id = ${taskId}`;
}

/**
 * Reset tasks that have been stuck in 'running' for too long (e.g., crashed executions).
 * Only resets tasks that have no corresponding active sandbox execution, to avoid
 * resetting tasks that are legitimately still being processed in a batch.
 * Returns the number of tasks reset.
 */
export async function resetStaleRunningTasks(): Promise<number> {
  const result = await sql`
    UPDATE scheduled_tasks
    SET status = 'pending', updated_at = NOW(),
        next_run_at = NOW() + INTERVAL '15 minutes'
    WHERE status = 'running'
      AND updated_at < NOW() - INTERVAL '45 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM sandbox_executions se
        WHERE se.trigger_type = 'scheduled_task'
          AND se.trigger_id = scheduled_tasks.id::text
          AND se.status IN ('started', 'running')
      )
    RETURNING id
  `;
  return result.length;
}

export async function deleteScheduledTask(
  taskId: number,
  userId: number,
): Promise<boolean> {
  const result = await sql`
    DELETE FROM scheduled_tasks WHERE id = ${taskId} AND user_id = ${userId} RETURNING id
  `;
  return result.length > 0;
}

export async function deleteScheduledTaskAdmin(
  taskId: number,
): Promise<boolean> {
  const result = await sql`
    DELETE FROM scheduled_tasks WHERE id = ${taskId} RETURNING id
  `;
  return result.length > 0;
}

export async function retryScheduledTask(
  taskId: number,
  userId: number,
): Promise<"retried" | "not_retryable" | "not_found"> {
  const task = await sql`
    SELECT id, status FROM scheduled_tasks WHERE id = ${taskId} AND user_id = ${userId}
  `;
  if (task.length === 0) return "not_found";
  if (task[0].status !== "failed" && task[0].status !== "completed") {
    return "not_retryable";
  }
  await sql`
    UPDATE scheduled_tasks
    SET status = 'pending', next_run_at = NOW(), updated_at = NOW()
    WHERE id = ${taskId} AND user_id = ${userId}
  `;
  return "retried";
}

export async function rescheduleTask(taskId: number, nextRunAt: string) {
  // Ensure next_run_at is always in the future to prevent immediate re-execution.
  // If the computed time is in the past or too close to now, push it forward by
  // at least 15 minutes (the cron interval) to avoid running again immediately.
  const MIN_FUTURE_MS = 15 * 60 * 1000; // 15 minutes
  const nextDate = new Date(nextRunAt);
  const minDate = new Date(Date.now() + MIN_FUTURE_MS);

  const safeNextRunAt = nextDate > minDate ? nextRunAt : minDate.toISOString();
  if (safeNextRunAt !== nextRunAt) {
    console.log(
      `⚠️ Adjusted next_run_at for task ${taskId}: ${nextRunAt} → ${safeNextRunAt} (was in the past or too soon)`,
    );
  }

  await sql`
    UPDATE scheduled_tasks SET status = 'pending', next_run_at = ${safeNextRunAt}, updated_at = NOW()
    WHERE id = ${taskId}
  `;
}

/**
 * Cancel a scheduled task by title for a specific agent.
 * Deletes all matching pending/completed tasks (not currently running ones).
 */
export async function cancelScheduledTaskByTitle(
  userId: number,
  agentId: number,
  title: string,
): Promise<number> {
  const result = await sql`
    DELETE FROM scheduled_tasks
    WHERE user_id = ${userId}
      AND agent_id = ${agentId}
      AND title = ${title}
      AND status IN ('pending', 'completed')
    RETURNING id
  `;
  return result.length;
}

/**
 * Update the schedule of an existing task by title for a specific agent.
 * Updates the next_run_at, schedule_description, and optionally is_recurring.
 */
export async function updateScheduledTaskByTitle(
  userId: number,
  agentId: number,
  title: string,
  nextRunAt: string,
  scheduleDescription: string,
  isRecurring?: boolean,
): Promise<boolean> {
  const MIN_FUTURE_MS = 15 * 60 * 1000;
  const nextDate = new Date(nextRunAt);
  if (isNaN(nextDate.getTime())) {
    console.warn(
      `⚠️ Invalid nextRunAt timestamp for task "${title}": ${nextRunAt}, rejecting`,
    );
    return false;
  }
  const minDate = new Date(Date.now() + MIN_FUTURE_MS);
  const safeNextRunAt = nextDate > minDate ? nextRunAt : minDate.toISOString();
  if (safeNextRunAt !== nextRunAt) {
    console.log(
      `⚠️ Adjusted next_run_at for task "${title}": ${nextRunAt} → ${safeNextRunAt} (was in the past or too soon)`,
    );
  }

  const result = await sql`
    UPDATE scheduled_tasks
    SET next_run_at = ${safeNextRunAt},
        schedule_description = ${scheduleDescription},
        is_recurring = COALESCE(${isRecurring ?? null}, is_recurring),
        status = 'pending',
        updated_at = NOW()
    WHERE user_id = ${userId}
      AND agent_id = ${agentId}
      AND title = ${title}
      AND status IN ('pending', 'completed')
    RETURNING id
  `;
  return result.length > 0;
}

// ============ SANDBOX EXECUTION LOG ============

export async function logSandboxExecution(opts: {
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin" | "voice" | "webhook";
  triggerId?: string;
  agentId?: number;
  taskTitle?: string;
  taskDescription?: string;
}): Promise<number> {
  const truncatedTaskTitle = opts.taskTitle
    ? opts.taskTitle.slice(0, 1_000)
    : null;
  const truncatedTaskDescription = opts.taskDescription
    ? opts.taskDescription.slice(0, 50_000)
    : null;
  const result = await sql`
    INSERT INTO sandbox_executions (user_id, trigger_type, trigger_id, agent_id, task_title, task_description)
    VALUES (${opts.userId}, ${opts.triggerType}, ${opts.triggerId || null}, ${
    opts.agentId ?? null
  }, ${truncatedTaskTitle}, ${truncatedTaskDescription})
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
    logOutput?: string;
    stopReason?: string;
  },
) {
  // Truncate log output to 1MB to avoid bloating the database
  const logOutput = result.logOutput
    ? result.logOutput.slice(0, 1_000_000)
    : null;
  await sql`
    UPDATE sandbox_executions
    SET status = ${result.status},
        turns = ${result.turns ?? null},
        cost_usd = ${result.costUsd ?? null},
        elapsed_ms = ${result.elapsedMs ?? null},
        error_message = ${result.errorMessage ?? null},
        log_output = ${logOutput},
        stop_reason = ${result.stopReason ?? null},
        completed_at = NOW()
    WHERE id = ${executionId}
  `;
}

/**
 * Fail all queued/started executions for an agent (orphaned by a stale worker).
 * Returns the list of execution IDs that were failed.
 */
export async function failOrphanedExecutionsForAgent(
  agentId: number,
  excludeExecutionId?: number,
): Promise<number[]> {
  const excludeId = excludeExecutionId ?? null;
  const rows = await sql`
    UPDATE sandbox_executions
    SET status = 'failure',
        error_message = 'Worker was stale — execution was orphaned in queue',
        stop_reason = 'error',
        completed_at = NOW()
    WHERE agent_id = ${agentId}
      AND status IN ('queued', 'started')
      AND (${excludeId} IS NULL OR id <> ${excludeId})
    RETURNING id
  `;
  return rows.map((r) => r.id as number);
}

export async function updateExecutionLog(
  executionId: number,
  logOutput: string,
  status?: "running",
) {
  const truncated = logOutput.slice(0, 1_000_000);
  if (status) {
    await sql`
      UPDATE sandbox_executions
      SET log_output = ${truncated}, status = ${status}
      WHERE id = ${executionId} AND status IN ('started', 'running')
    `;
  } else {
    await sql`
      UPDATE sandbox_executions
      SET log_output = ${truncated}
      WHERE id = ${executionId} AND status IN ('started', 'running')
    `;
  }
}

/**
 * Check if there are other active executions for an agent (cross-isolate safe).
 * Used to prevent killing a sandbox while another isolate is still using it.
 */
export async function hasActiveExecutionsForAgent(
  agentId: number,
  excludeExecutionId: number,
): Promise<boolean> {
  const rows = await sql`
    SELECT EXISTS(
      SELECT 1 FROM sandbox_executions
      WHERE agent_id = ${agentId}
        AND id != ${excludeExecutionId}
        AND status IN ('started', 'running')
    ) AS has_active
  `;
  return rows[0]?.has_active === true;
}

export async function getSandboxExecution(
  executionId: number,
  userId: number,
): Promise<Record<string, unknown> | null> {
  const rows = await sql`
    SELECT se.*, a.agent_name, a.agent_address
    FROM sandbox_executions se
    LEFT JOIN agents a ON se.agent_id = a.id
    WHERE se.id = ${executionId} AND se.user_id = ${userId}
  `;
  if (rows.length === 0) return null;
  return rows[0] as Record<string, unknown>;
}

export async function getSandboxExecutionAdmin(
  executionId: number,
): Promise<Record<string, unknown> | null> {
  const rows = await sql`
    SELECT se.*, a.agent_name, a.agent_address, u.email as user_email
    FROM sandbox_executions se
    LEFT JOIN agents a ON se.agent_id = a.id
    JOIN users u ON se.user_id = u.id
    WHERE se.id = ${executionId}
  `;
  if (rows.length === 0) return null;
  return rows[0] as Record<string, unknown>;
}

// ============ EMAIL DEDUP ============

/**
 * Check/claim a fingerprint for deduplication.
 * Returns true if this email should be processed (first time seen).
 */
export async function claimEmailProcessing(
  fingerprint: string,
): Promise<boolean> {
  // Clean up old entries (older than 1 hour)
  await sql`DELETE FROM email_dedup WHERE created_at < NOW() - INTERVAL '1 hour'`;

  // Try to insert — if fingerprint already exists, this is a duplicate
  try {
    await sql`INSERT INTO email_dedup (fingerprint) VALUES (${fingerprint})`;
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (
      errMsg.includes("unique") || errMsg.includes("duplicate") ||
      errMsg.includes("23505")
    ) {
      return false;
    }
    console.warn(`⚠️ Dedup check error (allowing processing): ${errMsg}`);
    return true;
  }
}

// ============ AGENT TYPES & QUERIES ============

export interface AgentV2 {
  id: number;
  user_id: number;
  agent_address: string;
  agent_name: string;
  is_default: boolean;
  template: string | null;
  volume_slug: string | null;
  volume_id: string | null;
  volume_region: string;
  sandbox_snapshot: string;
  sandbox_id: string | null;
  worker_pid: number | null;
  worker_status: "idle" | "starting" | "running" | "stopping";
  worker_session_id: string | null;
  worker_started_at: string | null;
  worker_last_heartbeat_at: string | null;
  created_at: string;
  updated_at: string;
}

export function rowToAgent(row: Record<string, unknown>): AgentV2 {
  return {
    id: row.id as number,
    user_id: row.user_id as number,
    agent_address: row.agent_address as string,
    agent_name: row.agent_name as string,
    is_default: row.is_default === true,
    template: (row.template as string) || null,
    volume_slug: (row.volume_slug as string) || null,
    volume_id: (row.volume_id as string) || null,
    volume_region: (row.volume_region as string) || "ord",
    sandbox_snapshot: (row.sandbox_snapshot as string) || "agent-toolchain-v1",
    sandbox_id: (row.sandbox_id as string) || null,
    worker_pid: row.worker_pid != null ? Number(row.worker_pid) : null,
    worker_status: (row.worker_status as AgentV2["worker_status"]) || "idle",
    worker_session_id: (row.worker_session_id as string) || null,
    worker_started_at: row.worker_started_at
      ? String(row.worker_started_at)
      : null,
    worker_last_heartbeat_at: row.worker_last_heartbeat_at
      ? String(row.worker_last_heartbeat_at)
      : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Derive a display name from an agent email address.
 * e.g. "bob@emaila.gent" → "Bob", "my-assistant@emaila.gent" → "My Assistant"
 */
export function deriveAgentName(agentAddress: string): string {
  const local = agentAddress.split("@")[0];
  if (local === "agent") return "Agent";
  return local
    .split(/[-._]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** Maximum number of agents (email aliases) a single user can create. */
export const MAX_AGENTS_PER_USER = 5;

/** Thrown when a user tries to create more agents than allowed. */
export class AgentLimitError extends Error {
  public readonly limit: number;
  constructor(userId: number, limit: number) {
    super(`User ${userId} has reached the maximum of ${limit} agents`);
    this.name = "AgentLimitError";
    this.limit = limit;
  }
}

/**
 * Get or create an agent for a user. Creates on first contact with a new @emaila.gent address.
 * Throws AgentLimitError if the user already has too many agents and the
 * requested address doesn't match an existing one.
 * The default agent (agent@emaila.gent) is always exempt from the limit.
 */
export async function getOrCreateAgent(
  userId: number,
  agentAddress: string,
  opts?: { template?: string },
): Promise<{ agent: AgentV2; isNew: boolean }> {
  const addr = agentAddress.toLowerCase();
  const template = opts?.template || null;

  // Fast path: check if this agent already exists (no limit check needed)
  const existing = await sql`
    SELECT * FROM agents WHERE user_id = ${userId} AND agent_address = ${addr}
  `;
  if (existing.length > 0) {
    return { agent: rowToAgent(existing[0]), isNew: false };
  }

  const agentName = deriveAgentName(addr);
  const isDefault = addr === "agent@emaila.gent";

  // Use advisory lock to serialize agent creation per user, preventing
  // concurrent requests from both passing the count check and exceeding the limit.
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${userId})`;

    // Re-check existence inside the lock (another request may have just created it)
    const existsNow = await tx`
      SELECT * FROM agents WHERE user_id = ${userId} AND agent_address = ${addr}
    `;
    if (existsNow.length > 0) {
      return { agent: rowToAgent(existsNow[0]), isNew: false };
    }

    // Default agent is always allowed — skip limit check
    if (!isDefault) {
      const [userRow] =
        await tx`SELECT max_agents FROM users WHERE id = ${userId}`;
      const effectiveLimit = getEffectiveMaxAgents({
        max_agents: userRow?.max_agents ?? null,
      });
      const [countRow] = await tx`
        SELECT COUNT(*)::int AS agent_count FROM agents WHERE user_id = ${userId}
      `;
      if (countRow.agent_count >= effectiveLimit) {
        console.log(
          `🚫 User ${userId} hit agent limit (${countRow.agent_count}/${effectiveLimit}), rejecting ${addr}`,
        );
        throw new AgentLimitError(userId, effectiveLimit);
      }
    }

    const insertResult = await tx`
      INSERT INTO agents (user_id, agent_address, agent_name, is_default, template)
      VALUES (${userId}, ${addr}, ${agentName}, ${isDefault}, ${template})
      ON CONFLICT (user_id, agent_address) DO NOTHING
      RETURNING *
    `;

    if (insertResult.length > 0) {
      console.log(
        `🤖 Created new agent "${agentName}" (${addr}) for user ${userId}${
          template ? ` [template: ${template}]` : ""
        }`,
      );
      return { agent: rowToAgent(insertResult[0]), isNew: true };
    }

    // ON CONFLICT hit inside the lock — fetch the existing row
    const raced = await tx`
      SELECT * FROM agents WHERE user_id = ${userId} AND agent_address = ${addr}
    `;
    if (raced.length === 0) {
      throw new Error(
        `Agent record for user_id=${userId}, agent_address=${addr} not found after conflict`,
      );
    }
    return { agent: rowToAgent(raced[0]), isNew: false };
  });

  return result;
}

export async function getAgentById(
  agentId: number,
): Promise<AgentV2 | undefined> {
  const result = await sql`SELECT * FROM agents WHERE id = ${agentId}`;
  if (result.length === 0) return undefined;
  return rowToAgent(result[0]);
}

export async function getDefaultAgent(
  userId: number,
): Promise<AgentV2 | undefined> {
  const result =
    await sql`SELECT * FROM agents WHERE user_id = ${userId} AND is_default = true`;
  if (result.length === 0) return undefined;
  return rowToAgent(result[0]);
}

export async function getUserAgents(userId: number): Promise<AgentV2[]> {
  const rows =
    await sql`SELECT * FROM agents WHERE user_id = ${userId} ORDER BY is_default DESC, created_at ASC`;
  return rows.map((row) => rowToAgent(row));
}

export async function updateAgentVolume(
  agentId: number,
  volumeSlug: string,
  volumeId: string,
  region: string,
) {
  await sql`
    UPDATE agents
    SET volume_slug = ${volumeSlug}, volume_id = ${volumeId},
        volume_region = ${region}, updated_at = NOW()
    WHERE id = ${agentId}
  `;
}

export async function updateAgentName(
  agentId: number,
  userId: number,
  newName: string,
): Promise<boolean> {
  const result = await sql`
    UPDATE agents
    SET agent_name = ${newName}, updated_at = NOW()
    WHERE id = ${agentId} AND user_id = ${userId}
    RETURNING id
  `;
  return result.length > 0;
}

export async function deleteAgent(
  agentId: number,
  userId: number,
): Promise<{ deleted: boolean; error?: string }> {
  const [agent] = await sql`
    SELECT id, is_default, agent_name FROM agents
    WHERE id = ${agentId} AND user_id = ${userId}
  `;
  if (!agent) return { deleted: false, error: "Agent not found" };
  if (agent.is_default) {
    return { deleted: false, error: "Cannot delete the default agent" };
  }

  await sql.begin(async (tx) => {
    await tx`DELETE FROM agent_webhooks WHERE agent_id = ${agentId}`;
    await tx`DELETE FROM scheduled_tasks WHERE agent_id = ${agentId}`;
    await tx`UPDATE sandbox_executions SET agent_id = NULL WHERE agent_id = ${agentId}`;
    await tx`DELETE FROM agents WHERE id = ${agentId} AND user_id = ${userId}`;
  });

  console.log(
    `🗑️ Deleted agent "${agent.agent_name}" (id=${agentId}) for user ${userId}`,
  );
  return { deleted: true };
}

// ============ AGENT WEBHOOKS ============

/** Maximum webhooks per agent. */
export const MAX_WEBHOOKS_PER_AGENT = 10;

export interface AgentWebhook {
  id: number;
  user_id: number;
  agent_id: number;
  name: string;
  token: string;
  is_active: boolean;
  last_triggered_at: string | null;
  trigger_count: number;
  created_at: string;
  updated_at: string;
}

function rowToWebhook(row: Record<string, unknown>): AgentWebhook {
  return {
    id: row.id as number,
    user_id: row.user_id as number,
    agent_id: row.agent_id as number,
    name: row.name as string,
    token: row.token as string,
    is_active: row.is_active === true,
    last_triggered_at: row.last_triggered_at
      ? String(row.last_triggered_at)
      : null,
    trigger_count: Number(row.trigger_count ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Create a webhook for an agent. Returns the webhook or an error.
 */
export async function createAgentWebhook(
  agentId: number,
  userId: number,
  name: string,
): Promise<{ webhook?: AgentWebhook; error?: string }> {
  const token = crypto.randomUUID();

  // Atomic insert: verify agent ownership AND limit in one statement
  const result = await sql`
    INSERT INTO agent_webhooks (user_id, agent_id, name, token)
    SELECT ${userId}, a.id, ${name}, ${token}
    FROM agents a
    WHERE a.id = ${agentId}
      AND a.user_id = ${userId}
      AND (
        SELECT COUNT(*)::int
        FROM agent_webhooks aw
        WHERE aw.agent_id = a.id
      ) < ${MAX_WEBHOOKS_PER_AGENT}
    RETURNING *
  `;

  if (result.length === 0) {
    // Distinguish "agent not found" from "limit reached"
    const [agent] = await sql`
      SELECT id FROM agents WHERE id = ${agentId} AND user_id = ${userId}
    `;
    if (!agent) return { error: "Agent not found" };
    return {
      error: `Maximum ${MAX_WEBHOOKS_PER_AGENT} webhooks per agent reached`,
    };
  }

  return { webhook: rowToWebhook(result[0]) };
}

/**
 * List all webhooks for an agent (must belong to the user).
 */
export async function getAgentWebhooks(
  agentId: number,
  userId: number,
): Promise<AgentWebhook[]> {
  const rows = await sql`
    SELECT * FROM agent_webhooks
    WHERE agent_id = ${agentId} AND user_id = ${userId}
    ORDER BY created_at ASC
  `;
  return rows.map(rowToWebhook);
}

/**
 * Delete a webhook by ID (must belong to the user).
 */
export async function deleteAgentWebhook(
  webhookId: number,
  userId: number,
): Promise<boolean> {
  const result = await sql`
    DELETE FROM agent_webhooks
    WHERE id = ${webhookId} AND user_id = ${userId}
    RETURNING id
  `;
  return result.length > 0;
}

/**
 * Toggle a webhook's active state.
 */
export async function toggleAgentWebhook(
  webhookId: number,
  userId: number,
  isActive: boolean,
): Promise<boolean> {
  const result = await sql`
    UPDATE agent_webhooks
    SET is_active = ${isActive}, updated_at = NOW()
    WHERE id = ${webhookId} AND user_id = ${userId}
    RETURNING id
  `;
  return result.length > 0;
}

/**
 * Look up a webhook by its public token. Returns webhook + agent + user info.
 * Uses separate queries to avoid fragile column aliasing in JOINs.
 */
export async function getWebhookByToken(token: string): Promise<
  | {
    webhook: AgentWebhook;
    agent: AgentV2;
    user: UserV2;
  }
  | null
> {
  const [webhookRow] =
    await sql`SELECT * FROM agent_webhooks WHERE token = ${token}`;
  if (!webhookRow) return null;

  const webhook = rowToWebhook(webhookRow);

  const [agentRow] =
    await sql`SELECT * FROM agents WHERE id = ${webhook.agent_id} AND user_id = ${webhook.user_id}`;
  if (!agentRow) return null;
  const agent = rowToAgent(agentRow);

  const [userRow] =
    await sql`SELECT * FROM users WHERE id = ${webhook.user_id}`;
  if (!userRow) return null;
  const user = rowToUser(userRow);

  return { webhook, agent, user };
}

/**
 * Record a webhook trigger: bump counter and update last_triggered_at.
 */
export async function recordWebhookTrigger(webhookId: number): Promise<void> {
  await sql`
    UPDATE agent_webhooks
    SET trigger_count = trigger_count + 1,
        last_triggered_at = NOW(),
        updated_at = NOW()
    WHERE id = ${webhookId}
  `;
}

// ============ RATE LIMITING & CLEANUP ============

/** Default email rate limit per hour if no per-user override is set. */
const DEFAULT_RATE_LIMIT_PER_HOUR = 50;

/**
 * Check if a verified user has exceeded the email rate limit.
 * Uses per-user rate_limit_per_hour if set, otherwise defaults to 50.
 *
 * Note: This is a non-atomic check (read-then-act), so concurrent requests
 * could both pass the check. This is acceptable because:
 * 1. The limit is a soft guardrail, not a hard security boundary
 * 2. Sandbox execution is serialized per-agent (reuses same sandbox)
 */
export async function checkUserRateLimit(
  userId: number,
  userRateLimit?: number | null,
): Promise<{ allowed: boolean; count: number; limit: number }> {
  const limit = userRateLimit ?? DEFAULT_RATE_LIMIT_PER_HOUR;
  const [row] = await sql`
    SELECT COUNT(*)::int AS count
    FROM sandbox_executions
    WHERE user_id = ${userId}
      AND trigger_type IN ('email', 'voice', 'webhook')
      AND created_at > NOW() - INTERVAL '60 minutes'
  `;
  const count = row.count as number;
  return { allowed: count < limit, count, limit };
}

/**
 * Rate-limit voice intake turns (Haiku calls that don't create sandbox_executions).
 * Uses a lightweight table to track per-user voice intake calls.
 */
export async function checkVoiceIntakeRateLimit(
  userId: number,
  limit: number,
): Promise<{ allowed: boolean; count: number }> {
  const [row] = await sql`
    SELECT COUNT(*)::int AS count
    FROM voice_intake_log
    WHERE user_id = ${userId}
      AND created_at > NOW() - INTERVAL '60 minutes'
  `;
  const count = row.count as number;
  return { allowed: count < limit, count };
}

/**
 * Log a voice intake turn with estimated cost for rate + spend limiting.
 */
export async function logVoiceIntakeTurn(
  userId: number,
  costUsd: number,
): Promise<void> {
  await sql`
    INSERT INTO voice_intake_log (user_id, cost_usd) VALUES (${userId}, ${costUsd})
  `;
}

/** Default daily spend limit in USD if no per-user override is set. */
const DEFAULT_DAILY_SPEND_LIMIT_USD = 5.0;

/**
 * Check if a user has exceeded their daily spend limit.
 * Uses per-user daily_spend_limit_usd if set, otherwise defaults to $5/day.
 * Pass null to allow unlimited spending.
 */
export async function checkDailySpendLimit(
  userId: number,
  userDailyLimit?: number | null,
): Promise<{ allowed: boolean; spent: number; limit: number }> {
  // undefined means "use default", null means "no limit"
  const limit = userDailyLimit === undefined
    ? DEFAULT_DAILY_SPEND_LIMIT_USD
    : userDailyLimit;
  // Sum costs from both sandbox executions and voice intake turns
  const [row] = await sql`
    SELECT COALESCE(exec_cost, 0) + COALESCE(voice_cost, 0) as spent
    FROM
      (SELECT SUM(cost_usd) as exec_cost FROM sandbox_executions
       WHERE user_id = ${userId} AND created_at > NOW() - INTERVAL '24 hours') e,
      (SELECT SUM(cost_usd) as voice_cost FROM voice_intake_log
       WHERE user_id = ${userId} AND created_at > NOW() - INTERVAL '24 hours') v
  `;
  const spent = Number(row.spent);

  if (limit === null) return { allowed: true, spent, limit: 0 };
  return { allowed: spent < limit, spent, limit };
}

/**
 * Atomically check and create a verification token if cooldown has passed.
 * Cooldown: 1 per 10 minutes. Uses INSERT ... SELECT to avoid TOCTOU races.
 * Returns the token string if created, or null if rate limited.
 */
export async function tryCreateVerificationToken(
  userId: number,
): Promise<string | null> {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  const token = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  // Atomic: only insert if no token was created in the last 10 minutes
  const result = await sql`
    INSERT INTO email_verification_tokens (user_id, token, expires_at)
    SELECT ${userId}, ${token}, NOW() + INTERVAL '24 hours'
    WHERE NOT EXISTS (
      SELECT 1 FROM email_verification_tokens
      WHERE user_id = ${userId}
        AND created_at > NOW() - INTERVAL '10 minutes'
    )
    RETURNING token
  `;

  if (result.length === 0) return null;
  return result[0].token as string;
}

/**
 * Count pending emails for a user (used to cap at 5 per unverified user).
 */
export async function countPendingEmails(userId: number): Promise<number> {
  const [row] = await sql`
    SELECT COUNT(*)::int AS count FROM pending_emails WHERE user_id = ${userId}
  `;
  return row.count as number;
}

/**
 * Clean up stale email data:
 * 1. Delete pending_emails older than 2 days
 * 2. Delete expired email verification tokens (must come before user deletion due to FK)
 * 3. Delete unverified users with no pending emails older than 2 days
 */
export async function cleanupStaleEmailData(): Promise<{
  pendingEmailsDeleted: number;
  staleUsersDeleted: number;
  expiredTokensDeleted: number;
}> {
  // 1. Delete stale pending emails (older than 2 days)
  const [{ count: pendingEmailsDeleted }] = await sql`
    WITH deleted AS (
      DELETE FROM pending_emails
      WHERE created_at < NOW() - INTERVAL '2 days'
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM deleted
  `;

  // 2. Delete expired email verification tokens
  const [{ count: expiredTokensDeleted }] = await sql`
    WITH deleted AS (
      DELETE FROM email_verification_tokens
      WHERE expires_at < NOW() AND used_at IS NULL
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM deleted
  `;

  // 3. Delete stale unverified users and ALL their dependent records.
  // Uses a transaction to identify target users, cascade-delete all FK references,
  // then delete the users themselves. Unverified users shouldn't have agents,
  // executions, or scheduled tasks, but we clean them up defensively.
  let staleUsersDeleted = 0;
  await sql.begin(async (tx) => {
    // Identify users to delete: unverified, created >2 days ago
    const staleUsers = await tx`
      SELECT id FROM users
      WHERE status = 'pending_verification'
        AND created_at < NOW() - INTERVAL '2 days'
    `;

    if (staleUsers.length === 0) return;

    const userIds = staleUsers.map((u) => u.id);

    // Delete all dependent records in FK-safe order
    await tx`DELETE FROM pending_emails WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM email_verification_tokens WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM magic_tokens WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM sessions WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM voice_intake_log WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM sandbox_executions WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM scheduled_tasks WHERE user_id = ANY(${userIds})`;
    await tx`DELETE FROM agents WHERE user_id = ANY(${userIds})`;

    // Now safe to delete the users
    const [{ count }] = await tx`
      WITH deleted AS (
        DELETE FROM users WHERE id = ANY(${userIds})
        RETURNING 1
      ) SELECT COUNT(*)::int AS count FROM deleted
    `;
    staleUsersDeleted = count as number;
  });

  // 4. Clean up old voice intake log entries (older than 2 hours)
  await sql`
    DELETE FROM voice_intake_log
    WHERE created_at < NOW() - INTERVAL '2 hours'
  `;

  return {
    pendingEmailsDeleted: pendingEmailsDeleted as number,
    staleUsersDeleted,
    expiredTokensDeleted: expiredTokensDeleted as number,
  };
}

/**
 * Purge content fields from old sandbox_executions, keeping metadata.
 * Runs daily; NULLs task_title, task_description, log_output, error_message
 * for completed executions older than retentionDays.
 */
export async function purgeOldExecutionContent(
  retentionDays = 30,
): Promise<{ purgedCount: number }> {
  const [{ count }] = await sql`
    WITH updated AS (
      UPDATE sandbox_executions
      SET task_title = NULL,
          task_description = NULL,
          log_output = NULL,
          error_message = NULL
      WHERE completed_at < NOW() - INTERVAL '1 day' * ${retentionDays}
        AND completed_at IS NOT NULL
        AND (task_title IS NOT NULL OR task_description IS NOT NULL
             OR log_output IS NOT NULL OR error_message IS NOT NULL)
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM updated
  `;
  return { purgedCount: count as number };
}

export async function updateAgentSandboxId(
  agentId: number,
  sandboxId: string | null,
) {
  await sql`
    UPDATE agents SET sandbox_id = ${sandboxId}, updated_at = NOW() WHERE id = ${agentId}
  `;
}

// ============ WORKER STATE MANAGEMENT ============

export async function updateAgentWorkerState(
  agentId: number,
  state: {
    sandboxId?: string | null;
    workerPid?: number | null;
    workerStatus?: AgentV2["worker_status"];
    workerSessionId?: string | null;
    workerStartedAt?: string | null;
    workerLastHeartbeatAt?: string | null;
  },
) {
  await sql`
    UPDATE agents SET
      sandbox_id = COALESCE(${state.sandboxId ?? null}, sandbox_id),
      worker_pid = COALESCE(${state.workerPid ?? null}, worker_pid),
      worker_status = COALESCE(${state.workerStatus ?? null}, worker_status),
      worker_session_id = COALESCE(${
    state.workerSessionId ?? null
  }, worker_session_id),
      worker_started_at = COALESCE(${
    state.workerStartedAt ?? null
  }, worker_started_at),
      worker_last_heartbeat_at = COALESCE(${
    state.workerLastHeartbeatAt ?? null
  }, worker_last_heartbeat_at),
      updated_at = NOW()
    WHERE id = ${agentId}
  `;
}

export async function clearAgentWorkerState(agentId: number) {
  await sql`
    UPDATE agents SET
      worker_pid = NULL,
      worker_status = 'idle',
      worker_session_id = NULL,
      worker_started_at = NULL,
      worker_last_heartbeat_at = NULL,
      updated_at = NOW()
    WHERE id = ${agentId}
  `;
}

/**
 * Get agents with stale worker leases (heartbeat older than threshold).
 */
export async function getStaleWorkerAgents(
  staleThresholdSeconds: number,
): Promise<AgentV2[]> {
  const rows = await sql`
    SELECT * FROM agents
    WHERE worker_status IN ('starting', 'running')
      AND worker_last_heartbeat_at < NOW() - INTERVAL '1 second' * ${staleThresholdSeconds}
  `;
  return rows.map((row) => rowToAgent(row));
}

// ============ EXECUTION HELPERS (WORKER MODEL) ============

/**
 * Create an execution record with an initial status (supports 'queued').
 */
export async function logSandboxExecutionWithStatus(opts: {
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin" | "voice" | "webhook";
  triggerId?: string;
  agentId?: number;
  taskTitle?: string;
  taskDescription?: string;
  status?: string;
}): Promise<number> {
  const truncatedTaskTitle = opts.taskTitle
    ? opts.taskTitle.slice(0, 1_000)
    : null;
  const truncatedTaskDescription = opts.taskDescription
    ? opts.taskDescription.slice(0, 50_000)
    : null;
  const status = opts.status || "started";
  const result = await sql`
    INSERT INTO sandbox_executions (user_id, trigger_type, trigger_id, agent_id, task_title, task_description, status)
    VALUES (${opts.userId}, ${opts.triggerType}, ${opts.triggerId || null}, ${
    opts.agentId ?? null
  }, ${truncatedTaskTitle}, ${truncatedTaskDescription}, ${status})
    RETURNING id
  `;
  return result[0].id as number;
}

/**
 * Update execution sandbox_id for tracking.
 */
export async function updateExecutionSandboxId(
  executionId: number,
  sandboxId: string | null,
) {
  await sql`
    UPDATE sandbox_executions SET sandbox_id = ${sandboxId} WHERE id = ${executionId}
  `;
}

/**
 * Update execution status and log output in one query.
 */
export async function updateExecutionLiveState(
  executionId: number,
  update: { status?: string; logOutput?: string },
) {
  if (update.status && update.logOutput) {
    const truncated = update.logOutput.slice(0, 1_000_000);
    await sql`
      UPDATE sandbox_executions
      SET status = ${update.status}, log_output = ${truncated}
      WHERE id = ${executionId}
    `;
  } else if (update.status) {
    await sql`
      UPDATE sandbox_executions SET status = ${update.status} WHERE id = ${executionId}
    `;
  } else if (update.logOutput) {
    const truncated = update.logOutput.slice(0, 1_000_000);
    await sql`
      UPDATE sandbox_executions SET log_output = ${truncated} WHERE id = ${executionId}
    `;
  }
}

/**
 * Append a log chunk to an execution's log_output.
 */
export async function appendExecutionLog(
  executionId: number,
  logChunk: string,
  status?: string,
) {
  const safeChunk = logChunk.slice(0, 500_000); // limit chunk size
  if (status) {
    await sql`
      UPDATE sandbox_executions
      SET log_output = LEFT(COALESCE(log_output, '') || ${safeChunk}, 1000000),
          status = ${status}
      WHERE id = ${executionId}
    `;
  } else {
    await sql`
      UPDATE sandbox_executions
      SET log_output = LEFT(COALESCE(log_output, '') || ${safeChunk}, 1000000)
      WHERE id = ${executionId}
    `;
  }
}

/**
 * Mark an execution as force-stopped.
 */
export async function forceStopExecution(
  executionId: number,
): Promise<boolean> {
  const result = await sql`
    UPDATE sandbox_executions SET
      status = 'failure',
      stop_reason = 'force_stopped',
      error_message = 'Force stopped by admin',
      completed_at = NOW()
    WHERE id = ${executionId} AND status IN ('queued', 'started', 'running')
  `;
  return result.count > 0;
}

/**
 * Get a sandbox execution by ID (without user restriction).
 */
export async function getSandboxExecutionById(
  executionId: number,
): Promise<Record<string, unknown> | null> {
  const rows = await sql`
    SELECT se.*, a.agent_name, a.agent_address, u.email as user_email
    FROM sandbox_executions se
    LEFT JOIN agents a ON se.agent_id = a.id
    JOIN users u ON se.user_id = u.id
    WHERE se.id = ${executionId}
  `;
  if (rows.length === 0) return null;
  return rows[0] as Record<string, unknown>;
}

/**
 * Get a scheduled task by ID.
 */
export async function getScheduledTaskById(
  taskId: number,
): Promise<ScheduledTask | null> {
  const rows = await sql`SELECT * FROM scheduled_tasks WHERE id = ${taskId}`;
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as number,
    user_id: rows[0].user_id as number,
    title: rows[0].title as string,
    description: rows[0].description as string,
    next_run_at: String(rows[0].next_run_at),
    schedule_description: (rows[0].schedule_description as string) || null,
    is_recurring: rows[0].is_recurring === true,
    status: rows[0].status as string,
    created_at: String(rows[0].created_at),
    updated_at: String(rows[0].updated_at),
  };
}

// ========== Spending Analytics ==========

export interface SpendingAnalytics {
  /** Daily cost totals for the last 30 days */
  dailyCosts: { date: string; cost: number; executions: number }[];
  /** Cost breakdown per agent */
  perAgent: {
    agent_name: string;
    agent_address: string;
    cost: number;
    executions: number;
  }[];
  /** Cost breakdown per trigger type */
  perTrigger: { trigger_type: string; cost: number; executions: number }[];
  /** Top 10 most expensive executions */
  topExecutions: Record<string, unknown>[];
  /** Summary stats */
  todaySpend: number;
  todayLimit: number | null;
  weekSpend: number;
  monthSpend: number;
  totalSpend: number;
  totalExecutions: number;
}

/**
 * Get comprehensive spending analytics for a user.
 * Queries sandbox_executions + voice_intake_log for cost data.
 */
export async function getSpendingAnalytics(
  userId: number,
  userDailyLimit?: number | null,
): Promise<SpendingAnalytics> {
  const [
    dailyCosts,
    perAgent,
    perTrigger,
    topExecutions,
    periodStats,
    voiceCosts,
  ] = await Promise.all([
    // Daily costs for last 30 days (sandbox executions + voice intake)
    sql`
        SELECT
          daily.date,
          COALESCE(SUM(daily.cost_usd), 0) as cost,
          COALESCE(SUM(daily.executions), 0) as executions
        FROM (
          SELECT
            DATE(created_at) as date,
            cost_usd,
            1 as executions
          FROM sandbox_executions
          WHERE user_id = ${userId}
            AND created_at > NOW() - INTERVAL '30 days'

          UNION ALL

          SELECT
            DATE(created_at) as date,
            cost_usd,
            0 as executions
          FROM voice_intake_log
          WHERE user_id = ${userId}
            AND created_at > NOW() - INTERVAL '30 days'
        ) daily
        GROUP BY daily.date
        ORDER BY daily.date ASC
      `,
    // Per-agent breakdown
    sql`
        SELECT
          COALESCE(a.agent_name, 'Unknown') as agent_name,
          COALESCE(a.agent_address, 'unknown') as agent_address,
          COALESCE(SUM(se.cost_usd), 0) as cost,
          COUNT(*) as executions
        FROM sandbox_executions se
        LEFT JOIN agents a ON se.agent_id = a.id
        WHERE se.user_id = ${userId}
        GROUP BY a.agent_name, a.agent_address
        ORDER BY cost DESC
      `,
    // Per-trigger-type breakdown (sandbox executions + voice intake)
    sql`
        SELECT
          trigger_type,
          COALESCE(SUM(cost), 0) as cost,
          COALESCE(SUM(executions), 0) as executions
        FROM (
          SELECT
            trigger_type,
            COALESCE(SUM(cost_usd), 0) as cost,
            COUNT(*) as executions
          FROM sandbox_executions
          WHERE user_id = ${userId}
          GROUP BY trigger_type

          UNION ALL

          SELECT
            'voice_intake' as trigger_type,
            COALESCE(SUM(cost_usd), 0) as cost,
            COUNT(*) as executions
          FROM voice_intake_log
          WHERE user_id = ${userId}
        ) per_trigger
        GROUP BY trigger_type
        ORDER BY cost DESC
      `,
    // Top 10 most expensive executions
    sql`
        SELECT se.id, se.trigger_type, se.status, se.turns, se.cost_usd,
               se.elapsed_ms, se.task_title, se.created_at,
               a.agent_name, a.agent_address
        FROM sandbox_executions se
        LEFT JOIN agents a ON se.agent_id = a.id
        WHERE se.user_id = ${userId}
          AND se.cost_usd IS NOT NULL
          AND se.cost_usd > 0
        ORDER BY se.cost_usd DESC
        LIMIT 10
      `,
    // Period summaries (today, this week, this month, all-time) — sandbox executions only
    sql`
        SELECT
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '24 hours' THEN cost_usd ELSE 0 END), 0) as today,
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '7 days' THEN cost_usd ELSE 0 END), 0) as week,
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '30 days' THEN cost_usd ELSE 0 END), 0) as month,
          COALESCE(SUM(cost_usd), 0) as total,
          COUNT(*) as total_executions
        FROM sandbox_executions
        WHERE user_id = ${userId}
      `,
    // Voice intake costs for all periods (included in spend totals)
    sql`
        SELECT
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '24 hours' THEN cost_usd ELSE 0 END), 0) as today_voice,
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '7 days' THEN cost_usd ELSE 0 END), 0) as week_voice,
          COALESCE(SUM(CASE WHEN created_at > NOW() - INTERVAL '30 days' THEN cost_usd ELSE 0 END), 0) as month_voice,
          COALESCE(SUM(cost_usd), 0) as total_voice
        FROM voice_intake_log
        WHERE user_id = ${userId}
      `,
  ]);

  const limit = userDailyLimit === undefined
    ? DEFAULT_DAILY_SPEND_LIMIT_USD
    : userDailyLimit;

  const todayExecSpend = Number(periodStats[0].today);
  const todayVoiceSpend = Number(voiceCosts[0].today_voice);

  return {
    dailyCosts: dailyCosts.map((r) => ({
      date: String(r.date).split("T")[0],
      cost: Number(r.cost),
      executions: Number(r.executions),
    })),
    perAgent: perAgent.map((r) => ({
      agent_name: String(r.agent_name),
      agent_address: String(r.agent_address),
      cost: Number(r.cost),
      executions: Number(r.executions),
    })),
    perTrigger: perTrigger.map((r) => ({
      trigger_type: String(r.trigger_type),
      cost: Number(r.cost),
      executions: Number(r.executions),
    })),
    topExecutions: topExecutions as unknown as Record<string, unknown>[],
    todaySpend: todayExecSpend + todayVoiceSpend,
    todayLimit: limit,
    weekSpend: Number(periodStats[0].week) + Number(voiceCosts[0].week_voice),
    monthSpend: Number(periodStats[0].month) +
      Number(voiceCosts[0].month_voice),
    totalSpend: Number(periodStats[0].total) +
      Number(voiceCosts[0].total_voice),
    totalExecutions: Number(periodStats[0].total_executions),
  };
}


// ============ SYSTEM CONFIG ============

export async function getSystemConfig(
  key: string,
): Promise<string | null> {
  const rows = await sql`SELECT value FROM system_config WHERE key = ${key}`;
  if (rows.length === 0) return null;
  return rows[0].value as string;
}

export async function setSystemConfig(
  key: string,
  value: string,
): Promise<void> {
  await sql`
    INSERT INTO system_config (key, value, updated_at)
    VALUES (${key}, ${value}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = ${value}, updated_at = NOW()
  `;
}

// ============ SANDBOX SNAPSHOTS ============

export interface SandboxSnapshot {
  id: number;
  snapshot_slug: string;
  snapshot_id: string | null;
  name: string;
  description: string | null;
  status: "creating" | "ready" | "failed" | "deleted";
  is_default: boolean;
  install_script: string | null;
  region: string;
  created_by_email: string | null;
  staging_volume_slug: string | null;
  staging_sandbox_id: string | null;
  error_message: string | null;
  created_at: string;
  finalized_at: string | null;
}

function rowToSnapshot(row: Record<string, unknown>): SandboxSnapshot {
  return {
    id: row.id as number,
    snapshot_slug: row.snapshot_slug as string,
    snapshot_id: (row.snapshot_id as string) || null,
    name: row.name as string,
    description: (row.description as string) || null,
    status: (row.status as SandboxSnapshot["status"]) || "creating",
    is_default: row.is_default === true,
    install_script: (row.install_script as string) || null,
    region: (row.region as string) || "ord",
    created_by_email: (row.created_by_email as string) || null,
    staging_volume_slug: (row.staging_volume_slug as string) || null,
    staging_sandbox_id: (row.staging_sandbox_id as string) || null,
    error_message: (row.error_message as string) || null,
    created_at: String(row.created_at),
    finalized_at: row.finalized_at ? String(row.finalized_at) : null,
  };
}

export async function createSnapshotRecord(opts: {
  snapshotSlug: string;
  name: string;
  description?: string;
  installScript?: string;
  createdByEmail?: string;
  stagingVolumeSlug?: string;
  stagingSandboxId?: string;
}): Promise<SandboxSnapshot> {
  const rows = await sql`
    INSERT INTO sandbox_snapshots (snapshot_slug, name, description, install_script, created_by_email, staging_volume_slug, staging_sandbox_id)
    VALUES (${opts.snapshotSlug}, ${opts.name}, ${opts.description || null}, ${
    opts.installScript || null
  },
            ${opts.createdByEmail || null}, ${
    opts.stagingVolumeSlug || null
  }, ${opts.stagingSandboxId || null})
    RETURNING *
  `;
  return rowToSnapshot(rows[0]);
}

export async function updateSnapshotRecord(
  id: number,
  update: Partial<{
    snapshotId: string;
    status: SandboxSnapshot["status"];
    stagingVolumeSlug: string;
    stagingSandboxId: string;
    errorMessage: string;
    finalizedAt: string;
  }>,
): Promise<void> {
  // Build partial update — only set fields that are provided
  await sql`
    UPDATE sandbox_snapshots SET
      snapshot_id = COALESCE(${update.snapshotId ?? null}, snapshot_id),
      status = COALESCE(${update.status ?? null}, status),
      staging_volume_slug = COALESCE(${
    update.stagingVolumeSlug ?? null
  }, staging_volume_slug),
      staging_sandbox_id = COALESCE(${
    update.stagingSandboxId ?? null
  }, staging_sandbox_id),
      error_message = COALESCE(${update.errorMessage ?? null}, error_message),
      finalized_at = COALESCE(${
    update.finalizedAt ?? null
  }::timestamptz, finalized_at)
    WHERE id = ${id}
  `;
}

export async function listSnapshots(): Promise<SandboxSnapshot[]> {
  const rows = await sql`
    SELECT * FROM sandbox_snapshots
    WHERE status != 'deleted'
    ORDER BY created_at DESC
  `;
  return rows.map((row) => rowToSnapshot(row));
}

export async function getSnapshotById(
  id: number,
): Promise<SandboxSnapshot | null> {
  const rows = await sql`SELECT * FROM sandbox_snapshots WHERE id = ${id}`;
  if (rows.length === 0) return null;
  return rowToSnapshot(rows[0]);
}

export async function getDefaultSnapshot(): Promise<SandboxSnapshot | null> {
  const rows = await sql`
    SELECT * FROM sandbox_snapshots
    WHERE is_default = TRUE AND status = 'ready'
  `;
  if (rows.length === 0) return null;
  return rowToSnapshot(rows[0]);
}

export async function getDefaultSnapshotSlug(): Promise<string | null> {
  const rows = await sql`
    SELECT snapshot_slug FROM sandbox_snapshots
    WHERE is_default = TRUE AND status = 'ready'
  `;
  if (rows.length === 0) return null;
  return rows[0].snapshot_slug as string;
}

export async function setSnapshotDefault(id: number): Promise<void> {
  await sql.begin(async (tx) => {
    // Verify snapshot exists and is ready before changing defaults
    const rows = await tx`
      SELECT id FROM sandbox_snapshots
      WHERE id = ${id} AND status = 'ready'
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new Error(
        "Cannot set default snapshot: snapshot not found or not ready",
      );
    }

    await tx`UPDATE sandbox_snapshots SET is_default = FALSE WHERE is_default = TRUE`;
    await tx`UPDATE sandbox_snapshots SET is_default = TRUE WHERE id = ${id}`;
  });
}

export async function markSnapshotDeleted(id: number): Promise<void> {
  await sql`
    UPDATE sandbox_snapshots SET status = 'deleted', is_default = FALSE WHERE id = ${id}
  `;
}
