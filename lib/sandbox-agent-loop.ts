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
let agentQuery = null;
let abortController = null;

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
 * If no message is yielded for idleTimeoutMs, aborts the underlying API
 * connection via AbortController, closes the query generator, and
 * force-returns the wrapper generator.
 */
async function* withIdleTimeout(generator, idleTimeoutMs) {
  let lastActivity = Date.now();
  let timedOut = false;

  const checkInterval = setInterval(() => {
    const idleMs = Date.now() - lastActivity;
    if (idleMs > idleTimeoutMs) {
      console.error("[" + ts() + "] [idle_timeout] No SDK message for " + Math.round(idleMs / 1000) + "s (limit: " + Math.round(idleTimeoutMs / 1000) + "s). Aborting API connection and force-closing generator.");
      timedOut = true;
      // Abort the underlying HTTP connection so the stuck fetch() unblocks
      if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
      // Close the SDK query generator if it supports it
      if (agentQuery && typeof agentQuery.close === "function") { try { agentQuery.close(); } catch { /* ignore */ } }
      // Fallback: force-return the generator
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
  for (const dir of [INBOX, OUTBOX, RESULTS_DIR, join(HOME, ".agent-journal"), join(HOME, ".agent-journal/archive"), join(HOME, "memories"), join(HOME, "repos"), join(HOME, "workspace"), join(HOME, "ideas"), join(HOME, "people"), join(HOME, ".ssh"), join(HOME, "scripts")]) {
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
    if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
    if (agentQuery && typeof agentQuery.close === "function") { try { agentQuery.close(); } catch { /* ignore */ } }
    writeHeartbeat("interrupted", { turn: currentTurn, totalToolCalls, reason: "SIGTERM", lastToolCall }).catch(() => {});
    setTimeout(() => process.exit(143), 5000);
  });

  process.on("SIGINT", () => {
    console.log("[" + ts() + "] Received SIGINT at turn " + currentTurn + " (toolCalls=" + totalToolCalls + ", lastTool=" + (lastToolCall ? lastToolCall.name : "none") + "). Shutting down...");
    shuttingDown = true;
    if (abortController) { try { abortController.abort(); } catch { /* ignore */ } }
    if (agentQuery && typeof agentQuery.close === "function") { try { agentQuery.close(); } catch { /* ignore */ } }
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
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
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
  parts.push("After completing the main work:");
  parts.push("1. **Activity journal**: Append a single JSON line to .agent-journal/activity-log.jsonl summarizing this cycle: {timestamp, trigger (email or scheduled_task), summary, topics (lowercase tags), actions (files touched), pending_items}. Keep it concise.");
  parts.push("2. **Workspace adaptation**: Briefly consider whether this cycle revealed patterns worth adapting to (new directories, updated workflows in CLAUDE.md, scripts to automate recurring work). Make any small adaptations that would improve future cycles.");
  parts.push("When done, exit.");

  const userPrompt = parts.join("\\n\\n");

  console.log("[" + ts() + "] Starting agent cycle: " + inboxTasks.length + " inbox task(s), model=" + MODEL + ", maxTurns=" + MAX_TURNS);
  await writeHeartbeat("running");

  // ============ RETRY LOOP WITH SESSION RESUME ============

  let totalTurns = 0;
  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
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

      // Fresh AbortController per attempt — allows aborting the underlying HTTP connection
      abortController = new AbortController();
      const localQuery = query({
        prompt: effectivePrompt,
        options: { ...queryOpts, abortController },
      });
      agentQuery = localQuery;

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

          // Capture token-level usage so we can see cache hit rate and raw token costs.
          // The SDK's aggregate usage is in snake_case (mirrors the raw Anthropic API).
          const u = message.usage || {};
          const attemptInputTokens = u.input_tokens || 0;
          const attemptOutputTokens = u.output_tokens || 0;
          const attemptCacheRead = u.cache_read_input_tokens || 0;
          const attemptCacheCreation = u.cache_creation_input_tokens || 0;
          totalInputTokens += attemptInputTokens;
          totalOutputTokens += attemptOutputTokens;
          totalCacheReadTokens += attemptCacheRead;
          totalCacheCreationTokens += attemptCacheCreation;
          const cachedInput = attemptCacheRead + attemptCacheCreation;
          const totalInputish = attemptInputTokens + cachedInput;
          const cacheHitPct = totalInputish > 0 ? Math.round((attemptCacheRead / totalInputish) * 100) : 0;

          console.log("[" + ts() + "] [result] turns=" + attemptTurns + " (total=" + totalTurns + "), cost=$" + (attemptCost?.toFixed(4) ?? "unknown") + " (total=$" + totalCostUsd.toFixed(4) + "), is_error=" + isErrorResult + ", subtype=" + (resultSubtype || "none") + ", attempt=" + queryAttempt);
          console.log("[" + ts() + "] [usage] input=" + attemptInputTokens + " output=" + attemptOutputTokens + " cache_read=" + attemptCacheRead + " cache_write=" + attemptCacheCreation + " (cache_hit=" + cacheHitPct + "%)");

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
    input_tokens: receivedResult ? totalInputTokens : null,
    output_tokens: receivedResult ? totalOutputTokens : null,
    cache_read_input_tokens: receivedResult ? totalCacheReadTokens : null,
    cache_creation_input_tokens: receivedResult ? totalCacheCreationTokens : null,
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

// ============ QUEUE WORKER SOURCE ============
// Long-lived worker process that drains a per-agent file-based queue.
// Runs inside the sandbox, spawns agent-loop.mjs for each queue item.

export const QUEUE_WORKER_SOURCE = String.raw`#!/usr/bin/env node
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const HOME = process.env.HOME || "/home/app";
const CALLBACK_URL = process.env.EMAILAGENT_CALLBACK_URL || "";
const CALLBACK_SECRET = process.env.EMAILAGENT_CALLBACK_SECRET || "";
const SANDBOX_ID = process.env.EMAILAGENT_SANDBOX_ID || "";
const AGENT_ID = parseInt(process.env.EMAILAGENT_AGENT_ID || "", 10);
const MODEL = process.env.AGENT_MODEL || "claude-sonnet-4-6";
const MAX_TURNS = parseInt(process.env.AGENT_MAX_TURNS || "100", 10);
const EXECUTION_TIMEOUT_S = parseInt(process.env.AGENT_EXECUTION_TIMEOUT_S || "1200", 10);
const WORKER_IDLE_TIMEOUT_MS = parseInt(process.env.EMAILAGENT_WORKER_IDLE_TIMEOUT_MS || "60000", 10);
const QUEUE_POLL_INTERVAL_MS = 2000;
const WORKER_HEARTBEAT_INTERVAL_MS = 10000;
const EXECUTION_LOG_FLUSH_INTERVAL_MS = 5000;

const QUEUE_PENDING_DIR = join(HOME, "queue", "pending");
const QUEUE_PROCESSING_DIR = join(HOME, "queue", "processing");
const INBOX_DIR = join(HOME, ".mail", "inbox");
const OUTBOX_DIR = join(HOME, ".mail", "outbox");
const RESULTS_DIR = join(HOME, ".agent-results");
const AGENT_SCRIPT = join(HOME, "agent", "agent-loop.mjs");
const WORKER_SESSION_ID = randomUUID();

let currentExecution = null;
let currentExecutionItem = null;
let currentProcessingPath = null;
let currentExecutionLogChunk = "";

function ts() {
  return new Date().toISOString().slice(11, 23);
}

async function sendCallback(event, payload = {}) {
  if (!CALLBACK_URL || !CALLBACK_SECRET || !Number.isFinite(AGENT_ID)) {
    console.error("[" + ts() + "] [callback_skip] " + event + " — callbacks disabled (missing env vars)");
    return null;
  }
  try {
    console.log("[" + ts() + "] [callback_send] " + event + " → " + CALLBACK_URL);
    const response = await fetch(CALLBACK_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sandbox-secret": CALLBACK_SECRET,
      },
      body: JSON.stringify({
        event,
        agentId: AGENT_ID,
        sandboxId: SANDBOX_ID,
        workerSessionId: WORKER_SESSION_ID,
        ...payload,
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      console.error("[" + ts() + "] [callback_error] " + event + " status=" + response.status + " body=" + body.slice(0, 200));
      return null;
    }
    console.log("[" + ts() + "] [callback_ok] " + event + " status=" + response.status);
    // Parse the JSON directive returned by the orchestrator (e.g. proceed:false
    // when an execution is already terminal). Older orchestrators return "OK"
    // text — fall back to null so callers treat it as "no directive".
    try {
      return await response.json();
    } catch {
      return null;
    }
  } catch (err) {
    console.error("[" + ts() + "] [callback_error] " + event + " " + (err.message || err));
    return null;
  }
}

function appendExecutionLogChunk(prefix, chunk) {
  if (!chunk) return;
  const lines = chunk.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    console.log("[" + ts() + "] [agent_" + prefix + "] " + line);
  }
  currentExecutionLogChunk += chunk;
  if (currentExecutionLogChunk.length > 200000) {
    currentExecutionLogChunk = currentExecutionLogChunk.slice(-200000);
  }
}

function consumeExecutionLogChunk() {
  if (!currentExecutionLogChunk) return undefined;
  const chunk = currentExecutionLogChunk;
  currentExecutionLogChunk = "";
  return chunk;
}

async function ensureWorkerDirs() {
  for (const dir of [QUEUE_PENDING_DIR, QUEUE_PROCESSING_DIR, INBOX_DIR, OUTBOX_DIR, RESULTS_DIR]) {
    await mkdir(dir, { recursive: true });
  }
}

async function listPendingQueueFiles() {
  try {
    const files = await readdir(QUEUE_PENDING_DIR);
    return files
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
  } catch {
    return [];
  }
}

async function takeNextQueueItem() {
  const files = await listPendingQueueFiles();
  if (files.length === 0) return null;
  const name = files[0];
  const from = join(QUEUE_PENDING_DIR, name);
  const raw = await readFile(from, "utf-8");
  const item = JSON.parse(raw);
  const to = join(QUEUE_PROCESSING_DIR, String(item.executionId) + ".json");
  // Scrub API keys from the on-disk queue file before moving to processing
  if (item.effectiveAnthropicApiKey || item.customAnthropicApiKey) {
    const scrubbed = { ...item };
    delete scrubbed.effectiveAnthropicApiKey;
    delete scrubbed.customAnthropicApiKey;
    await writeFile(from, JSON.stringify(scrubbed, null, 2), "utf-8");
  }
  await rename(from, to);
  return { item, path: to };
}

async function clearDir(dir) {
  try {
    const files = await readdir(dir);
    for (const file of files) {
      if (file.startsWith(".")) continue;
      try { await unlink(join(dir, file)); } catch { /* ignore */ }
    }
  } catch { /* dir may not exist yet */ }
}

async function writeTaskFile(item) {
  const taskId = item.executionId;
  const slug = (item.title || "task").replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 50).toLowerCase();
  const filename = "task-" + taskId + "-" + slug + ".md";
  const parts = [
    "# " + (item.title || "Task"),
    "",
  ];

  if (item.triggerType === "email") {
    parts.push("## Email from: " + (item.senderEmail || ""));
    parts.push("**Subject**: " + (item.subject || item.title || "Task"));
    parts.push("");
  } else if (item.triggerType === "scheduled_task") {
    parts.push("## Scheduled Task");
    parts.push("");
  } else if (item.triggerType === "voice") {
    parts.push("## Voice Task from: " + (item.senderEmail || ""));
    parts.push("");
  }

  parts.push(item.description || "");

  if (item.triggerType === "email" || item.triggerType === "voice") {
    parts.push("");
    parts.push("---");
    parts.push("");
    parts.push("Reply by writing your response to a file in .mail/outbox/ named response-" + taskId + ".md");
    parts.push("");
    parts.push("If the user is asking you to schedule something, write schedule.json to .mail/outbox/");
    parts.push("If you need to manage existing scheduled tasks, write schedule-manage.json to .mail/outbox/");
    parts.push("If you want to attach files in your reply, write response-" + taskId + ".files.json to .mail/outbox/");
  }

  await writeFile(join(INBOX_DIR, filename), parts.join("\n"), "utf-8");
}

async function readOutboxResponses(item) {
  const responses = [];
  try {
    const files = (await readdir(OUTBOX_DIR))
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .sort();
    for (const file of files) {
      const content = (await readFile(join(OUTBOX_DIR, file), "utf-8")).trim();
      if (!content) continue;
      const match = file.match(/^response-(\d+)\.md$/);
      responses.push({
        taskId: match ? match[1] : file,
        senderEmail: item.senderEmail || "",
        subject: item.subject || item.title || "",
        response: content,
        replyMessageId: item.replyMessageId || null,
      });
    }
  } catch { /* outbox may be empty */ }
  return responses;
}

async function readScheduleRequests() {
  try {
    const raw = await readFile(join(OUTBOX_DIR, "schedule.json"), "utf-8");
    return JSON.parse(raw);
  } catch { return []; }
}

async function readScheduleManages() {
  try {
    const raw = await readFile(join(OUTBOX_DIR, "schedule-manage.json"), "utf-8");
    return JSON.parse(raw);
  } catch { return []; }
}

async function readFileAttachments(item) {
  try {
    const raw = await readFile(join(OUTBOX_DIR, "response-" + item.executionId + ".files.json"), "utf-8");
    const filePaths = JSON.parse(raw);
    const attachments = [];
    for (const fp of filePaths) {
      try {
        const content = await readFile(typeof fp === "string" ? fp : fp.path, "utf-8");
        const filename = typeof fp === "string" ? fp.split("/").pop() : (fp.filename || fp.path.split("/").pop());
        attachments.push({ filename, content, path: typeof fp === "string" ? fp : fp.path });
      } catch { /* skip unreadable files */ }
    }
    return attachments;
  } catch { return []; }
}

async function readLatestCycleResult() {
  try {
    const files = (await readdir(RESULTS_DIR))
      .filter((name) => name.startsWith("cycle-") && name.endsWith(".json"))
      .sort()
      .reverse();
    if (files.length === 0) return null;
    return JSON.parse(await readFile(join(RESULTS_DIR, files[0]), "utf-8"));
  } catch { return null; }
}

async function emitExecutionLog(executionId, payload = {}) {
  const logChunk = consumeExecutionLogChunk();
  if (!logChunk && !payload.message) return;
  await sendCallback("execution_log", {
    executionId,
    logChunk,
    ...payload,
  });
}

async function runExecution(item, processingPath) {
  currentExecution = item.executionId;
  currentExecutionItem = item;
  currentProcessingPath = processingPath;
  currentExecutionLogChunk = "";

  // The processing/ file MUST be removed on every exit path (success, failure,
  // thrown error, or signal). Leaving it behind causes recoverProcessingQueueFiles
  // to re-queue an already-handled execution, producing duplicate emails. The
  // outer try/finally below guarantees cleanup even when the callback or agent
  // child process throws unexpectedly.
  try {
  // Clear inbox and outbox for this execution
  await clearDir(INBOX_DIR);
  await clearDir(OUTBOX_DIR);

  // Write the task file to inbox
  await writeTaskFile(item);

  // Write attachments if any
  if (item.attachments && item.attachments.length > 0) {
    const attachDir = "/tmp/mail-attachments-" + item.executionId;
    await mkdir(attachDir, { recursive: true });
    for (const att of item.attachments) {
      try {
        await writeFile(join(attachDir, att.filename), att.content || "", "utf-8");
      } catch { /* skip */ }
    }
  }

  // Log diagnostics so they appear in execution log (captured by appendExecutionLogChunk)
  const diagLine = "[" + ts() + "] [worker_diag] callbackConfigured=" + (!!CALLBACK_URL && !!CALLBACK_SECRET) +
    " timeoutS=" + EXECUTION_TIMEOUT_S + " maxTurns=" + MAX_TURNS +
    " triggerType=" + item.triggerType + " agentId=" + AGENT_ID +
    " sandboxId=" + SANDBOX_ID + " session=" + WORKER_SESSION_ID;
  console.log(diagLine);
  currentExecutionLogChunk += diagLine + "\\n";

  const startDirective = await sendCallback("execution_started", {
    executionId: item.executionId,
    triggerType: item.triggerType,
    triggerId: item.triggerId,
    scheduledTaskId: item.scheduledTaskId ?? null,
    callbackConfigured: !!CALLBACK_URL && !!CALLBACK_SECRET,
    executionTimeoutS: EXECUTION_TIMEOUT_S,
    maxTurns: MAX_TURNS,
    message: "Execution started",
  });
  // Orchestrator can refuse to run an execution that is already terminal
  // in the DB (e.g. a recovered queue file from a worker that died after
  // sending execution_completed). Abort early so we don't spawn the agent,
  // burn API credits, and re-send the response email.
  if (startDirective && startDirective.proceed === false) {
    console.log("[" + ts() + "] [skip] execution " + item.executionId +
      " refused by orchestrator (reason=" + (startDirective.reason || "unknown") +
      "). Discarding queue file without running agent.");
    return;
  }

  // Always set ANTHROPIC_API_KEY from the queue item's effective key.
  // This ensures warm sandboxes (created with one key) pick up changes
  // when an admin sets or clears a per-user key without a sandbox restart.
  const childEnv = {
    ...process.env,
    HOME: HOME,
    AGENT_MODEL: MODEL,
    AGENT_MAX_TURNS: String(MAX_TURNS),
    AGENT_EXECUTION_TIMEOUT_S: String(EXECUTION_TIMEOUT_S),
  };
  if (item.effectiveAnthropicApiKey) {
    childEnv.ANTHROPIC_API_KEY = item.effectiveAnthropicApiKey;
  } else if (item.customAnthropicApiKey) {
    // Backward compat: older queue items may only have customAnthropicApiKey
    childEnv.ANTHROPIC_API_KEY = item.customAnthropicApiKey;
  }

  const child = spawn("node", [AGENT_SCRIPT], {
    cwd: HOME,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const executionStart = Date.now();
  child.stdout.on("data", (chunk) => appendExecutionLogChunk("stdout", String(chunk)));
  child.stderr.on("data", (chunk) => appendExecutionLogChunk("stderr", String(chunk)));

  const logTimer = setInterval(() => {
    void emitExecutionLog(item.executionId, { message: "Execution running" });
  }, EXECUTION_LOG_FLUSH_INTERVAL_MS);

  let exitCode = 1;
  const childDone = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      exitCode = code == null ? 1 : code;
      resolve();
    });
  });

  // Hard timeout: if child doesn't exit within execution timeout + 30s grace,
  // send SIGTERM then SIGKILL to guarantee the process dies and callback fires.
  const hardTimeoutMs = (EXECUTION_TIMEOUT_S + 30) * 1000;
  let childExited = false;
  const killTimer = setTimeout(() => {
    if (childExited) return;
    console.log("[" + ts() + "] [worker] Child pid=" + child.pid + " exceeded hard timeout (" + (hardTimeoutMs / 1000) + "s), sending SIGTERM");
    try { child.kill("SIGTERM"); } catch (e) { console.error("[" + ts() + "] [worker] SIGTERM failed: " + (e.message || e)); }
    setTimeout(() => {
      if (childExited) return;
      console.log("[" + ts() + "] [worker] Child pid=" + child.pid + " still alive after SIGTERM grace, sending SIGKILL");
      try { child.kill("SIGKILL"); } catch (e) { console.error("[" + ts() + "] [worker] SIGKILL failed: " + (e.message || e)); }
    }, 5000);
  }, hardTimeoutMs);

  await childDone;
  childExited = true;
  clearTimeout(killTimer);
  clearInterval(logTimer);

  // Flush remaining logs
  await emitExecutionLog(item.executionId);

  // Read results
  const cycleResult = await readLatestCycleResult();
  const outboxResponses = await readOutboxResponses(item);
  const scheduleRequests = await readScheduleRequests();
  const scheduleManages = await readScheduleManages();
  const fileAttachments = await readFileAttachments(item);
  const errorMessage = cycleResult?.error || null;
  const stopReasonVal = cycleResult?.stop_reason || (exitCode === 124 ? "timeout" : exitCode === 0 ? "completed" : "error");
  const elapsedMs = cycleResult?.elapsed_ms || (Date.now() - executionStart);
  const turns = cycleResult?.turns || 0;
  const totalToolCallsVal = cycleResult?.total_tool_calls || 0;
  const costUsd = cycleResult?.cost_usd ?? null;
  const inputTokens = cycleResult?.input_tokens ?? null;
  const outputTokens = cycleResult?.output_tokens ?? null;
  const cacheReadInputTokens = cycleResult?.cache_read_input_tokens ?? null;
  const cacheCreationInputTokens = cycleResult?.cache_creation_input_tokens ?? null;
  const success = exitCode === 0 && !errorMessage && cycleResult?.status !== "error";

  await sendCallback(success ? "execution_completed" : "execution_failed", {
    executionId: item.executionId,
    triggerType: item.triggerType,
    triggerId: item.triggerId,
    scheduledTaskId: item.scheduledTaskId ?? null,
    status: success ? "success" : (stopReasonVal === "timeout" ? "timeout" : "failure"),
    stopReason: stopReasonVal,
    turns,
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    elapsedMs,
    totalToolCalls: totalToolCallsVal,
    outboxResponses,
    scheduleRequests,
    scheduleManages,
    fileAttachments,
    error: errorMessage,
    logChunk: consumeExecutionLogChunk(),
    message: success
      ? "Completed with " + outboxResponses.length + " outbox response(s)"
      : (errorMessage || "Execution failed"),
  });

  } finally {
    try { await unlink(processingPath); } catch { /* ignore */ }
    currentExecution = null;
    currentExecutionItem = null;
    currentProcessingPath = null;
  }
}

// Cleanup for signal handlers. CRITICAL ORDERING: unlink the processing/ file
// FIRST, before any network I/O. The callback to the orchestrator can stall
// or hang during shutdown (DNS resolver torn down, control plane unreachable,
// SIGKILL grace running out), and if we await it before unlinking we may be
// killed with the queue file still on disk — exactly the duplicate-run path
// this whole change is trying to close. The DB-status guard means a missed
// execution_failed callback only delays finalization by ~45 min (sandbox
// monitor's stuck-execution sweep), whereas a stranded processing/ file
// causes a real duplicate agent run and a duplicate user email.
async function emergencyCleanupCurrentExecution(reason) {
  const path = currentProcessingPath;
  const item = currentExecutionItem;
  const execId = currentExecution;
  // Reset module state up-front so any racing callers see "no execution"
  currentExecution = null;
  currentExecutionItem = null;
  currentProcessingPath = null;

  // 1. Local FS cleanup first — fast, reliable, and the only thing that must
  //    happen before the process dies to prevent recovery from re-running.
  if (path) {
    try { await unlink(path); } catch { /* ignore */ }
  }

  // 2. Best-effort callback so the orchestrator can finalize the DB row
  //    promptly. If this stalls or fails, the sandbox monitor's 45-min
  //    stuck-execution sweep will pick up the slack.
  if (execId && item) {
    try {
      await sendCallback("execution_failed", {
        executionId: execId,
        triggerType: item.triggerType,
        triggerId: item.triggerId,
        scheduledTaskId: item.scheduledTaskId ?? null,
        status: "failure",
        stopReason: "worker_killed",
        elapsedMs: 0,
        error: "Worker process terminated mid-execution: " + reason,
        logChunk: consumeExecutionLogChunk(),
        message: "Worker terminated (" + reason + ") before execution completed",
      });
    } catch (cbErr) {
      console.error("[" + ts() + "] [shutdown] execution_failed callback during " +
        reason + " threw: " + (cbErr.message || cbErr));
    }
  }
}

async function main() {
  const startTime = Date.now();
  let lastWorkAt = Date.now();
  await ensureWorkerDirs();

  console.log("[" + ts() + "] Worker starting session=" + WORKER_SESSION_ID + " pid=" + process.pid);
  console.log("[" + ts() + "] [config] CALLBACK_URL=" + (CALLBACK_URL ? CALLBACK_URL : "(empty)"));
  console.log("[" + ts() + "] [config] CALLBACK_SECRET=" + (CALLBACK_SECRET ? "(set, length=" + CALLBACK_SECRET.length + ")" : "(empty)"));
  console.log("[" + ts() + "] [config] SANDBOX_ID=" + (SANDBOX_ID || "(empty)"));
  console.log("[" + ts() + "] [config] AGENT_ID=" + AGENT_ID + " (isFinite=" + Number.isFinite(AGENT_ID) + ")");
  console.log("[" + ts() + "] [config] MODEL=" + MODEL + " MAX_TURNS=" + MAX_TURNS + " TIMEOUT=" + EXECUTION_TIMEOUT_S + "s");
  if (!CALLBACK_URL || !CALLBACK_SECRET || !Number.isFinite(AGENT_ID)) {
    console.error("[" + ts() + "] [config_warning] Callbacks DISABLED — missing:" +
      (!CALLBACK_URL ? " CALLBACK_URL" : "") +
      (!CALLBACK_SECRET ? " CALLBACK_SECRET" : "") +
      (!Number.isFinite(AGENT_ID) ? " AGENT_ID" : ""));
  }
  await sendCallback("worker_started", {
    pid: process.pid,
    sessionId: WORKER_SESSION_ID,
    message: "Worker started",
  });

  const heartbeatTimer = setInterval(() => {
    void sendCallback("worker_heartbeat", {
      pid: process.pid,
      sessionId: WORKER_SESSION_ID,
      activeExecutionId: currentExecution,
      elapsedMs: Date.now() - startTime,
      message: "Worker heartbeat",
    });
  }, WORKER_HEARTBEAT_INTERVAL_MS);

  process.on("SIGTERM", async () => {
    console.log("[" + ts() + "] Worker received SIGTERM");
    clearInterval(heartbeatTimer);
    // Clean up any in-flight execution FIRST so its processing/ file is gone
    // before the next worker boots — otherwise recoverProcessingQueueFiles
    // would re-queue it and the agent would re-run, double-emailing the user.
    await emergencyCleanupCurrentExecution("SIGTERM");
    await sendCallback("worker_stopped", {
      pid: process.pid,
      sessionId: WORKER_SESSION_ID,
      reason: "terminated",
      message: "Worker stopped",
    });
    process.exit(143);
  });

  process.on("SIGINT", async () => {
    console.log("[" + ts() + "] Worker received SIGINT");
    clearInterval(heartbeatTimer);
    await emergencyCleanupCurrentExecution("SIGINT");
    await sendCallback("worker_stopped", {
      pid: process.pid,
      sessionId: WORKER_SESSION_ID,
      reason: "interrupted",
      message: "Worker stopped",
    });
    process.exit(130);
  });

  while (true) {
    const next = await takeNextQueueItem();
    if (!next) {
      if (Date.now() - lastWorkAt >= WORKER_IDLE_TIMEOUT_MS) {
        clearInterval(heartbeatTimer);
        await sendCallback("worker_stopped", {
          pid: process.pid,
          sessionId: WORKER_SESSION_ID,
          reason: "idle_timeout",
          message: "Worker stopped after idle timeout",
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_INTERVAL_MS));
      continue;
    }

    lastWorkAt = Date.now();
    try {
      await runExecution(next.item, next.path);
    } catch (err) {
      console.error("[" + ts() + "] Worker failed execution " + next.item.executionId + ": " + (err.message || err));
      // runExecution's finally already removed the processing/ file and reset
      // module state. We just need to send the failure callback so the
      // orchestrator can finalize the DB row and notify the user.
      await sendCallback("execution_failed", {
        executionId: next.item.executionId,
        triggerType: next.item.triggerType,
        triggerId: next.item.triggerId,
        scheduledTaskId: next.item.scheduledTaskId ?? null,
        status: "failure",
        stopReason: "error",
        elapsedMs: 0,
        error: err.message || String(err),
        logChunk: consumeExecutionLogChunk(),
        message: err.message || String(err),
      });
    }
  }
}

main().then(() => {
  console.log("[" + ts() + "] Worker exiting cleanly");
  process.exit(0);
}).catch(async (err) => {
  console.error("[" + ts() + "] Worker fatal: " + (err.message || err));
  await emergencyCleanupCurrentExecution("fatal");
  await sendCallback("worker_stopped", {
    pid: process.pid,
    sessionId: WORKER_SESSION_ID,
    reason: "fatal",
    message: err.message || String(err),
  });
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
