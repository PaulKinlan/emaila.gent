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

// ============ LOGGING HELPERS ============

function ts() {
  return new Date().toISOString().slice(11, 23); // HH:mm:ss.SSS
}

/** Summarize tool input for logging — truncated, tool-aware */
function summarizeToolInput(toolName, input) {
  if (!input) return "(no input)";
  try {
    switch (toolName) {
      case "Bash": {
        const cmd = input.command || "";
        const desc = input.description || "";
        const preview = cmd.length > 150 ? cmd.substring(0, 150) + "..." : cmd;
        return desc ? desc + ": " + preview : preview;
      }
      case "Read":
        return input.file_path || "(unknown path)";
      case "Write":
        return (input.file_path || "(unknown path)") + " (" + (input.content?.length || 0) + " chars)";
      case "Edit":
        return (input.file_path || "(unknown path)") + " (old: " + (input.old_string?.length || 0) + " chars → new: " + (input.new_string?.length || 0) + " chars)";
      case "Glob":
        return (input.pattern || "") + (input.path ? " in " + input.path : "");
      case "Grep":
        return '"' + (input.pattern || "") + '"' + (input.path ? " in " + input.path : "");
      case "WebFetch":
        return input.url || "(no url)";
      case "WebSearch":
        return '"' + (input.query || "") + '"';
      default: {
        const str = JSON.stringify(input);
        return str.length > 200 ? str.substring(0, 200) + "..." : str;
      }
    }
  } catch {
    return "(could not summarize)";
  }
}

/** Summarize tool result for logging */
function summarizeToolResult(toolName, response) {
  if (!response) return "empty";
  try {
    const str = typeof response === "string" ? response : JSON.stringify(response);
    return str.length + " chars";
  } catch {
    return "unknown";
  }
}

// ============ TURN & TOOL TRACKING ============

let currentTurn = 0;
let turnStartTime = Date.now();
let lastToolCall = null;
let toolCallsThisTurn = 0;
let totalToolCalls = 0;
let stopReason = null;

// ============ SDK HOOKS ============

const hooks = {
  PreToolUse: [{ hooks: [async (input) => {
    toolCallsThisTurn++;
    totalToolCalls++;
    const summary = summarizeToolInput(input.tool_name, input.tool_input);
    lastToolCall = { name: input.tool_name, input: summary, timestamp: new Date().toISOString() };
    console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_call] " + input.tool_name + ": " + summary);
    return {};
  }] }],
  PostToolUse: [{ hooks: [async (input) => {
    const isError = input.tool_response?.is_error;
    const summary = summarizeToolResult(input.tool_name, input.tool_response);
    const status = isError ? "ERROR" : "ok";
    console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_result] " + input.tool_name + ": " + status + " (" + summary + ")");
    if (isError) {
      const errStr = typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response);
      const preview = errStr.length > 300 ? errStr.substring(0, 300) + "..." : errStr;
      console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_error_detail] " + input.tool_name + ": " + preview);
    }
    return {};
  }] }],
  PostToolUseFailure: [{ hooks: [async (input) => {
    const errMsg = input.error || "unknown error";
    console.error("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_failure] " + input.tool_name + ": " + errMsg);
    lastToolCall = { name: input.tool_name, error: errMsg, timestamp: new Date().toISOString() };
    return {};
  }] }],
  Stop: [{ hooks: [async (input) => {
    stopReason = input.stop_hook_active ? "stop_hook" : "natural";
    const lastMsg = input.last_assistant_message ? input.last_assistant_message.substring(0, 300) : "(none)";
    console.log("[" + ts() + "] [stop] reason=" + stopReason + ", turns=" + currentTurn + ", totalToolCalls=" + totalToolCalls);
    console.log("[" + ts() + "] [stop] lastAssistantMessage: " + lastMsg);
    return {};
  }] }],
  Notification: [{ hooks: [async (input) => {
    console.log("[" + ts() + "] [notification] " + (input.notification_type || "info") + ": " + (input.message || "(no message)"));
    return {};
  }] }],
};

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
      console.log("[" + ts() + "] Loaded " + loaded + " user env var(s) from .env.agent");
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

async function writeHeartbeat(status, extra) {
  const heartbeatPath = join(HOME, ".agent-heartbeat");
  const data = JSON.stringify({
    status,
    turn: currentTurn,
    totalToolCalls,
    timestamp: new Date().toISOString(),
    model: MODEL,
    ...(extra || {}),
  });
  try {
    await writeFile(heartbeatPath, data, "utf-8");
  } catch (e) {
    console.error("[" + ts() + "] Failed to write heartbeat: " + e.message);
  }
}

async function saveCycleResult(result) {
  const filename = "cycle-" + Date.now() + ".json";
  try {
    await writeFile(join(RESULTS_DIR, filename), JSON.stringify(result, null, 2), "utf-8");
  } catch (e) {
    console.error("[" + ts() + "] Failed to save cycle result: " + e.message);
  }
}

async function main() {
  const startTime = Date.now();

  console.log("[" + ts() + "] Agent loop starting (model=" + MODEL + ", maxTurns=" + MAX_TURNS + ", pid=" + process.pid + ")");

  await ensureDirs();
  await loadUserEnv();
  await writeHeartbeat("starting");

  const systemPrompt = await readSystemPrompt();
  const inboxTasks = await getInboxTasks();
  const todo = await readTodo();

  if (inboxTasks.length === 0 && !todo) {
    console.log("[" + ts() + "] No tasks in inbox and no TODO.md. Nothing to do.");
    await writeHeartbeat("idle");
    await saveCycleResult({
      status: "idle",
      turns: 0,
      cost_usd: 0,
      elapsed_ms: Date.now() - startTime,
      stop_reason: "no_tasks",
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

  console.log("[" + ts() + "] Starting agent cycle: " + inboxTasks.length + " inbox task(s), model=" + MODEL + ", maxTurns=" + MAX_TURNS);
  await writeHeartbeat("running");

  let turns = 0;
  let costUsd = null;
  let resultText = "";
  let errorMessage = null;
  let resultSubtype = null;
  let isErrorResult = false;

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
        hooks: hooks,
      },
    });

    for await (const message of agentQuery) {
      if (message.type === "assistant" && message.message?.content) {
        currentTurn++;
        const turnElapsed = Date.now() - turnStartTime;
        if (currentTurn > 1) {
          console.log("[" + ts() + "] [turn " + (currentTurn - 1) + "/" + MAX_TURNS + "] completed in " + turnElapsed + "ms (" + toolCallsThisTurn + " tool calls)");
        }
        turnStartTime = Date.now();
        toolCallsThisTurn = 0;

        // Update heartbeat with turn progress
        await writeHeartbeat("running", { turn: currentTurn });

        for (const block of message.message.content) {
          if ("text" in block && block.text) {
            console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [assistant] " + block.text.substring(0, 500));
          } else if ("name" in block) {
            // Tool use blocks are logged by the PreToolUse hook with more detail
          }
        }
      }

      if (message.type === "result") {
        resultText = message.result || "";
        turns = message.num_turns || 0;
        costUsd = message.total_cost_usd ?? null;
        resultSubtype = message.subtype || null;
        isErrorResult = message.is_error || false;

        console.log("[" + ts() + "] [result] turns=" + turns + ", cost=$" + (costUsd?.toFixed(4) ?? "unknown") + ", is_error=" + isErrorResult + ", subtype=" + (resultSubtype || "none"));

        if (message.is_error) {
          errorMessage = "Agent ended with error (subtype: " + (resultSubtype || "unknown") + "): " + (resultText || "no details");
          console.error("[" + ts() + "] [result_error] " + errorMessage);
        }

        if (turns >= MAX_TURNS) {
          console.log("[" + ts() + "] [result] Agent reached max turns limit (" + MAX_TURNS + ")");
          if (!errorMessage) {
            stopReason = "max_turns";
          }
        }
      }
    }

    // Log final turn timing
    const finalTurnElapsed = Date.now() - turnStartTime;
    if (currentTurn > 0) {
      console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] final turn completed in " + finalTurnElapsed + "ms (" + toolCallsThisTurn + " tool calls)");
    }

    for (const task of inboxTasks) {
      try {
        await unlink(task.path);
        console.log("[" + ts() + "] Cleaned up inbox: " + task.filename);
      } catch (e) {
        console.warn("[" + ts() + "] Failed to clean up " + task.filename + ": " + e.message);
      }
    }

    await writeHeartbeat("completed", { turn: currentTurn, totalToolCalls });
  } catch (err) {
    errorMessage = err.message || String(err);
    console.error("[" + ts() + "] Agent cycle error: " + errorMessage);
    if (err.stack) {
      console.error("[" + ts() + "] Stack trace: " + err.stack);
    }
    await writeHeartbeat("error", { turn: currentTurn, totalToolCalls, error: errorMessage });
  }

  const elapsed = Date.now() - startTime;

  await saveCycleResult({
    status: errorMessage ? "error" : "success",
    turns,
    cost_usd: costUsd,
    elapsed_ms: elapsed,
    error: errorMessage,
    result_text: resultText,
    result_subtype: resultSubtype,
    is_error_result: isErrorResult,
    stop_reason: stopReason || (errorMessage ? "error" : (turns >= MAX_TURNS ? "max_turns" : "natural")),
    last_tool_call: lastToolCall,
    total_tool_calls: totalToolCalls,
    tasks_processed: inboxTasks.length,
  });

  console.log("[" + ts() + "] Cycle finished: " + elapsed + "ms, " + turns + " turns, " + totalToolCalls + " tool calls, stop_reason=" + (stopReason || "natural"));
}

main().catch((err) => {
  console.error("[" + ts() + "] Fatal error in agent loop: " + (err.message || err));
  if (err.stack) {
    console.error("[" + ts() + "] Stack trace: " + err.stack);
  }
  // Write emergency cycle result so orchestrator can read it
  const emergencyResult = {
    status: "error",
    turns: currentTurn,
    cost_usd: null,
    elapsed_ms: 0,
    error: "Fatal: " + (err.message || String(err)),
    stop_reason: "fatal_error",
    last_tool_call: lastToolCall,
    total_tool_calls: totalToolCalls,
    tasks_processed: 0,
  };
  writeFile(join(RESULTS_DIR, "cycle-" + Date.now() + ".json"), JSON.stringify(emergencyResult, null, 2), "utf-8")
    .catch(() => {})
    .finally(() => process.exit(1));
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
