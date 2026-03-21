# Agent Loop Architecture

> Deep-dive into what happens **inside the sandbox** when a task is executed:
> how the agent loads its instructions, processes tasks with Claude, handles
> failures, and adapts its workspace over time.
>
> Companion to [task-lifecycle.md](task-lifecycle.md), which covers the
> orchestrator's perspective (dispatch, callbacks, streaming). This document
> covers the **agent's perspective**.

## TL;DR

```
Queue-worker picks up task file
  → clears inbox/outbox
  → writes task to .mail/inbox/
  → spawns agent-loop.mjs as child process

Agent-loop.mjs:
  → loads .env.agent into process.env
  → reads CLAUDE.md (system prompt)
  → reads inbox tasks + TODO.md + workspace snapshot
  → runs Claude Agent SDK query (with retry/resume on failure)
  → agent uses 8 tools (Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch)
  → writes response to .mail/outbox/
  → saves cycle metrics to .agent-results/
  → exits

Queue-worker reads outbox, sends callback to orchestrator
```

The agent loop is a **single-execution process** — it starts, processes the
current inbox, and exits. The queue-worker is the long-lived parent that manages
its lifecycle.

---

## 1. Two Processes, Two Roles

The sandbox runs two Node.js processes with distinct responsibilities:

| Process              | Lifecycle                         | Role                                                             |
| -------------------- | --------------------------------- | ---------------------------------------------------------------- |
| **queue-worker.mjs** | Long-lived (exits after 60s idle) | Polls queue, manages inbox/outbox, spawns agent, sends callbacks |
| **agent-loop.mjs**   | Per-execution (spawned by worker) | Reads instructions, runs Claude SDK, does the actual work        |

**Source**: Both are defined as string constants in `lib/sandbox-agent-loop.ts`
— `QUEUE_WORKER_SOURCE` and `AGENT_LOOP_SOURCE`. They are written to the agent's
volume and executed with Node.js inside the sandbox.

---

## 2. Agent Loop Lifecycle

When the queue-worker spawns `agent-loop.mjs`, it goes through these phases:

```
1. INIT
   ├── Ensure directories exist (inbox, outbox, memories, etc.)
   ├── Load .env.agent → process.env (user-provided secrets)
   ├── Write heartbeat file (status: "starting")
   └── Register signal handlers (SIGTERM, SIGINT, uncaughtException)

2. LOAD CONTEXT
   ├── Read CLAUDE.md from volume root (system prompt)
   ├── Read all files in .mail/inbox/ (sorted alphabetically)
   ├── Read TODO.md (if exists)
   └── Snapshot workspace structure (top-level + one level deep)

3. BUILD PROMPT
   ├── Combine inbox tasks, TODO.md, workspace snapshot
   ├── Append post-work instructions (journal, adaptation)
   └── If no inbox tasks AND no TODO.md → exit early (status: "idle")

4. EXECUTE (retry loop, up to 3 attempts)
   ├── Call Claude Agent SDK query() with system prompt + user prompt
   ├── Agent uses tools: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch
   ├── Track turns, tool calls, cost via SDK hooks
   ├── Write heartbeat file periodically (turn progress)
   ├── On premature exit: retry with session resume
   └── On idle timeout: abort API connection, retry

5. CLEANUP
   ├── Delete processed inbox files
   ├── Determine final stop reason
   ├── Write heartbeat file (status: "completed" or "failed")
   └── Save cycle result to .agent-results/cycle-{timestamp}.json
```

---

## 3. System Prompt (CLAUDE.md)

The agent's system prompt is the `CLAUDE.md` file on its persistent volume,
built by `lib/sandbox-claude-md.ts` via `buildSandboxClaudeMd()`. It is read
fresh at the start of every execution.

**Key property**: The agent can (and is instructed to) **edit its own
CLAUDE.md** to adapt its behavior over time.

### Sections

| Section                             | Purpose                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| **Agent Identity**                  | Name, email address, user's name                                                             |
| **Environment Map**                 | Paths to inbox, outbox, memories, repos, workspace, secrets, journal                         |
| **Core Principle: Adaptive System** | Instructions to create directories, evolve CLAUDE.md, build scripts                          |
| **Workflow**                        | Step-by-step: check inbox → do work → update memories → adapt workspace → schedule → exit    |
| **Memory Organization**             | How to structure `memories/*.md` — one file per topic, cross-reference                       |
| **TODO.md Format**                  | Active/Completed/Someday sections with checkbox format                                       |
| **People / Ideas**                  | `people/*.md` (one per person), `ideas/*.md` (one per idea)                                  |
| **Secrets & Env Vars**              | `.env.agent` format and security rules (never expose in responses)                           |
| **Git & SSH**                       | Repos in `repos/`, keys in `.ssh/`                                                           |
| **Responding to Tasks**             | Write markdown to outbox, use `.files.json` for attachments                                  |
| **Scheduling**                      | `schedule.json` and `schedule-manage.json` outbox formats                                    |
| **Activity Journal**                | `activity-log.jsonl` for cross-session patterns, `suggestions-log.jsonl` for review tracking |
| **Proactive Insights**              | Pattern detection heuristics: stale TODOs, repeated themes, ignored suggestions, momentum    |
| **Updating Instructions**           | When and how to self-modify CLAUDE.md                                                        |
| **User's Personal Instructions**    | Custom preferences (initially empty, agent fills in)                                         |
| **Workspace Extensions**            | Agent-documented custom directories and scripts                                              |

### How It's Written to the Volume

On first boot (full init path), the orchestrator writes `CLAUDE.md` to the
volume root. On subsequent executions (fast path), it is **not overwritten** —
the agent's self-modifications persist. The orchestrator only checks that the
file exists and skips writing if it does.

---

## 4. Tool Configuration

The agent loop calls the Claude Agent SDK with these tools:

```javascript
allowedTools: [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
];
permissionMode: "bypassPermissions";
allowDangerouslySkipPermissions: true;
cwd: HOME; // /home/app
```

| Tool          | What It Enables                                           |
| ------------- | --------------------------------------------------------- |
| **Bash**      | Run any shell command — git, npm, python, curl, apt, etc. |
| **Read**      | Read any file on the filesystem                           |
| **Write**     | Write/create any file                                     |
| **Edit**      | Apply targeted edits to files (diff-based)                |
| **Glob**      | Find files by pattern (e.g., `memories/*.md`)             |
| **Grep**      | Search file contents with regex                           |
| **WebFetch**  | Fetch and process web pages (returns markdown)            |
| **WebSearch** | Search the web for information                            |

All tools run with **bypassed permissions** — no user confirmation prompts. The
sandbox VM itself provides the security boundary (isolated container with its
own filesystem and network).

---

## 5. Inbox/Outbox File Protocol

### Inbox (Orchestrator → Agent)

The queue-worker writes one task file per execution:

**Path**: `.mail/inbox/task-{executionId}-{slug}.md`

```markdown
# Research quantum computing

## Email from: user@example.com

**Subject**: Research quantum computing

Full email body here...

---

Reply by writing your response to a file in .mail/outbox/ named response-42.md

If the user is asking you to schedule something, write schedule.json to
.mail/outbox/ If you need to manage existing scheduled tasks, write
schedule-manage.json to .mail/outbox/ If you want to attach files in your reply,
write response-42.files.json to .mail/outbox/
```

For scheduled tasks, the header reads `## Scheduled Task` instead of the email
sender line.

### Outbox (Agent → Orchestrator)

The agent writes up to four types of files:

| File                       | Format                           | Purpose                                              |
| -------------------------- | -------------------------------- | ---------------------------------------------------- |
| `response-{id}.md`         | Markdown                         | Email reply body (converted to HTML by orchestrator) |
| `response-{id}.files.json` | JSON array of absolute paths     | Files to attach to the reply email                   |
| `schedule.json`            | JSON array of schedule objects   | Create new scheduled tasks                           |
| `schedule-manage.json`     | JSON array of management actions | Cancel or reschedule existing tasks                  |

**Schedule object format**:

```json
{
  "title": "Weekly stock report",
  "description": "Analyze the user's portfolio and email a summary",
  "schedule": "every Monday at 9am",
  "is_recurring": true
}
```

**Schedule management format**:

```json
[
  { "action": "cancel", "title": "Daily Review & Suggestions" },
  {
    "action": "reschedule",
    "title": "Weekly Report",
    "new_schedule": "every Friday at 5pm",
    "new_is_recurring": true
  }
]
```

### Clearing Between Executions

The queue-worker clears both inbox and outbox **before each execution** to
ensure a clean state. Files from previous executions do not leak into the next.

---

## 6. Retry and Resume Logic

The agent loop wraps the Claude SDK call in a retry loop that handles transient
failures without losing work.

### Configuration

```
MAX_QUERY_RETRIES = 3
RETRY_BACKOFF_MS = [5000, 15000, 30000]  (5s, 15s, 30s)
IDLE_TIMEOUT_MS = min(5 minutes, 50% of execution timeout)
```

### Retry Flow

```
Attempt 1: Start fresh query
  ├── Success (result message received) → done
  ├── Premature exit (generator ends without result) → wait 5s → retry
  ├── SDK error → wait 5s → retry
  └── Idle timeout (no message for IDLE_TIMEOUT_MS) → abort + wait 5s → retry

Attempt 2: Resume existing session (if session ID captured)
  ├── queryOpts.resume = sessionId
  ├── Prompt: "The previous session was interrupted... continue from where you left off"
  └── Same exit handling as above → wait 15s if needed

Attempt 3: Resume again (or fresh start if no session ID)
  └── Same handling → if still fails, report error
```

### Session Resume

On the first SDK message of type `system/init`, the agent captures the
`session_id`. On retries, it passes this as `queryOpts.resume` so the SDK
continues the existing conversation rather than starting over. The retry prompt
tells the agent to check whether it already wrote outbox files.

### Idle Timeout Detection

A 10-second interval timer checks how long since the last SDK message. If no
message arrives for `IDLE_TIMEOUT_MS` (default: min(5min, 50% of execution
timeout)):

1. Abort the underlying HTTP connection via `AbortController`
2. Close the SDK query generator
3. Force-return the wrapper generator
4. Throw an `"Idle timeout"` error caught by the retry loop

This prevents the agent from hanging indefinitely on a stuck API call.

---

## 7. Observability

### SDK Hooks

The agent loop registers hooks for every SDK lifecycle event:

| Hook                 | What It Logs                                                              |
| -------------------- | ------------------------------------------------------------------------- |
| `PreToolUse`         | Tool name + summarized input (command preview, file path, search query)   |
| `PostToolUse`        | Tool name + result status (ok/ERROR) + response size                      |
| `PostToolUseFailure` | Tool name + error message                                                 |
| `Stop`               | Stop reason, total turns, last assistant message (truncated to 300 chars) |
| `Notification`       | SDK notification type + message                                           |
| `SubagentStart`      | Subagent ID and type                                                      |
| `SubagentStop`       | Subagent ID and transcript path                                           |
| `SessionEnd`         | Session ID                                                                |

All hooks are wrapped in try/catch to prevent a hook error from breaking the SDK
generator.

### Log Format

All output uses a consistent format:

```
[HH:mm:ss.SSS] [turn N/MAX] [event_type] details
```

The queue-worker captures stdout/stderr from the agent-loop child process and
buffers it for periodic callback flushes (every 5 seconds).

### Heartbeat File

Written to `$HOME/.agent-heartbeat` periodically during execution:

```json
{
  "status": "running",
  "turn": 5,
  "totalToolCalls": 23,
  "timestamp": "2026-03-20T14:30:00.000Z",
  "model": "claude-sonnet-4-6"
}
```

Status values: `starting` → `running` → `completed` | `failed` | `retrying` |
`interrupted` | `idle`

### Cycle Result File

Written to `.agent-results/cycle-{timestamp}.json` at the end of each execution:

```json
{
  "status": "success",
  "turns": 12,
  "cost_usd": 0.0847,
  "elapsed_ms": 45200,
  "error": null,
  "result_text": "...",
  "result_subtype": null,
  "is_error_result": false,
  "stop_reason": "natural",
  "last_tool_call": {
    "name": "Write",
    "input": ".mail/outbox/response-42.md (1523 chars)",
    "timestamp": "..."
  },
  "total_tool_calls": 23,
  "tasks_processed": 1,
  "query_attempts": 1,
  "session_id": "session_abc123",
  "idle_timeout": false
}
```

### Workspace Snapshot

At the start of each cycle, the agent generates a directory listing of `$HOME`
(top-level + one level deep, excluding dotfiles except `.env*`). This is
included in the user prompt so the agent knows about custom directories and
files it created in previous sessions.

---

## 8. Signal Handling and Shutdown

### Agent Loop (agent-loop.mjs)

| Signal               | Behavior                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `SIGTERM`            | Log state, set `shuttingDown=true`, abort API connection, write heartbeat, exit(143) after 5s grace |
| `SIGINT`             | Same as SIGTERM, exit(130)                                                                          |
| `uncaughtException`  | Write emergency cycle result to `.agent-results/`, exit(1)                                          |
| `unhandledRejection` | Log but don't exit (retry loop handles real failures)                                               |
| `exit`               | Log final state (turns, tool calls, shutdown flag)                                                  |
| `beforeExit`         | Log event loop drain                                                                                |

### Queue Worker (queue-worker.mjs)

| Signal    | Behavior                                                                                 |
| --------- | ---------------------------------------------------------------------------------------- |
| `SIGTERM` | Clear heartbeat timer, send `worker_stopped` callback (reason: "terminated"), exit(143)  |
| `SIGINT`  | Clear heartbeat timer, send `worker_stopped` callback (reason: "interrupted"), exit(130) |

### Hard Timeout

The queue-worker enforces a hard timeout on the agent-loop child process:
`EXECUTION_TIMEOUT_S + 30 seconds`. If the child hasn't exited by then:

1. Send SIGTERM
2. Wait 5 seconds
3. Send SIGKILL

This guarantees the worker can always report results back to the orchestrator,
even if the agent loop hangs.

---

## 9. Workspace Adaptation

The agent is explicitly instructed to evolve its workspace over time. This
happens through several mechanisms:

### Self-Modifying CLAUDE.md

The agent edits its own instruction file to:

- Add custom workflows it discovers
- Document new directories and scripts it creates
- Update the "User's Personal Instructions" section with standing preferences
- Remove or modify default sections that don't fit the user

### Custom Directories

Starting from the template (`memories/`, `ideas/`, `people/`, `repos/`,
`workspace/`, `scripts/`), the agent creates new directories based on usage
patterns. Examples: `research/`, `newsletters/`, `finances/`, `projects/`.

### Activity Journal

Cross-session pattern tracking in `.agent-journal/`:

- **`activity-log.jsonl`**: One JSON line per cycle — timestamp, trigger type,
  summary, topic tags, actions taken, pending items
- **`suggestions-log.jsonl`**: Tracks what the agent suggested during reviews
  and whether suggestions were acted on, ignored, or need escalation

The agent reads the **last 30 entries** of the activity log (via `tail` or
`grep`) to detect patterns without loading the full history into context.

### Post-Work Adaptation

After completing the main task, the agent's prompt includes instructions to:

1. Append a journal entry to `activity-log.jsonl`
2. Consider whether the cycle revealed patterns worth adapting to
3. Make small workspace improvements (new directories, updated CLAUDE.md,
   scripts for recurring tasks)

---

## 10. Key Constants

### Agent Loop

| Constant          | Default                                 | Source                              | Configurable                           |
| ----------------- | --------------------------------------- | ----------------------------------- | -------------------------------------- |
| Model             | `claude-sonnet-4-6`                     | `AGENT_MODEL` env var               | Per-system                             |
| Max turns         | 100                                     | `AGENT_MAX_TURNS` env var           | Per-user (`max_turns_per_execution`)   |
| Execution timeout | 1200s (20min)                           | `AGENT_EXECUTION_TIMEOUT_S` env var | Per-user (`execution_timeout_seconds`) |
| Idle timeout      | min(5min, 50% of exec timeout)          | Computed                            | Derived from exec timeout              |
| Query retries     | 3                                       | Hardcoded                           | No                                     |
| Retry backoff     | 5s, 15s, 30s                            | Hardcoded                           | No                                     |
| SDK version       | `@anthropic-ai/claude-agent-sdk@0.2.71` | `package.json`                      | Per-deployment                         |

### Queue Worker

| Constant           | Default            | Source                                      | Configurable              |
| ------------------ | ------------------ | ------------------------------------------- | ------------------------- |
| Poll interval      | 2000ms             | Hardcoded                                   | No                        |
| Heartbeat interval | 10000ms            | Hardcoded                                   | No                        |
| Log flush interval | 5000ms             | Hardcoded                                   | No                        |
| Idle timeout       | 60000ms (60s)      | `EMAILAGENT_WORKER_IDLE_TIMEOUT_MS` env var | Per-system                |
| Hard timeout       | exec timeout + 30s | Computed                                    | Derived from exec timeout |
| Log chunk buffer   | 200KB max          | Hardcoded                                   | No                        |

### Orchestrator-Side Thresholds

| Constant                | Value                            | Used By                                   |
| ----------------------- | -------------------------------- | ----------------------------------------- |
| Worker heartbeat stale  | 45s                              | Dispatch fast path check, sandbox monitor |
| Stuck execution timeout | 45min                            | Sandbox monitor cron                      |
| Sandbox warm lifetime   | max(60min, exec timeout + 15min) | Sandbox creation                          |

---

## 11. Environment Variables Inside the Sandbox

These are set by the orchestrator when spawning the queue-worker:

| Variable                            | Purpose                                     |
| ----------------------------------- | ------------------------------------------- |
| `HOME`                              | Agent volume mount point (`/home/app`)      |
| `ANTHROPIC_API_KEY`                 | Claude API key (from orchestrator env)      |
| `AGENT_MODEL`                       | Model to use (default: `claude-sonnet-4-6`) |
| `AGENT_MAX_TURNS`                   | Max turns per execution                     |
| `AGENT_EXECUTION_TIMEOUT`           | Execution timeout in seconds                |
| `EMAILAGENT_CALLBACK_URL`           | Orchestrator callback endpoint URL          |
| `EMAILAGENT_CALLBACK_SECRET`        | Shared secret for callback auth             |
| `EMAILAGENT_SANDBOX_ID`             | Sandbox ID (for callback payloads)          |
| `EMAILAGENT_AGENT_ID`               | Agent ID (for callback payloads)            |
| `EMAILAGENT_WORKER_IDLE_TIMEOUT_MS` | Worker idle timeout                         |

Additionally, the agent-loop loads user-provided variables from
`$HOME/.env.agent` at boot (standard dotenv format). System variables take
precedence — user env vars cannot override the above.

---

## Related Documents

- [task-lifecycle.md](task-lifecycle.md) — Orchestrator perspective: dispatch,
  callbacks, streaming, concurrency
- [CLAUDE.md](../../CLAUDE.md) — System overview, schema, conventions
- [PLAN.md](../../PLAN.md) — Roadmap and feature backlog
- `lib/sandbox-agent-loop.ts` — Agent loop + queue worker source code
- `lib/sandbox-claude-md.ts` — CLAUDE.md builder for agent volumes
- `lib/sandbox-orchestrator.ts` — Dispatch, worker spawning, sandbox management
- `email-handler.ts` — Callback handler, reply email logic
