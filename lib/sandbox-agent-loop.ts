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
 *
 * Robustness features:
 * - Retry loop with session resume on premature SDK exits
 * - Idle timeout detection (no SDK message for N seconds)
 * - All hooks wrapped in try/catch to prevent generator breakage
 * - Process signal handlers (SIGTERM, SIGINT, uncaughtException, unhandledRejection)
 */

import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdir, readFile, writeFile, unlink, mkdir, access } from "node:fs/promises";
import { join } from "node:path";

const HOME = process.env.HOME || "/home/app";
const MODEL = process.env.AGENT_MODEL || "claude-sonnet-4-6";
const MAX_TURNS = parseInt(process.env.AGENT_MAX_TURNS || "45", 10);
const EXECUTION_TIMEOUT_S = parseInt(process.env.AGENT_EXECUTION_TIMEOUT_S || "1200", 10);

const INBOX = join(HOME, ".mail", "inbox");
const OUTBOX = join(HOME, ".mail", "outbox");
const RESULTS_DIR = join(HOME, ".agent-results");
const ENV_FILE = join(HOME, ".env.agent");

// ============ RETRY CONFIGURATION ============

const MAX_QUERY_RETRIES = 3;
const RETRY_BACKOFF_MS = [5000, 15000, 30000];
// Idle timeout: min(5 minutes, 50% of execution timeout)
const IDLE_TIMEOUT_MS = Math.min(5 * 60 * 1000, EXECUTION_TIMEOUT_S * 500);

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
        return (input.file_path || "(unknown path)") + " (old: " + (input.old_string?.length || 0) + " chars \\u2192 new: " + (input.new_string?.length || 0) + " chars)";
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
let shuttingDown = false;

// ============ SDK HOOKS (all wrapped in try/catch) ============

const hooks = {
  PreToolUse: [{ hooks: [async (input) => {
    try {
      toolCallsThisTurn++;
      totalToolCalls++;
      const summary = summarizeToolInput(input.tool_name, input.tool_input);
      lastToolCall = { name: input.tool_name, input: summary, timestamp: new Date().toISOString() };
      console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_call] " + input.tool_name + ": " + summary);
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] PreToolUse: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  PostToolUse: [{ hooks: [async (input) => {
    try {
      const isError = input.tool_response?.is_error;
      const summary = summarizeToolResult(input.tool_name, input.tool_response);
      const status = isError ? "ERROR" : "ok";
      console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_result] " + input.tool_name + ": " + status + " (" + summary + ")");
      if (isError) {
        const errStr = typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response);
        const preview = errStr.length > 300 ? errStr.substring(0, 300) + "..." : errStr;
        console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_error_detail] " + input.tool_name + ": " + preview);
      }
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] PostToolUse: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  PostToolUseFailure: [{ hooks: [async (input) => {
    try {
      const errMsg = input.error || "unknown error";
      console.error("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [tool_failure] " + input.tool_name + ": " + errMsg);
      lastToolCall = { name: input.tool_name, error: errMsg, timestamp: new Date().toISOString() };
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] PostToolUseFailure: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  Stop: [{ hooks: [async (input) => {
    try {
      stopReason = input.stop_hook_active ? "stop_hook" : "natural";
      const lastMsg = input.last_assistant_message ? input.last_assistant_message.substring(0, 300) : "(none)";
      console.log("[" + ts() + "] [stop] reason=" + stopReason + ", turns=" + currentTurn + ", totalToolCalls=" + totalToolCalls);
      console.log("[" + ts() + "] [stop] lastAssistantMessage: " + lastMsg);
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] Stop: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  Notification: [{ hooks: [async (input) => {
    try {
      console.log("[" + ts() + "] [notification] " + (input.notification_type || "info") + ": " + (input.message || "(no message)"));
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] Notification: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  SubagentStart: [{ hooks: [async (input) => {
    try {
      console.log("[" + ts() + "] [subagent_start] id=" + (input.agent_id || "?") + ", type=" + (input.agent_type || "?"));
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] SubagentStart: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  SubagentStop: [{ hooks: [async (input) => {
    try {
      console.log("[" + ts() + "] [subagent_stop] id=" + (input.agent_id || "?") + ", transcript=" + (input.agent_transcript_path || "?"));
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] SubagentStop: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
  SessionEnd: [{ hooks: [async (input) => {
    try {
      console.log("[" + ts() + "] [session_end] session=" + (input.session_id || "?"));
    } catch (hookErr) {
      console.error("[" + ts() + "] [hook_error] SessionEnd: " + (hookErr.message || hookErr));
    }
    return {};
  }] }],
};

// ============ IDLE TIMEOUT WRAPPER ============

/**
 * Wraps an async generator with idle timeout detection.
 * If no message is yielded for idleTimeoutMs, force-closes the generator.
 * This prevents the agent from hanging indefinitely on a stuck API call.
 */
async function* withIdleTimeout(generator, idleTimeoutMs) {
  let lastActivity = Date.now();
  let timedOut = false;

  const checkInterval = setInterval(() => {
    const idleMs = Date.now() - lastActivity;
    if (idleMs > idleTimeoutMs) {
      console.error("[" + ts() + "] [idle_timeout] No SDK message for " + Math.round(idleMs / 1000) + "s (limit: " + Math.round(idleTimeoutMs / 1000) + "s). Force-closing generator.");
      timedOut = true;
      try { generator.return(); } catch { /* ignore */ }
      clearInterval(checkInterval);
    }
  }, 10000); // Check every 10 seconds

  try {
    for await (const item of generator) {
      lastActivity = Date.now();
      yield item;
    }
  } finally {
    clearInterval(checkInterval);
  }

  if (timedOut) {
    throw new Error("Idle timeout: no SDK message received for " + Math.round(idleTimeoutMs / 1000) + " seconds");
  }
}

async function ensureDirs() {
  for (const dir of [INBOX, OUTBOX, RESULTS_DIR, join(HOME, ".agent-history"), join(HOME, "memories"), join(HOME, "repos"), join(HOME, "workspace"), join(HOME, "ideas"), join(HOME, "people"), join(HOME, ".ssh"), join(HOME, "scripts")]) {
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
          structure.push(entry.name + "/ \\u2014 " + children.length + " items: " + preview + more);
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
    console.error("[" + ts() + "] Failed to write heartbeat: " + (e instanceof Error ? e.message : String(e)));
  }
}

async function saveCycleResult(result) {
  const filename = "cycle-" + Date.now() + ".json";
  try {
    await writeFile(join(RESULTS_DIR, filename), JSON.stringify(result, null, 2), "utf-8");
  } catch (e) {
    console.error("[" + ts() + "] Failed to save cycle result: " + (e instanceof Error ? e.message : String(e)));
  }
}

async function main() {
  const startTime = Date.now();

  // ============ PROCESS SIGNAL HANDLERS ============

  process.on("SIGTERM", () => {
    console.log("[" + ts() + "] Received SIGTERM at turn " + currentTurn + " (toolCalls=" + totalToolCalls + ", lastTool=" + (lastToolCall ? lastToolCall.name : "none") + "). Shutting down...");
    shuttingDown = true;
    writeHeartbeat("interrupted", { turn: currentTurn, totalToolCalls, reason: "SIGTERM", lastToolCall }).catch(() => {});
    setTimeout(() => process.exit(143), 5000);
  });

  process.on("SIGINT", () => {
    console.log("[" + ts() + "] Received SIGINT at turn " + currentTurn + " (toolCalls=" + totalToolCalls + ", lastTool=" + (lastToolCall ? lastToolCall.name : "none") + "). Shutting down...");
    shuttingDown = true;
    writeHeartbeat("interrupted", { turn: currentTurn, totalToolCalls, reason: "SIGINT", lastToolCall }).catch(() => {});
    setTimeout(() => process.exit(130), 5000);
  });

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error("[" + ts() + "] [unhandled_rejection] " + msg);
    // Don't exit — let the retry loop handle the real failure
  });

  process.on("exit", (code) => {
    const exitTs = new Date().toISOString().slice(11, 23);
    console.log("[" + exitTs + "] [process_exit] code=" + code + ", turns=" + currentTurn + ", toolCalls=" + totalToolCalls + ", shuttingDown=" + shuttingDown + (lastToolCall ? ", lastTool=" + lastToolCall.name : ""));
  });

  process.on("beforeExit", (code) => {
    console.log("[" + ts() + "] [before_exit] Event loop drained, code=" + code);
  });

  console.log("[" + ts() + "] Agent loop starting (model=" + MODEL + ", maxTurns=" + MAX_TURNS + ", idleTimeout=" + Math.round(IDLE_TIMEOUT_MS / 1000) + "s, pid=" + process.pid + ")");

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
  parts.push("Finally, append an interaction journal entry to /home/app/.agent-history/YYYY-MM.jsonl (using the current year-month, e.g. 2026-03.jsonl). Each entry is a single JSON line appended to the file (do not overwrite): {\\\"ts\\\":\\\"<ISO timestamp>\\\",\\\"trigger\\\":\\\"email|scheduled_task\\\",\\\"subject\\\":\\\"<task subject, max 200 chars>\\\",\\\"topics\\\":[\\\"<1-5 key topics>\\\"],\\\"actions\\\":[\\\"<what you did>\\\"]}. Use standard action verbs: web_search, wrote_memory, updated_todo, created_file, ran_code, cloned_repo, scheduled_task, sent_response.");
  parts.push("When done, exit.");

  const userPrompt = parts.join("\\n\\n");

  console.log("[" + ts() + "] Starting agent cycle: " + inboxTasks.length + " inbox task(s), model=" + MODEL + ", maxTurns=" + MAX_TURNS);
  await writeHeartbeat("running");

  // ============ RETRY LOOP WITH SESSION RESUME ============

  let totalTurns = 0;
  let totalCostUsd = 0;
  let resultText = "";
  let errorMessage = null;
  let resultSubtype = null;
  let isErrorResult = false;
  let sessionId = null;
  let queryAttempt = 0;
  let receivedResult = false;
  let idleTimedOut = false;

  while (queryAttempt < MAX_QUERY_RETRIES && !receivedResult && !shuttingDown) {
    queryAttempt++;
    let attemptTurns = 0;

    try {
      const isRetry = queryAttempt > 1;
      const queryOpts = {
        model: MODEL,
        maxTurns: MAX_TURNS,
        allowedTools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        cwd: HOME,
        systemPrompt: systemPrompt,
        hooks: hooks,
      };

      let effectivePrompt = userPrompt;

      // On retry, resume the existing session if we have a session ID
      if (isRetry && sessionId) {
        queryOpts.resume = sessionId;
        effectivePrompt = "The previous session was interrupted (possibly by a transient API error or network issue). Please continue the task from where you left off. Check the outbox to see if you already wrote a response — if so, verify it is complete. If not, complete the remaining work.";
        console.log("[" + ts() + "] [retry] Attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + " — resuming session " + sessionId);
      } else if (isRetry) {
        console.log("[" + ts() + "] [retry] Attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + " — no session ID, starting fresh");
      }

      const agentQuery = query({
        prompt: effectivePrompt,
        options: queryOpts,
      });

      // Wrap the generator with idle timeout detection
      const timedGenerator = withIdleTimeout(agentQuery, IDLE_TIMEOUT_MS);

      console.log("[" + ts() + "] [query] Starting SDK generator (attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + ")");

      for await (const message of timedGenerator) {
        // Capture session ID from system init message
        if (message.type === "system" && message.subtype === "init" && message.session_id) {
          sessionId = message.session_id;
          console.log("[" + ts() + "] [session] Initialized: " + sessionId);
        }

        if (message.type === "assistant" && message.message?.content) {
          currentTurn++;
          attemptTurns++;
          const turnElapsed = Date.now() - turnStartTime;
          if (currentTurn > 1) {
            console.log("[" + ts() + "] [turn " + (currentTurn - 1) + "/" + MAX_TURNS + "] completed in " + turnElapsed + "ms (" + toolCallsThisTurn + " tool calls)");
          }
          turnStartTime = Date.now();
          toolCallsThisTurn = 0;

          // Update heartbeat with turn progress (wrapped in try/catch to prevent breaking iteration)
          try { await writeHeartbeat("running", { turn: currentTurn, queryAttempt }); } catch { /* ignore */ }

          for (const block of message.message.content) {
            if ("text" in block && block.text) {
              console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] [assistant] " + block.text.substring(0, 500));
            } else if ("name" in block) {
              // Tool use blocks are logged by the PreToolUse hook with more detail
            }
          }
        }

        if (message.type === "result") {
          receivedResult = true;
          resultText = message.result || "";
          attemptTurns = message.num_turns || 0;
          const attemptCost = message.total_cost_usd ?? 0;
          totalCostUsd += attemptCost;
          totalTurns += attemptTurns;
          resultSubtype = message.subtype || null;
          isErrorResult = message.is_error || false;

          console.log("[" + ts() + "] [result] turns=" + attemptTurns + " (total=" + totalTurns + "), cost=$" + (attemptCost?.toFixed(4) ?? "unknown") + " (total=$" + totalCostUsd.toFixed(4) + "), is_error=" + isErrorResult + ", subtype=" + (resultSubtype || "none") + ", attempt=" + queryAttempt);

          if (message.is_error) {
            errorMessage = "Agent ended with error (subtype: " + (resultSubtype || "unknown") + "): " + (resultText || "no details");
            console.error("[" + ts() + "] [result_error] " + errorMessage);
          }

          if (totalTurns >= MAX_TURNS) {
            console.log("[" + ts() + "] [result] Agent reached max turns limit (" + MAX_TURNS + ")");
            if (!errorMessage) {
              stopReason = "max_turns";
            }
          }
        }
      }

      console.log("[" + ts() + "] [query] Generator exited (receivedResult=" + receivedResult + ", turns=" + attemptTurns + ", currentTurn=" + currentTurn + ")");

      // Log final turn timing for this attempt
      const finalTurnElapsed = Date.now() - turnStartTime;
      if (currentTurn > 0) {
        console.log("[" + ts() + "] [turn " + currentTurn + "/" + MAX_TURNS + "] final turn completed in " + finalTurnElapsed + "ms (" + toolCallsThisTurn + " tool calls)");
      }

      // If the loop exited without a result message, it was a premature exit
      if (!receivedResult) {
        console.error("[" + ts() + "] [premature_exit] Generator exited without result message at turn " + currentTurn + " (attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + ")");
        if (queryAttempt < MAX_QUERY_RETRIES && !shuttingDown) {
          const backoff = RETRY_BACKOFF_MS[queryAttempt - 1] || 30000;
          console.log("[" + ts() + "] [retry] Waiting " + (backoff / 1000) + "s before retry...");
          await writeHeartbeat("retrying", { turn: currentTurn, queryAttempt, nextRetryMs: backoff });
          await new Promise(r => setTimeout(r, backoff));
        } else if (!shuttingDown) {
          // Retries exhausted with no result — treat as failure
          errorMessage = "Agent exited prematurely without producing a result after " + queryAttempt + " attempt(s) (" + currentTurn + " turns completed)";
        }
      }

    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isIdleTimeout = errMsg.startsWith("Idle timeout:");

      if (isIdleTimeout) {
        idleTimedOut = true;
        console.error("[" + ts() + "] [idle_timeout] Agent hung for " + Math.round(IDLE_TIMEOUT_MS / 1000) + "s at turn " + currentTurn + " (attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + ")");
      } else {
        console.error("[" + ts() + "] [query_error] " + errMsg + " at turn " + currentTurn + " (attempt " + queryAttempt + "/" + MAX_QUERY_RETRIES + ")");
        if (err instanceof Error && err.stack) {
          console.error("[" + ts() + "] Stack trace: " + err.stack);
        }
      }

      // Retry if we haven't exhausted attempts
      if (queryAttempt < MAX_QUERY_RETRIES && !shuttingDown) {
        const backoff = RETRY_BACKOFF_MS[queryAttempt - 1] || 30000;
        console.log("[" + ts() + "] [retry] Waiting " + (backoff / 1000) + "s before retry...");
        await writeHeartbeat("retrying", { turn: currentTurn, queryAttempt, error: errMsg, nextRetryMs: backoff });
        await new Promise(r => setTimeout(r, backoff));
      } else {
        errorMessage = errMsg;
      }
    }
  }

  // ============ POST-EXECUTION CLEANUP ============

  // Clean up inbox files (only if we got some work done or received a result)
  if (receivedResult || currentTurn > 0) {
    for (const task of inboxTasks) {
      try {
        await unlink(task.path);
        console.log("[" + ts() + "] Cleaned up inbox: " + task.filename);
      } catch (e) {
        console.warn("[" + ts() + "] Failed to clean up " + task.filename + ": " + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  // Determine final stop reason
  let finalStopReason;
  if (shuttingDown) finalStopReason = "signal_shutdown";
  else if (errorMessage && idleTimedOut) finalStopReason = "idle_timeout";
  else if (errorMessage) finalStopReason = "error";
  else if (!receivedResult && queryAttempt >= MAX_QUERY_RETRIES) finalStopReason = "retries_exhausted";
  else if (totalTurns >= MAX_TURNS) finalStopReason = "max_turns";
  else if (receivedResult && isErrorResult) finalStopReason = "sdk_error";
  else if (receivedResult) finalStopReason = stopReason || "natural";
  else finalStopReason = "unknown";

  await writeHeartbeat(receivedResult ? "completed" : "failed", { turn: currentTurn, totalToolCalls, queryAttempt, stopReason: finalStopReason });

  const elapsed = Date.now() - startTime;

  await saveCycleResult({
    status: errorMessage ? "error" : (receivedResult ? "success" : "premature_exit"),
    turns: totalTurns,
    cost_usd: receivedResult ? totalCostUsd : null,
    elapsed_ms: elapsed,
    error: errorMessage,
    result_text: resultText,
    result_subtype: resultSubtype,
    is_error_result: isErrorResult,
    stop_reason: finalStopReason,
    last_tool_call: lastToolCall,
    total_tool_calls: totalToolCalls,
    tasks_processed: inboxTasks.length,
    query_attempts: queryAttempt,
    session_id: sessionId,
    idle_timeout: idleTimedOut,
  });

  console.log("[" + ts() + "] Cycle result saved");
  console.log("[" + ts() + "] Cycle finished: " + elapsed + "ms, " + totalTurns + " turns, " + totalToolCalls + " tool calls, " + queryAttempt + " attempt(s), stop_reason=" + finalStopReason);
}

// ============ PROCESS-LEVEL ERROR HANDLERS ============

process.on("uncaughtException", (err) => {
  console.error("[" + ts() + "] [uncaught_exception] " + (err instanceof Error ? err.message : String(err)));
  if (err instanceof Error && err.stack) {
    console.error("[" + ts() + "] Stack trace: " + err.stack);
  }
  const emergencyResult = {
    status: "error",
    turns: currentTurn,
    cost_usd: null,
    elapsed_ms: 0,
    error: "Uncaught: " + (err instanceof Error ? err.message : String(err)),
    stop_reason: "uncaught_exception",
    last_tool_call: lastToolCall,
    total_tool_calls: totalToolCalls,
    tasks_processed: 0,
  };
  writeFile(join(RESULTS_DIR, "cycle-" + Date.now() + ".json"), JSON.stringify(emergencyResult, null, 2), "utf-8")
    .catch(() => {})
    .finally(() => process.exit(1));
});

main().catch((err) => {
  console.error("[" + ts() + "] Fatal error in agent loop: " + (err instanceof Error ? err.message : String(err)));
  if (err instanceof Error && err.stack) {
    console.error("[" + ts() + "] Stack trace: " + err.stack);
  }
  // Write emergency cycle result so orchestrator can read it
  const emergencyResult = {
    status: "error",
    turns: currentTurn,
    cost_usd: null,
    elapsed_ms: 0,
    error: "Fatal: " + (err instanceof Error ? err.message : String(err)),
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
