# emaila.gent — System Design Architecture

## 1. Overview

emaila.gent is an email-based personal AI agent platform. Users interact
entirely via email — sending messages, tasks, ideas, and memories to
`*@emaila.gent` addresses. Each user can have multiple independent agents (e.g.,
`research@emaila.gent`, `tasks@emaila.gent`), each with its own persistent
filesystem, memory, and execution environment.

The system consists of two layers:

1. **Orchestrator** — A thin, stateless Deno Deploy application that receives
   emails, routes them to the correct agent, manages sandbox lifecycle, and
   delivers replies.
2. **Sandbox agents** — Per-agent Deno microVMs with persistent volumes where
   Claude operates with full Linux tooling (Bash, git, Python, Node, etc.).

```
          ┌─────────────────┐
          │   Resend Email   │
          │    Webhooks      │
          └────────┬────────┘
                   │
          ┌────────▼────────┐
          │                  │
          │   Deno Deploy    │  ← Stateless orchestrator
          │  (multi-isolate) │
          │                  │
          └──┬────┬────┬────┘
             │    │    │
     ┌───────┘    │    └───────┐
     ▼            ▼            ▼
┌─────────┐ ┌─────────┐ ┌─────────┐
│ Sandbox  │ │ Sandbox  │ │ Sandbox  │  ← Per-agent microVMs
│ Agent A  │ │ Agent B  │ │ Agent C  │
│ (1GB vol)│ │ (1GB vol)│ │ (1GB vol)│
└─────────┘ └─────────┘ └─────────┘
```

### Design Principles

| Principle                          | Implication                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Email-first, always                | Email is the primary interface. Web dashboard exists for visibility, not interaction.                               |
| The volume is the brain            | All agent state lives as plain files on a persistent volume. No proprietary formats.                                |
| Simple orchestration, smart agents | Deno Deploy is a thin routing/scheduling layer. All intelligence lives inside the sandbox.                          |
| Multi-agent by design              | Each user can have up to 5 independent agents with separate volumes, addresses, and personalities.                  |
| Agents should be proactive         | Agents notice patterns, follow up on tasks, and surface relevant info via daily reviews — not just react to emails. |

---

## 2. Runtime Environment

### Deno Deploy Isolate Model

Deno Deploy runs code in **ephemeral, stateless V8 isolates**. This is the
single most important constraint in the system:

- Each HTTP request may land on a **different isolate**.
- In-memory state (module-level Maps, locks, flags, caches) is **not shared**
  across isolates and can vanish at any time.
- Isolates may shut down immediately after sending an HTTP response — no
  fire-and-forget async work is safe.

**Consequence**: Any state that must be consistent across requests — locks,
deduplication, rate limits, execution tracking — must live in PostgreSQL. The
system uses in-memory state only as a performance optimization with database
fallbacks for correctness.

### Storage Decision Framework

| Requirement                                            | Storage                    |
| ------------------------------------------------------ | -------------------------- |
| Must be correct across concurrent requests             | PostgreSQL                 |
| Must survive isolate restarts                          | PostgreSQL                 |
| Performance optimization where staleness is acceptable | In-memory with DB fallback |
| Single request lifecycle only                          | Local variables            |

---

## 3. Data Architecture

### PostgreSQL — Thin Routing Layer

PostgreSQL stores only what the orchestrator needs to operate. It is not used
for content storage — that lives on agent volumes as plain files.

```
┌──────────────────────────────────────────────────────────────┐
│                       PostgreSQL                              │
│                                                              │
│  Identity & Auth          Execution & Scheduling             │
│  ┌──────────┐             ┌────────────────────┐             │
│  │  users   │─────1:N────▶│     agents         │             │
│  └──────────┘             └────────┬───────────┘             │
│       │                       │         │                    │
│       │                       │         │                    │
│  ┌────▼─────┐           ┌────▼────┐  ┌─▼──────────────┐     │
│  │ sessions │           │scheduled│  │sandbox_        │     │
│  │ magic_   │           │ _tasks  │  │ executions     │     │
│  │ tokens   │           └─────────┘  └────────────────┘     │
│  └──────────┘                                                │
│                                                              │
│  Intake & Dedup                                              │
│  ┌──────────────┐  ┌─────────────┐  ┌──────────────────┐    │
│  │pending_emails│  │ email_dedup  │  │voice_intake_log  │    │
│  └──────────────┘  └─────────────┘  └──────────────────┘    │
└──────────────────────────────────────────────────────────────┘
```

**Key tables**:

- **users** — Email-to-user mapping, verification status, per-user rate limits
  (`rate_limit_per_hour`, `daily_spend_limit_usd`), execution config
  (`execution_timeout_seconds`, `max_turns_per_execution`), admin flag.
- **agents** — Per-user email agents. Each has its own volume slug, sandbox ID,
  and worker state tracking (PID, status, session ID, heartbeat timestamp).
  Default limit: 5 agents per user.
- **sandbox_executions** — Audit log of every execution. Tracks trigger type
  (`email`/`scheduled_task`/`admin`/`voice`), status lifecycle
  (`queued`→`running`→`success`/`failure`/`timeout`), cost, turns, elapsed time,
  and full log output (truncated to 1MB).
- **scheduled_tasks** — Recurring and one-time tasks with natural language
  schedules, claimed atomically via `FOR UPDATE SKIP LOCKED`.
- **email_dedup** — Fingerprint-based deduplication with 1-hour TTL to prevent
  webhook retries from duplicate processing.

### Agent Volumes — The Brain

Each agent's persistent state lives on a 1GB Deno Sandbox volume mounted at
`/home/app/`. The agent (Claude) manages these files directly using standard
file tools:

```
/home/app/
├── CLAUDE.md            ← Agent operating manual (self-modifying)
├── TODO.md              ← Persistent task list
├── memories/            ← Knowledge as markdown files
├── ideas/               ← Captured ideas
├── people/              ← People directory
├── repos/               ← Cloned git repositories
├── workspace/           ← Scratch area
├── scripts/             ← Agent-created automation
├── .ssh/                ← SSH keys
├── .env.agent           ← User secrets (dotenv format)
├── .mail/
│   ├── inbox/           ← Tasks arrive here (written by orchestrator)
│   └── outbox/          ← Responses go here (written by agent)
├── .agent-results/      ← Cycle metrics (turns, cost, timing)
├── .agent-journal/      ← Cross-session activity & suggestion logs
├── queue/
│   ├── pending/         ← Queued execution JSON files (FIFO)
│   └── processing/      ← Currently claimed item (at most one)
└── [custom dirs]        ← Agent creates new directories as needed
```

The workspace is **adaptive**: agents are instructed to create new directories,
data structures, and scripts as they discover recurring patterns. The agent also
modifies its own `CLAUDE.md` to document new workflows and conventions — the
system evolves from a generic template into a deeply personalized workspace
without human intervention.

---

## 4. Request Lifecycle

### 4.1 Email Ingestion

```
Resend Webhook                  Deno Deploy Orchestrator
     │
     │  POST /webhook/email
     ▼
┌─────────────────────────────────────────────────────────────┐
│ 1. Parse webhook payload (metadata only, no body)           │
│ 2. Email filtering                                          │
│    ├─ Sender blocklist (noreply, bounce, mailer-daemon...) │
│    └─ Header heuristics (List-Unsubscribe, Precedence...)  │
│ 3. Retrieve full email via Resend API                       │
│    ├─ Body + HTML                                           │
│    ├─ Attachments (multi-fallback: API → download_url →     │
│    │   raw MIME extraction)                                 │
│    └─ Message-ID for threading                              │
│ 4. Deduplication (fingerprint = emailId || content hash)    │
│ 5. Get or create user                                       │
│ 6. Branch:                                                  │
│    ├─ Unverified → store pending email, send verification   │
│    └─ Verified → continue                                   │
│ 7. Rate limit check (default 50/hour per user)              │
│ 8. Daily spend limit check (default $5/day per user)        │
│ 9. Resolve agent from recipient address                     │
│    (e.g., research@emaila.gent → "Research" agent)          │
│10. dispatchSandboxTask() → enqueue + return immediately     │
└─────────────────────────────────────────────────────────────┘
```

**Email filtering** runs two layers before any database interaction:

1. **Sender blocklist** — Blocked local parts (`noreply`, `bounce`,
   `postmaster`, etc.), patterns (VERP, SRS), and domains (`amazonses.com`,
   `sendgrid.net`, etc.).
2. **Header heuristics** — Point-based scoring: `List-Unsubscribe` (+3),
   `Precedence: bulk` (+3), `Auto-Submitted` (+3), `X-Auto-Response-Suppress`
   (+2). Score >= 3 blocks.

### 4.2 Task Dispatch (Worker-Based, Async)

The dispatch system has **three paths**, ordered by priority:

```
dispatchSandboxTask()
         │
         ├─── Fast Path (most common) ───────────────────────┐
         │    Worker healthy + sandbox_id known               │
         │    1. Sandbox.connect()                            │
         │    2. Write queue file to queue/pending/           │
         │    3. Extend sandbox timeout                       │
         │    4. Return immediately                           │
         │    ~3 operations. No init, no dir creation.        │
         │                                                    │
         ├─── Cross-Isolate Fallback ────────────────────────┤
         │    DB advisory lock held by another isolate        │
         │    1. Connect to known sandbox                     │
         │    2. Enqueue file                                 │
         │    3. Return (running worker picks it up)          │
         │                                                    │
         └─── Full Init Path ────────────────────────────────┘
              No worker, stale worker, or first boot
              1. Acquire DB advisory lock
              2. Ensure volume exists (create if first time)
              3. Connect or create sandbox
              4. Initialize directories + write scripts
              5. Spawn queue-worker.mjs
              6. Update worker state in DB
              7. Disconnect (keep sandbox warm)
```

**The core invariant**: If a sandbox is already running with a healthy worker, a
new task MUST just connect and drop a queue file. Never kill, replace, or
reinitialize the sandbox.

### 4.3 Sandbox Execution

Inside the sandbox, two processes handle execution:

```
┌─────────────────────────────────────────────────────────────┐
│                    Deno Sandbox (microVM)                     │
│                                                              │
│  queue-worker.mjs (long-lived)                               │
│  ├── Polls queue/pending/ every 2s (FIFO)                    │
│  ├── For each task:                                          │
│  │   ├── Move to queue/processing/                           │
│  │   ├── Clear inbox/outbox                                  │
│  │   ├── Write task file to .mail/inbox/                     │
│  │   ├── Spawn agent-loop.mjs as child process ──────────┐  │
│  │   ├── Capture stdout/stderr, flush logs via callback   │  │
│  │   ├── Read results from .agent-results/ and .mail/outbox/ │
│  │   └── Send execution_completed callback                │  │
│  ├── Heartbeat every 10s → /internal/sandbox-callback     │  │
│  └── Exit after 60s idle                                  │  │
│                                                           │  │
│  agent-loop.mjs (per-execution) ◀────────────────────────┘  │
│  ├── Load CLAUDE.md as system prompt                         │
│  ├── Read inbox tasks + workspace snapshot                   │
│  ├── Call Claude SDK (claude-sonnet-4-6)                     │
│  │   Tools: Bash, Read, Write, Edit, Glob, Grep,            │
│  │          WebFetch, WebSearch                               │
│  ├── Retry up to 3x with session resume on premature exit    │
│  ├── Idle timeout: min(5min, 50% of execution timeout)       │
│  ├── Write results to .mail/outbox/                          │
│  └── Save cycle metrics to .agent-results/                   │
└─────────────────────────────────────────────────────────────┘
```

**Why two processes?** The queue-worker survives agent crashes, can
retry/resume, handles callbacks reliably, and enforces hard timeouts (SIGTERM →
SIGKILL after grace period). The agent-loop can be simple because the worker
handles orchestration.

### 4.4 Callback & Reply

```
Sandbox Worker                   Deno Deploy
     │
     │  POST /internal/sandbox-callback
     │  (shared secret auth)
     ▼
┌─────────────────────────────────────────────────────────────┐
│ Callback types:                                              │
│                                                              │
│ Worker lifecycle:                                            │
│   worker_started   → Record PID, session ID, status=running │
│   worker_heartbeat → Update heartbeat timestamp,             │
│                      extend sandbox timeout to 10m           │
│   worker_stopped   → Clear worker state                      │
│                                                              │
│ Execution events:                                            │
│   execution_started → Update status=running                  │
│   execution_log     → Append to log_output in DB             │
│   execution_completed → Complete execution record,           │
│                         process schedule requests,           │
│                         send reply email with threading       │
│   execution_failed  → Record error, notify user,             │
│                       reschedule if recurring                 │
└─────────────────────────────────────────────────────────────┘
```

Reply emails include `In-Reply-To` and `References` headers for proper
conversation threading. File attachments from the agent are included when
present.

---

## 5. Concurrency Model

### Two-Layer Locking

The system uses a two-layer locking strategy to handle Deno Deploy's
multi-isolate environment:

```
┌──────────────────────────────────────────────────┐
│              Deno Deploy Isolates                  │
│                                                    │
│  Isolate A              Isolate B                  │
│  ┌──────────────┐       ┌──────────────┐          │
│  │ In-memory    │       │ In-memory    │          │
│  │ per-agent    │       │ per-agent    │          │
│  │ lock Map     │       │ lock Map     │          │
│  │ (fast path)  │       │ (fast path)  │          │
│  └──────┬───────┘       └──────┬───────┘          │
│         │                      │                   │
│         └──────────┬───────────┘                   │
│                    ▼                               │
│         ┌──────────────────┐                       │
│         │  PostgreSQL      │                       │
│         │  Advisory Lock   │                       │
│         │  (correctness)   │                       │
│         └──────────────────┘                       │
└──────────────────────────────────────────────────┘
```

1. **In-memory per-agent lock** (`sandboxAcquisitionLocks` Map) — Serializes
   sandbox operations within a single isolate. Fast, prevents intra-isolate
   races. This is the common case.

2. **DB advisory lock** (`pg_try_advisory_lock(100001, agentId)`) — Coordinates
   across isolates. Non-blocking: if another isolate holds the lock, the current
   one falls back to enqueue-only mode. Uses a reserved connection (not pooled)
   to guarantee session-scoped lock semantics.

3. **Interactive lock** (`interactiveSandboxLocks`) — Separate from the main
   lock. Allows SSH/file browser to run in parallel with task dispatch without
   blocking interactive access.

### Volume Mount Exclusivity

Only one sandbox can mount a volume at a time. This is enforced by the Deno
Sandbox SDK. Attempting to create a second sandbox with the same volume causes
`SANDBOX_WEBSOCKET_HANDSHAKE_ERROR` (500). The system handles this by:

- Always trying `Sandbox.connect()` before `Sandbox.create()`
- Only creating a new sandbox if the old one is **definitively gone** (404,
  terminated)
- Classifying errors (sandbox_gone, volume_locked, timeout, network) for correct
  recovery

### Atomic Database Patterns

- **Get-or-create**: Uses `INSERT ... ON CONFLICT` or advisory locks to prevent
  race conditions (e.g., `getOrCreateAgent`, `getOrCreateUser`).
- **Task claiming**: `FOR UPDATE SKIP LOCKED` for non-blocking atomic claims in
  the task runner.
- **Deduplication**: `claimEmailProcessing(fingerprint)` returns true only for
  the first caller.

---

## 6. Sandbox Lifecycle

### Warm-Keep Strategy

Sandboxes are **not killed** after execution. They're disconnected but kept
alive with a short timeout that gets extended on activity:

```
          Create/Connect
               │
               ▼
    ┌─────────────────────┐
    │   Sandbox Running   │──── Heartbeat (10s) ──→ Extend timeout
    │   (10min timeout)   │                          to 10m
    └──────────┬──────────┘
               │
      ┌────────┴────────┐
      │                 │
New task arrives    Idle timeout
      │                 │
      ▼                 ▼
Extend timeout    Sandbox stops
+ enqueue file    (auto-cleaned by
                  sandbox monitor)
```

- **Initial timeout**: 10 minutes (short to avoid idle charges)
- **Extended on**: Each worker heartbeat (10s interval) and new task dispatch
- **Worker idle exit**: 60 seconds without a queued task
- **Execution timeout**: Default 20 minutes per user (configurable, range
  60s–1800s)

### Health Monitoring

The sandbox monitor runs every 5 minutes via `Deno.cron`:

1. **Bulk reconciliation** — Queries Deno Sandbox API for ground truth, compares
   against DB agent records, clears stale references.
2. **Orphan detection** — Finds sandboxes not referenced by any agent. Attempts
   to restore references; kills truly orphaned ones to free volumes.
3. **Stale worker detection** — Agents with heartbeat >45s old. Kills specific
   PID (not blanket pkill), clears worker state, recovers stuck queue items.
4. **Stuck execution timeout** — Bulk-updates executions older than 45 minutes
   still in queued/started/running status. Sends timeout notification emails.
5. **Data cleanup** — Expired pending emails (24h), unverified users (7d),
   expired auth tokens.

---

## 7. Authentication & Authorization

### Passwordless Email Auth

```
User                  emaila.gent              User's Inbox
 │                        │                         │
 │  POST /auth/send-link  │                         │
 │───────────────────────▶│                         │
 │                        │  Magic link email       │
 │                        │────────────────────────▶│
 │                        │                         │
 │  Click link (GET /auth/verify?token=...)         │
 │─────────────────────────────────────────────────▶│
 │                        │                         │
 │  Session cookie (30d)  │                         │
 │◀───────────────────────│                         │
```

- **Magic tokens**: 64-char hex, 1-hour expiry
- **Sessions**: 64-char hex, 30-day expiry, HttpOnly/Secure/SameSite=Lax cookies
- **Session caching**: In-memory per-isolate cache (5-min TTL, max 500 entries)
  to reduce DB queries
- **Privacy**: Magic link fails silently for non-existent emails (prevents
  enumeration)

### New User Verification

First-time senders go through email verification before any execution:

1. Email arrives → user created with `status: pending_verification`
2. Email stored in `pending_emails` (capped at 5)
3. Verification email sent (10-minute cooldown between tokens)
4. User clicks link → status set to `verified`, auto-logged in
5. All pending emails replayed through sandbox
6. Daily proactive suggestions task seeded automatically

### Rate Limits & Cost Controls

| Control                 | Default | Scope               |
| ----------------------- | ------- | ------------------- |
| Email rate limit        | 50/hour | Per user            |
| Daily spend limit       | $5/day  | Per user            |
| Agent limit             | 5       | Per user            |
| Execution timeout       | 20 min  | Per user            |
| Max turns per execution | 100     | Per user            |
| Pending email cap       | 5       | Per unverified user |
| Verification cooldown   | 10 min  | Per user            |

All limits are configurable per-user by admins. Every execution path (email,
scheduled task, retry, admin action) enforces rate and spend limits before
dispatch.

---

## 8. Scheduled Tasks

### Two-Phase Scheduling

```
Phase 1: Schedule Creation (inside sandbox)
─────────────────────────────────────────────
Agent writes schedule.json to .mail/outbox/ with:
  { title, description, datetime/schedule_text, is_recurring }

Callback handler processes schedule.json:
  ├── Simple patterns parsed locally ("in 5 minutes", "tomorrow at 3pm")
  └── Complex expressions sent to Claude ("every other Tuesday")

Stored in scheduled_tasks table with next_run_at timestamp.


Phase 2: Schedule Execution (task-runner cron, every 15 min)
────────────────────────────────────────────────────────────
1. Reset stale running tasks (>45 min with no active execution)
2. Atomically claim due tasks (FOR UPDATE SKIP LOCKED, limit 20)
3. For each task:
   ├── Resolve user + agent
   ├── Check daily spend limit (defer if exceeded)
   └── dispatchSandboxTask() → enqueue + return
4. Callback handler on completion:
   ├── Email results to user
   ├── Reschedule recurring tasks (even on failure)
   └── Mark one-time tasks completed
```

Recurring tasks use a **minimum 15-minute future offset** to prevent immediate
re-execution. Schedule management (cancel, reschedule) can also be requested by
the agent via `schedule-manage.json` in the outbox.

---

## 9. Communication Protocols

### Inbox/Outbox File Convention

All communication between the orchestrator and sandbox agents uses the
filesystem:

| Direction             | Mechanism                                  | Format                         |
| --------------------- | ------------------------------------------ | ------------------------------ |
| Orchestrator → Agent  | `.mail/inbox/task-{id}-{slug}.md`          | Markdown with metadata headers |
| Agent → Orchestrator  | `.mail/outbox/response-{id}.md`            | Markdown response body         |
| Agent → Orchestrator  | `.mail/outbox/response-{id}.files.json`    | File attachment manifest       |
| Agent → Orchestrator  | `.mail/outbox/schedule.json`               | Schedule creation request      |
| Agent → Orchestrator  | `.mail/outbox/schedule-manage.json`        | Schedule modification request  |
| Orchestrator → Worker | `queue/pending/{timestamp}-{exec-id}.json` | Queued execution metadata      |

### Worker ↔ Orchestrator Callbacks

The queue-worker sends HTTP POST requests to `/internal/sandbox-callback`
authenticated via a shared secret:

```json
{
  "type": "execution_completed",
  "executionId": 123,
  "agentId": 45,
  "result": {
    "success": true,
    "turns": 12,
    "cost_usd": 0.15,
    "elapsed_ms": 45000,
    "response": "...",
    "attachments": [...]
  }
}
```

Callback types: `worker_started`, `worker_heartbeat`, `worker_stopped`,
`execution_started`, `execution_log`, `execution_completed`, `execution_failed`.

### Live Execution Streaming (SSE)

Dual-mode streaming handles the multi-isolate environment:

```
Client (EventSource)     GET /api/execution/:id/stream?offset=N
        │
        ▼
┌──────────────────────────────────────────────────────┐
│ Same isolate as executor?                             │
│   YES → Read logs directly from sandbox filesystem    │
│         (2-second poll interval)                      │
│   NO  → Poll database log_output column               │
│         (3-second poll interval)                      │
│                                                       │
│ Already terminal? → Send stored log_output and close  │
│                                                       │
│ Keepalive: periodic `: keepalive\n\n` on all paths    │
│ Resume: client sends byte offset to skip seen content │
└──────────────────────────────────────────────────────┘
```

---

## 10. Agent Intelligence

### System Prompt (CLAUDE.md)

Each agent's `CLAUDE.md` is generated at volume initialization and then
**self-modified by the agent** over time. It includes:

- Agent identity and communication model (email-based, async)
- Workspace directory structure and conventions
- Core workflow: check inbox → process tasks → update memories → adapt workspace
- Pattern detection heuristics for proactive suggestions
- Memory organization and TODO management formats
- Git/SSH setup instructions
- Activity journal format for cross-session pattern tracking

### Tools

The agent runs Claude Sonnet with eight tools, all permission-bypassed (the
sandbox VM provides the security boundary):

| Tool      | Purpose                                             |
| --------- | --------------------------------------------------- |
| Bash      | Run any shell command (git, npm, python, curl, apt) |
| Read      | Read any file                                       |
| Write     | Write any file                                      |
| Edit      | Edit files with diffs                               |
| Glob      | Find files by pattern                               |
| Grep      | Search file contents                                |
| WebFetch  | Fetch and process web pages                         |
| WebSearch | Search the web                                      |

### Execution Resilience

- **Retry with session resume**: Up to 3 retries on SDK premature exit, using
  `resume: sessionId` to continue from where left off.
- **Idle timeout detection**: `min(5min, 50% of execution timeout)` aborts stuck
  API calls.
- **Hard timeout**: Worker sends SIGTERM then SIGKILL after `timeout + 30s`
  grace period.
- **Instant failure detection**: If execution completes in <15s with 0 turns and
  no response, retries once with a fresh sandbox.

### Proactive Daily Reviews

A recurring "Daily Review & Suggestions" task is seeded automatically for each
verified user. The agent reviews its activity journal, previous suggestions,
TODOs, memories, and ideas to surface:

- Repeated topics (3+ times)
- Forgotten pending items (3+ days old)
- Stale TODOs (>1 week)
- Upcoming events in memories
- Untouched ideas

Output is written to `.agent-journal/suggestions-log.jsonl` and emailed to the
user.

---

## 11. Web Interface

The web interface is server-rendered HTML (no frontend framework). All pages are
generated by `lib/pages.ts` using template functions:

### User-Facing

| Route            | Purpose                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `/`              | Public landing page                                                        |
| `/login`         | Magic-link login                                                           |
| `/dashboard`     | Agent list, recent executions, scheduled tasks, stats                      |
| `/execution/:id` | Live execution log viewer with SSE streaming                               |
| `/voice`         | Voice task interface (browser Speech API → Haiku transcription → dispatch) |

### Admin

| Route                | Purpose                                             |
| -------------------- | --------------------------------------------------- |
| `/admin`             | System-wide overview (all users, executions, costs) |
| `/admin/user/:email` | Per-user management (limits, agents, executions)    |

### Interactive Sandbox Access

| Route                       | Purpose                                                                  |
| --------------------------- | ------------------------------------------------------------------------ |
| `POST /api/ssh/:agentId`    | Expose SSH terminal access to agent sandbox                              |
| `POST /api/browse/:agentId` | Expose web-based file browser (token-authenticated, 15-min idle timeout) |

### Streaming HTML

Dashboard pages use `streamingHtmlResponse()` — the page shell (head, nav, CSS)
is sent immediately while data queries run, improving perceived load time.

---

## 12. Background Jobs

| Job                    | Schedule     | Purpose                                                             |
| ---------------------- | ------------ | ------------------------------------------------------------------- |
| `run-scheduled-tasks`  | Every 15 min | Claims and dispatches due scheduled tasks                           |
| `monitor-sandboxes`    | Every 5 min  | Health checks, stale cleanup, stuck execution timeout, data cleanup |
| `cleanup-expired-auth` | Every hour   | Expired magic tokens and sessions                                   |

All cron jobs use `Deno.cron` (unstable API). Each job is idempotent and uses
database-level coordination to prevent duplicate execution across isolates.

---

## 13. External Dependencies

| Dependency                                 | Purpose                                                |
| ------------------------------------------ | ------------------------------------------------------ |
| PostgreSQL (via `postgresjs`)              | Routing, auth, execution tracking, scheduling          |
| Resend API                                 | Inbound email webhooks + outbound email delivery       |
| Deno Sandbox SDK (`@deno/sandbox`)         | Sandbox creation, volume management, SSH/HTTP exposure |
| Anthropic Claude API (`@anthropic-ai/sdk`) | Natural language schedule parsing (orchestrator-side)  |
| Claude Agent SDK                           | Agent execution inside sandboxes (Sonnet model)        |
| `marked`                                   | Markdown parsing for email rendering                   |

### Environment Variables

| Variable                  | Required   | Purpose                                                  |
| ------------------------- | ---------- | -------------------------------------------------------- |
| `DATABASE_URL`            | Yes        | PostgreSQL connection string                             |
| `ANTHROPIC_API_KEY`       | Yes        | Passed into sandboxes for Claude API calls               |
| `RESEND_API_KEY`          | Yes        | Email sending via Resend                                 |
| `SANDBOX_CALLBACK_SECRET` | Production | Shared secret for worker→app callbacks                   |
| `BASE_URL`                | No         | Base URL for callbacks (default: `https://emaila.gent`)  |
| `RESEND_WEBHOOK_SECRET`   | No         | Webhook signature verification                           |
| `EMAIL_FROM`              | No         | Sender address (default: `agent@emaila.gent`)            |
| `INBOUND_DOMAIN`          | No         | Inbound email domain validation (default: `emaila.gent`) |

---

## 14. Security Model

### Trust Boundaries

```
┌─────────────────────────────────────────────────────┐
│ Internet (untrusted)                                 │
│   ├── Inbound emails (filtered, deduplicated)       │
│   ├── Webhook payloads (signature-verified)          │
│   └── Web requests (session-authenticated)           │
├─────────────────────────────────────────────────────┤
│ Deno Deploy Orchestrator (trusted)                   │
│   ├── Rate limiting, spend limits, input validation │
│   ├── Session management, CSRF protection           │
│   └── Callback authentication (shared secret)        │
├─────────────────────────────────────────────────────┤
│ Deno Sandbox (isolated per-agent)                    │
│   ├── VM-level isolation (not tool-level)            │
│   ├── Volume isolation (1 volume = 1 agent)          │
│   └── Network access (outbound only)                 │
└─────────────────────────────────────────────────────┘
```

### Key Security Measures

- **Email filtering**: Two-layer spam/automation filtering before any DB writes
- **Input sanitization**: Type checking before string methods, filename
  sanitization for attachments, email header injection prevention
- **Environment variable safety**: Blocks dangerous names (`BASH_ENV`,
  `LD_PRELOAD`, `NODE_OPTIONS`) from user-provided `.env.agent`
- **File browser authentication**: Token-based with HMAC-SHA256 session cookies,
  sensitive path blocking (`.env`, `.ssh`, `.mail`), symlink resolution to
  prevent breakout
- **Webhook verification**: Svix HMAC-SHA256 signature + timestamp validation
- **No PII in logs**: URL path segments with emails are redacted

---

## 15. Data Lifecycle & Cleanup

| Data                        | TTL       | Cleaned By                                              |
| --------------------------- | --------- | ------------------------------------------------------- |
| Email dedup entries         | 1 hour    | Sandbox monitor                                         |
| Pending emails              | 24 hours  | Sandbox monitor                                         |
| Unverified users            | 7 days    | Sandbox monitor (cascade deletes all dependent records) |
| Expired verification tokens | On check  | Sandbox monitor                                         |
| Expired magic tokens        | On check  | Auth cleanup cron                                       |
| Expired sessions            | On check  | Auth cleanup cron                                       |
| Voice intake logs           | 2 hours   | Sandbox monitor                                         |
| Execution log output        | Permanent | —                                                       |
| Agent volumes               | Permanent | Manual (admin)                                          |

---

## 16. Failure Modes & Recovery

| Failure                     | Detection                           | Recovery                                                   |
| --------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| Agent crash mid-execution   | Worker detects non-zero exit        | Retry with session resume (up to 3x)                       |
| Worker dies (no heartbeat)  | Monitor: heartbeat >45s old         | Kill stale PID, clear state, recover queue                 |
| Sandbox disappears          | Monitor: API returns 404            | Clear sandbox_id, next dispatch does full init             |
| Volume mount conflict       | `SANDBOX_WEBSOCKET_HANDSHAKE_ERROR` | Retry connect to existing sandbox, never create duplicate  |
| Cross-isolate race          | DB advisory lock contention         | Fallback to enqueue-only (no sandbox create)               |
| Stuck execution             | Monitor: >45 min old                | Bulk timeout, notify user                                  |
| Spend limit exceeded        | Pre-dispatch check                  | Defer task, notify user, recurring tasks still rescheduled |
| Resend API failure          | Email send error                    | Log error, execution still recorded                        |
| Database connection failure | Connection timeout                  | Pool retry with backoff                                    |

---

## 17. Deployment Topology

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│   Resend     │     │  Deno Deploy │     │  PostgreSQL   │
│   (Email)    │◀───▶│  (Compute)   │◀───▶│  (State)      │
└──────────────┘     └──────┬───────┘     └──────────────┘
                            │
                   ┌────────▼────────┐
                   │  Deno Sandbox   │
                   │   API (VMs)     │
                   │                 │
                   │ ┌─────┐ ┌─────┐│
                   │ │Vol A│ │Vol B││
                   │ └─────┘ └─────┘│
                   └─────────────────┘
```

- **Compute**: Deno Deploy (multi-region, auto-scaling isolates)
- **State**: PostgreSQL (single region, connection pool max 8)
- **Email**: Resend (inbound webhooks + outbound delivery)
- **Sandboxes**: Deno Sandbox API (region: `ord`, 1GB volumes)
- **AI**: Anthropic Claude API (Sonnet for agents, Sonnet for scheduler)
