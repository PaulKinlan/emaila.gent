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

// Current schema version — bump this when adding new migrations.
const SCHEMA_VERSION = 6;

// Module-level flag: skip DB checks after first successful init (per-isolate).
// Resets naturally when Deno Deploy recycles the isolate.
let dbInitialized = false;

export async function initDatabase() {
  if (dbInitialized) return;
  // Bootstrap the version tracking table (this one CREATE is unavoidable).
  await sql`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Check current version — skip full migration if already up to date.
  const [row] = await sql`SELECT MAX(version) AS current_version FROM schema_version`;
  const currentVersion = row?.current_version as number | null;

  if (currentVersion !== null && currentVersion >= SCHEMA_VERSION) {
    dbInitialized = true;
    return;
  }

  // Serialize concurrent callers with an advisory lock to prevent races.
  await sql`SELECT pg_advisory_lock(8675309)`;
  try {
    // Re-check after acquiring lock (another instance may have already migrated).
    const [recheck] = await sql`SELECT MAX(version) AS current_version FROM schema_version`;
    const recheckedVersion = recheck?.current_version as number | null;
    if (recheckedVersion !== null && recheckedVersion >= SCHEMA_VERSION) {
      dbInitialized = true;
      return;
    }

    // Run full schema creation (only hits on first deploy or version bump).
    await migrateSchema();

    // Record this version (each version gets its own row for history).
    await sql`
      INSERT INTO schema_version (version) VALUES (${SCHEMA_VERSION})
      ON CONFLICT (version) DO NOTHING
    `;

    console.log("💾 Database schema initialized (PostgreSQL) — version", SCHEMA_VERSION);
    dbInitialized = true;
  } finally {
    await sql`SELECT pg_advisory_unlock(8675309)`;
  }
}

async function migrateSchema() {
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

  // Tenants table — each tenant is a domain that can receive/send email
  await sql`
    CREATE TABLE IF NOT EXISTS tenants (
      id SERIAL PRIMARY KEY,
      domain TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      default_agent_local TEXT DEFAULT 'agent',
      from_name TEXT NOT NULL,
      brand_color TEXT DEFAULT '#2563eb',
      welcome_subject TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Seed the default tenant
  await sql`
    INSERT INTO tenants (domain, display_name, base_url, from_name)
    VALUES ('emaila.gent', 'Email Agent', 'https://emaila.gent', 'Email Agent')
    ON CONFLICT (domain) DO NOTHING
  `;

  // Agents table — each user can have multiple agents, one per tenant domain address
  await sql`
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

  // Add agent_id columns to existing tables (nullable for backward compat)
  try {
    await sql`ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agents(id)`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE pending_emails ADD COLUMN IF NOT EXISTS agent_address TEXT DEFAULT 'agent@emaila.gent'`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS log_output TEXT`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS rate_limit_per_hour INTEGER`;
  } catch { /* column may already exist */ }

  // Per-user agent limit override (NULL = use system default)
  try {
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS max_agents INTEGER`;
  } catch { /* column may already exist */ }

  // Per-user daily spend limit in USD (NULL = no limit)
  try {
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_spend_limit_usd REAL DEFAULT 5.0`;
  } catch { /* column may already exist */ }

  // Multi-tenant: add tenant_id to users, agents, pending_emails
  try {
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id)`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id)`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE pending_emails ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id)`;
  } catch { /* column may already exist */ }

  // Store the triggering email/task content alongside execution records
  try {
    await sql`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS task_title TEXT`;
  } catch { /* column may already exist */ }
  try {
    await sql`ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS task_description TEXT`;
  } catch { /* column may already exist */ }

  // Migrate existing user volume/sandbox data into agents table (only when needed)
  const [{ agent_count }] = await sql`SELECT COUNT(*)::int AS agent_count FROM agents`;
  if (agent_count === 0) {
    await migrateUsersToAgents();
  }

  // Backfill tenant_id for existing rows (set to default tenant)
  await sql`
    UPDATE users SET tenant_id = (SELECT id FROM tenants WHERE domain = 'emaila.gent')
    WHERE tenant_id IS NULL
  `;
  await sql`
    UPDATE agents SET tenant_id = (SELECT id FROM tenants WHERE domain = 'emaila.gent')
    WHERE tenant_id IS NULL
  `;
  await sql`
    UPDATE pending_emails SET tenant_id = (SELECT id FROM tenants WHERE domain = 'emaila.gent')
    WHERE tenant_id IS NULL
  `;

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
    `CREATE INDEX IF NOT EXISTS idx_tenants_domain ON tenants(domain)`,
    `CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id)`,
    `CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id)`,
  ];

  for (const idx of indexes) {
    await sql.unsafe(idx);
  }
}

// ============ MIGRATION: Users → Agents ============

/**
 * Migrate existing users with volume data into the agents table.
 * Idempotent — only creates agent rows that don't already exist.
 */
async function migrateUsersToAgents() {
  const usersWithVolumes = await sql`
    SELECT id, volume_slug, volume_id, volume_region, sandbox_snapshot, sandbox_id
    FROM users
    WHERE volume_slug IS NOT NULL
  `;

  for (const u of usersWithVolumes) {
    const insertedAgents = await sql`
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
  await sql`
    UPDATE scheduled_tasks st
    SET agent_id = a.id
    FROM agents a
    WHERE st.user_id = a.user_id AND a.is_default = true AND st.agent_id IS NULL
  `;

  // Backfill agent_id on sandbox_executions
  await sql`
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
  tenant_id: number | null;
  max_agents: number | null;
  rate_limit_per_hour: number | null;
  daily_spend_limit_usd: number | null;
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

/**
 * Get or create a user. New users start as 'pending_verification'.
 * tenantId scopes the user to a specific tenant.
 */
export async function getOrCreateUserV2(
  rawEmail: string,
  name?: string,
  tenantId?: number,
): Promise<{ user: UserV2; isNew: boolean }> {
  const bareEmail = extractEmail(rawEmail);
  const derivedName = name || extractName(rawEmail);

  const existing = await sql`SELECT * FROM users WHERE email = ${bareEmail}`;

  if (existing.length > 0) {
    const row = existing[0];
    if (derivedName && row.name !== derivedName) {
      await sql`UPDATE users SET name = ${derivedName}, updated_at = NOW() WHERE id = ${row.id}`;
    }
    // Backfill tenant_id if not set and we have one
    if (tenantId && row.tenant_id == null) {
      await sql`UPDATE users SET tenant_id = ${tenantId}, updated_at = NOW() WHERE id = ${row.id}`;
      row.tenant_id = tenantId;
    }
    return { user: rowToUser(row), isNew: false };
  }

  const result = await sql`
    INSERT INTO users (email, name, status, tenant_id)
    VALUES (${bareEmail}, ${derivedName || null}, 'pending_verification', ${tenantId ?? null})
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

/**
 * Update a user's per-hour email rate limit. Pass null to reset to default.
 */
export async function updateUserRateLimit(userId: number, rateLimitPerHour: number | null) {
  await sql`
    UPDATE users SET rate_limit_per_hour = ${rateLimitPerHour}, updated_at = NOW()
    WHERE id = ${userId}
  `;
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

/**
 * Update a user's daily spend limit in USD. Pass null to remove the limit.
 */
export async function updateUserDailySpendLimit(userId: number, dailySpendLimitUsd: number | null) {
  await sql`
    UPDATE users SET daily_spend_limit_usd = ${dailySpendLimitUsd}, updated_at = NOW()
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
 * Get the effective agent limit for a user.
 * Returns the per-user override if set, otherwise the system default.
 */
export function getEffectiveMaxAgents(user: { max_agents: number | null }): number {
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
  tenant_id: number | null;
  created_at: string;
}

export async function storePendingEmail(opts: {
  userId: number;
  subject: string | null;
  body: string;
  attachmentsJson?: string;
  agentAddress?: string;
  tenantId?: number;
}): Promise<number> {
  const result = await sql`
    INSERT INTO pending_emails (user_id, subject, body, attachments_json, agent_address, tenant_id)
    VALUES (${opts.userId}, ${opts.subject}, ${opts.body}, ${opts.attachmentsJson || null}, ${opts.agentAddress || 'agent@emaila.gent'}, ${opts.tenantId ?? null})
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
    agent_address: (row.agent_address as string) || "agent@emaila.gent",
    tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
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
  agentId?: number;
}): Promise<number> {
  const result = await sql`
    INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring, agent_id)
    VALUES (${opts.userId}, ${opts.title}, ${opts.description}, ${opts.nextRunAt},
            ${opts.scheduleDescription || null}, ${opts.isRecurring ?? false}, ${opts.agentId ?? null})
    RETURNING id
  `;
  return result[0].id as number;
}

export async function getScheduledTasksDue(): Promise<
  (ScheduledTask & { user_email: string; user_name: string | null; volume_slug: string | null; agent_id: number | null; agent_address: string | null; agent_name: string | null })[]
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
      (SELECT volume_slug FROM users WHERE id = scheduled_tasks.user_id) as volume_slug,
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
    volume_slug: (row.volume_slug as string) || null,
    agent_id: (row.agent_id as number) || null,
    agent_address: (row.agent_address as string) || null,
    agent_name: (row.agent_name as string) || null,
  }));
}

export async function updateScheduledTaskStatus(taskId: number, status: string) {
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
      AND updated_at < NOW() - INTERVAL '30 minutes'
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

export async function deleteScheduledTask(taskId: number, userId: number): Promise<boolean> {
  const result = await sql`
    DELETE FROM scheduled_tasks WHERE id = ${taskId} AND user_id = ${userId} RETURNING id
  `;
  return result.length > 0;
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
    console.log(`⚠️ Adjusted next_run_at for task ${taskId}: ${nextRunAt} → ${safeNextRunAt} (was in the past or too soon)`);
  }

  await sql`
    UPDATE scheduled_tasks SET status = 'pending', next_run_at = ${safeNextRunAt}, updated_at = NOW()
    WHERE id = ${taskId}
  `;
}

// ============ SANDBOX EXECUTION LOG ============

export async function logSandboxExecution(opts: {
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin";
  triggerId?: string;
  agentId?: number;
  taskTitle?: string;
  taskDescription?: string;
}): Promise<number> {
  const truncatedTaskTitle = opts.taskTitle ? opts.taskTitle.slice(0, 1_000) : null;
  const truncatedTaskDescription = opts.taskDescription ? opts.taskDescription.slice(0, 50_000) : null;
  const result = await sql`
    INSERT INTO sandbox_executions (user_id, trigger_type, trigger_id, agent_id, task_title, task_description)
    VALUES (${opts.userId}, ${opts.triggerType}, ${opts.triggerId || null}, ${opts.agentId ?? null}, ${truncatedTaskTitle}, ${truncatedTaskDescription})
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
  },
) {
  // Truncate log output to 1MB to avoid bloating the database
  const logOutput = result.logOutput ? result.logOutput.slice(0, 1_000_000) : null;
  await sql`
    UPDATE sandbox_executions
    SET status = ${result.status},
        turns = ${result.turns ?? null},
        cost_usd = ${result.costUsd ?? null},
        elapsed_ms = ${result.elapsedMs ?? null},
        error_message = ${result.errorMessage ?? null},
        log_output = ${logOutput},
        completed_at = NOW()
    WHERE id = ${executionId}
  `;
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

// ============ AGENT TYPES & QUERIES ============

export interface AgentV2 {
  id: number;
  user_id: number;
  agent_address: string;
  agent_name: string;
  is_default: boolean;
  tenant_id: number | null;
  volume_slug: string | null;
  volume_id: string | null;
  volume_region: string;
  sandbox_snapshot: string;
  sandbox_id: string | null;
  created_at: string;
  updated_at: string;
}

function rowToAgent(row: Record<string, unknown>): AgentV2 {
  return {
    id: row.id as number,
    user_id: row.user_id as number,
    agent_address: row.agent_address as string,
    agent_name: row.agent_name as string,
    is_default: row.is_default === true,
    tenant_id: row.tenant_id != null ? Number(row.tenant_id) : null,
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
 * Get or create an agent for a user. Creates on first contact with a new address.
 * Throws AgentLimitError if the user already has too many agents and the
 * requested address doesn't match an existing one.
 * The default agent (e.g. agent@emaila.gent) is always exempt from the limit.
 * defaultAgentLocal is the local part of the tenant's default agent (e.g. "agent").
 */
export async function getOrCreateAgent(
  userId: number,
  agentAddress: string,
  tenantId?: number,
  defaultAgentLocal?: string,
): Promise<{ agent: AgentV2; isNew: boolean }> {
  const addr = agentAddress.toLowerCase();

  // Fast path: check if this agent already exists (no limit check needed)
  const existing = await sql`
    SELECT * FROM agents WHERE user_id = ${userId} AND agent_address = ${addr}
  `;
  if (existing.length > 0) {
    return { agent: rowToAgent(existing[0]), isNew: false };
  }

  const agentName = deriveAgentName(addr);
  const local = addr.split("@")[0];
  const isDefault = local === (defaultAgentLocal || "agent");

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
      const [userRow] = await tx`SELECT max_agents FROM users WHERE id = ${userId}`;
      const effectiveLimit = getEffectiveMaxAgents({ max_agents: userRow?.max_agents ?? null });
      const [countRow] = await tx`
        SELECT COUNT(*)::int AS agent_count FROM agents WHERE user_id = ${userId}
      `;
      if (countRow.agent_count >= effectiveLimit) {
        console.log(`🚫 User ${userId} hit agent limit (${countRow.agent_count}/${effectiveLimit}), rejecting ${addr}`);
        throw new AgentLimitError(userId, effectiveLimit);
      }
    }

    const insertResult = await tx`
      INSERT INTO agents (user_id, agent_address, agent_name, is_default, tenant_id)
      VALUES (${userId}, ${addr}, ${agentName}, ${isDefault}, ${tenantId ?? null})
      ON CONFLICT (user_id, agent_address) DO NOTHING
      RETURNING *
    `;

    if (insertResult.length > 0) {
      console.log(`🤖 Created new agent "${agentName}" (${addr}) for user ${userId}`);
      return { agent: rowToAgent(insertResult[0]), isNew: true };
    }

    // ON CONFLICT hit inside the lock — fetch the existing row
    const raced = await tx`
      SELECT * FROM agents WHERE user_id = ${userId} AND agent_address = ${addr}
    `;
    if (raced.length === 0) {
      throw new Error(`Agent record for user_id=${userId}, agent_address=${addr} not found after conflict`);
    }
    return { agent: rowToAgent(raced[0]), isNew: false };
  });

  return result;
}

export async function getAgentById(agentId: number): Promise<AgentV2 | undefined> {
  const result = await sql`SELECT * FROM agents WHERE id = ${agentId}`;
  if (result.length === 0) return undefined;
  return rowToAgent(result[0]);
}

export async function getDefaultAgent(userId: number): Promise<AgentV2 | undefined> {
  const result = await sql`SELECT * FROM agents WHERE user_id = ${userId} AND is_default = true`;
  if (result.length === 0) return undefined;
  return rowToAgent(result[0]);
}

export async function getUserAgents(userId: number): Promise<AgentV2[]> {
  const rows = await sql`SELECT * FROM agents WHERE user_id = ${userId} ORDER BY is_default DESC, created_at ASC`;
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

// ============ RATE LIMITING & CLEANUP ============

/** Default email rate limit per hour if no per-user override is set. */
const DEFAULT_RATE_LIMIT_PER_HOUR = 50;

/**
 * Check if a verified user has exceeded the email rate limit.
 * Uses per-user rate_limit_per_hour if set, otherwise defaults to 50.
 *
 * Note: This is a non-atomic check (read-then-act), so concurrent webhook
 * deliveries could both pass the check. This is acceptable because:
 * 1. Email dedup prevents duplicate webhook processing of the same email
 * 2. The limit is a soft guardrail, not a hard security boundary
 * 3. Sandbox execution is serialized per-agent (reuses same sandbox)
 */
export async function checkEmailRateLimit(
  userId: number,
  userRateLimit?: number | null,
): Promise<{ allowed: boolean; count: number; limit: number }> {
  const limit = userRateLimit ?? DEFAULT_RATE_LIMIT_PER_HOUR;
  const [row] = await sql`
    SELECT COUNT(*)::int AS count
    FROM sandbox_executions
    WHERE user_id = ${userId}
      AND trigger_type = 'email'
      AND created_at > NOW() - INTERVAL '60 minutes'
  `;
  const count = row.count as number;
  return { allowed: count < limit, count, limit };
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
  const limit = userDailyLimit === undefined ? DEFAULT_DAILY_SPEND_LIMIT_USD : userDailyLimit;
  const [row] = await sql`
    SELECT COALESCE(SUM(cost_usd), 0) as spent
    FROM sandbox_executions
    WHERE user_id = ${userId}
      AND created_at > NOW() - INTERVAL '24 hours'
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
export async function tryCreateVerificationToken(userId: number): Promise<string | null> {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  const token = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  // Atomic: only insert if no token was created in the last 10 minutes
  const result = await sql`
    INSERT INTO email_verification_tokens (user_id, token, expires_at)
    SELECT ${userId}, ${token}, ${expiresAt}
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
 * 1. Delete pending_emails older than 7 days
 * 2. Delete expired email verification tokens (must come before user deletion due to FK)
 * 3. Delete unverified users with no pending emails older than 7 days
 */
export async function cleanupStaleEmailData(): Promise<{
  pendingEmailsDeleted: number;
  staleUsersDeleted: number;
  expiredTokensDeleted: number;
}> {
  // 1. Delete stale pending emails
  const [{ count: pendingEmailsDeleted }] = await sql`
    WITH deleted AS (
      DELETE FROM pending_emails
      WHERE created_at < NOW() - INTERVAL '7 days'
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM deleted
  `;

  // 2. Delete expired email verification tokens (before users, due to FK constraint)
  const [{ count: expiredTokensDeleted }] = await sql`
    WITH deleted AS (
      DELETE FROM email_verification_tokens
      WHERE expires_at < NOW() AND used_at IS NULL
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM deleted
  `;

  // 3. Delete stale unverified users with no remaining pending emails or tokens
  const [{ count: staleUsersDeleted }] = await sql`
    WITH deleted AS (
      DELETE FROM users
      WHERE status = 'pending_verification'
        AND created_at < NOW() - INTERVAL '7 days'
        AND NOT EXISTS (
          SELECT 1 FROM pending_emails pe WHERE pe.user_id = users.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM email_verification_tokens evt
          WHERE evt.user_id = users.id AND evt.used_at IS NULL
        )
      RETURNING 1
    ) SELECT COUNT(*)::int AS count FROM deleted
  `;

  return {
    pendingEmailsDeleted: pendingEmailsDeleted as number,
    staleUsersDeleted: staleUsersDeleted as number,
    expiredTokensDeleted: expiredTokensDeleted as number,
  };
}

export async function updateAgentSandboxId(
  agentId: number,
  sandboxId: string | null,
) {
  await sql`
    UPDATE agents SET sandbox_id = ${sandboxId}, updated_at = NOW() WHERE id = ${agentId}
  `;
}

// ============ TENANT TYPES & QUERIES ============

export interface Tenant {
  id: number;
  domain: string;
  display_name: string;
  base_url: string;
  default_agent_local: string;
  from_name: string;
  brand_color: string;
  welcome_subject: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

function rowToTenant(row: Record<string, unknown>): Tenant {
  return {
    id: row.id as number,
    domain: row.domain as string,
    display_name: row.display_name as string,
    base_url: row.base_url as string,
    default_agent_local: (row.default_agent_local as string) || "agent",
    from_name: row.from_name as string,
    brand_color: (row.brand_color as string) || "#2563eb",
    welcome_subject: (row.welcome_subject as string) || null,
    is_active: row.is_active !== false,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

// In-memory tenant cache with 5-minute TTL
let tenantCache: { tenants: Tenant[]; fetchedAt: number } | null = null;
const TENANT_CACHE_TTL_MS = 5 * 60 * 1000;

export function invalidateTenantCache() {
  tenantCache = null;
}

export async function getAllActiveTenants(): Promise<Tenant[]> {
  if (tenantCache && Date.now() - tenantCache.fetchedAt < TENANT_CACHE_TTL_MS) {
    return tenantCache.tenants;
  }
  const rows = await sql`SELECT * FROM tenants WHERE is_active = true ORDER BY id ASC`;
  const tenants = rows.map(rowToTenant);
  tenantCache = { tenants, fetchedAt: Date.now() };
  return tenants;
}

export async function getTenantByDomain(domain: string): Promise<Tenant | null> {
  const tenants = await getAllActiveTenants();
  return tenants.find((t) => t.domain === domain) ?? null;
}

export async function getDefaultTenant(): Promise<Tenant> {
  const tenants = await getAllActiveTenants();
  const def = tenants.find((t) => t.domain === "emaila.gent");
  if (def) return def;
  // Fallback: fetch directly from DB
  const rows = await sql`SELECT * FROM tenants WHERE domain = 'emaila.gent'`;
  if (rows.length > 0) return rowToTenant(rows[0]);
  // Ultimate fallback
  return {
    id: 0, domain: "emaila.gent", display_name: "Email Agent",
    base_url: "https://emaila.gent", default_agent_local: "agent",
    from_name: "Email Agent", brand_color: "#2563eb",
    welcome_subject: null, is_active: true, created_at: "", updated_at: "",
  };
}

export async function getTenantById(id: number): Promise<Tenant | null> {
  const rows = await sql`SELECT * FROM tenants WHERE id = ${id}`;
  if (rows.length === 0) return null;
  return rowToTenant(rows[0]);
}

export async function getAllTenants(): Promise<Tenant[]> {
  const rows = await sql`SELECT * FROM tenants ORDER BY id ASC`;
  return rows.map(rowToTenant);
}

export async function createTenant(data: {
  domain: string;
  displayName: string;
  baseUrl: string;
  fromName: string;
  defaultAgentLocal?: string;
  brandColor?: string;
  welcomeSubject?: string;
}): Promise<Tenant> {
  const rows = await sql`
    INSERT INTO tenants (domain, display_name, base_url, from_name, default_agent_local, brand_color, welcome_subject)
    VALUES (${data.domain}, ${data.displayName}, ${data.baseUrl}, ${data.fromName},
            ${data.defaultAgentLocal || "agent"}, ${data.brandColor || "#2563eb"}, ${data.welcomeSubject || null})
    RETURNING *
  `;
  invalidateTenantCache();
  return rowToTenant(rows[0]);
}

export async function updateTenant(id: number, data: {
  displayName?: string;
  baseUrl?: string;
  fromName?: string;
  defaultAgentLocal?: string;
  brandColor?: string;
  welcomeSubject?: string;
  isActive?: boolean;
}): Promise<Tenant | null> {
  const rows = await sql`
    UPDATE tenants SET
      display_name = COALESCE(${data.displayName ?? null}, display_name),
      base_url = COALESCE(${data.baseUrl ?? null}, base_url),
      from_name = COALESCE(${data.fromName ?? null}, from_name),
      default_agent_local = COALESCE(${data.defaultAgentLocal ?? null}, default_agent_local),
      brand_color = COALESCE(${data.brandColor ?? null}, brand_color),
      welcome_subject = COALESCE(${data.welcomeSubject ?? null}, welcome_subject),
      is_active = COALESCE(${data.isActive ?? null}, is_active),
      updated_at = NOW()
    WHERE id = ${id}
    RETURNING *
  `;
  invalidateTenantCache();
  if (rows.length === 0) return null;
  return rowToTenant(rows[0]);
}

/** Build the default agent email address for a tenant. */
export function tenantDefaultAgentAddress(t: Tenant): string {
  return `${t.default_agent_local}@${t.domain}`;
}

/** Build the From: header value for a tenant's default agent. */
export function tenantFromAddress(t: Tenant): string {
  return `${t.from_name} <${t.default_agent_local}@${t.domain}>`;
}
