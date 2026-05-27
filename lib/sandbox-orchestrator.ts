/**
 * Sandbox Orchestrator
 *
 * Manages the lifecycle of per-user Deno Sandbox sessions:
 * 1. Ensures the user has a persistent volume (creates one if first time)
 * 2. Tries to RECONNECT to the user's existing running sandbox
 * 3. Only creates a new sandbox if none is running
 * 4. Writes task to the user's inbox on the volume
 * 5. Runs agent-loop.mjs (Claude Agent SDK with full Linux tools)
 * 6. Reads results from the outbox
 * 7. Disconnects (close) without killing — sandbox stays warm for next request
 *
 * Migrated from Val Town to Deno Deploy. Uses PostgreSQL for state tracking.
 */

import { Client, Sandbox } from "@deno/sandbox";
import {
  type AgentV2,
  clearAgentWorkerState,
  completeSandboxExecution,
  createSnapshotRecord,
  failOrphanedExecutionsForAgent,
  getAgentById,
  getDefaultSnapshotSlug,
  getEffectiveApiKey,
  getExecutionStatuses,
  getSnapshotById,
  hasActiveExecutionsForAgent,
  logSandboxExecution,
  logSandboxExecutionWithStatus,
  markSnapshotDeleted,
  rowToAgent,
  type SandboxSnapshot,
  setSnapshotDefault,
  updateAgentSandboxId,
  updateAgentVolume,
  updateAgentWorkerState,
  updateExecutionLiveState,
  updateExecutionLog,
  updateExecutionSandboxId,
  updateSnapshotRecord,
  type UserV2,
} from "../db/schema.ts";
import {
  buildAgentPersona,
  buildSandboxClaudeMd,
} from "./sandbox-claude-md.ts";
import { getTemplate } from "./agent-templates.ts";
import { type InboundAttachment } from "./email.ts";
import {
  AGENT_LOOP_PACKAGE_JSON,
  AGENT_LOOP_SOURCE,
  QUEUE_WORKER_SOURCE,
} from "./sandbox-agent-loop.ts";
import { FILE_SERVER_SOURCE } from "./sandbox-file-server.ts";
import {
  WIKI_SERVER_PACKAGE_JSON,
  WIKI_SERVER_SOURCE,
} from "./sandbox-wiki-server.ts";
import sql from "../db/client.ts";

// ============ SANDBOX GONE DETECTION ============

/** Error messages that indicate the sandbox is definitively gone (not a transient failure). */
const DEFINITIVE_GONE_PATTERNS = [
  "not found",
  "terminated",
  "does not exist",
  "no such sandbox",
  "404",
  "gone",
];

export function isSandboxDefinitelyGone(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  return DEFINITIVE_GONE_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Error messages indicating the sandbox/volume is locked by another sandbox.
 * A 423 (RESOURCE_LOCKED) or WebSocket handshake error typically means another
 * sandbox currently holds the volume mount. The stale sandbox_id should be
 * cleared and the actual running sandbox discovered via the list API.
 */
const LOCKED_BY_ANOTHER_PATTERNS: RegExp[] = [
  /\b423\b/,
  /resource_locked/i,
  /handshake_error/i,
  /sandbox_websocket_handshake/i,
];

export function isSandboxLockedByAnother(errMsg: string): boolean {
  return LOCKED_BY_ANOTHER_PATTERNS.some((pattern) => pattern.test(errMsg));
}

// ============ RUNNING SANDBOX REGISTRY ============

// Track sandboxes that are currently executing, keyed by execution ID.
// This allows the SSE streaming endpoint to read live logs.
const runningSandboxes = new Map<
  number,
  { sandbox: Sandbox; logFile: string }
>();

export function isExecutionRunning(executionId: number): boolean {
  return runningSandboxes.has(executionId);
}

export async function readRunningExecutionLog(
  executionId: number,
): Promise<string | null> {
  const entry = runningSandboxes.get(executionId);
  if (!entry) return null;
  try {
    return await entry.sandbox.fs.readTextFile(entry.logFile);
  } catch {
    return null;
  }
}

/**
 * Cross-isolate check: should this execution kill the sandbox?
 *
 * Only used for destructive operations (kill + clearing sandbox_id).
 * Checks the DB for other active executions on the same agent. The caller
 * should complete its own execution in the DB BEFORE calling this, so that
 * concurrent callers don't both see each other as active and both skip cleanup.
 */
async function shouldKillSandbox(
  agentId: number,
  executionId: number,
): Promise<boolean> {
  try {
    const othersActive = await hasActiveExecutionsForAgent(
      agentId,
      executionId,
    );
    if (othersActive) {
      console.log(
        `🔓 Sandbox kept alive: other executions active for agent ${agentId}`,
      );
      return false;
    }
  } catch (err) {
    // If DB check fails, err on the side of NOT killing (sandbox has a 10m lifetime anyway)
    console.error(
      `⚠️ DB check for active executions failed for agent ${agentId}, execution ${executionId}; not killing sandbox: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
  return true;
}

// ============ CONFIGURATION ============

const USER_HOME = "/home/app";
const AGENT_DIR = "/home/app/agent";
const FILE_SERVER_DIR = `${AGENT_DIR}/file-server`;
const WIKI_SERVER_DIR = `${AGENT_DIR}/wiki-server`;
const VOLUME_REGION = "ord";
const VOLUME_CAPACITY = "1GB";
/** Default execution timeout in milliseconds (20 minutes). Configurable per-user. */
const DEFAULT_EXECUTION_TIMEOUT_MS = 20 * 60 * 1000;
/** Default max agent turns per execution. Configurable per-user. */
const DEFAULT_MAX_TURNS = 100;

// ============ DIAGNOSTIC LOGGING ============

/**
 * Structured diagnostic log for sandbox operations.
 * Captures full context (agent, sandbox, volume, operation, timing) to make
 * it possible to trace failures end-to-end in production logs.
 */
function sandboxDiag(
  level: "info" | "warn" | "error",
  op: string,
  context: {
    agentId?: number;
    sandboxId?: string | null;
    volumeSlug?: string | null;
    executionId?: number;
    tid?: string;
    attempt?: number;
    maxAttempts?: number;
    durationMs?: number;
    error?: string;
    errorType?: string;
    extra?: Record<string, unknown>;
  },
  message: string,
): void {
  const parts: string[] = [`[sandbox-diag] op=${op}`];
  if (context.tid) parts.push(`tid=${context.tid}`);
  if (context.agentId != null) parts.push(`agent=${context.agentId}`);
  if (context.sandboxId) parts.push(`sandbox=${context.sandboxId}`);
  if (context.volumeSlug) parts.push(`volume=${context.volumeSlug}`);
  if (context.executionId != null) parts.push(`exec=${context.executionId}`);
  if (context.attempt != null) {
    parts.push(
      `attempt=${context.attempt}${
        context.maxAttempts ? "/" + context.maxAttempts : ""
      }`,
    );
  }
  if (context.durationMs != null) parts.push(`took=${context.durationMs}ms`);
  if (context.error) {
    parts.push(`err=${context.error.slice(0, 500)}`);
  }
  if (context.errorType) parts.push(`errType=${context.errorType}`);
  if (context.extra) {
    for (const [k, v] of Object.entries(context.extra)) {
      parts.push(`${k}=${String(v)}`);
    }
  }
  parts.push(`— ${message}`);

  const line = parts.join(" ");
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/**
 * Classify an error into a type for diagnostic logging.
 */
function classifyError(errMsg: string): string {
  if (isSandboxDefinitelyGone(errMsg)) return "sandbox_gone";
  if (isSandboxLockedByAnother(errMsg)) return "volume_locked";
  if (/timeout|timed out/i.test(errMsg)) return "timeout";
  if (/network|connect|ECONNREFUSED|ECONNRESET/i.test(errMsg)) {
    return "network";
  }
  if (/websocket/i.test(errMsg)) return "websocket";
  if (/volume/i.test(errMsg)) return "volume";
  return "unknown";
}

/**
 * Dump agent sandbox state for debugging — call this when operations fail
 * to capture a snapshot of what the system thinks the agent's state is.
 */
function logAgentState(op: string, agent: AgentV2, extra?: string): void {
  const age = agent.worker_last_heartbeat_at
    ? `${
      Math.round(
        (Date.now() - Date.parse(agent.worker_last_heartbeat_at)) / 1000,
      )
    }s ago`
    : "never";
  sandboxDiag("info", op, {
    agentId: agent.id,
    sandboxId: agent.sandbox_id,
    volumeSlug: agent.volume_slug,
    extra: {
      workerStatus: agent.worker_status,
      workerPid: agent.worker_pid ?? "none",
      heartbeat: age,
      hasFreshLease: hasFreshWorkerLease(agent),
    },
  }, extra ?? "Agent state snapshot");
}

const VOLUME_DIRS = [
  ".mail/inbox",
  ".mail/outbox",
  ".agent-results",
  ".agent-journal",
  ".agent-journal/archive",
  "memories",
  "repos",
  "workspace",
  "ideas",
  "people",
  "scripts",
  ".ssh",
  "raw",
  "wiki",
];

/**
 * Ensures all critical directories exist on the volume.
 * Uses mkdir -p, which is idempotent — safe to call on every execution.
 */
async function ensureDirectories(sandbox: Sandbox): Promise<void> {
  const allPaths = [...VOLUME_DIRS.map((d) => `${USER_HOME}/${d}`), AGENT_DIR]
    .join(" ");
  await sandbox.sh`bash -c ${"mkdir -p " + allPaths}`;
  await sandbox.sh`chmod 700 ${USER_HOME}/.ssh`;
}

// ============ PER-AGENT EXECUTION LOCK ============
// Two layers of locking:
// 1. In-memory lock (fast path, prevents intra-isolate races)
// 2. DB-backed advisory lock (cross-isolate coordination on Deno Deploy)

const sandboxAcquisitionLocks = new Map<number, Promise<unknown>>();

/** In-memory lock — serializes within the current Deno Deploy isolate. */
function withSandboxAcquisitionLock<T>(
  agentId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = sandboxAcquisitionLocks.get(agentId) ?? Promise.resolve();
  const next = prev
    .catch(() => {}) // don't let a failed previous acquisition block the next one
    .then(() => fn());
  sandboxAcquisitionLocks.set(agentId, next);
  next.finally(() => {
    if (sandboxAcquisitionLocks.get(agentId) === next) {
      sandboxAcquisitionLocks.delete(agentId);
    }
  }).catch(() => {});
  return next;
}

/**
 * Separate in-memory lock for interactive sandbox access (SSH, file browser).
 * This is independent from sandboxAcquisitionLocks so that browse/SSH don't
 * queue behind long-running task dispatches (which hold the main lock for
 * the full init path). Interactive access only needs to serialize against
 * other interactive access for the same agent.
 */
const interactiveSandboxLocks = new Map<number, Promise<unknown>>();

export function withInteractiveSandboxLock<T>(
  agentId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = interactiveSandboxLocks.get(agentId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => fn());
  interactiveSandboxLocks.set(agentId, next);
  next.finally(() => {
    if (interactiveSandboxLocks.get(agentId) === next) {
      interactiveSandboxLocks.delete(agentId);
    }
  }).catch(() => {});
  return next;
}

/**
 * DB-backed advisory lock — coordinates across Deno Deploy isolates.
 * Uses pg_try_advisory_lock (session-level, non-blocking) on a reserved
 * connection to prevent two isolates from racing on sandbox connect/create
 * for the same agent.
 *
 * The lock is held for the duration of fn(). To avoid pool exhaustion:
 * - The reserved connection is ONLY used for lock acquire/release
 * - fn() uses the shared sql pool for its own queries
 * - Callers must keep fn() scoped to just the sandbox acquisition window
 *   (connect or create), NOT the entire dispatch (which includes slow
 *   operations like npm install, dir init, worker spawn)
 *
 * Returns null if the lock cannot be acquired (another isolate holds it).
 * Namespace 100001 is distinct from schema migration lock (8675309).
 */
const SANDBOX_LOCK_NAMESPACE = 100001;

type ReservedConnection = Awaited<ReturnType<typeof sql.reserve>>;

async function withDbSandboxLock<T>(
  agentId: number,
  fn: (lockConn: ReservedConnection) => Promise<T>,
): Promise<T | null> {
  const reserved = await sql.reserve();
  try {
    const [{ acquired }] = await reserved`
      SELECT pg_try_advisory_lock(${SANDBOX_LOCK_NAMESPACE}, ${agentId}) AS acquired
    `;
    if (!acquired) {
      return null; // Another isolate is handling this agent
    }
    try {
      // Pass the reserved connection to fn() so it can run DB queries without
      // competing for pool connections. This prevents deadlock when many agents
      // dispatch simultaneously (each holding a reserved connection + needing a
      // pool connection for getAgentById, etc.).
      return await fn(reserved);
    } finally {
      await reserved`
        SELECT pg_advisory_unlock(${SANDBOX_LOCK_NAMESPACE}, ${agentId})
      `.catch((err: unknown) => {
        console.error(
          `⚠️ Failed to release advisory lock for agent ${agentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
  } finally {
    reserved.release();
  }
}

// ============ TYPES ============

export interface SandboxTaskInput {
  title: string;
  description: string;
  context?: string;
  inboundAttachments?: InboundAttachment[];
}

export interface FileAttachment {
  filename: string;
  path: string;
  content: string;
  mimeType: string;
  size: number;
}

export interface SandboxTaskResult {
  success: boolean;
  response: string;
  filesCreated: string[];
  fileAttachments: FileAttachment[];
  schedules: ScheduleRequest[];
  scheduleManages: ScheduleManageRequest[];
  exitCode: number;
  turns: number;
  costUsd: number | null;
  elapsedMs: number;
  error?: string;
}

export interface ScheduleRequest {
  title: string;
  description: string;
  schedule: string;
  is_recurring: boolean;
}

export interface ScheduleManageRequest {
  action: "cancel" | "reschedule";
  title: string;
  new_schedule?: string; // required for "reschedule"
  new_is_recurring?: boolean; // optional for "reschedule", defaults to current value
}

// ============ VOLUME MANAGEMENT ============

export async function ensureAgentVolume(
  client: Client,
  user: UserV2,
  agent: AgentV2,
): Promise<string> {
  const agentSlug = slugify(agent.agent_address.split("@")[0]).slice(0, 40);
  const volumeSlug = `email-agent-${user.id}-${agentSlug || "default"}`;

  if (agent.volume_slug) {
    try {
      const t0 = Date.now();
      await client.volumes.get(agent.volume_slug);
      sandboxDiag("info", "volume-get", {
        agentId: agent.id,
        volumeSlug: agent.volume_slug,
        durationMs: Date.now() - t0,
      }, "Reusing existing volume");
      return agent.volume_slug;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      sandboxDiag("warn", "volume-get", {
        agentId: agent.id,
        volumeSlug: agent.volume_slug,
        error: errMsg,
        errorType: classifyError(errMsg),
      }, "Volume lookup failed, will recreate");
    }
  }

  // Retry volume creation up to 3 times — transient API errors shouldn't
  // block the entire dispatch.
  let lastCreateErr = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const t0 = Date.now();
      const volume = await client.volumes.create({
        slug: volumeSlug,
        region: VOLUME_REGION,
        capacity: VOLUME_CAPACITY,
      });
      sandboxDiag("info", "volume-create", {
        agentId: agent.id,
        volumeSlug: volume.slug,
        attempt,
        maxAttempts: 3,
        durationMs: Date.now() - t0,
      }, `Created new volume (${volume.capacity} bytes)`);
      lastCreateErr = "";
      break;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("already exists") || errMsg.includes("conflict")) {
        sandboxDiag("info", "volume-create", {
          agentId: agent.id,
          volumeSlug: volumeSlug,
          attempt,
        }, "Volume already exists, reusing");
        lastCreateErr = "";
        break;
      }
      lastCreateErr = errMsg;
      sandboxDiag("error", "volume-create", {
        agentId: agent.id,
        volumeSlug: volumeSlug,
        attempt,
        maxAttempts: 3,
        error: errMsg,
        errorType: classifyError(errMsg),
      }, `Volume creation failed (attempt ${attempt}/3)`);
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  if (lastCreateErr) {
    throw new Error(
      `Failed to create volume ${volumeSlug} after 3 attempts: ${lastCreateErr}`,
    );
  }

  await updateAgentVolume(agent.id, volumeSlug, volumeSlug, VOLUME_REGION);
  return volumeSlug;
}

// ============ SANDBOX DISCOVERY VIA API ============

/**
 * Check if a running sandbox already exists for this agent via the Deno Sandbox API.
 * This is a source-of-truth check that catches cases where the DB state is stale
 * (e.g., sandbox_id was cleared but the sandbox is still running).
 * Returns the sandbox ID if found, null otherwise.
 */
export async function findRunningSandboxForAgent(
  client: Client,
  agentId: number,
): Promise<string | null> {
  try {
    // SandboxesListOptions only supports { labels }, not status filtering.
    // Filter for running sandboxes client-side.
    const sandboxes = await client.sandboxes.list({
      labels: { "agent-id": String(agentId) },
    });
    if (Array.isArray(sandboxes)) {
      // deno-lint-ignore no-explicit-any
      const running = sandboxes.find((s: any) =>
        s.status === "running" && s.id
      );
      if (running) {
        console.log(
          `🔍 Found existing running sandbox ${running.id} for agent ${agentId} via API list`,
        );
        return running.id;
      }
    }
  } catch (err) {
    // API list is best-effort — if it fails, fall through to create
    console.warn(
      `⚠️ Could not list sandboxes for agent ${agentId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return null;
}

// ============ SANDBOX LIFECYCLE ============

async function healthCheckSandbox(sandbox: Sandbox): Promise<boolean> {
  try {
    const result = await Promise.race([
      sandbox.sh`echo "health-ok"`.text(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("health check timed out")), 10_000)
      ),
    ]);
    return result.trim() === "health-ok";
  } catch {
    return false;
  }
}

/**
 * Compute sandbox timeout string from execution timeout.
 * We use a short initial timeout (10m) to avoid paying for idle sandboxes.
 * The worker's heartbeat callback extends the sandbox timeout periodically
 * to keep it alive during active executions. When a new task is dispatched,
 * the fast path also extends the timeout, so sandboxes stay warm as long
 * as they're being used.
 * Returns a duration string (e.g. "10m") for the Sandbox.create({ timeout }) option.
 */
function computeSandboxLifetime(_effectiveTimeoutMs: number): string {
  return "10m";
}

export async function getOrCreateSandbox(
  client: Client,
  user: UserV2,
  agent: AgentV2,
  volumeSlug: string,
  maxTurns?: number,
  effectiveTimeoutMs?: number,
  defaultSnapshotSlug?: string | null,
): Promise<{ sandbox: Sandbox; isNew: boolean }> {
  const labels = { "user-id": String(user.id), "agent-id": String(agent.id) };
  const sandboxLifetime = computeSandboxLifetime(
    effectiveTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
  );

  logAgentState(
    "get-or-create-start",
    agent,
    "Beginning sandbox acquisition (blocking path)",
  );

  // Strategy 1: Try direct reconnect via stored sandbox_id
  let volumeIsLocked = false;
  if (agent.sandbox_id) {
    try {
      const t0 = Date.now();
      sandboxDiag("info", "sandbox-reconnect", {
        agentId: agent.id,
        sandboxId: agent.sandbox_id,
        volumeSlug,
      }, "Attempting reconnect to stored sandbox_id");
      const sandbox = await Sandbox.connect({ id: agent.sandbox_id });
      sandboxDiag("info", "sandbox-reconnect", {
        agentId: agent.id,
        sandboxId: sandbox.id,
        durationMs: Date.now() - t0,
      }, "Reconnected, running health check");
      try {
        await sandbox.extendTimeout(sandboxLifetime);
      } catch (extErr) {
        sandboxDiag("warn", "sandbox-extend-timeout", {
          agentId: agent.id,
          sandboxId: sandbox.id,
          error: extErr instanceof Error ? extErr.message : String(extErr),
        }, "Could not extend sandbox timeout");
      }
      const healthy = await healthCheckSandbox(sandbox);
      if (!healthy) {
        sandboxDiag("warn", "sandbox-health-check", {
          agentId: agent.id,
          sandboxId: sandbox.id,
          volumeSlug,
        }, "Reconnected but health check failed, killing sandbox");
        try {
          await sandbox.kill();
        } catch (killErr) {
          sandboxDiag("error", "sandbox-kill", {
            agentId: agent.id,
            sandboxId: sandbox.id,
            error: killErr instanceof Error ? killErr.message : String(killErr),
          }, "Failed to kill unhealthy sandbox");
        }
        // Clear stale sandbox_id so we don't keep connecting to a dead sandbox
        await updateAgentSandboxId(agent.id, null);
        // Fall through to Strategy 1.5 / 2
      } else {
        return { sandbox, isNew: false };
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      sandboxDiag("warn", "sandbox-reconnect", {
        agentId: agent.id,
        sandboxId: agent.sandbox_id,
        volumeSlug,
        error: errMsg,
        errorType: classifyError(errMsg),
      }, "Could not reconnect to stored sandbox");
      if (isSandboxLockedByAnother(errMsg)) {
        volumeIsLocked = true;
      } else if (isSandboxDefinitelyGone(errMsg)) {
        // Clear stale sandbox_id immediately
        await updateAgentSandboxId(agent.id, null);
        await clearAgentWorkerState(agent.id);
      }
    }
  }

  // Strategy 1.5: Check if a running sandbox exists via API (source of truth)
  // This catches cases where DB state is stale but the sandbox is still running.
  const t0Api = Date.now();
  const existingId = await findRunningSandboxForAgent(client, agent.id);
  sandboxDiag(
    "info",
    "api-list-check",
    {
      agentId: agent.id,
      durationMs: Date.now() - t0Api,
      extra: { foundSandboxId: existingId ?? "none", volumeIsLocked },
    },
    existingId
      ? "Found running sandbox via API"
      : "No running sandbox found via API",
  );

  if (existingId) {
    // Retry with backoff — 423 can be transient if another connection is releasing
    let connectErr = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const t0 = Date.now();
        const sandbox = await Sandbox.connect({ id: existingId });
        sandboxDiag("info", "sandbox-reconnect-api", {
          agentId: agent.id,
          sandboxId: existingId,
          attempt: attempt + 1,
          maxAttempts: 5,
          durationMs: Date.now() - t0,
        }, "Reconnected to API-discovered sandbox");
        await updateAgentSandboxId(agent.id, existingId);
        try {
          await sandbox.extendTimeout(sandboxLifetime);
        } catch (extErr) {
          sandboxDiag("warn", "sandbox-extend-timeout", {
            agentId: agent.id,
            sandboxId: existingId,
            error: extErr instanceof Error ? extErr.message : String(extErr),
          }, "Could not extend sandbox timeout");
        }
        return { sandbox, isNew: false };
      } catch (err) {
        connectErr = err instanceof Error ? err.message : String(err);
        sandboxDiag("warn", "sandbox-reconnect-api", {
          agentId: agent.id,
          sandboxId: existingId,
          attempt: attempt + 1,
          maxAttempts: 5,
          error: connectErr,
          errorType: classifyError(connectErr),
        }, "Connect to API-found sandbox failed");
        if (isSandboxDefinitelyGone(connectErr)) break;
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
    }
    // If the API-found sandbox is definitively gone (e.g. 404 during retries),
    // the volume lock is no longer held — safe to fall through to create.
    if (isSandboxDefinitelyGone(connectErr)) {
      sandboxDiag("info", "sandbox-gone-api", {
        agentId: agent.id,
        sandboxId: existingId,
        volumeSlug,
      }, "API-found sandbox gone, volume released — falling through to create");
      volumeIsLocked = false;
    } else if (volumeIsLocked || isSandboxLockedByAnother(connectErr)) {
      sandboxDiag("error", "volume-locked-stuck", {
        agentId: agent.id,
        sandboxId: existingId,
        volumeSlug,
        error: connectErr,
      }, "Volume locked, cannot connect, cannot create — user must retry");
      throw new Error(
        `Volume is locked by sandbox ${existingId} but cannot connect to it (${connectErr}). The sandbox may be shutting down — please retry in a few minutes.`,
      );
    }
  } else if (volumeIsLocked) {
    sandboxDiag(
      "error",
      "volume-locked-orphan",
      {
        agentId: agent.id,
        volumeSlug,
      },
      "Volume locked by unknown sandbox (not found via API) — user must retry",
    );
    throw new Error(
      `Volume is locked by another sandbox but it could not be found via API. The sandbox may be shutting down — please retry in a few minutes.`,
    );
  }

  // Strategy 2: Create a new sandbox — retry up to 3 times for transient errors
  let createErr = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const t0 = Date.now();
      const sandbox = await Sandbox.create({
        region: VOLUME_REGION,
        timeout: sandboxLifetime,
        ...(defaultSnapshotSlug ? { root: defaultSnapshotSlug } : {}),
        labels,
        env: {
          HOME: USER_HOME,
          AGENT_MODEL: "claude-sonnet-4-6",
          AGENT_MAX_TURNS: String(maxTurns ?? DEFAULT_MAX_TURNS),
          AGENT_EXECUTION_TIMEOUT_S: String(
            Math.floor(
              (effectiveTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS) / 1000,
            ),
          ),
        },
        secrets: {
          ANTHROPIC_API_KEY: {
            hosts: ["api.anthropic.com"],
            value: getEffectiveApiKey(user),
          },
        },
        volumes: {
          [USER_HOME]: volumeSlug,
        },
      });

      sandboxDiag("info", "sandbox-create", {
        agentId: agent.id,
        sandboxId: sandbox.id,
        volumeSlug,
        attempt,
        maxAttempts: 3,
        durationMs: Date.now() - t0,
        customApiKey: !!user.custom_anthropic_api_key,
      }, `Created new sandbox (timeout: ${sandboxLifetime})`);
      await updateAgentSandboxId(agent.id, sandbox.id);
      return { sandbox, isNew: true };
    } catch (err) {
      createErr = err instanceof Error ? err.message : String(err);
      sandboxDiag("error", "sandbox-create", {
        agentId: agent.id,
        volumeSlug,
        attempt,
        maxAttempts: 3,
        error: createErr,
        errorType: classifyError(createErr),
      }, "Sandbox creation failed");
      // If the volume is locked, no point retrying
      if (isSandboxLockedByAnother(createErr)) {
        throw new Error(
          `Cannot create sandbox for agent ${agent.id}: volume ${volumeSlug} is locked (${createErr}). Please retry in a few minutes.`,
        );
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  throw new Error(
    `Failed to create sandbox for agent ${agent.id} (volume: ${volumeSlug}) after 3 attempts: ${createErr}`,
  );
}

// ============ VOLUME INITIALIZATION ============

async function initializeVolume(
  sandbox: Sandbox,
  user: UserV2,
  agent: AgentV2,
) {
  // Look up template if the agent has one assigned
  const template = agent.template ? getTemplate(agent.template) : undefined;

  const claudeMd = buildSandboxClaudeMd({
    userName: user.name || undefined,
    agentName: agent.agent_name,
    agentAddress: agent.agent_address,
    templateSections: template?.claudeMdSections,
  });
  await sandbox.fs.writeTextFile(`${USER_HOME}/CLAUDE.md`, claudeMd);

  const persona = buildAgentPersona({
    userName: user.name || undefined,
    agentName: agent.agent_name,
    agentAddress: agent.agent_address,
    personaOverride: template?.personaOverride,
  });
  await sandbox.fs.writeTextFile(`${USER_HOME}/agents.md`, persona);

  const todoContent = template?.todoMd ||
    "# TODO\n\n## Active\n_No tasks yet._\n\n## Completed\n\n## Someday\n";
  await sandbox.fs.writeTextFile(`${USER_HOME}/TODO.md`, todoContent);

  // Write template-specific initial files
  if (template?.initialFiles) {
    for (const file of template.initialFiles) {
      // Ensure parent directory exists
      const dir = file.path.substring(0, file.path.lastIndexOf("/"));
      if (dir) {
        await sandbox.sh`mkdir -p ${USER_HOME}/${dir}`;
      }
      await sandbox.fs.writeTextFile(`${USER_HOME}/${file.path}`, file.content);
    }
    console.log(
      `📋 Applied template "${template.slug}" — wrote ${template.initialFiles.length} initial file(s)`,
    );
  }

  await sandbox.fs.writeTextFile(
    `${AGENT_DIR}/agent-loop.mjs`,
    AGENT_LOOP_SOURCE,
  );
  await sandbox.fs.writeTextFile(
    `${AGENT_DIR}/package.json`,
    AGENT_LOOP_PACKAGE_JSON,
  );
  await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;

  console.log(
    `📦 Initialized workspace for agent ${agent.id} (${agent.agent_name}) of user ${user.id} (${user.email})${
      template ? ` [template: ${template.slug}]` : ""
    }`,
  );
}

// ============ AGENT-LOOP SYNC ============

/**
 * Ensures the agent-loop.mjs and its dependencies are current on the sandbox.
 * Called for both new sandboxes (where volume already exists) and reconnected ones.
 */
async function ensureAgentLoop(
  sandbox: Sandbox,
  agentId: number,
  isNew: boolean,
): Promise<void> {
  await sandbox.sh`mkdir -p ${AGENT_DIR}`;
  await sandbox.fs.writeTextFile(
    `${AGENT_DIR}/agent-loop.mjs`,
    AGENT_LOOP_SOURCE,
  );

  if (isNew) {
    // New sandbox, volume already has CLAUDE.md — install deps if missing
    await sandbox.fs.writeTextFile(
      `${AGENT_DIR}/package.json`,
      AGENT_LOOP_PACKAGE_JSON,
    );
    try {
      await sandbox.sh`test -d ${AGENT_DIR}/node_modules`;
    } catch {
      await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;
    }
  } else {
    // Reconnected sandbox — only reinstall if package.json changed
    try {
      const currentPkg = await sandbox.fs.readTextFile(
        `${AGENT_DIR}/package.json`,
      );
      if (currentPkg.trim() !== AGENT_LOOP_PACKAGE_JSON.trim()) {
        await sandbox.fs.writeTextFile(
          `${AGENT_DIR}/package.json`,
          AGENT_LOOP_PACKAGE_JSON,
        );
        await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;
        console.log(`📦 Updated agent-loop dependencies for agent ${agentId}`);
      }
    } catch {
      await sandbox.fs.writeTextFile(
        `${AGENT_DIR}/package.json`,
        AGENT_LOOP_PACKAGE_JSON,
      );
      await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;
    }
  }

  // Merge new CLAUDE.md sections into existing agents.
  // This ensures existing users get new features (like the Knowledge Base)
  // without overwriting their agent's customizations.
  try {
    const claudeMd = await sandbox.fs.readTextFile(`${USER_HOME}/CLAUDE.md`);
    if (!claudeMd.includes("## Knowledge Base")) {
      // Generate the template to extract the KB section
      const template = buildSandboxClaudeMd();
      const kbMarker = "## Knowledge Base";
      const kbStart = template.indexOf(kbMarker);
      if (kbStart !== -1) {
        // Find the end: next ## heading at the same level, or end of template section
        const afterKb = template.indexOf("\n## ", kbStart + kbMarker.length);
        const kbSection = afterKb !== -1
          ? template.slice(kbStart, afterKb)
          : template.slice(kbStart);
        await sandbox.fs.writeTextFile(
          `${USER_HOME}/CLAUDE.md`,
          claudeMd.trimEnd() + "\n\n" + kbSection.trim() + "\n",
        );
        console.log(
          `📚 Merged Knowledge Base instructions into CLAUDE.md for agent ${agentId}`,
        );
      }
    }
  } catch {
    // Non-critical — don't fail the task if merge fails
  }
}

// ============ TASK EXECUTION ============

/**
 * Pre-create an execution record so callers can get the ID before
 * the (potentially long-running) task starts. Pass the returned ID
 * as `existingExecutionId` to `executeSandboxTask`.
 */
export async function preCreateExecution(
  user: UserV2,
  agent: AgentV2,
  task: SandboxTaskInput,
  trigger: {
    type: "email" | "scheduled_task" | "admin" | "voice";
    id?: string;
  },
): Promise<number> {
  return await logSandboxExecution({
    userId: user.id,
    triggerType: trigger.type,
    triggerId: trigger.id,
    agentId: agent.id,
    taskTitle: task.title,
    taskDescription: task.description,
  });
}

export async function executeSandboxTask(
  user: UserV2,
  agent: AgentV2,
  task: SandboxTaskInput,
  trigger: {
    type: "email" | "scheduled_task" | "admin" | "voice";
    id?: string;
  },
  retryCount = 0,
  existingExecutionId?: number,
): Promise<SandboxTaskResult> {
  const executionId = existingExecutionId ?? await logSandboxExecution({
    userId: user.id,
    triggerType: trigger.type,
    triggerId: trigger.id,
    agentId: agent.id,
    taskTitle: task.title,
    taskDescription: task.description,
  });

  const startTime = Date.now();
  const effectiveMaxTurns = user.max_turns_per_execution ?? DEFAULT_MAX_TURNS;
  const effectiveTimeoutMs = user.execution_timeout_seconds
    ? user.execution_timeout_seconds * 1000
    : DEFAULT_EXECUTION_TIMEOUT_MS;

  // Fetch default snapshot slug before acquiring the lock (DB read, not sandbox op)
  const snapshotSlug = await getDefaultSnapshotSlug();

  // Serialize full execution per agent to prevent concurrent agent-loops
  // from competing for inbox tasks and exhausting turn budgets.
  // The lock callback returns a result or a { needsRetry } sentinel so
  // the retry can happen OUTSIDE the lock (avoiding deadlock).
  const lockResult = await withSandboxAcquisitionLock(agent.id, async () => {
    let sandbox: Sandbox | null = null;

    try {
      // Get or create sandbox — re-reads agent from DB for fresh sandbox_id.
      const freshAgent = await getAgentById(agent.id) ?? agent;
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, freshAgent);
      const { sandbox: sb, isNew } = await getOrCreateSandbox(
        client,
        user,
        freshAgent,
        volumeSlug,
        effectiveMaxTurns,
        effectiveTimeoutMs,
        snapshotSlug,
      );
      sandbox = sb;

      // Check if workspace needs initialization
      let needsInit = false;
      try {
        await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
      } catch {
        needsInit = true;
      }

      // Always ensure critical directories exist (idempotent)
      await ensureDirectories(sandbox);

      if (needsInit) {
        await initializeVolume(sandbox, user, agent);
      } else {
        await ensureAgentLoop(sandbox, agent.id, isNew);
      }

      // Write task to inbox
      const taskId = Date.now();
      const taskRand = Math.random().toString(36).slice(2, 8);
      const taskFilename = `task-${taskId}-${taskRand}-${
        slugify(task.title)
      }.md`;

      // Write inbound attachment files to the sandbox so the agent can read them
      const attachmentPaths: string[] = [];
      if (task.inboundAttachments && task.inboundAttachments.length > 0) {
        // Use /tmp so attachments don't accumulate on the persistent 1GB volume
        const attachDir = `/tmp/mail-attachments-${taskId}-${taskRand}`;
        await sandbox.sh`mkdir -p ${attachDir}`;
        const usedNames = new Set<string>();
        for (const att of task.inboundAttachments) {
          if (!att.content) {
            console.log(`📎 Skipping attachment "${att.name}" (no content)`);
            continue;
          }
          // Sanitize filename: strip path separators to prevent traversal
          let safeName = att.name.replace(/[/\\]/g, "_").replace(/^\.+/, "_");
          if (!safeName) safeName = "attachment";
          // Deduplicate filenames
          if (usedNames.has(safeName)) {
            const ext = safeName.includes(".")
              ? "." + safeName.split(".").pop()
              : "";
            const base = ext ? safeName.slice(0, -ext.length) : safeName;
            let i = 2;
            while (usedNames.has(`${base}-${i}${ext}`)) i++;
            safeName = `${base}-${i}${ext}`;
          }
          usedNames.add(safeName);
          const filePath = `${attachDir}/${safeName}`;
          const tempB64 = `${filePath}.b64`;
          try {
            // Write base64 content to temp file, decode to final path, clean up in one shell call
            await sandbox.fs.writeTextFile(tempB64, att.content);
            await sandbox
              .sh`base64 -d ${tempB64} > ${filePath}; rm -f ${tempB64}`;
            attachmentPaths.push(filePath);
            console.log(
              `📎 Wrote attachment "${safeName}" to sandbox (${att.size} bytes)`,
            );
          } catch (err) {
            console.error(`⚠️ Failed to write attachment "${safeName}":`, err);
            try {
              await sandbox.sh`rm -f ${tempB64}`;
            } catch (rmErr) {
              console.error(
                `⚠️ Failed to clean up temp file ${tempB64}: ${
                  rmErr instanceof Error ? rmErr.message : String(rmErr)
                }`,
              );
            }
          }
        }
      }

      const taskContent = buildTaskFile(taskId, task, attachmentPaths);
      try {
        await sandbox.fs.writeTextFile(
          `${USER_HOME}/.mail/inbox/${taskFilename}`,
          taskContent,
        );
        console.log(`📥 Wrote task file: ${taskFilename}`);
      } catch (writeErr) {
        const writeErrMsg = writeErr instanceof Error
          ? writeErr.message
          : String(writeErr);
        console.error(`❌ Failed to write task to inbox: ${writeErrMsg}`);
        throw writeErr;
      }

      // Run the agent loop
      const logFile = `/tmp/agent-${taskId}-${taskRand}.log`;
      const scriptFile = `/tmp/run-agent-${taskId}-${taskRand}.sh`;
      runningSandboxes.set(executionId, { sandbox, logFile });
      console.log(
        `🚀 Running sandbox task for agent ${agent.id} (${agent.agent_name}, user ${user.id}): "${task.title}" (timeout=${
          effectiveTimeoutMs / 1000
        }s, maxTurns=${effectiveMaxTurns})`,
      );
      await sandbox.fs.writeTextFile(
        scriptFile,
        `cd ${USER_HOME} && AGENT_MAX_TURNS=${effectiveMaxTurns} AGENT_EXECUTION_TIMEOUT_S=${
          Math.floor(effectiveTimeoutMs / 1000)
        } node ${AGENT_DIR}/agent-loop.mjs > ${logFile} 2>&1; echo "EXIT=\\$?" >> ${logFile}`,
      );
      console.log(
        `🔧 Command: node agent-loop.mjs (maxTurns=${effectiveMaxTurns}, timeout=${
          Math.floor(effectiveTimeoutMs / 1000)
        }s, log=${logFile})`,
      );

      // Mark as running immediately so cross-isolate SSE knows we're alive
      await updateExecutionLog(executionId, "", "running");

      // Periodically flush logs to DB so other isolates can stream them
      const flushInterval = setInterval(async () => {
        try {
          const log = await sandbox!.fs.readTextFile(logFile);
          if (log) {
            await updateExecutionLog(executionId, log);
          }
        } catch (logErr) {
          // Log file may not exist yet during sandbox startup — only warn on unexpected errors
          const logErrMsg = logErr instanceof Error
            ? logErr.message
            : String(logErr);
          if (
            !logErrMsg.includes("No such file") &&
            !logErrMsg.includes("not found")
          ) {
            console.warn(
              `⚠️ Failed to read sandbox log file for execution ${executionId}: ${logErrMsg}`,
            );
          }
        }
      }, 2000);

      let didTimeout = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          sandbox.sh`bash ${scriptFile}`,
          new Promise((_, reject) => {
            timeoutTimer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Agent execution timed out after ${
                      effectiveTimeoutMs / 1000
                    } seconds`,
                  ),
                ),
              effectiveTimeoutMs,
            );
          }),
        ]);
      } catch (execErr) {
        const msg = execErr instanceof Error
          ? execErr.message
          : String(execErr);
        if (msg.includes("timed out")) {
          didTimeout = true;
          console.log(
            `⏱️ Agent execution timed out after ${
              effectiveTimeoutMs / 1000
            }s for agent ${agent.id}`,
          );
        } else {
          throw execErr;
        }
      } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        clearInterval(flushInterval);
      }

      // Read captured output (even on timeout — agent may have written partial results)
      let agentLog = "";
      let exitCode = didTimeout ? 1 : 0;
      try {
        agentLog = await sandbox.fs.readTextFile(logFile);
        if (!didTimeout) {
          const exitMatch = agentLog.match(/EXIT=(\d+)/);
          exitCode = exitMatch ? parseInt(exitMatch[1], 10) : 0;
        }
        console.log(
          `📋 Agent log (${agentLog.length} chars, exit=${exitCode}, timeout=${didTimeout}):\n${
            agentLog.slice(0, 2000)
          }`,
        );
        if (exitCode !== 0 && !didTimeout) {
          const meaning = exitCode === 143
            ? " (SIGTERM)"
            : exitCode === 137
            ? " (SIGKILL/OOM)"
            : exitCode === 130
            ? " (SIGINT)"
            : exitCode === 1
            ? " (error)"
            : "";
          console.log(`⚠️ Non-zero exit code: ${exitCode}${meaning}`);
        }
      } catch (logErr) {
        const logErrMsg = logErr instanceof Error
          ? logErr.message
          : String(logErr);
        console.log(`⚠️ Could not read agent log: ${logErrMsg}`);
      }

      // Read heartbeat to detect sandbox state
      let heartbeat: {
        status?: string;
        turn?: number;
        totalToolCalls?: number;
        error?: string;
      } | null = null;
      try {
        const hbJson = await sandbox
          .sh`cat ${USER_HOME}/.agent-heartbeat 2>/dev/null || true`.text();
        if (hbJson.trim()) heartbeat = JSON.parse(hbJson);
      } catch (hbErr) {
        // Heartbeat file may be partial/empty during timeout races — warn, don't error
        console.warn(
          `⚠️ Failed to read agent heartbeat: ${
            hbErr instanceof Error ? hbErr.message : String(hbErr)
          }`,
        );
      }
      if (heartbeat) {
        console.log(
          `💓 Heartbeat: status=${heartbeat.status}, turn=${
            heartbeat.turn ?? "?"
          }, toolCalls=${heartbeat.totalToolCalls ?? "?"}`,
        );
      }

      // Read results (even on timeout — agent may have written some responses)
      console.log(`📤 Reading outbox results...`);
      const response = await readOutboxResponse(sandbox, taskId);
      const filesCreated = await readOutboxFiles(sandbox, taskId);
      const schedules = await readOutboxSchedules(sandbox);
      const scheduleManages = await readOutboxScheduleManage(sandbox);
      const cycleResult = await readLatestCycleResult(sandbox);
      console.log(
        `📤 Outbox: response=${
          response ? response.length + " chars" : "none"
        }, files=${filesCreated.length}, schedules=${schedules.length}, manages=${scheduleManages.length}, cycleResult=${
          cycleResult ? "found" : "missing"
        }`,
      );

      let fileAttachments: FileAttachment[] = [];
      if (filesCreated.length > 0) {
        console.log(
          `📎 Reading ${filesCreated.length} file(s) for email attachment...`,
        );
        fileAttachments = await readFileAttachments(sandbox, filesCreated);
        console.log(
          `📎 Successfully read ${fileAttachments.length} attachment(s)`,
        );
      }

      const elapsedMs = Date.now() - startTime;
      const turns = cycleResult?.turns || 0;
      const costUsd = cycleResult?.cost_usd ?? null;

      // Log structured cycle result for system debugging
      if (cycleResult) {
        console.log(
          `📊 Cycle result: status=${cycleResult.status}, turns=${turns}, cost=$${
            costUsd?.toFixed(4) ?? "?"
          }, stop_reason=${
            cycleResult.stop_reason || "unknown"
          }, total_tool_calls=${cycleResult.total_tool_calls ?? "?"}`,
        );
        if (
          cycleResult.query_attempts != null && cycleResult.query_attempts > 1
        ) {
          console.log(
            `📊 Agent retried internally ${cycleResult.query_attempts} time(s)${
              cycleResult.session_id
                ? ` (session: ${cycleResult.session_id})`
                : ""
            }${cycleResult.idle_timeout ? " [idle timeout triggered]" : ""}`,
          );
        }
        if (cycleResult.last_tool_call) {
          console.log(
            `📊 Last tool call: ${cycleResult.last_tool_call.name}${
              cycleResult.last_tool_call.error
                ? " (ERROR: " + cycleResult.last_tool_call.error.slice(0, 200) +
                  ")"
                : ""
            }`,
          );
        }
        if (cycleResult.error) {
          console.log(`📊 Cycle error: ${cycleResult.error.slice(0, 500)}`);
        }
      } else {
        console.log(
          `⚠️ No cycle result found — agent may have crashed before writing results`,
        );
      }

      // Detect suspiciously fast exits with no work done
      const MINIMUM_EXPECTED_MS = 15_000;
      const isInstantExit = !didTimeout && elapsedMs < MINIMUM_EXPECTED_MS &&
        turns === 0 && !response;

      if (isInstantExit && retryCount === 0 && !existingExecutionId) {
        console.log(
          `⚠️ Agent exited suspiciously fast (${elapsedMs}ms, 0 turns, no response). Will retry after lock release.`,
        );
        console.log(`📋 Failed agent log:\n${agentLog}`);

        runningSandboxes.delete(executionId);

        // Complete execution in DB BEFORE the kill check so concurrent
        // callers don't both see each other as active and both skip cleanup.
        await completeSandboxExecution(executionId, {
          status: "failure",
          turns: 0,
          elapsedMs,
          errorMessage: `Agent instant exit (${elapsedMs}ms). Retrying. Log: ${
            agentLog.slice(0, 500)
          }`,
          logOutput: agentLog || undefined,
        });

        if (await shouldKillSandbox(agent.id, executionId)) {
          // sandbox_id is NOT cleared — kill just stops the sandbox,
          // the ID remains valid. Next dispatch will create a new one and overwrite.
          try {
            await sandbox.kill();
          } catch (killErr) {
            console.error(
              `⚠️ Failed to kill sandbox for retry: ${
                killErr instanceof Error ? killErr.message : String(killErr)
              }`,
            );
          }
        } else {
          try {
            await sandbox.close();
          } catch (closeErr) {
            console.error(
              `⚠️ Failed to close sandbox for retry: ${
                closeErr instanceof Error ? closeErr.message : String(closeErr)
              }`,
            );
          }
        }
        sandbox = null;

        // Signal retry needed — actual retry happens outside the lock to avoid deadlock
        return { needsRetry: true as const };
      }

      if (isInstantExit) {
        console.log(
          `⚠️ Agent exited instantly on retry (${elapsedMs}ms, 0 turns). Giving up.`,
        );
      }

      // Build a meaningful error message from all available data
      const cycleError = cycleResult?.error;
      const cycleStopReason = cycleResult?.stop_reason;
      const isAgentError = cycleResult?.is_error_result ||
        cycleResult?.status === "error" ||
        cycleResult?.status === "premature_exit";
      const lastTool = cycleResult?.last_tool_call;

      let errorMsg: string | undefined;
      if (didTimeout) {
        errorMsg = `Agent execution timed out after ${
          effectiveTimeoutMs / 1000
        }s (completed ${turns} turns, ${
          cycleResult?.total_tool_calls ?? 0
        } tool calls)`;
        if (lastTool) {
          errorMsg += `. Last action: ${lastTool.name}`;
        }
      } else if (isInstantExit) {
        errorMsg = `Agent exited instantly (${elapsedMs}ms, 0 turns)`;
      } else if (isAgentError && cycleError) {
        errorMsg = cycleError.slice(0, 1000);
        if (lastTool) {
          errorMsg += ` | Last tool: ${lastTool.name}`;
          if (lastTool.error) {
            errorMsg += ` (error: ${lastTool.error.slice(0, 200)})`;
          }
        }
      } else if (exitCode !== 0) {
        // Agent process exited with non-zero — build message from log + cycle result
        const parts: string[] = [];
        if (cycleError) parts.push(cycleError.slice(0, 500));
        if (cycleStopReason) parts.push(`stop_reason: ${cycleStopReason}`);
        if (lastTool) {
          parts.push(
            `last_tool: ${lastTool.name}${
              lastTool.error
                ? " (error: " + lastTool.error.slice(0, 200) + ")"
                : ""
            }`,
          );
        }
        if (parts.length > 0) {
          errorMsg = parts.join(" | ");
        } else {
          // Fall back to log tail if no structured data available
          const logTail = agentLog.slice(-1000).trim();
          errorMsg = logTail || `Agent exited with code ${exitCode}`;
        }
      }

      const finalStatus = didTimeout
        ? "timeout"
        : (exitCode === 0 && !isInstantExit && !isAgentError)
        ? "success"
        : "failure";

      // Complete execution in DB BEFORE removing from in-memory registry,
      // so SSE streams can read the final log from either path without a gap.
      await completeSandboxExecution(executionId, {
        status: finalStatus,
        turns,
        costUsd: costUsd ?? undefined,
        elapsedMs,
        errorMessage: errorMsg,
        logOutput: agentLog || undefined,
      });

      runningSandboxes.delete(executionId);
      // Disconnect without killing — sandbox stays warm for next request.
      try {
        await sandbox.close();
      } catch (closeErr) {
        console.error(
          `⚠️ Failed to close sandbox after execution: ${
            closeErr instanceof Error ? closeErr.message : String(closeErr)
          }`,
        );
      }
      sandbox = null;

      return {
        success: finalStatus === "success",
        response: didTimeout
          ? (response ||
            `I ran out of time processing your request (${
              effectiveTimeoutMs / 1000
            }s timeout, ${turns} turns completed). I may have partially completed the work — please check and resend if needed.`)
          : isInstantExit
          ? `I had trouble processing your request — the agent exited unexpectedly. Please try resending your email.`
          : isAgentError && !response
          ? `I encountered an error while processing your request: ${
            cycleError || "unknown error"
          }. Please try resending your email.`
          : response || `Task "${task.title}" was processed.`,
        filesCreated,
        fileAttachments,
        schedules,
        scheduleManages,
        exitCode,
        turns,
        costUsd,
        elapsedMs,
      };
    } catch (error) {
      const elapsedMs = Date.now() - startTime;
      const errMsg = error instanceof Error ? error.message : String(error);
      const errStack = error instanceof Error ? error.stack : undefined;

      console.error(
        `❌ Sandbox execution failed for agent ${agent.id} (${agent.agent_name}): ${errMsg}`,
      );
      if (errStack) {
        console.error(`❌ Stack trace: ${errStack}`);
      }

      runningSandboxes.delete(executionId);
      if (sandbox) {
        try {
          await sandbox.close();
        } catch (closeErr) {
          console.error(
            `⚠️ Failed to close sandbox in error handler: ${
              closeErr instanceof Error ? closeErr.message : String(closeErr)
            }`,
          );
        }
      }

      // Classify the error for better user-facing messages
      const isTimeout = errMsg.includes("timed out");
      const isSandboxError = errMsg.includes("sandbox") ||
        errMsg.includes("Sandbox");
      const isNetworkError = errMsg.includes("fetch") ||
        errMsg.includes("network") || errMsg.includes("ECONNREFUSED");

      let userMessage: string;
      if (isTimeout) {
        userMessage = `Your request timed out after ${
          effectiveTimeoutMs / 1000
        }s. The task may have been partially completed.`;
      } else if (isSandboxError) {
        userMessage =
          `There was a problem with the execution environment. Please try again — if the issue persists, it may require admin attention.`;
      } else if (isNetworkError) {
        userMessage =
          `A network error occurred while processing your request. Please try again.`;
      } else {
        userMessage =
          `I encountered an error while processing your request: ${errMsg}`;
      }

      await completeSandboxExecution(executionId, {
        status: isTimeout ? "timeout" : "failure",
        elapsedMs,
        errorMessage: errMsg.slice(0, 2000),
      });

      return {
        success: false,
        response: userMessage,
        filesCreated: [],
        fileAttachments: [],
        schedules: [],
        scheduleManages: [],
        exitCode: 1,
        turns: 0,
        costUsd: null,
        elapsedMs,
        error: errMsg,
      };
    }
  });

  // Retry outside the lock to avoid deadlock (recursive executeSandboxTask
  // would try to acquire the same per-agent lock that is already held).
  if ("needsRetry" in lockResult) {
    return executeSandboxTask(user, agent, task, trigger, retryCount + 1);
  }
  return lockResult;
}

// ============ WORKER-BASED DISPATCH ============

/** Track active worker sandboxes per agent (in-memory, per-isolate). */
const runningWorkers = new Map<number, { sandbox: Sandbox }>();

/** Heartbeat must be within this window to consider worker alive.
 * Heartbeats arrive every 10s; 45s allows 4 missed heartbeats before stale. */
const WORKER_HEARTBEAT_STALE_MS = 45_000;

/** Default worker idle timeout in ms. */
const WORKER_IDLE_TIMEOUT_MS = 60_000;

/** Queue item written to volume for the worker to pick up. */
export interface QueueTaskItem {
  executionId: number;
  agentId: number;
  userId: number;
  triggerType: "email" | "scheduled_task" | "admin" | "voice";
  triggerId: string | null;
  title: string;
  description: string;
  senderEmail: string;
  subject: string;
  replyMessageId: string | null;
  enqueuedAt: string;
  scheduledTaskId: number | null;
  attachments: Array<{ filename: string; content: string }>;
  /** Custom Anthropic API key override. If set, the worker uses this instead of the sandbox secret. */
  customAnthropicApiKey?: string | null;
  /** Effective API key to use for this execution (custom or system default). Always set. */
  effectiveAnthropicApiKey?: string;
}

/** Result returned from dispatchSandboxTask. */
export interface SandboxDispatchResult {
  executionId: number;
  sandboxId: string;
}

function hasFreshWorkerLease(agent: AgentV2): boolean {
  if (
    agent.worker_status !== "starting" &&
    agent.worker_status !== "running"
  ) {
    return false;
  }
  if (!agent.sandbox_id || !agent.worker_last_heartbeat_at) return false;
  const heartbeatAt = Date.parse(agent.worker_last_heartbeat_at);
  if (!Number.isFinite(heartbeatAt)) return false;
  return Date.now() - heartbeatAt <= WORKER_HEARTBEAT_STALE_MS;
}

async function enqueueTaskFile(
  sandbox: Sandbox,
  item: QueueTaskItem,
): Promise<string> {
  const filename = `${Date.now()}-${item.executionId}.json`;
  const queuePath = `${USER_HOME}/queue/pending/${filename}`;
  await sandbox.fs.writeTextFile(queuePath, JSON.stringify(item, null, 2));
  return queuePath;
}

async function ensureWorkerDirectories(sandbox: Sandbox): Promise<void> {
  await sandbox
    .sh`mkdir -p ${USER_HOME}/queue/pending ${USER_HOME}/queue/processing`;
}

/** Build a QueueTaskItem from dispatch parameters. */
function buildQueueItem(
  executionId: number,
  agent: AgentV2,
  user: UserV2,
  task: SandboxTaskInput,
  trigger: { type: QueueTaskItem["triggerType"]; triggerId?: string | null },
): QueueTaskItem {
  return {
    executionId,
    agentId: agent.id,
    userId: user.id,
    triggerType: trigger.type,
    triggerId: trigger.triggerId ?? null,
    title: task.title,
    description: task.description,
    senderEmail: task.context || user.email,
    subject: task.title,
    replyMessageId: trigger.type === "email"
      ? (trigger.triggerId ?? null)
      : null,
    enqueuedAt: new Date().toISOString(),
    scheduledTaskId: trigger.type === "scheduled_task" &&
        trigger.triggerId &&
        /^\d+$/.test(trigger.triggerId)
      ? Number(trigger.triggerId)
      : null,
    attachments: [],
    customAnthropicApiKey: user.custom_anthropic_api_key || null,
    effectiveAnthropicApiKey: getEffectiveApiKey(user),
  };
}

async function connectOrCreateWorkerSandbox(
  client: Client,
  user: UserV2,
  agent: AgentV2,
  volumeSlug: string,
  defaultSnapshotSlug?: string | null,
): Promise<{ sandbox: Sandbox; reused: boolean }> {
  logAgentState(
    "connect-or-create-start",
    agent,
    "Beginning sandbox acquisition",
  );

  // Try to reconnect to existing sandbox with retries for transient failures
  let lastError = "";
  if (agent.sandbox_id) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const t0 = Date.now();
        const sandbox = await Sandbox.connect({ id: agent.sandbox_id });
        sandboxDiag("info", "sandbox-reconnect", {
          agentId: agent.id,
          sandboxId: agent.sandbox_id,
          attempt: attempt + 1,
          maxAttempts: 3,
          durationMs: Date.now() - t0,
        }, "Successfully reconnected to existing sandbox");
        return { sandbox, reused: true };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        sandboxDiag("error", "sandbox-reconnect", {
          agentId: agent.id,
          sandboxId: agent.sandbox_id,
          volumeSlug,
          attempt: attempt + 1,
          maxAttempts: 3,
          error: lastError,
          errorType: classifyError(lastError),
        }, `Connect failed for stored sandbox_id`);
        // Don't retry if sandbox is definitively gone
        if (isSandboxDefinitelyGone(lastError)) break;
        // Backoff before retry (1s, 2s)
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }

    if (isSandboxDefinitelyGone(lastError)) {
      // Sandbox is gone — clear worker state AND sandbox_id so we don't
      // keep trying to connect to a dead sandbox on future requests.
      sandboxDiag("info", "sandbox-gone", {
        agentId: agent.id,
        sandboxId: agent.sandbox_id,
        volumeSlug,
        error: lastError,
      }, "Sandbox definitively gone, clearing state and creating new one");
      await clearAgentWorkerState(agent.id);
      await updateAgentSandboxId(agent.id, null);
    } else if (isSandboxLockedByAnother(lastError)) {
      // Volume is locked by a different sandbox (423/500 handshake errors).
      // Do NOT clear sandbox_id or worker state — the worker may still be
      // running in the real sandbox. The API list check below will find it
      // and overwrite sandbox_id with the correct value.
      sandboxDiag(
        "warn",
        "sandbox-locked",
        {
          agentId: agent.id,
          sandboxId: agent.sandbox_id,
          volumeSlug,
          error: lastError,
        },
        "Volume locked by another sandbox, checking API for actual running sandbox",
      );
    } else {
      // Transient failure — don't create a competing sandbox with the same volume
      sandboxDiag(
        "error",
        "sandbox-transient",
        {
          agentId: agent.id,
          sandboxId: agent.sandbox_id,
          volumeSlug,
          error: lastError,
          errorType: classifyError(lastError),
        },
        "All 3 connect retries exhausted with transient errors, not safe to create new",
      );
      throw new Error(
        `Cannot connect to sandbox ${agent.sandbox_id} after 3 retries (transient): ${lastError}`,
      );
    }
  }

  // Pre-creation check: see if a running sandbox already exists via API
  // This prevents creating duplicates when DB state is stale.
  // Track whether we detected a 423 (volume locked) — if so, creating a new
  // sandbox with the same volume will also fail, so we must not fall through.
  let volumeIsLocked = false;
  if (agent.sandbox_id && isSandboxLockedByAnother(lastError)) {
    volumeIsLocked = true;
  }

  const t0Api = Date.now();
  const existingId = await findRunningSandboxForAgent(client, agent.id);
  sandboxDiag(
    "info",
    "api-list-check",
    {
      agentId: agent.id,
      durationMs: Date.now() - t0Api,
      extra: { foundSandboxId: existingId ?? "none", volumeIsLocked },
    },
    existingId
      ? "Found running sandbox via API"
      : "No running sandbox found via API",
  );

  if (existingId) {
    // Retry with short backoff — this runs inside a DB advisory lock, so keep
    // delays minimal to avoid holding the reserved connection too long.
    let connectErr = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const t0 = Date.now();
        const sandbox = await Sandbox.connect({ id: existingId });
        sandboxDiag("info", "sandbox-reconnect-api", {
          agentId: agent.id,
          sandboxId: existingId,
          attempt: attempt + 1,
          maxAttempts: 5,
          durationMs: Date.now() - t0,
        }, "Reconnected to API-discovered sandbox");
        await updateAgentSandboxId(agent.id, existingId);
        return { sandbox, reused: true };
      } catch (err) {
        connectErr = err instanceof Error ? err.message : String(err);
        sandboxDiag("warn", "sandbox-reconnect-api", {
          agentId: agent.id,
          sandboxId: existingId,
          attempt: attempt + 1,
          maxAttempts: 5,
          error: connectErr,
          errorType: classifyError(connectErr),
        }, "Connect to API-found sandbox failed");
        // If the sandbox is definitively gone, stop retrying
        if (isSandboxDefinitelyGone(connectErr)) break;
        // Short backoff to avoid holding DB locks/connections for long periods
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        }
      }
    }
    // If the API-found sandbox is definitively gone, the volume lock is
    // released — safe to fall through to create a new sandbox.
    if (isSandboxDefinitelyGone(connectErr)) {
      sandboxDiag("info", "sandbox-gone-api", {
        agentId: agent.id,
        sandboxId: existingId,
        volumeSlug,
      }, "API-found sandbox gone, volume released — falling through to create");
      volumeIsLocked = false;
    } else if (volumeIsLocked || isSandboxLockedByAnother(connectErr)) {
      // Volume is still locked and we can't connect — creating will also fail.
      sandboxDiag("error", "volume-locked-stuck", {
        agentId: agent.id,
        sandboxId: existingId,
        volumeSlug,
        error: connectErr,
      }, "Volume locked, cannot connect, cannot create — user must retry");
      throw new Error(
        `Volume is locked by sandbox ${existingId} but cannot connect to it (${connectErr}). The sandbox may be shutting down — please retry in a few minutes.`,
      );
    }
  } else if (volumeIsLocked) {
    // We know the volume is locked (423) but can't find the locking sandbox
    // via API. Creating a new sandbox will fail. Throw a retryable error.
    sandboxDiag(
      "error",
      "volume-locked-orphan",
      {
        agentId: agent.id,
        volumeSlug,
        error: lastError,
      },
      "Volume locked by unknown sandbox (not found via API) — user must retry",
    );
    throw new Error(
      `Volume is locked by another sandbox but it could not be found via API (${lastError}). The sandbox may be shutting down — please retry in a few minutes.`,
    );
  }

  // Create new sandbox — retry up to 3 times for transient API/volume errors
  const effectiveTimeoutMs = user.execution_timeout_seconds
    ? user.execution_timeout_seconds * 1000
    : DEFAULT_EXECUTION_TIMEOUT_MS;
  const sandboxLifetime = computeSandboxLifetime(effectiveTimeoutMs);

  let createErr = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const t0 = Date.now();
      const sandbox = await Sandbox.create({
        region: VOLUME_REGION,
        timeout: sandboxLifetime,
        ...(defaultSnapshotSlug ? { root: defaultSnapshotSlug } : {}),
        labels: {
          "user-id": String(user.id),
          "agent-id": String(agent.id),
        },
        env: {
          HOME: USER_HOME,
        },
        secrets: {
          ANTHROPIC_API_KEY: {
            hosts: ["api.anthropic.com"],
            value: getEffectiveApiKey(user),
          },
        },
        volumes: {
          [USER_HOME]: volumeSlug,
        },
      });

      sandboxDiag("info", "sandbox-create", {
        agentId: agent.id,
        sandboxId: sandbox.id,
        volumeSlug,
        attempt,
        maxAttempts: 3,
        durationMs: Date.now() - t0,
        customApiKey: !!user.custom_anthropic_api_key,
      }, `Created new worker sandbox (timeout: ${sandboxLifetime})`);
      await updateAgentSandboxId(agent.id, sandbox.id);
      return { sandbox, reused: false };
    } catch (err) {
      createErr = err instanceof Error ? err.message : String(err);
      sandboxDiag("error", "sandbox-create", {
        agentId: agent.id,
        volumeSlug,
        attempt,
        maxAttempts: 3,
        error: createErr,
        errorType: classifyError(createErr),
      }, `Sandbox creation failed`);
      // If the volume is locked, no point retrying
      if (isSandboxLockedByAnother(createErr)) {
        throw new Error(
          `Cannot create sandbox for agent ${agent.id}: volume ${volumeSlug} is locked by another sandbox (${createErr}). Please retry in a few minutes.`,
        );
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  throw new Error(
    `Failed to create sandbox for agent ${agent.id} (volume: ${volumeSlug}) after 3 attempts: ${createErr}`,
  );
}

/**
 * Extend a sandbox's timeout to 10 minutes from now.
 * Used by the callback handler to keep sandboxes alive during active executions.
 * The timeout is kept short to avoid paying for idle sandboxes; it gets
 * re-extended on each heartbeat and each new task dispatch.
 * Best-effort: failures are logged but do not propagate.
 */
export async function extendSandboxTimeoutById(
  sandboxId: string,
): Promise<void> {
  let sandbox: Sandbox | null = null;
  try {
    sandbox = await Sandbox.connect({ id: sandboxId });
    await sandbox.extendTimeout("10m");
  } catch (err) {
    console.error(
      `⏱️ Could not extend sandbox ${sandboxId} timeout: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  } finally {
    if (sandbox) {
      try {
        await sandbox.close();
      } catch (closeErr) {
        console.error(
          `⚠️ Failed to close sandbox ${sandboxId} after timeout extend: ${
            closeErr instanceof Error ? closeErr.message : String(closeErr)
          }`,
        );
      }
    }
  }
}

export async function closeAgentWorkerSandbox(
  agentId: number,
  sandboxId?: string | null,
  options?: { kill?: boolean },
): Promise<void> {
  const shouldKill = options?.kill ?? false;
  const action = shouldKill ? "kill" : "close";

  const entry = runningWorkers.get(agentId);
  if (entry) {
    runningWorkers.delete(agentId);
    try {
      if (shouldKill) {
        await entry.sandbox.kill();
      } else {
        // close() drops the WebSocket but the sandbox VM keeps running
        // (as long as it was created with an explicit timeout, not "session").
        await entry.sandbox.close();
      }
      return;
    } catch (error) {
      console.error(
        `🔌 Failed to ${action} tracked worker sandbox for agent ${agentId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (!sandboxId) return;

  try {
    const sandbox = await Sandbox.connect({ id: sandboxId });
    if (shouldKill) {
      await sandbox.kill();
    } else {
      await sandbox.close();
    }
  } catch (error) {
    console.error(
      `🔌 Failed to reconnect/${action} worker sandbox ${sandboxId} for agent ${agentId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Recover queue items stuck in processing/ (from a crashed worker).
 * Moves them back to pending/ so the next worker picks them up.
 * Tries to connect to the agent's existing sandbox first to avoid
 * volume mount conflicts (only one sandbox can mount a volume at a time).
 */
export async function recoverProcessingQueueFiles(
  agent: AgentV2,
): Promise<number[]> {
  if (!agent.volume_slug) return [];
  let sandbox: Sandbox | null = null;
  let createdTemp = false;
  try {
    // Try to reuse the agent's existing sandbox to avoid volume conflicts.
    // Retry transient connect failures — the control plane may be briefly unreachable
    // but the sandbox is still alive. Without retries, items stuck in processing/
    // would remain stranded until the 45-minute execution timeout.
    if (agent.sandbox_id) {
      let lastConnectErr = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          sandbox = await Sandbox.connect({ id: agent.sandbox_id });
          break; // connected successfully
        } catch (err) {
          lastConnectErr = err instanceof Error ? err.message : String(err);
          if (isSandboxDefinitelyGone(lastConnectErr)) {
            // Sandbox is definitively gone, safe to create a temp one
            break;
          }
          console.warn(
            `⚠️ Queue recovery connect attempt ${
              attempt + 1
            }/3 for agent ${agent.id}: ${lastConnectErr}`,
          );
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          }
        }
      }
      if (
        !sandbox && !isSandboxDefinitelyGone(lastConnectErr) && lastConnectErr
      ) {
        // All retries failed with transient errors — can't safely create a competing sandbox
        console.warn(
          `⚠️ Cannot recover queue for agent ${agent.id}: sandbox ${agent.sandbox_id} unreachable after 3 attempts (${lastConnectErr})`,
        );
        return [];
      }
    }

    if (!sandbox) {
      const recoverySnapshotSlug = await getDefaultSnapshotSlug();
      sandbox = await Sandbox.create({
        region: VOLUME_REGION,
        timeout: "2m",
        ...(recoverySnapshotSlug ? { root: recoverySnapshotSlug } : {}),
        volumes: {
          [USER_HOME]: agent.volume_slug,
        },
      });
      createdTemp = true;
    }

    const requeuedIds: number[] = [];
    let discardedTerminal = 0;
    let discardedUnparseable = 0;
    const processingDir = `${USER_HOME}/queue/processing`;
    const pendingDir = `${USER_HOME}/queue/pending`;

    // Ensure dirs exist
    await sandbox.sh`mkdir -p ${processingDir} ${pendingDir}`;

    const files = await sandbox
      .sh`ls ${processingDir}/*.json 2>/dev/null || true`.text();
    const candidates: { fromPath: string; filename: string; execId: number }[] =
      [];
    const orphanFiles: string[] = [];
    for (const line of files.trim().split("\n")) {
      if (!line.trim() || !line.endsWith(".json")) continue;
      const fromPath = line.trim();
      const filename = fromPath.split("/").pop()!;
      const idMatch = filename.match(/^(\d+)\.json$/);
      if (!idMatch) {
        orphanFiles.push(fromPath);
        discardedUnparseable++;
        continue;
      }
      candidates.push({
        fromPath,
        filename,
        execId: Number(idMatch[1]),
      });
    }

    // Discard files for unparseable names — they can never be matched to a
    // known execution, so re-queueing them would produce orphaned reruns.
    for (const orphan of orphanFiles) {
      try {
        await sandbox.sh`rm -f ${orphan}`;
      } catch (rmErr) {
        console.error(
          `⚠️ Failed to remove unparseable processing file ${orphan}: ${
            rmErr instanceof Error ? rmErr.message : String(rmErr)
          }`,
        );
      }
    }

    // Batch-fetch the current status of every candidate execution. Files for
    // executions that already finished (success / failure / timeout) MUST be
    // discarded, not re-queued — re-running them would re-invoke the agent,
    // re-send the response email, and re-bill the user. This is the duplicate
    // task path we are explicitly fixing.
    const statusMap = await getExecutionStatuses(
      candidates.map((c) => c.execId),
    );

    for (const c of candidates) {
      const status = statusMap.get(c.execId);
      const isTerminal = status === "success" || status === "failure" ||
        status === "timeout";
      const isMissing = status === undefined;

      if (isTerminal || isMissing) {
        try {
          await sandbox.sh`rm -f ${c.fromPath}`;
          discardedTerminal++;
          console.log(
            `🧹 [recovery] Discarded queue file for execution ${c.execId} ` +
              `(status=${
                status ?? "missing"
              }) — already finished, not re-queueing`,
          );
        } catch (rmErr) {
          console.error(
            `⚠️ [recovery] Failed to remove terminal queue file ${c.fromPath}: ${
              rmErr instanceof Error ? rmErr.message : String(rmErr)
            }`,
          );
        }
        continue;
      }

      // Non-terminal (queued / started / running): genuinely stranded, requeue.
      const toPath = `${pendingDir}/${Date.now()}-${c.filename}`;
      try {
        await sandbox.sh`mv ${c.fromPath} ${toPath}`;
        requeuedIds.push(c.execId);
      } catch (error) {
        console.error(
          `⚠️ Failed to recover processing file ${c.fromPath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    console.log(
      `🔄 [recovery] agent=${agent.id} requeued=${requeuedIds.length} ` +
        `discarded_terminal=${discardedTerminal} discarded_unparseable=${discardedUnparseable}`,
    );
    return requeuedIds;
  } finally {
    if (sandbox) {
      try {
        if (createdTemp) {
          await sandbox.kill(); // destroy temp sandbox
        } else {
          await sandbox.close(); // just disconnect from existing
        }
      } catch (cleanupErr) {
        console.error(
          `⚠️ Failed to clean up sandbox in finally: ${
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr)
          }`,
        );
      }
    }
  }
}

/**
 * Dispatch a task to an agent's worker queue.
 * Creates the execution record, enqueues the task, starts a worker if needed.
 * Returns immediately — results come back via callbacks.
 */
export async function dispatchSandboxTask(
  user: UserV2,
  agent: AgentV2,
  task: SandboxTaskInput,
  trigger: {
    type: "email" | "scheduled_task" | "admin" | "voice";
    triggerId?: string | null;
  },
  baseUrl: string,
): Promise<SandboxDispatchResult> {
  const executionId = await logSandboxExecutionWithStatus({
    userId: user.id,
    triggerType: trigger.type,
    triggerId: trigger.triggerId ?? undefined,
    agentId: agent.id,
    taskTitle: task.title,
    taskDescription: task.description,
    status: "queued",
  });

  const tid = `dispatch-${executionId}`;

  // Serialize sandbox operations per agent (in-memory lock for intra-isolate)
  return await withSandboxAcquisitionLock(agent.id, async () => {
    return await _dispatchSandboxTaskInner(
      user,
      agent,
      task,
      trigger,
      baseUrl,
      executionId,
      tid,
    );
  });
}

/**
 * Cross-isolate enqueue fallback: when the DB advisory lock is held by another
 * isolate, retry connecting to the agent's sandbox to enqueue the task.
 * The other isolate may still be cold-starting, so sandbox_id might not be set yet.
 */
async function _crossIsolateEnqueue(
  agent: AgentV2,
  user: UserV2,
  task: SandboxTaskInput,
  trigger: {
    type: "email" | "scheduled_task" | "admin" | "voice";
    triggerId?: string | null;
  },
  executionId: number,
  tid: string,
): Promise<SandboxDispatchResult> {
  console.log(
    `[${tid}] DB lock not acquired for agent ${agent.id} — another isolate is active. Attempting enqueue-only with retries.`,
  );

  const CROSS_ISOLATE_RETRIES = 5;
  const CROSS_ISOLATE_BACKOFF_MS = 2000;
  let lastErr = "";
  const listClient = new Client(); // Reuse across retries for list API lookups

  for (let attempt = 0; attempt < CROSS_ISOLATE_RETRIES; attempt++) {
    const freshAgent = (await getAgentById(agent.id)) ?? agent;
    if (freshAgent.sandbox_id) {
      let sandbox: Sandbox | null = null;
      try {
        sandbox = await Sandbox.connect({ id: freshAgent.sandbox_id });
        const queueItem = buildQueueItem(
          executionId,
          freshAgent,
          user,
          task,
          trigger,
        );
        await enqueueTaskFile(sandbox, queueItem);
        await updateExecutionLiveState(executionId, {
          status: "queued",
          logOutput: `[${
            new Date().toISOString()
          }] Queued in sandbox ${freshAgent.sandbox_id} (cross-isolate)\n`,
        });
        await updateExecutionSandboxId(executionId, freshAgent.sandbox_id);
        console.log(
          `[${tid}] Enqueued task on existing sandbox ${freshAgent.sandbox_id} (cross-isolate, attempt ${
            attempt + 1
          })`,
        );
        return { executionId, sandboxId: freshAgent.sandbox_id };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        console.error(
          `[${tid}] Cross-isolate enqueue attempt ${
            attempt + 1
          }/${CROSS_ISOLATE_RETRIES} failed: ${lastErr}`,
        );

        // If the DB's sandbox_id is stale (locked/handshake error), try the
        // list API to find the actual running sandbox.
        if (isSandboxLockedByAnother(lastErr)) {
          const realId = await findRunningSandboxForAgent(
            listClient,
            agent.id,
          );
          if (realId && realId !== freshAgent.sandbox_id) {
            let realSandbox: Sandbox | null = null;
            try {
              realSandbox = await Sandbox.connect({ id: realId });
              const queueItem = buildQueueItem(
                executionId,
                freshAgent,
                user,
                task,
                trigger,
              );
              await enqueueTaskFile(realSandbox, queueItem);
              await updateAgentSandboxId(agent.id, realId);
              await updateExecutionLiveState(executionId, {
                status: "queued",
                logOutput: `[${
                  new Date().toISOString()
                }] Queued in sandbox ${realId} (cross-isolate, fixed stale ID via API list)\n`,
              });
              await updateExecutionSandboxId(executionId, realId);
              console.log(
                `[${tid}] Cross-isolate: fixed stale sandbox_id ${freshAgent.sandbox_id} → ${realId}`,
              );
              return { executionId, sandboxId: realId };
            } catch (realErr) {
              lastErr = realErr instanceof Error
                ? realErr.message
                : String(realErr);
              console.error(
                `[${tid}] Cross-isolate list API found ${realId} but connect/enqueue failed: ${lastErr}`,
              );
            } finally {
              if (realSandbox) {
                try {
                  await realSandbox.close();
                } catch { /* best-effort */ }
              }
            }
          }
        }
      } finally {
        if (sandbox) {
          try {
            await sandbox.close();
          } catch (closeErr) {
            console.error(
              `⚠️ Failed to close sandbox in cross-isolate fallback: ${
                closeErr instanceof Error ? closeErr.message : String(closeErr)
              }`,
            );
          }
        }
      }
    } else {
      // sandbox_id not in DB yet — the other isolate may have created the
      // sandbox but not yet written the ID. Check the API directly.
      console.log(
        `[${tid}] Cross-isolate attempt ${
          attempt + 1
        }/${CROSS_ISOLATE_RETRIES}: sandbox_id not in DB, checking API list`,
      );
      const runningSandboxId = await findRunningSandboxForAgent(
        listClient,
        agent.id,
      );
      if (runningSandboxId) {
        let apiSandbox: Sandbox | null = null;
        try {
          apiSandbox = await Sandbox.connect({ id: runningSandboxId });
          const queueItem = buildQueueItem(
            executionId,
            freshAgent,
            user,
            task,
            trigger,
          );
          await enqueueTaskFile(apiSandbox, queueItem);
          await updateAgentSandboxId(agent.id, runningSandboxId);
          await updateExecutionLiveState(executionId, {
            status: "queued",
            logOutput: `[${
              new Date().toISOString()
            }] Queued in sandbox ${runningSandboxId} (cross-isolate, API list discovery)\n`,
          });
          await updateExecutionSandboxId(executionId, runningSandboxId);
          console.log(
            `[${tid}] Enqueued task on sandbox ${runningSandboxId} discovered via API list (cross-isolate, attempt ${
              attempt + 1
            })`,
          );
          return { executionId, sandboxId: runningSandboxId };
        } catch (apiErr) {
          lastErr = apiErr instanceof Error ? apiErr.message : String(apiErr);
          console.error(
            `[${tid}] Cross-isolate API list fallback failed: ${lastErr}`,
          );
        } finally {
          if (apiSandbox) {
            try {
              await apiSandbox.close();
            } catch (closeErr) {
              console.error(
                `⚠️ Failed to close sandbox in cross-isolate API fallback: ${
                  closeErr instanceof Error
                    ? closeErr.message
                    : String(closeErr)
                }`,
              );
            }
          }
        }
      } else {
        lastErr = "sandbox_id not yet set (other isolate still starting)";
        console.log(
          `[${tid}] Cross-isolate attempt ${
            attempt + 1
          }/${CROSS_ISOLATE_RETRIES}: ${lastErr}`,
        );
      }
    }

    // Backoff before retry
    if (attempt < CROSS_ISOLATE_RETRIES - 1) {
      await new Promise((r) =>
        setTimeout(r, CROSS_ISOLATE_BACKOFF_MS * (attempt + 1))
      );
    }
  }

  // All retries exhausted — fail the execution so it can be retried later
  await completeSandboxExecution(executionId, {
    status: "failure",
    errorMessage:
      `Agent is being processed by another server instance (${CROSS_ISOLATE_RETRIES} enqueue attempts failed: ${lastErr}). Please try again shortly.`,
    stopReason: "error",
  });
  throw new Error(
    `Agent ${agent.id} is being processed by another isolate (retries exhausted: ${lastErr})`,
  );
}

/**
 * Inner dispatch logic, runs under the in-memory per-agent lock.
 *
 * The DB advisory lock is used ONLY around sandbox acquisition (connect/create)
 * to prevent cross-isolate races, then released before slow init work (npm install,
 * dir creation, worker spawn). This avoids holding a reserved DB connection for
 * the entire dispatch, which would exhaust the pool (max=5) under load.
 */
async function _dispatchSandboxTaskInner(
  user: UserV2,
  agent: AgentV2,
  task: SandboxTaskInput,
  trigger: {
    type: "email" | "scheduled_task" | "admin" | "voice";
    triggerId?: string | null;
  },
  baseUrl: string,
  executionId: number,
  tid: string,
): Promise<SandboxDispatchResult> {
  const dispatchStartMs = Date.now();
  let sandbox: Sandbox | null = null;
  // Track whether the sandbox was reused (connected) vs newly created.
  // Used in error handling: only kill newly-created sandboxes on failure;
  // reused sandboxes may still be serving other tasks.
  let sandboxWasReused = false;

  // Fetch default snapshot slug once (used if we need to create a new sandbox)
  const snapshotSlug = await getDefaultSnapshotSlug();

  try {
    const freshAgent = (await getAgentById(agent.id)) ?? agent;
    logAgentState(
      "dispatch-start",
      freshAgent,
      `Dispatch beginning for exec=${executionId} trigger=${trigger.type}`,
    );

    // Fast path: if worker is healthy, just connect and enqueue — skip all init work.
    // The worker is already running, directories exist, scripts are written.
    // No DB lock needed: we're just connecting to a known-good sandbox.
    if (freshAgent.sandbox_id && hasFreshWorkerLease(freshAgent)) {
      try {
        const t0 = Date.now();
        sandbox = await Sandbox.connect({ id: freshAgent.sandbox_id });
        sandboxWasReused = true;

        sandboxDiag("info", "fast-path-connect", {
          agentId: agent.id,
          sandboxId: freshAgent.sandbox_id,
          executionId,
          tid,
          durationMs: Date.now() - t0,
        }, "Fast path: connected to active worker sandbox");

        // Extend sandbox timeout on each new task dispatch to keep it alive
        try {
          await sandbox.extendTimeout("10m");
        } catch (extErr) {
          sandboxDiag("warn", "fast-path-extend", {
            agentId: agent.id,
            sandboxId: freshAgent.sandbox_id,
            executionId,
            tid,
            error: extErr instanceof Error ? extErr.message : String(extErr),
          }, "Failed to extend sandbox timeout (fast path)");
        }

        const queueItem = buildQueueItem(
          executionId,
          freshAgent,
          user,
          task,
          trigger,
        );
        await enqueueTaskFile(sandbox, queueItem);
        await updateExecutionLiveState(executionId, {
          status: "queued",
          logOutput: `[${
            new Date().toISOString()
          }] Queued in sandbox ${sandbox.id} (fast path)\n`,
        });
        await updateExecutionSandboxId(executionId, sandbox.id);

        console.log(
          `[${tid}] Fast path: enqueued on active worker for agent ${agent.id}: sandbox=${sandbox.id}`,
        );

        // Close the sandbox connection after enqueuing — the worker
        // picks up the task via its 2s poll loop, no open connection needed.
        const fastSandboxId = sandbox.id;
        try {
          await sandbox.close();
        } catch (closeErr) {
          console.error(
            `⚠️ Failed to close sandbox connection (fast path): ${
              closeErr instanceof Error ? closeErr.message : String(closeErr)
            }`,
          );
        }
        sandbox = null;
        return { executionId, sandboxId: fastSandboxId };
      } catch (fastErr) {
        const errMsg = fastErr instanceof Error
          ? fastErr.message
          : String(fastErr);
        sandboxDiag("warn", "fast-path-failed", {
          agentId: agent.id,
          sandboxId: freshAgent.sandbox_id,
          executionId,
          tid,
          error: errMsg,
          errorType: classifyError(errMsg),
        }, "Fast path failed, falling through to full init");
        sandbox = null;
        sandboxWasReused = false;

        // If the fast path failed due to a locked/handshake error, the DB's
        // sandbox_id is stale. Try the list API to find the actual running
        // sandbox before falling through to the expensive full init path.
        if (isSandboxLockedByAnother(errMsg)) {
          const listClient = new Client();
          const runningSandboxId = await findRunningSandboxForAgent(
            listClient,
            freshAgent.id,
          );
          if (runningSandboxId && runningSandboxId !== freshAgent.sandbox_id) {
            // Retry connecting to the found sandbox with backoff — 423 can be
            // transient if the previous connection is being released.
            for (let recAttempt = 0; recAttempt < 3; recAttempt++) {
              try {
                sandbox = await Sandbox.connect({ id: runningSandboxId });
                sandboxWasReused = true;
                try {
                  await sandbox.extendTimeout("10m");
                } catch { /* best-effort */ }
                const queueItem = buildQueueItem(
                  executionId,
                  freshAgent,
                  user,
                  task,
                  trigger,
                );
                await enqueueTaskFile(sandbox, queueItem);
                await updateAgentSandboxId(freshAgent.id, runningSandboxId);
                await updateExecutionLiveState(executionId, {
                  status: "queued",
                  logOutput: `[${
                    new Date().toISOString()
                  }] Queued in sandbox ${runningSandboxId} (fast path recovery via API list)\n`,
                });
                await updateExecutionSandboxId(executionId, runningSandboxId);
                console.log(
                  `[${tid}] Fast path recovery: enqueued on sandbox ${runningSandboxId} found via API list (attempt ${
                    recAttempt + 1
                  })`,
                );
                const recoveredId = sandbox.id;
                try {
                  await sandbox.close();
                } catch { /* best-effort */ }
                sandbox = null;
                return { executionId, sandboxId: recoveredId };
              } catch (recoveryErr) {
                const recErrMsg = recoveryErr instanceof Error
                  ? recoveryErr.message
                  : String(recoveryErr);
                console.warn(
                  `[${tid}] Fast path API list recovery attempt ${
                    recAttempt + 1
                  }/3 failed: ${recErrMsg}`,
                );
                sandbox = null;
                sandboxWasReused = false;
                // Don't retry if sandbox is definitively gone
                if (isSandboxDefinitelyGone(recErrMsg)) break;
                // Backoff before retry: 2s, 4s
                if (recAttempt < 2) {
                  await new Promise((r) =>
                    setTimeout(r, 2000 * (recAttempt + 1))
                  );
                }
              }
            }
          }
        }
        // Fall through to full initialization path
      }
    }

    // Full init path: acquire DB advisory lock to prevent cross-isolate races
    // during sandbox connect/create. Lock is held ONLY for the acquisition window,
    // then released before slow work (dir init, npm install, worker spawn).
    sandboxDiag("info", "full-init-start", {
      agentId: agent.id,
      executionId,
      tid,
      durationMs: Date.now() - dispatchStartMs,
    }, "Entering full init path (fast path unavailable or failed)");

    const client = new Client();
    const volumeSlug = await ensureAgentVolume(client, user, freshAgent);

    let workerWasStale = false;

    // Acquire sandbox under DB lock (prevents two isolates from both creating sandboxes)
    const acquireResult = await withDbSandboxLock(
      agent.id,
      async (lockConn) => {
        // Re-read agent state inside the lock using the lock's reserved connection
        // to avoid competing for pool connections (prevents deadlock under load).
        const lockedRows =
          await lockConn`SELECT * FROM agents WHERE id = ${agent.id}`;
        const lockedAgent = lockedRows.length > 0
          ? rowToAgent(lockedRows[0])
          : freshAgent;

        logAgentState(
          "under-db-lock",
          lockedAgent,
          `State under DB lock for exec=${executionId}`,
        );

        // Check for stale worker lease — kill old worker process, then clear state.
        // Must kill the old worker BEFORE spawning a replacement, otherwise two
        // workers will poll queue/pending/ concurrently and duplicate processing.
        let stale = false;
        let stalePidToKill: number | null = null;
        if (lockedAgent.sandbox_id && !hasFreshWorkerLease(lockedAgent)) {
          sandboxDiag(
            "warn",
            "stale-worker",
            {
              agentId: agent.id,
              sandboxId: lockedAgent.sandbox_id,
              executionId,
              tid,
              extra: {
                workerPid: lockedAgent.worker_pid ?? "none",
                workerStatus: lockedAgent.worker_status,
              },
            },
            "Stale worker detected, killing old worker process + clearing state",
          );
          // Kill only the specific stale worker PID — avoid blanket pkill which
          // could race with a replacement worker (even though we hold locks here,
          // keeping the pattern consistent with the monitor avoids surprises).
          if (lockedAgent.worker_pid) {
            try {
              const tempSandbox = await Sandbox.connect({
                id: lockedAgent.sandbox_id,
              });
              try {
                await tempSandbox
                  .sh`kill ${
                  String(lockedAgent.worker_pid)
                } 2>/dev/null || true`;
                console.log(
                  `[${tid}] Killed stale worker pid=${lockedAgent.worker_pid} in sandbox ${lockedAgent.sandbox_id}`,
                );
              } finally {
                try {
                  await tempSandbox.close();
                } catch (closeErr) {
                  console.error(
                    `⚠️ [${tid}] Failed to close temp sandbox connection: ${
                      closeErr instanceof Error
                        ? closeErr.message
                        : String(closeErr)
                    }`,
                  );
                }
              }
            } catch (killErr) {
              // Temp connect failed — record the PID so we can kill it on the
              // reused sandbox returned by connectOrCreateWorkerSandbox.
              stalePidToKill = lockedAgent.worker_pid;
              console.warn(
                `[${tid}] Could not kill stale worker via temp connect (will retry on reused sandbox): ${
                  killErr instanceof Error ? killErr.message : String(killErr)
                }`,
              );
            }
          }
          await clearAgentWorkerState(lockedAgent.id);
          stale = true;
        }

        const { sandbox: workerSandbox, reused } =
          await connectOrCreateWorkerSandbox(
            client,
            user,
            lockedAgent,
            volumeSlug,
            snapshotSlug,
          );

        // If we couldn't kill the stale worker earlier (temp connect failed), try
        // on the sandbox we just connected to. This prevents two workers running.
        if (stalePidToKill && reused) {
          try {
            await workerSandbox
              .sh`kill ${String(stalePidToKill)} 2>/dev/null || true`;
            console.log(
              `[${tid}] Killed stale worker pid=${stalePidToKill} on reused sandbox`,
            );
          } catch (killErr) {
            console.error(
              `⚠️ Failed to kill stale worker pid=${stalePidToKill}: ${
                killErr instanceof Error ? killErr.message : String(killErr)
              }`,
            );
          }
        }

        return { sandbox: workerSandbox, reused, workerWasStale: stale };
      },
    );

    if (acquireResult == null) {
      // Lock not acquired — another isolate is handling this agent.
      // Try to enqueue on the existing sandbox with retries (sandbox_id may not be set yet).
      return await _crossIsolateEnqueue(
        agent,
        user,
        task,
        trigger,
        executionId,
        tid,
      );
    }

    sandbox = acquireResult.sandbox;
    sandboxWasReused = acquireResult.reused;
    workerWasStale = acquireResult.workerWasStale;
    runningWorkers.set(freshAgent.id, { sandbox });

    // Ensure workspace is initialized
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    await ensureDirectories(sandbox);
    await ensureWorkerDirectories(sandbox);

    // If worker was stale, clean up orphaned queue files and fail those executions
    if (workerWasStale) {
      try {
        const orphanedIds = await failOrphanedExecutionsForAgent(
          freshAgent.id,
          executionId,
        );
        if (orphanedIds.length > 0) {
          console.log(
            `[${tid}] Failed ${orphanedIds.length} orphaned executions: [${
              orphanedIds.join(", ")
            }]`,
          );
        }
        // Remove any leftover queue files (pending + processing)
        await sandbox
          .sh`rm -f ${USER_HOME}/queue/pending/*.json ${USER_HOME}/queue/processing/*.json 2>/dev/null || true`;
        console.log(
          `[${tid}] Cleaned stale queue files for agent ${freshAgent.id}`,
        );
      } catch (cleanupErr) {
        console.error(
          `[${tid}] ⚠️ Queue cleanup failed (non-fatal): ${
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr)
          }`,
        );
      }
    }

    if (needsInit) {
      await initializeVolume(sandbox, user, agent);
    } else {
      await ensureAgentLoop(sandbox, agent.id, !sandboxWasReused);
    }

    // Also write the queue-worker.mjs script
    await sandbox.fs.writeTextFile(
      `${AGENT_DIR}/queue-worker.mjs`,
      QUEUE_WORKER_SOURCE,
    );

    // Build and enqueue task
    const queueItem = buildQueueItem(
      executionId,
      freshAgent,
      user,
      task,
      trigger,
    );
    await enqueueTaskFile(sandbox, queueItem);
    await updateExecutionLiveState(executionId, {
      status: "queued",
      logOutput: `[${
        new Date().toISOString()
      }] Queued in sandbox ${sandbox.id}\n`,
    });
    await updateExecutionSandboxId(executionId, sandbox.id);

    // Re-read agent state AFTER releasing the DB lock to check if another isolate
    // has already started a worker in the gap between lock release and here.
    // Using the shared pool is safe here since we no longer hold a reserved connection.
    const postLockAgent = (await getAgentById(agent.id)) ?? freshAgent;
    const healthyWorker = sandboxWasReused &&
      hasFreshWorkerLease(postLockAgent);
    if (healthyWorker) {
      console.log(
        `[${tid}] Reusing active worker for agent ${agent.id}: sandbox=${sandbox.id}`,
      );
      return { executionId, sandboxId: sandbox.id };
    }

    // Start a new worker
    const callbackUrl = `${baseUrl}/internal/sandbox-callback`;
    const callbackSecret = Deno.env.get("SANDBOX_CALLBACK_SECRET") || "";
    console.log(
      `[${tid}] Worker env: callbackUrl=${callbackUrl} callbackSecret=${
        callbackSecret ? "(set)" : "(EMPTY)"
      } agentId=${freshAgent.id} sandboxId=${sandbox.id}`,
    );
    const effectiveMaxTurns = user.max_turns_per_execution ??
      DEFAULT_MAX_TURNS;
    const effectiveTimeoutS = user.execution_timeout_seconds ?? Math.floor(
      DEFAULT_EXECUTION_TIMEOUT_MS / 1000,
    );

    await updateAgentWorkerState(freshAgent.id, {
      sandboxId: sandbox.id,
      workerStatus: "starting",
      workerLastHeartbeatAt: new Date().toISOString(),
    });

    const workerChild = await sandbox.spawn("bash", {
      args: [
        "-lc",
        `cd ${USER_HOME} && node ${AGENT_DIR}/queue-worker.mjs`,
      ],
      cwd: USER_HOME,
      env: {
        HOME: USER_HOME,
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        EMAILAGENT_CALLBACK_URL: callbackUrl,
        EMAILAGENT_CALLBACK_SECRET: callbackSecret,
        EMAILAGENT_SANDBOX_ID: sandbox.id,
        EMAILAGENT_AGENT_ID: String(freshAgent.id),
        EMAILAGENT_WORKER_IDLE_TIMEOUT_MS: String(WORKER_IDLE_TIMEOUT_MS),
        AGENT_MODEL: "claude-sonnet-4-6",
        AGENT_MAX_TURNS: String(effectiveMaxTurns),
        AGENT_EXECUTION_TIMEOUT_S: String(effectiveTimeoutS),
      },
      stdout: "piped",
      stderr: "piped",
    });

    await updateAgentWorkerState(freshAgent.id, {
      sandboxId: sandbox.id,
      workerPid: workerChild.pid,
      workerStatus: "starting",
      workerStartedAt: new Date().toISOString(),
      workerLastHeartbeatAt: new Date().toISOString(),
    });

    const sandboxId = sandbox.id;
    console.log(
      `[${tid}] Worker spawned: pid=${workerChild.pid} sandbox=${sandboxId}`,
    );

    // Drop the WebSocket connection — the sandbox VM keeps running independently
    // with its configured timeout (60+ min). The worker sends logs via HTTP
    // callbacks to /internal/sandbox-callback, not via the WebSocket.
    // NOTE: close() only drops the WebSocket when the sandbox was created with
    // an explicit timeout (e.g. "60m"). With timeout: "session" (or the default),
    // close() would destroy the sandbox — so we MUST use timeout: in create().
    runningWorkers.delete(freshAgent.id);
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after dispatch: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
    sandbox = null;

    return { executionId, sandboxId };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const totalMs = Date.now() - dispatchStartMs;
    sandboxDiag("error", "dispatch-failed", {
      agentId: agent.id,
      executionId,
      tid,
      durationMs: totalMs,
      error: errMsg,
      errorType: classifyError(errMsg),
      extra: {
        sandboxWasReused,
        hasSandbox: !!sandbox,
        trigger: trigger.type,
      },
    }, "Dispatch failed — cleaning up and recording failure");

    // Only kill sandbox if we created a new one. Reused sandboxes may still
    // be serving other tasks — killing them would cause volume mount conflicts.
    if (sandbox && !sandboxWasReused) {
      try {
        await sandbox.kill();
      } catch (killErr) {
        sandboxDiag("error", "dispatch-cleanup-kill", {
          agentId: agent.id,
          executionId,
          error: killErr instanceof Error ? killErr.message : String(killErr),
        }, "Failed to kill newly-created sandbox during cleanup");
      }
    } else if (sandbox) {
      // Disconnect without killing — sandbox stays alive for other work
      try {
        await sandbox.close();
      } catch (closeErr) {
        sandboxDiag("error", "dispatch-cleanup-close", {
          agentId: agent.id,
          executionId,
          error: closeErr instanceof Error
            ? closeErr.message
            : String(closeErr),
        }, "Failed to close reused sandbox during cleanup");
      }
    }
    await updateExecutionSandboxId(executionId, null);
    await completeSandboxExecution(executionId, {
      status: "failure",
      errorMessage: errMsg.slice(0, 10000),
      stopReason: "error",
    });
    throw error;
  }
}

/**
 * Force-stop a worker sandbox for an agent.
 * Kills the sandbox, clears worker state, marks running execution as force-stopped.
 */
export async function forceStopWorker(
  agentId: number,
  executionId?: number,
): Promise<boolean> {
  const agent = await getAgentById(agentId);
  if (!agent) return false;

  const sandboxId = agent.sandbox_id;
  if (sandboxId) {
    await closeAgentWorkerSandbox(agentId, sandboxId, { kill: true });
  }
  await clearAgentWorkerState(agentId);
  // sandbox_id is NOT cleared — kill just stops the sandbox, the ID stays
  // as a reference. Next dispatch will try to connect, fail, and create new.

  if (executionId) {
    const { forceStopExecution } = await import("../db/schema.ts");
    return await forceStopExecution(executionId);
  }

  return !!sandboxId;
}

// ============ SSH ACCESS ============

export interface SshConnectionInfo {
  hostname: string;
  username: string;
  command: string;
}

/**
 * Expose SSH access to a user's agent sandbox.
 * Boots or reconnects the sandbox and calls exposeSsh() on it.
 * Returns connection credentials the user can use to SSH in.
 */
export async function exposeSandboxSsh(
  user: UserV2,
  agent: AgentV2,
): Promise<SshConnectionInfo> {
  // Use separate interactive lock so SSH/browse don't queue behind long-running
  // task dispatches (which hold the main sandboxAcquisitionLock for the full
  // init path). No DB advisory lock — SSH/browse are infrequent user-initiated
  // ops, and getOrCreateSandbox handles cross-isolate races safely (connects
  // to existing sandbox first, only creates if definitively gone).
  const sshSnapshotSlug = await getDefaultSnapshotSlug();
  const { sandbox, isNew } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(
        client,
        user,
        agent,
        volumeSlug,
        undefined,
        undefined,
        sshSnapshotSlug,
      );
    },
  );

  try {
    // Check if workspace needs initialization (always check, not just when isNew)
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    // Always ensure critical directories exist (idempotent)
    await ensureDirectories(sandbox);

    if (needsInit) {
      await initializeVolume(sandbox, user, agent);
    } else {
      await ensureAgentLoop(sandbox, agent.id, isNew);
    }

    const { hostname, username } = await sandbox.exposeSsh();
    console.log(
      `🔑 SSH exposed for agent ${agent.id} (${agent.agent_name})`,
    );

    return {
      hostname,
      username,
      command: `ssh ${username}@${hostname}`,
    };
  } finally {
    // Disconnect without killing — sandbox stays alive for SSH session
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after SSH: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
  }
}

// ============ FILE BROWSER ============

/**
 * Expose a file browser HTTP server inside the agent's sandbox.
 * Boots or reconnects the sandbox, writes the file-server script,
 * generates a short-lived auth token, starts the server, and calls
 * exposeHttp() to get a public URL.
 * Returns a URL with the auth token embedded as a query parameter.
 */
export async function exposeSandboxFileBrowser(
  user: UserV2,
  agent: AgentV2,
): Promise<{ url: string }> {
  // Same interactive lock strategy as SSH — see comment in exposeSandboxSsh()
  const browseSnapshotSlug = await getDefaultSnapshotSlug();
  const { sandbox } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(
        client,
        user,
        agent,
        volumeSlug,
        undefined,
        undefined,
        browseSnapshotSlug,
      );
    },
  );

  try {
    // Ensure directories exist
    try {
      await ensureDirectories(sandbox);
    } catch (err) {
      const message = `File browser setup failed at ensureDirectories: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Check if workspace needs initialization
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    if (needsInit) {
      await initializeVolume(sandbox, user, agent);
    }

    // Write the file server script to the persistent volume
    try {
      await sandbox.sh`mkdir -p ${FILE_SERVER_DIR}`;
      await sandbox.fs.writeTextFile(
        `${FILE_SERVER_DIR}/file-server.mjs`,
        FILE_SERVER_SOURCE,
      );
    } catch (err) {
      const message = `File browser setup failed writing file-server script: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Kill any existing file server on port 8080
    try {
      await sandbox
        .sh`if [ -f /tmp/file-server.pid ]; then kill $(cat /tmp/file-server.pid) 2>/dev/null; fi; pkill -f 'file-server.mjs' 2>/dev/null || true; rm -f /tmp/file-server.pid`;
      // Brief pause to let port release
      await sandbox.sh`sleep 1`;
    } catch {
      // Ignore — no existing server
    }

    // Generate auth token (32 random bytes, hex-encoded)
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const tokenTtlSeconds = "3600"; // 1 hour

    // Start file server in the background, recording its PID
    try {
      await sandbox
        .sh`FILE_SERVER_TOKEN=${token} FILE_SERVER_TOKEN_TTL_S=${tokenTtlSeconds} nohup node ${FILE_SERVER_DIR}/file-server.mjs > /tmp/file-server.log 2>&1 & echo $! > /tmp/file-server.pid`;
    } catch (err) {
      const message =
        `File browser setup failed starting file server process: ${
          err instanceof Error ? err.message : String(err)
        }`;
      throw new Error(message, { cause: err });
    }

    // Wait for server to be ready — verify the file server process owns port 8080
    let ready = false;
    for (let i = 0; i < 10; i++) {
      try {
        // Check the file server process is still alive
        await sandbox.sh`kill -0 $(cat /tmp/file-server.pid) 2>/dev/null`;
        // Check it responds with a valid HTTP status
        const statusCode = (
          await sandbox
            .sh`curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/`
            .text()
        ).trim();
        if (
          statusCode === "200" || statusCode === "302" ||
          statusCode === "401"
        ) {
          ready = true;
          break;
        }
        await sandbox.sh`sleep 0.5`;
      } catch {
        await sandbox.sh`sleep 0.5`;
      }
    }

    if (!ready) {
      // Try to get the log output for debugging
      let logOutput = "";
      try {
        logOutput = await sandbox.fs.readTextFile("/tmp/file-server.log");
      } catch {
        // ignore
      }
      throw new Error(
        `File server failed to start${
          logOutput ? ": " + logOutput.slice(0, 500) : ""
        }`,
      );
    }

    // Expose HTTP
    const httpUrl = await sandbox.exposeHttp({ port: 8080 });
    console.log(
      `📁 File browser exposed for agent ${agent.id} (${agent.agent_name}): ${httpUrl}`,
    );

    return { url: `${httpUrl}?token=${token}` };
  } finally {
    // Disconnect without killing — sandbox stays alive for file browsing
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after file browser: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
  }
}

// ============ WIKI SERVER ============

/**
 * Expose a wiki server for an agent's sandbox.
 * Similar to exposeSandboxFileBrowser but serves rendered markdown wiki pages.
 * Boots or reconnects the sandbox, deploys the wiki server script,
 * generates a short-lived auth token, starts the server, and calls
 * exposeHttp() to get a public URL.
 * Returns a URL with the auth token embedded as a query parameter.
 */
export async function exposeSandboxWikiServer(
  user: UserV2,
  agent: AgentV2,
): Promise<{ url: string }> {
  // Same interactive lock strategy as SSH — see comment in exposeSandboxSsh()
  const { sandbox } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(client, user, agent, volumeSlug);
    },
  );

  try {
    // Ensure directories exist
    try {
      await ensureDirectories(sandbox);
    } catch (err) {
      const message = `Wiki server setup failed at ensureDirectories: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Check if workspace needs initialization
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    if (needsInit) {
      await initializeVolume(sandbox, user, agent);
    }

    // Write the wiki server scripts to the persistent volume
    try {
      await sandbox.sh`mkdir -p ${WIKI_SERVER_DIR}`;
      await sandbox.fs.writeTextFile(
        `${WIKI_SERVER_DIR}/wiki-server.mjs`,
        WIKI_SERVER_SOURCE,
      );
      await sandbox.fs.writeTextFile(
        `${WIKI_SERVER_DIR}/package.json`,
        WIKI_SERVER_PACKAGE_JSON,
      );
    } catch (err) {
      const message = `Wiki server setup failed writing wiki-server scripts: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Install dependencies only if not already present
    try {
      await sandbox.sh`test -d ${WIKI_SERVER_DIR}/node_modules/marked`;
    } catch {
      // node_modules/marked not found — run npm install
      try {
        await sandbox
          .sh`cd ${WIKI_SERVER_DIR} && npm install --production 2>&1`;
      } catch (err) {
        const message = `Wiki server setup failed during npm install: ${
          err instanceof Error ? err.message : String(err)
        }`;
        throw new Error(message, { cause: err });
      }
    }

    // Generate auth token (32 random bytes, hex-encoded)
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const tokenTtlSeconds = "3600"; // 1 hour

    // Expose HTTP first — TLS cert provisioning starts immediately and runs
    // in parallel with the wiki server boot below. This avoids sequential waits.
    const httpUrl = await sandbox.exposeHttp({ port: 8081 });
    console.log(
      `📚 Wiki server exposed for agent ${agent.id} (${agent.agent_name}): ${httpUrl}`,
    );

    // Kill any existing wiki server and start fresh with new token
    try {
      await sandbox
        .sh`if [ -f /tmp/wiki-server.pid ]; then kill $(cat /tmp/wiki-server.pid) 2>/dev/null; fi; pkill -f 'wiki-server.mjs' 2>/dev/null || true; rm -f /tmp/wiki-server.pid`;
      await sandbox.sh`sleep 1`;
    } catch {
      // Ignore
    }

    // Start wiki server in the background
    try {
      await sandbox
        .sh`WIKI_SERVER_TOKEN=${token} WIKI_SERVER_TOKEN_TTL_S=${tokenTtlSeconds} nohup node ${WIKI_SERVER_DIR}/wiki-server.mjs > /tmp/wiki-server.log 2>&1 & echo $! > /tmp/wiki-server.pid`;
    } catch (err) {
      const message = `Wiki server setup failed starting wiki server process: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Wait for server to be ready internally
    let ready = false;
    for (let i = 0; i < 15; i++) {
      try {
        await sandbox.sh`kill -0 $(cat /tmp/wiki-server.pid) 2>/dev/null`;
        const statusCode = (
          await sandbox
            .sh`curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/`
            .text()
        ).trim();
        if (
          statusCode === "200" || statusCode === "302" ||
          statusCode === "401"
        ) {
          ready = true;
          break;
        }
        await sandbox.sh`sleep 0.5`;
      } catch {
        await sandbox.sh`sleep 0.5`;
      }
    }

    if (!ready) {
      let logOutput = "";
      try {
        logOutput = await sandbox.fs.readTextFile("/tmp/wiki-server.log");
      } catch { /* ignore */ }
      throw new Error(
        `Wiki server failed to start${
          logOutput ? ": " + logOutput.slice(0, 500) : ""
        }`,
      );
    }

    // By now TLS has had time to provision (exposeHttp was called before server boot).
    // Quick check — if still not ready, a few fast retries.
    const fullUrl = `${httpUrl}?token=${token}`;
    for (let i = 0; i < 5; i++) {
      try {
        const res = await fetch(fullUrl, { redirect: "manual" });
        if (res.status === 200 || res.status === 302 || res.status === 401) {
          break;
        }
      } catch { /* TLS not ready yet */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    return { url: fullUrl };
  } finally {
    // Disconnect without killing — sandbox stays alive for wiki browsing
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after wiki server: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
  }
}

// ============ VOLUME DOWNLOAD ============

/**
 * Download an agent's entire volume as a .tar.gz archive.
 * Boots or reconnects the sandbox, creates the archive, reads it back.
 * Returns the raw bytes and a suggested filename.
 */
export async function downloadAgentVolume(
  user: UserV2,
  agent: AgentV2,
): Promise<{ data: Uint8Array; filename: string }> {
  const MAX_ARCHIVE_SIZE = 100 * 1024 * 1024; // 100MB
  const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB chunks for base64 reading

  // Volume download uses the main execution lock (not interactive lock) because
  // it calls getOrCreateSandbox which can create sandboxes and update sandbox_id.
  // Racing with dispatch could overwrite the active worker's sandbox reference.
  const dlSnapshotSlug = await getDefaultSnapshotSlug();
  const { sandbox } = await withSandboxAcquisitionLock(
    agent.id,
    async () => {
      const freshAgent = await getAgentById(agent.id) ?? agent;
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, freshAgent);
      return getOrCreateSandbox(
        client,
        user,
        freshAgent,
        volumeSlug,
        undefined,
        undefined,
        dlSnapshotSlug,
      );
    },
  );

  // Use a unique temp path to avoid collisions from concurrent downloads
  const archivePath = await sandbox.sh`mktemp /tmp/volume-archive-XXXXXX.tar.gz`
    .text();
  const trimmedPath = archivePath.trim();

  try {
    await ensureDirectories(sandbox);

    // Create tar.gz of the entire volume
    console.log(
      `📦 Creating volume archive for agent ${agent.id} (${agent.agent_name})`,
    );
    await sandbox.sh`tar czf ${trimmedPath} -C ${USER_HOME} .`;

    // Check archive size
    const sizeStr = await sandbox.sh`stat -c '%s' ${trimmedPath}`.text();
    const size = parseInt(sizeStr.trim(), 10);
    if (size > MAX_ARCHIVE_SIZE) {
      const sizeMb = Math.round(size / 1024 / 1024);
      throw new Error(
        `Volume archive is ${sizeMb}MB, exceeding the 100MB limit. Use SSH to download specific files.`,
      );
    }

    // Read archive in chunks to avoid holding multiple full copies in memory.
    // Use tail+head for byte-range extraction instead of dd bs=1 (which does
    // one syscall per byte and is orders of magnitude slower).
    const data = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const count = Math.min(CHUNK_SIZE, size - offset);
      const tailStart = offset + 1; // tail -c + is 1-indexed
      const chunkB64 = await sandbox
        .sh`tail -c +${tailStart} ${trimmedPath} | head -c ${count} | base64 -w 0`
        .text();
      const binaryStr = atob(chunkB64.trim());
      for (let i = 0; i < binaryStr.length; i++) {
        data[offset + i] = binaryStr.charCodeAt(i);
      }
      offset += binaryStr.length;
    }

    const safeName = agent.agent_name.toLowerCase().replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const filename = `${safeName || `agent-${agent.id}`}-volume.tar.gz`;

    console.log(
      `📦 Volume archive ready for agent ${agent.id}: ${filename} (${
        Math.round(size / 1024)
      }KB)`,
    );
    return { data, filename };
  } finally {
    try {
      await sandbox.sh`rm -f ${trimmedPath}`;
    } catch (rmErr) {
      console.error(
        `⚠️ Failed to clean up archive ${trimmedPath}: ${
          rmErr instanceof Error ? rmErr.message : String(rmErr)
        }`,
      );
    }
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after download: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
  }
}

// ============ READING RESULTS ============

async function readOutboxResponse(
  sandbox: Sandbox,
  taskId: number,
): Promise<string | null> {
  try {
    const responsePath = `${USER_HOME}/.mail/outbox/response-${taskId}.md`;
    const content = await sandbox.sh`cat ${responsePath} 2>/dev/null || true`
      .text();
    if (content.trim()) {
      console.log(
        `📤 Outbox response: response-${taskId}.md (${content.length} chars)`,
      );
      return content;
    }
    // Fallback: try to find any .md response file
    const fallback = await sandbox
      .sh`cat "$(ls -t ${USER_HOME}/.mail/outbox/*.md 2>/dev/null | head -1)" 2>/dev/null || true`
      .text();
    if (fallback.trim()) {
      console.log(
        `📤 Outbox response via fallback (${fallback.length} chars)`,
      );
      return fallback;
    }
    console.log(`📤 No outbox response for task ${taskId}`);
    return null;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`📤 Outbox response read error: ${errMsg}`);
    return null;
  }
}

async function readOutboxFiles(
  sandbox: Sandbox,
  taskId: number,
): Promise<string[]> {
  try {
    const filePath = `${USER_HOME}/.mail/outbox/response-${taskId}.files.json`;
    const json = await sandbox.sh`cat ${filePath} 2>/dev/null || true`.text();
    if (!json.trim()) return [];
    const files = JSON.parse(json);
    if (Array.isArray(files) && files.length > 0) {
      console.log(`📤 Outbox files: ${files.length} path(s)`);
    }
    return files;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`📤 Outbox files read/parse error: ${errMsg}`);
    return [];
  }
}

async function readOutboxSchedules(
  sandbox: Sandbox,
): Promise<ScheduleRequest[]> {
  try {
    const filePath = `${USER_HOME}/.mail/outbox/schedule.json`;
    const json = await sandbox.sh`cat ${filePath} 2>/dev/null || true`.text();
    if (!json.trim()) return [];
    const schedules = JSON.parse(json);
    await sandbox.sh`rm -f ${filePath}`;
    const result = Array.isArray(schedules) ? schedules : [];
    if (result.length > 0) {
      console.log(`📤 Outbox schedules: ${result.length} schedule(s)`);
    }
    return result;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`📤 Outbox schedules read/parse error: ${errMsg}`);
    return [];
  }
}

async function readOutboxScheduleManage(
  sandbox: Sandbox,
): Promise<ScheduleManageRequest[]> {
  const filePath = `${USER_HOME}/.mail/outbox/schedule-manage.json`;
  try {
    const json = await sandbox.sh`cat ${filePath} 2>/dev/null || true`.text();
    if (!json.trim()) return [];
    try {
      const manages = JSON.parse(json);
      return Array.isArray(manages) ? manages : [];
    } catch (parseErr) {
      console.warn(
        `⚠️ Failed to parse schedule-manage.json, removing malformed file:`,
        parseErr,
      );
      return [];
    }
  } catch (err) {
    console.warn(
      `⚠️ Failed to read schedule-manage outbox: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return [];
  } finally {
    try {
      await sandbox.sh`rm -f ${filePath}`;
    } catch (rmErr) {
      console.error(
        `⚠️ Failed to clean up ${filePath}: ${
          rmErr instanceof Error ? rmErr.message : String(rmErr)
        }`,
      );
    }
  }
}

interface CycleResult {
  turns: number;
  cost_usd: number | null;
  status: string;
  stop_reason?: string;
  error?: string;
  result_subtype?: string;
  is_error_result?: boolean;
  last_tool_call?: {
    name: string;
    input?: string;
    error?: string;
    timestamp?: string;
  };
  total_tool_calls?: number;
  query_attempts?: number;
  session_id?: string;
  idle_timeout?: boolean;
}

async function readLatestCycleResult(
  sandbox: Sandbox,
): Promise<CycleResult | null> {
  try {
    const resultsDir = `${USER_HOME}/.agent-results`;
    const json = await sandbox
      .sh`f=$(ls -t ${resultsDir}/ 2>/dev/null | head -1) && [ -n "$f" ] && cat "${resultsDir}/$f" 2>/dev/null || true`
      .text();
    if (!json.trim()) return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

async function readFileAttachments(
  sandbox: Sandbox,
  filePaths: string[],
): Promise<FileAttachment[]> {
  const attachments: FileAttachment[] = [];
  const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;

  for (const filePath of filePaths) {
    try {
      const statOutput = await sandbox.sh`stat -c '%s' ${filePath} 2>/dev/null`
        .text();
      const fileSize = parseInt(statOutput.trim(), 10);

      if (isNaN(fileSize) || fileSize === 0) {
        console.log(`⚠️ Skipping empty/unreadable file: ${filePath}`);
        continue;
      }
      if (fileSize > MAX_ATTACHMENT_SIZE) {
        console.log(
          `⚠️ Skipping oversized file (${
            (fileSize / 1024 / 1024).toFixed(1)
          }MB): ${filePath}`,
        );
        continue;
      }

      const base64Content = await sandbox
        .sh`base64 -w 0 ${filePath} 2>/dev/null`.text();
      if (!base64Content.trim()) {
        console.log(`⚠️ Could not base64-encode file: ${filePath}`);
        continue;
      }

      const filename = filePath.split("/").pop() || "attachment";
      const mimeType = guessMimeType(filename);

      attachments.push({
        filename,
        path: filePath,
        content: base64Content.trim(),
        mimeType,
        size: fileSize,
      });
      console.log(
        `📎 Read attachment: ${filename} (${mimeType}, ${
          (fileSize / 1024).toFixed(1)
        }KB)`,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`⚠️ Could not read file ${filePath}: ${errMsg}`);
    }
  }

  return attachments;
}

function guessMimeType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const mimeMap: Record<string, string> = {
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    xml: "text/xml",
    js: "text/javascript",
    mjs: "text/javascript",
    ts: "text/typescript",
    json: "application/json",
    yaml: "text/yaml",
    yml: "text/yaml",
    toml: "text/plain",
    pdf: "application/pdf",
    doc: "application/msword",
    docx:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    webp: "image/webp",
    zip: "application/zip",
    tar: "application/x-tar",
    gz: "application/gzip",
    ics: "text/calendar",
    vcf: "text/vcard",
  };
  return mimeMap[ext] || "application/octet-stream";
}

// ============ HELPERS ============

function buildTaskFile(
  taskId: number,
  task: SandboxTaskInput,
  attachmentPaths: string[] = [],
): string {
  const parts: string[] = [
    `# ${task.title}`,
    "",
    task.description,
    "",
  ];

  if (attachmentPaths.length > 0) {
    parts.push("## Attachment Files", "");
    parts.push(
      "The following files from the email have been saved to the sandbox:",
    );
    for (const p of attachmentPaths) {
      parts.push(`- \`${p}\``);
    }
    parts.push("");
  }

  if (task.context) {
    parts.push("## Additional Context", "", task.context, "");
  }

  parts.push(
    "## Instructions",
    "",
    "Complete this task. Write your response (what to email back to the user) to:",
    `\`${USER_HOME}/.mail/outbox/response-${taskId}.md\``,
    "",
    "If you create any files the user should receive as email attachments, list their absolute paths in:",
    `\`${USER_HOME}/.mail/outbox/response-${taskId}.files.json\``,
    "(JSON array of absolute paths)",
    "",
    "If you need to schedule future work, write to:",
    `\`${USER_HOME}/.mail/outbox/schedule.json\``,
    "(JSON array of objects with: title, description, schedule, is_recurring)",
    "",
    "If you need to cancel or reschedule existing tasks, write to:",
    `\`${USER_HOME}/.mail/outbox/schedule-manage.json\``,
    '(JSON array of objects with: action ("cancel"|"reschedule"), title; for "reschedule" also include new_schedule and optionally new_is_recurring)',
  );

  return parts.join("\n");
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
    .slice(0, 50);
}

// ============ SNAPSHOT MANAGEMENT ============

/**
 * Create a staging sandbox for snapshot creation.
 * Creates a temp volume, boots a sandbox from it, and records in DB.
 */
export async function createStagingSnapshot(opts: {
  name: string;
  description?: string;
  installScript?: string;
  adminEmail: string;
}): Promise<{ snapshot: SandboxSnapshot; sshInfo: SshConnectionInfo }> {
  const client = new Client();
  const timestamp = Date.now();
  const slugBase = slugify(opts.name) || "snapshot";
  const volumeSlug = `snapshot-staging-${slugBase}-${timestamp}`;
  const snapshotSlug = `snapshot-${slugBase}-${timestamp}`;

  console.log(
    `📸 Creating staging snapshot "${opts.name}" (volume: ${volumeSlug})`,
  );

  // Create temp volume
  const volume = await client.volumes.create({
    slug: volumeSlug,
    region: VOLUME_REGION,
    capacity: "10GB",
  });
  console.log(`📸 Created staging volume: ${volume.slug}`);

  // Boot sandbox — wrap in try/catch to clean up on failure
  let sandbox: Sandbox | null = null;
  let snapshot: SandboxSnapshot | null = null;
  try {
    sandbox = await Sandbox.create({
      region: VOLUME_REGION,
      timeout: "60m",
      root: volume.id,
    });
    console.log(`📸 Created staging sandbox: ${sandbox.id}`);

    // Record in DB
    snapshot = await createSnapshotRecord({
      snapshotSlug,
      name: opts.name,
      description: opts.description,
      installScript: opts.installScript,
      createdByEmail: opts.adminEmail,
      stagingVolumeSlug: volumeSlug,
      stagingSandboxId: sandbox.id,
    });

    // Expose SSH
    const { hostname, username } = await sandbox.exposeSsh();
    console.log(`📸 SSH exposed for staging snapshot ${snapshot.id}`);

    // Disconnect (sandbox stays alive)
    try {
      await sandbox.close();
    } catch {
      // Ignore close errors
    }

    return {
      snapshot,
      sshInfo: {
        hostname,
        username,
        command: `ssh ${username}@${hostname}`,
      },
    };
  } catch (err) {
    // Best-effort cleanup on failure to avoid leaking staging resources
    if (sandbox) {
      try {
        await sandbox.close({ kill: true });
      } catch {
        // Ignore kill errors
      }
    }
    try {
      await client.volumes.delete(volume.slug);
    } catch {
      // Ignore volume delete errors
    }
    // If DB record was created, mark it as failed so it doesn't stay orphaned in 'creating' status
    if (snapshot) {
      try {
        await updateSnapshotRecord(snapshot.id, {
          status: "failed",
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      } catch {
        // Ignore DB cleanup errors
      }
    }
    throw err;
  }
}

/**
 * Run the install script in a staging snapshot's sandbox.
 */
export async function runSnapshotInstallScript(
  snapshotId: number,
): Promise<{ output: string; exitCode: number }> {
  const snapshot = await getSnapshotById(snapshotId);
  if (!snapshot) throw new Error("Snapshot not found");
  if (snapshot.status !== "creating") {
    throw new Error(
      `Snapshot is not in staging state (status: ${snapshot.status})`,
    );
  }
  if (!snapshot.staging_sandbox_id) {
    throw new Error("No staging sandbox for this snapshot");
  }
  if (!snapshot.install_script) {
    throw new Error("No install script for this snapshot");
  }

  console.log(
    `📸 Running install script for snapshot ${snapshotId} in sandbox ${snapshot.staging_sandbox_id}`,
  );

  const sandbox = await Sandbox.connect({ id: snapshot.staging_sandbox_id });
  try {
    const scriptPath = "/tmp/snapshot-install.sh";
    await sandbox.fs.writeTextFile(scriptPath, snapshot.install_script);
    await sandbox.sh`chmod +x ${scriptPath}`;
    const outputWithCode = await sandbox
      .sh`bash ${scriptPath} 2>&1; printf '\nEXIT_CODE:%d\n' $?`.text();
    // Extract exit code from the marker line and strip it from the output
    const exitCodeMatch = outputWithCode.match(/^EXIT_CODE:(\d+)\s*$/m);
    const exitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : 1;
    const output = outputWithCode.replace(/^EXIT_CODE:\d+\s*$/m, "")
      .trimEnd();
    console.log(
      `📸 Install script completed for snapshot ${snapshotId} (exit: ${exitCode})`,
    );
    return { output, exitCode };
  } finally {
    try {
      await sandbox.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Get SSH connection info for a staging snapshot's sandbox.
 */
export async function exposeStagingSnapshotSsh(
  snapshotId: number,
): Promise<SshConnectionInfo> {
  const snapshot = await getSnapshotById(snapshotId);
  if (!snapshot) throw new Error("Snapshot not found");
  if (snapshot.status !== "creating") {
    throw new Error(
      `Snapshot is not in staging state (status: ${snapshot.status})`,
    );
  }
  if (!snapshot.staging_sandbox_id) {
    throw new Error("No staging sandbox for this snapshot");
  }

  const sandbox = await Sandbox.connect({ id: snapshot.staging_sandbox_id });
  try {
    const { hostname, username } = await sandbox.exposeSsh();
    return {
      hostname,
      username,
      command: `ssh ${username}@${hostname}`,
    };
  } finally {
    try {
      await sandbox.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Finalize a staging snapshot: snapshot the volume, update DB, clean up.
 */
export async function finalizeSnapshot(
  snapshotId: number,
): Promise<SandboxSnapshot> {
  const snapshot = await getSnapshotById(snapshotId);
  if (!snapshot) throw new Error("Snapshot not found");
  if (snapshot.status !== "creating") {
    throw new Error(
      `Snapshot is not in staging state (status: ${snapshot.status})`,
    );
  }
  if (!snapshot.staging_volume_slug) {
    throw new Error("No staging volume for this snapshot");
  }

  const client = new Client();

  try {
    // Kill the staging sandbox first so the volume is unmounted
    if (snapshot.staging_sandbox_id) {
      try {
        const sandbox = await Sandbox.connect({
          id: snapshot.staging_sandbox_id,
        });
        await sandbox.close({ kill: true });
        console.log(
          `📸 Killed staging sandbox ${snapshot.staging_sandbox_id}`,
        );
      } catch (err) {
        console.warn(
          `📸 Could not kill staging sandbox: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Snapshot the volume
    console.log(
      `📸 Snapshotting volume ${snapshot.staging_volume_slug} as ${snapshot.snapshot_slug}`,
    );
    const volumeInfo = await client.volumes.get(snapshot.staging_volume_slug);
    const snapshotResult = await client.volumes.snapshot(volumeInfo.id, {
      slug: snapshot.snapshot_slug,
    });

    // Update DB record
    await updateSnapshotRecord(snapshotId, {
      snapshotId: snapshotResult.id,
      status: "ready",
      finalizedAt: new Date().toISOString(),
    });

    console.log(
      `📸 Snapshot finalized: ${snapshot.snapshot_slug} (id: ${snapshotResult.id})`,
    );

    // Clean up staging volume
    try {
      await client.volumes.delete(snapshot.staging_volume_slug);
      console.log(
        `📸 Deleted staging volume ${snapshot.staging_volume_slug}`,
      );
    } catch (err) {
      console.warn(
        `📸 Could not delete staging volume: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const updated = await getSnapshotById(snapshotId);
    return updated!;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await updateSnapshotRecord(snapshotId, {
      status: "failed",
      errorMessage: errMsg,
    });
    throw err;
  }
}

/**
 * Set a snapshot as the system-wide default.
 */
export { setSnapshotDefault };

/**
 * Delete a snapshot (API + DB soft delete).
 */
export async function deleteSnapshotFull(
  snapshotId: number,
): Promise<void> {
  const snapshot = await getSnapshotById(snapshotId);
  if (!snapshot) throw new Error("Snapshot not found");
  if (snapshot.is_default) {
    throw new Error("Cannot delete the default snapshot");
  }

  const client = new Client();

  // Delete from Deno API if it has a real snapshot
  let apiDeleteFailed = false;
  if (snapshot.snapshot_id || snapshot.status === "ready") {
    try {
      await client.snapshots.delete(snapshot.snapshot_slug);
      console.log(
        `📸 Deleted snapshot from API: ${snapshot.snapshot_slug}`,
      );
    } catch (err) {
      apiDeleteFailed = true;
      console.warn(
        `📸 Could not delete snapshot from API: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // If API delete failed for a ready snapshot, don't soft-delete the DB record —
  // the remote snapshot still exists (and incurs cost). Admin can retry later.
  if (apiDeleteFailed && snapshot.status === "ready") {
    throw new Error(
      "Remote snapshot deletion failed. The snapshot record is preserved so you can retry. Check logs for details.",
    );
  }

  // Kill staging sandbox if still around (both creating and failed states)
  if (
    snapshot.staging_sandbox_id &&
    (snapshot.status === "creating" || snapshot.status === "failed")
  ) {
    try {
      const sandbox = await Sandbox.connect({
        id: snapshot.staging_sandbox_id,
      });
      await sandbox.close({ kill: true });
    } catch {
      // Ignore — may already be gone
    }
  }

  // Clean up staging volume if still around (both creating and failed states)
  if (
    snapshot.staging_volume_slug &&
    (snapshot.status === "creating" || snapshot.status === "failed")
  ) {
    try {
      await client.volumes.delete(snapshot.staging_volume_slug);
    } catch {
      // Ignore — may already be gone
    }
  }

  await markSnapshotDeleted(snapshotId);
  console.log(`📸 Snapshot ${snapshotId} marked as deleted`);
}

/**
 * Get the default snapshot slug for sandbox creation.
 * Re-exported from schema for convenience.
 */
export { getDefaultSnapshotSlug };
