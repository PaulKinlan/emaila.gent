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
 * IMPORTANT: Sandboxes use `lifetime: "30m"` so they persist between email
 * requests. We label each sandbox with `user-id` so we can find it later
 * via `Sandbox.list({ labels })`. The sandbox ID is also stored in the
 * users table for direct reconnection.
 *
 * This prevents the "25 orphaned sandboxes" problem — each user should
 * have at most ONE sandbox running at any time.
 */

import { Client, Sandbox } from "jsr:@deno/sandbox";
import {
  completeSandboxExecution,
  logSandboxExecution,
  updateUserSandboxId,
  updateUserVolume,
  type UserV2,
} from "../db/schema-v2.ts";
import {
  buildAgentPersona,
  buildSandboxClaudeMd,
} from "./sandbox-claude-md.ts";
import {
  AGENT_LOOP_PACKAGE_JSON,
  AGENT_LOOP_SOURCE,
} from "./sandbox-agent-loop.ts";

// ============ CONFIGURATION ============

const USER_HOME = "/home/app";
const AGENT_DIR = "/home/app/agent";
const VOLUME_REGION = "ord";
const VOLUME_CAPACITY = "1GB";

// How long a sandbox stays alive after we disconnect.
// This allows the next email from the same user to reuse the warm sandbox.
const SANDBOX_LIFETIME = "30m";

// Directories to ensure exist on the user's workspace
const VOLUME_DIRS = [
  ".mail/inbox",
  ".mail/outbox",
  ".agent-results",
  "memories",
  "repos",
  "workspace",
  "ideas",
  "people",
  ".ssh",
];

// ============ TYPES ============

export interface SandboxTaskInput {
  title: string;
  description: string;
  context?: string; // serialized memories, recent interactions, etc.
}

export interface FileAttachment {
  filename: string; // just the basename, e.g. "report.csv"
  path: string; // absolute path on the sandbox volume
  content: string; // base64-encoded file content
  mimeType: string; // detected MIME type
  size: number; // size in bytes
}

export interface SandboxTaskResult {
  success: boolean;
  response: string; // agent's final output to send back to user
  filesCreated: string[]; // list of file paths the agent created/modified
  fileAttachments: FileAttachment[]; // actual file contents ready for email
  schedules: ScheduleRequest[]; // future tasks the agent wants scheduled
  exitCode: number;
  turns: number;
  costUsd: number | null;
  elapsedMs: number;
  error?: string;
}

export interface ScheduleRequest {
  title: string;
  description: string;
  schedule: string; // natural language: "tomorrow at 9am", "every Monday at 8am"
  is_recurring: boolean;
}

// ============ VOLUME MANAGEMENT ============

/**
 * Ensure the user has a persistent volume.
 * If the user already has a volume_slug in the DB, verify it exists.
 * If not, create a new volume and record it in the DB.
 *
 * Returns the volume slug to mount.
 */
async function ensureUserVolume(client: Client, user: UserV2): Promise<string> {
  const volumeSlug = `email-agent-user-${user.id}`;

  if (user.volume_slug) {
    // User already has a volume recorded — verify it still exists
    try {
      await client.volumes.get(user.volume_slug);
      console.log(`📦 Reusing existing volume: ${user.volume_slug}`);
      return user.volume_slug;
    } catch {
      // Volume was deleted or doesn't exist — fall through to create a new one
      console.log(`⚠️ Volume ${user.volume_slug} not found, will recreate`);
    }
  }

  // Create a new volume for this user
  try {
    const volume = await client.volumes.create({
      slug: volumeSlug,
      region: VOLUME_REGION,
      capacity: VOLUME_CAPACITY,
    });
    console.log(
      `📦 Created new volume: ${volume.slug} (${volume.capacity} bytes)`,
    );
  } catch (err) {
    // Volume slug might already exist (e.g. DB was reset but volume persists)
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.includes("already exists") || errMsg.includes("conflict")) {
      console.log(`📦 Volume ${volumeSlug} already exists, reusing`);
    } else {
      throw err;
    }
  }

  // Record the volume in the DB
  await updateUserVolume(user.id, volumeSlug, volumeSlug, VOLUME_REGION);

  return volumeSlug;
}

// ============ SANDBOX LIFECYCLE ============

/**
 * Get or create a sandbox for the given user.
 *
 * Strategy:
 * 1. If the user has a sandbox_id in the DB, try to connect to it directly
 * 2. If that fails, list sandboxes with the user's label to find any running one
 * 3. If no running sandbox found, create a new one with lifetime + labels
 * 4. Store the sandbox ID in the DB for future reconnection
 *
 * Returns a connected Sandbox instance. Caller MUST call sandbox.close()
 * (not sandbox.kill()) when done to keep the sandbox alive for reuse.
 */
async function getOrCreateSandbox(
  user: UserV2,
  volumeSlug: string,
): Promise<{ sandbox: Sandbox; isNew: boolean }> {
  const labels = { "user-id": String(user.id) };

  // Strategy 1: Try direct reconnect via stored sandbox_id
  if (user.sandbox_id) {
    try {
      console.log(
        `🔌 Attempting to reconnect to sandbox ${user.sandbox_id} for user ${user.id}...`,
      );
      const sandbox = await Sandbox.connect({ id: user.sandbox_id });
      console.log(
        `♻️ Reconnected to existing sandbox ${sandbox.id} for user ${user.id}`,
      );

      // Extend the lifetime so it doesn't expire while we're working
      try {
        await sandbox.extendTimeout("30m");
      } catch {
        // Extension may fail if near max — that's okay
        console.log(`⏱️ Could not extend sandbox timeout (may be near max)`);
      }

      return { sandbox, isNew: false };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.log(
        `⚠️ Could not reconnect to sandbox ${user.sandbox_id}: ${errMsg}`,
      );
      // Clear stale sandbox_id
      await updateUserSandboxId(user.id, null);
    }
  }

  // Strategy 2: List sandboxes by label to find any running one for this user
  try {
    const existing = await Sandbox.list({ labels });
    if (existing.length > 0) {
      // Connect to the first (most recent) one
      const meta = existing[0];
      console.log(
        `🔍 Found existing sandbox ${meta.id} via label lookup for user ${user.id}`,
      );
      try {
        const sandbox = await Sandbox.connect({ id: meta.id });
        console.log(
          `♻️ Reconnected to labeled sandbox ${sandbox.id} for user ${user.id}`,
        );

        // Store this ID for faster reconnect next time
        await updateUserSandboxId(user.id, sandbox.id);

        // Extend lifetime
        try {
          await sandbox.extendTimeout("30m");
        } catch {
          console.log(`⏱️ Could not extend sandbox timeout (may be near max)`);
        }

        return { sandbox, isNew: false };
      } catch (connectErr) {
        const errMsg = connectErr instanceof Error
          ? connectErr.message
          : String(connectErr);
        console.log(
          `⚠️ Found sandbox ${meta.id} but could not connect: ${errMsg}`,
        );
        // Fall through to create new
      }
    }
  } catch (listErr) {
    const errMsg = listErr instanceof Error ? listErr.message : String(listErr);
    console.log(`⚠️ Could not list sandboxes: ${errMsg}`);
    // Fall through to create new
  }

  // Strategy 3: Create a new sandbox
  console.log(`🆕 Creating new sandbox for user ${user.id}...`);
  const sandbox = await Sandbox.create({
    region: VOLUME_REGION,
    lifetime: SANDBOX_LIFETIME,
    labels,
    env: {
      HOME: USER_HOME,
      ANTHROPIC_API_KEY: Deno.env.get("ANTHROPIC_API_KEY") || "",
      AGENT_MODEL: "claude-sonnet-4-6",
      AGENT_MAX_TURNS: "30",
    },
    volumes: {
      [USER_HOME]: volumeSlug,
    },
  });

  console.log(
    `✨ Created new sandbox ${sandbox.id} for user ${user.id} (lifetime: ${SANDBOX_LIFETIME})`,
  );

  // Store the sandbox ID for future reconnection
  await updateUserSandboxId(user.id, sandbox.id);

  return { sandbox, isNew: true };
}

// ============ VOLUME INITIALIZATION ============

/**
 * Initialize a fresh user workspace with the directory structure,
 * CLAUDE.md, agent-loop, and base files.
 */
async function initializeVolume(sandbox: Sandbox, user: UserV2) {
  // Create directory structure
  for (const dir of VOLUME_DIRS) {
    await sandbox.sh`mkdir -p ${USER_HOME}/${dir}`;
  }

  // Write CLAUDE.md
  const claudeMd = buildSandboxClaudeMd({
    userName: user.name || undefined,
  });
  await sandbox.fs.writeTextFile(`${USER_HOME}/CLAUDE.md`, claudeMd);

  // Write agents.md persona
  const persona = buildAgentPersona({ userName: user.name || undefined });
  await sandbox.fs.writeTextFile(`${USER_HOME}/agents.md`, persona);

  // Write initial TODO.md
  await sandbox.fs.writeTextFile(
    `${USER_HOME}/TODO.md`,
    "# TODO\n\n## Active\n_No tasks yet._\n\n## Completed\n\n## Someday\n",
  );

  // Set up SSH directory permissions
  await sandbox.sh`chmod 700 ${USER_HOME}/.ssh`;

  // Write and install agent-loop
  await sandbox.sh`mkdir -p ${AGENT_DIR}`;
  await sandbox.fs.writeTextFile(
    `${AGENT_DIR}/agent-loop.mjs`,
    AGENT_LOOP_SOURCE,
  );
  await sandbox.fs.writeTextFile(
    `${AGENT_DIR}/package.json`,
    AGENT_LOOP_PACKAGE_JSON,
  );
  await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;

  console.log(`📦 Initialized workspace for user ${user.id} (${user.email})`);
}

// ============ TASK EXECUTION ============

/**
 * Execute a task in the user's sandbox.
 *
 * This is the main entry point. It:
 * 1. Ensures the user has a persistent volume
 * 2. Gets or reconnects to the user's sandbox (creates only if needed)
 * 3. Initializes the workspace if this is the first use
 * 4. Writes the task to the inbox
 * 5. Runs agent-loop.mjs via bash script (captures all output)
 * 6. Reads results from the outbox
 * 7. Disconnects (close) — sandbox stays alive for next request
 */
export async function executeSandboxTask(
  user: UserV2,
  task: SandboxTaskInput,
  trigger: { type: "email" | "scheduled_task" | "admin"; id?: string },
): Promise<SandboxTaskResult> {
  // Log the execution
  const executionId = await logSandboxExecution({
    userId: user.id,
    triggerType: trigger.type,
    triggerId: trigger.id,
  });

  const startTime = Date.now();
  let sandbox: Sandbox | null = null;

  try {
    // Ensure the user has a persistent volume
    const client = new Client();
    const volumeSlug = await ensureUserVolume(client, user);

    // Get or create the user's sandbox (reuses existing if running)
    const { sandbox: sb, isNew } = await getOrCreateSandbox(user, volumeSlug);
    sandbox = sb;

    // Check if this workspace needs initialization (no CLAUDE.md yet)
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    if (needsInit) {
      await initializeVolume(sandbox, user);
    } else if (isNew) {
      // New sandbox but volume already has CLAUDE.md — just ensure agent-loop is up to date
      await sandbox.sh`mkdir -p ${AGENT_DIR}`;
      await sandbox.fs.writeTextFile(
        `${AGENT_DIR}/agent-loop.mjs`,
        AGENT_LOOP_SOURCE,
      );
      await sandbox.fs.writeTextFile(
        `${AGENT_DIR}/package.json`,
        AGENT_LOOP_PACKAGE_JSON,
      );
      // Only npm install if node_modules doesn't exist yet
      try {
        await sandbox.sh`test -d ${AGENT_DIR}/node_modules`;
      } catch {
        await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;
      }
    }

    // Write the task to the inbox
    const taskId = Date.now();
    const taskFilename = `task-${taskId}-${slugify(task.title)}.md`;
    const taskContent = buildTaskFile(taskId, task);
    await sandbox.fs.writeTextFile(
      `${USER_HOME}/.mail/inbox/${taskFilename}`,
      taskContent,
    );

    // Run the agent loop via bash script to capture all output
    console.log(`🚀 Running sandbox task for user ${user.id}: "${task.title}"`);

    await sandbox.fs.writeTextFile(
      "/tmp/run-agent.sh",
      `cd ${USER_HOME} && node ${AGENT_DIR}/agent-loop.mjs > /tmp/agent.log 2>&1; echo "EXIT=\\$?" >> /tmp/agent.log`,
    );
    await sandbox.sh`bash /tmp/run-agent.sh`;

    // Read the captured output
    let agentLog = "";
    let exitCode = 0;
    try {
      agentLog = await sandbox.fs.readTextFile("/tmp/agent.log");
      // Parse exit code from last line
      const exitMatch = agentLog.match(/EXIT=(\d+)/);
      exitCode = exitMatch ? parseInt(exitMatch[1], 10) : 0;
      console.log(`Sandbox output:\n${agentLog}`);
    } catch {
      console.log("Could not read agent log");
    }

    // Read results from outbox
    const response = await readOutboxResponse(sandbox, taskId);
    const filesCreated = await readOutboxFiles(sandbox, taskId);
    const schedules = await readOutboxSchedules(sandbox);
    const cycleResult = await readLatestCycleResult(sandbox);

    // Read actual file contents for email attachments (before closing sandbox!)
    let fileAttachments: FileAttachment[] = [];
    if (filesCreated.length > 0) {
      console.log(`📎 Reading ${filesCreated.length} file(s) for email attachment...`);
      fileAttachments = await readFileAttachments(sandbox, filesCreated);
      console.log(`📎 Successfully read ${fileAttachments.length} attachment(s)`);
    }

    const elapsedMs = Date.now() - startTime;
    const turns = cycleResult?.turns || 0;
    const costUsd = cycleResult?.cost_usd ?? null;

    // Disconnect but keep sandbox alive for next request
    await sandbox.close();
    sandbox = null; // Prevent double-close in finally

    // Log completion
    await completeSandboxExecution(executionId, {
      status: exitCode === 0 ? "success" : "failure",
      turns,
      costUsd: costUsd ?? undefined,
      elapsedMs,
      errorMessage: exitCode !== 0 ? agentLog : undefined,
    });

    return {
      success: exitCode === 0,
      response: response || `Task "${task.title}" was processed.`,
      filesCreated,
      fileAttachments,
      schedules,
      exitCode,
      turns,
      costUsd,
      elapsedMs,
    };
  } catch (error) {
    const elapsedMs = Date.now() - startTime;
    const errMsg = error instanceof Error ? error.message : String(error);

    // Try to close cleanly (not kill) so sandbox can be reused
    if (sandbox) {
      try {
        await sandbox.close();
      } catch {
        // Ignore close errors
      }
    }

    await completeSandboxExecution(executionId, {
      status: "failure",
      elapsedMs,
      errorMessage: errMsg,
    });

    return {
      success: false,
      response:
        `I encountered an error while processing your request: ${errMsg}`,
      filesCreated: [],
      fileAttachments: [],
      schedules: [],
      exitCode: 1,
      turns: 0,
      costUsd: null,
      elapsedMs,
      error: errMsg,
    };
  }
}

// ============ READING RESULTS ============

/**
 * Read the agent's response from the outbox.
 */
async function readOutboxResponse(
  sandbox: Sandbox,
  taskId: number,
): Promise<string | null> {
  const responsePath = `${USER_HOME}/.mail/outbox/response-${taskId}.md`;
  try {
    return await sandbox.fs.readTextFile(responsePath);
  } catch {
    // Agent might not have written to the exact expected path.
    // Try to find any markdown response file in the outbox.
    try {
      const fileList = await sandbox
        .sh`ls -t ${USER_HOME}/.mail/outbox/*.md 2>/dev/null || true`.text();
      const files = fileList.trim().split("\n").filter(Boolean);
      if (files.length > 0) {
        return await sandbox.fs.readTextFile(files[0]);
      }
    } catch {
      // Ignore
    }
    return null;
  }
}

/**
 * Read list of files the agent created for the user.
 */
async function readOutboxFiles(
  sandbox: Sandbox,
  taskId: number,
): Promise<string[]> {
  try {
    const json = await sandbox.fs.readTextFile(
      `${USER_HOME}/.mail/outbox/response-${taskId}.files.json`,
    );
    return JSON.parse(json);
  } catch {
    return [];
  }
}

/**
 * Read schedule requests from the agent.
 */
async function readOutboxSchedules(
  sandbox: Sandbox,
): Promise<ScheduleRequest[]> {
  try {
    const json = await sandbox.fs.readTextFile(
      `${USER_HOME}/.mail/outbox/schedule.json`,
    );
    const schedules = JSON.parse(json);

    // Clean up the schedule file after reading
    await sandbox.sh`rm -f ${USER_HOME}/.mail/outbox/schedule.json`;

    return Array.isArray(schedules) ? schedules : [];
  } catch {
    return [];
  }
}

/**
 * Read the latest cycle result from .agent-results/
 */
async function readLatestCycleResult(
  sandbox: Sandbox,
): Promise<{ turns: number; cost_usd: number | null; status: string } | null> {
  try {
    const latestFile = await sandbox
      .sh`ls -t ${USER_HOME}/.agent-results/ | head -1`.text();
    const filename = latestFile.trim();
    if (!filename) return null;

    const json = await sandbox.fs.readTextFile(
      `${USER_HOME}/.agent-results/${filename}`,
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// ============ FILE ATTACHMENT READING ============

/**
 * Read the actual file contents from the sandbox for email attachment.
 * Reads each file path, base64-encodes it, and detects the MIME type.
 * Skips files that can't be read (e.g. deleted, too large, etc).
 */
async function readFileAttachments(
  sandbox: Sandbox,
  filePaths: string[],
): Promise<FileAttachment[]> {
  const attachments: FileAttachment[] = [];
  const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB per file

  for (const filePath of filePaths) {
    try {
      // Get file size first to avoid reading huge files
      const statOutput = await sandbox
        .sh`stat -c '%s' ${filePath} 2>/dev/null`.text();
      const fileSize = parseInt(statOutput.trim(), 10);

      if (isNaN(fileSize) || fileSize === 0) {
        console.log(`⚠️ Skipping empty/unreadable file: ${filePath}`);
        continue;
      }

      if (fileSize > MAX_ATTACHMENT_SIZE) {
        console.log(
          `⚠️ Skipping oversized file (${(fileSize / 1024 / 1024).toFixed(1)}MB): ${filePath}`,
        );
        continue;
      }

      // Read the file as base64 via the sandbox shell
      const base64Content = await sandbox
        .sh`base64 -w 0 ${filePath} 2>/dev/null`.text();

      if (!base64Content.trim()) {
        console.log(`⚠️ Could not base64-encode file: ${filePath}`);
        continue;
      }

      // Extract filename from path
      const filename = filePath.split("/").pop() || "attachment";

      // Detect MIME type
      const mimeType = guessMimeType(filename);

      attachments.push({
        filename,
        path: filePath,
        content: base64Content.trim(),
        mimeType,
        size: fileSize,
      });

      console.log(
        `📎 Read attachment: ${filename} (${mimeType}, ${(fileSize / 1024).toFixed(1)}KB)`,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.log(`⚠️ Could not read file ${filePath}: ${errMsg}`);
    }
  }

  return attachments;
}

/**
 * Guess the MIME type from a filename extension.
 */
function guessMimeType(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const mimeMap: Record<string, string> = {
    // Text
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    xml: "text/xml",
    // Code
    js: "text/javascript",
    mjs: "text/javascript",
    ts: "text/typescript",
    json: "application/json",
    yaml: "text/yaml",
    yml: "text/yaml",
    toml: "text/plain",
    // Documents
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    // Images
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    webp: "image/webp",
    // Archives
    zip: "application/zip",
    tar: "application/x-tar",
    gz: "application/gzip",
    // Other
    ics: "text/calendar",
    vcf: "text/vcard",
  };
  return mimeMap[ext] || "application/octet-stream";
}

// ============ HELPERS ============

/**
 * Build the task markdown file that goes into the inbox.
 */
function buildTaskFile(taskId: number, task: SandboxTaskInput): string {
  const parts: string[] = [
    `# ${task.title}`,
    "",
    task.description,
    "",
  ];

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
  );

  return parts.join("\n");
}

/**
 * Convert a string to a URL-safe slug.
 */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}