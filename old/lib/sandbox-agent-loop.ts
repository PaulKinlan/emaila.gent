/**
 * Agent loop source code — runs INSIDE the Deno Sandbox.
 *
 * This file is NOT executed by Val Town directly. It exports the source code
 * as a string constant that gets written to the user's volume and executed
 * with Node.js inside the sandbox.
 *
 * Uses the Claude Agent SDK (@anthropic-ai/claude-agent-sdk) with
 * Bash/Read/Write/Edit/Glob/Grep tools in bypassPermissions mode.
 *
 * The SDK's query() returns an async generator of messages. We iterate
 * through them to completion, then read the result message for cost/turns.
 *
 * Ref: https://platform.claude.com/docs/en/agent-sdk/overview
 * Ref: https://platform.claude.com/docs/en/agent-sdk/typescript
 */

/**
 * The agent-loop.mjs source code.
 *
 * Environment variables expected:
 * - ANTHROPIC_API_KEY: For Claude API calls
 * - HOME: /home/app
 * - AGENT_MODEL: Claude model to use (default: claude-sonnet-4-6)
 * - AGENT_MAX_TURNS: Max tool-use turns (default: 30)
 */
export const AGENT_LOOP_SOURCE = `#!/usr/bin/env node
/**
 * agent-loop.mjs — Runs inside the Deno Sandbox
 *
 * Reads tasks from .mail/inbox/, processes them with Claude Agent SDK,
 * writes results to .mail/outbox/, then exits.
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdir, readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { join } from "node:path";

const HOME = process.env.HOME || "/home/app";
const MODEL = process.env.AGENT_MODEL || "claude-sonnet-4-6";
const MAX_TURNS = parseInt(process.env.AGENT_MAX_TURNS || "30", 10);

const INBOX = join(HOME, ".mail", "inbox");
const OUTBOX = join(HOME, ".mail", "outbox");
const RESULTS_DIR = join(HOME, ".agent-results");

// Ensure directories exist
async function ensureDirs() {
  for (const dir of [INBOX, OUTBOX, RESULTS_DIR, join(HOME, "memories"), join(HOME, "repos"), join(HOME, "workspace"), join(HOME, "ideas"), join(HOME, "people"), join(HOME, ".ssh")]) {
    await mkdir(dir, { recursive: true });
  }
}

// Read CLAUDE.md for system instructions
async function readSystemPrompt() {
  const claudeMdPath = join(HOME, "CLAUDE.md");
  try {
    return await readFile(claudeMdPath, "utf-8");
  } catch {
    return "You are a helpful personal AI agent. Check .mail/inbox/ for tasks.";
  }
}

// Get all pending tasks from inbox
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

// Read TODO.md if it exists
async function readTodo() {
  try {
    return await readFile(join(HOME, "TODO.md"), "utf-8");
  } catch {
    return null;
  }
}

// Write heartbeat for monitoring
async function writeHeartbeat(status) {
  const heartbeatPath = join(HOME, ".agent-heartbeat");
  const data = JSON.stringify({
    status,
    timestamp: new Date().toISOString(),
    model: MODEL,
  });
  await writeFile(heartbeatPath, data, "utf-8");
}

// Save cycle result for the orchestrator to read
async function saveCycleResult(result) {
  const filename = "cycle-" + Date.now() + ".json";
  await writeFile(join(RESULTS_DIR, filename), JSON.stringify(result, null, 2), "utf-8");
}

// ============ MAIN ============

async function main() {
  const startTime = Date.now();

  await ensureDirs();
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

  // Build the prompt for this cycle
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

  parts.push("---");
  parts.push("Process the above tasks following the instructions in CLAUDE.md. When done, exit.");

  const userPrompt = parts.join("\\n\\n");

  console.log("Starting agent cycle: " + inboxTasks.length + " inbox task(s), model=" + MODEL + ", maxTurns=" + MAX_TURNS);
  await writeHeartbeat("running");

  let turns = 0;
  let costUsd = null;
  let resultText = "";
  let errorMessage = null;

  try {
    // query() returns an async generator of SDKMessage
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

    // Iterate through all messages
    for await (const message of agentQuery) {
      // Log assistant messages for debugging
      if (message.type === "assistant" && message.message?.content) {
        for (const block of message.message.content) {
          if ("text" in block && block.text) {
            console.log("[assistant]", block.text.substring(0, 200));
          } else if ("name" in block) {
            console.log("[tool_use]", block.name);
          }
        }
      }

      // Capture the final result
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

    // Clean up processed inbox files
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

/**
 * package.json for the agent loop.
 *
 * Uses @anthropic-ai/claude-agent-sdk which includes the full agent
 * runtime with built-in tools (Bash, Read, Write, Edit, Glob, Grep).
 */
export const AGENT_LOOP_PACKAGE_JSON = JSON.stringify(
  {
    name: "agent-loop",
    version: "1.0.0",
    type: "module",
    dependencies: {
      "@anthropic-ai/claude-agent-sdk": "latest",
    },
  },
  null,
  2,
);