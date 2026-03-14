/**
 * Agent loop source code — runs INSIDE the Deno Sandbox.
 *
 * This file is NOT executed by Deno Deploy directly. It exports the source code
 * as a string constant that gets written to the user's volume and executed
 * with Node.js inside the sandbox.
 *
 * Uses the Claude Agent SDK (@anthropic-ai/claude-agent-sdk) with
 * Bash/Read/Write/Edit/Glob/Grep/WebFetch/WebSearch tools in bypassPermissions mode.
 */

export const AGENT_LOOP_SOURCE = `#!/usr/bin/env node
/**
 * agent-loop.mjs — Runs inside the Deno Sandbox
 *
 * Reads tasks from .mail/inbox/, processes them with Claude Agent SDK,
 * writes results to .mail/outbox/, then exits.
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdir, readFile, writeFile, unlink, mkdir, access } from "node:fs/promises";
import { join } from "node:path";

const HOME = process.env.HOME || "/home/app";
const MODEL = process.env.AGENT_MODEL || "claude-sonnet-4-6";
const MAX_TURNS = parseInt(process.env.AGENT_MAX_TURNS || "45", 10);

const INBOX = join(HOME, ".mail", "inbox");
const OUTBOX = join(HOME, ".mail", "outbox");
const RESULTS_DIR = join(HOME, ".agent-results");
const ENV_FILE = join(HOME, ".env.agent");

async function ensureDirs() {
  for (const dir of [INBOX, OUTBOX, RESULTS_DIR, join(HOME, "memories"), join(HOME, "repos"), join(HOME, "workspace"), join(HOME, "ideas"), join(HOME, "people"), join(HOME, ".ssh"), join(HOME, "scripts")]) {
    await mkdir(dir, { recursive: true });
  }
}

/**
 * Load user-defined environment variables from .env.agent into process.env.
 * Standard dotenv format: KEY=VALUE, one per line, # comments, blank lines ignored.
 * Does NOT override existing env vars (system vars take precedence).
 */
async function loadUserEnv() {
  try {
    await access(ENV_FILE);
    const content = await readFile(ENV_FILE, "utf-8");
    let loaded = 0;
    for (const line of content.split("\\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx < 1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let value = trimmed.slice(eqIdx + 1).trim();
      // Strip surrounding quotes if present
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = value;
        loaded++;
      }
    }
    if (loaded > 0) {
      console.log("Loaded " + loaded + " user env var(s) from .env.agent");
    }
  } catch {
    // No .env.agent file — that's fine
  }
}

/**
 * Snapshot the workspace structure for the agent's context.
 * Lists top-level and one level deep to give the agent awareness of
 * any custom directories/files it has created in prior cycles.
 */
async function snapshotWorkspace() {
  try {
    const entries = await readdir(HOME, { withFileTypes: true });
    const structure = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") && !entry.name.startsWith(".env")) continue;
      if (entry.isDirectory()) {
        try {
          const children = await readdir(join(HOME, entry.name));
          const preview = children.slice(0, 10).join(", ");
          const more = children.length > 10 ? " (+" + (children.length - 10) + " more)" : "";
          structure.push(entry.name + "/ — " + children.length + " items: " + preview + more);
        } catch {
          structure.push(entry.name + "/");
        }
      } else {
        structure.push(entry.name);
      }
    }
    return structure.length > 0 ? structure.join("\\n") : null;
  } catch {
    return null;
  }
}

async function readSystemPrompt() {
  const claudeMdPath = join(HOME, "CLAUDE.md");
  try {
    return await readFile(claudeMdPath, "utf-8");
  } catch {
    return "You are a helpful personal AI agent. Check .mail/inbox/ for tasks.";
  }
}

async function getInboxTasks() {
  try {
    const files = await readdir(INBOX);
    const tasks = [];
    for (const file of files.sort()) {
      if (file.startsWith(".")) continue;
      const content = await readFile(join(INBOX, file), "utf-8");
      tasks.push({ filename: file, content, path: join(INBOX, file) });
    }
    return tasks;
  } catch {
    return [];
  }
}

async function readTodo() {
  try {
    return await readFile(join(HOME, "TODO.md"), "utf-8");
  } catch {
    return null;
  }
}

async function writeHeartbeat(status) {
  const heartbeatPath = join(HOME, ".agent-heartbeat");
  const data = JSON.stringify({
    status,
    timestamp: new Date().toISOString(),
    model: MODEL,
  });
  await writeFile(heartbeatPath, data, "utf-8");
}

async function saveCycleResult(result) {
  const filename = "cycle-" + Date.now() + ".json";
  await writeFile(join(RESULTS_DIR, filename), JSON.stringify(result, null, 2), "utf-8");
}

async function main() {
  const startTime = Date.now();

  await ensureDirs();
  await loadUserEnv();
  await writeHeartbeat("starting");

  const systemPrompt = await readSystemPrompt();
  const inboxTasks = await getInboxTasks();
  const todo = await readTodo();

  if (inboxTasks.length === 0 && !todo) {
    console.log("No tasks in inbox and no TODO.md. Nothing to do.");
    await writeHeartbeat("idle");
    await saveCycleResult({
      status: "idle",
      turns: 0,
      cost_usd: 0,
      elapsed_ms: Date.now() - startTime,
    });
    return;
  }

  // Build workspace snapshot so the agent knows about custom dirs/files
  const workspaceSnapshot = await snapshotWorkspace();

  const parts = [];

  if (inboxTasks.length > 0) {
    parts.push("## New Tasks in Inbox\\n");
    for (const task of inboxTasks) {
      parts.push("### " + task.filename + "\\n\\n" + task.content + "\\n");
    }
  }

  if (todo) {
    parts.push("## Current TODO.md\\n\\n" + todo + "\\n");
  }

  if (workspaceSnapshot) {
    parts.push("## Current Workspace Structure\\n\\n" + workspaceSnapshot + "\\n");
  }

  parts.push("---");
  parts.push("Process the above tasks following the instructions in CLAUDE.md.");
  parts.push("After completing the main work, briefly consider whether this cycle revealed patterns worth adapting to (new directories, updated workflows in CLAUDE.md, scripts to automate recurring work). Make any small adaptations that would improve future cycles.");
  parts.push("When done, exit.");

  const userPrompt = parts.join("\\n\\n");

  console.log("Starting agent cycle: " + inboxTasks.length + " inbox task(s), model=" + MODEL + ", maxTurns=" + MAX_TURNS);
  await writeHeartbeat("running");

  let turns = 0;
  let costUsd = null;
  let resultText = "";
  let errorMessage = null;

  try {
    const agentQuery = query({
      prompt: userPrompt,
      options: {
        model: MODEL,
        maxTurns: MAX_TURNS,
        allowedTools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        cwd: HOME,
        systemPrompt: systemPrompt,
      },
    });

    for await (const message of agentQuery) {
      if (message.type === "assistant" && message.message?.content) {
        for (const block of message.message.content) {
          if ("text" in block && block.text) {
            console.log("[assistant]", block.text.substring(0, 200));
          } else if ("name" in block) {
            console.log("[tool_use]", block.name);
          }
        }
      }

      if (message.type === "result") {
        resultText = message.result || "";
        turns = message.num_turns || 0;
        costUsd = message.total_cost_usd ?? null;
        console.log("Agent cycle completed: " + turns + " turns, cost=$" + (costUsd?.toFixed(4) ?? "unknown"));

        if (message.is_error) {
          errorMessage = "Agent ended with error: " + message.subtype;
        }
      }
    }

    for (const task of inboxTasks) {
      try {
        await unlink(task.path);
        console.log("Cleaned up inbox: " + task.filename);
      } catch (e) {
        console.warn("Failed to clean up " + task.filename + ": " + e.message);
      }
    }

    await writeHeartbeat("completed");
  } catch (err) {
    errorMessage = err.message || String(err);
    console.error("Agent cycle error: " + errorMessage);
    await writeHeartbeat("error");
  }

  const elapsed = Date.now() - startTime;

  await saveCycleResult({
    status: errorMessage ? "error" : "success",
    turns,
    cost_usd: costUsd,
    elapsed_ms: elapsed,
    error: errorMessage,
    result_text: resultText,
    tasks_processed: inboxTasks.length,
  });

  console.log("Cycle finished in " + elapsed + "ms");
}

main().catch((err) => {
  console.error("Fatal error in agent loop:", err);
  process.exit(1);
});
`;

export const AGENT_LOOP_PACKAGE_JSON = JSON.stringify(
  {
    name: "agent-loop",
    version: "1.0.0",
    type: "module",
    dependencies: {
      "@anthropic-ai/claude-agent-sdk": "0.2.71",
    },
  },
  null,
  2,
);
