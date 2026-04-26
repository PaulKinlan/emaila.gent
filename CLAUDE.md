# emaila.gent — Development Guide

An email-based personal AI agent built on Deno Deploy with PostgreSQL. Users
interact entirely via email — sending messages, tasks, ideas, and memories to
`*@emaila.gent` addresses. The agent processes requests inside per-agent Deno
Sandboxes with full Linux tooling.

## Architecture Overview

> **Deep-dive docs**: See `docs/architecture/` for detailed design documents on
> individual components. Start with
> [deno-deploy-isolate-model.md](docs/architecture/deno-deploy-isolate-model.md)
> to understand the isolate execution model and why in-memory state is
> unreliable across requests. Then read
> [task-lifecycle.md](docs/architecture/task-lifecycle.md) for the full dispatch
> → execution → callback → reply flow, and
> [agent-loop.md](docs/architecture/agent-loop.md) for what happens inside the
> sandbox (system prompt, tools, retry logic, workspace adaptation).
>
> **Critical constraint**: Deno Deploy runs code in ephemeral, stateless V8
> isolates. Each request may hit a different isolate. **In-memory state
> (module-level Maps, locks, flags, caches) is not shared between isolates and
> can vanish at any time.** Any state that must be consistent across requests —
> locks, dedup, rate limits, execution tracking — must live in PostgreSQL. We
> use in-memory state only as a performance optimization with database fallbacks
> for correctness. See the
> [isolate model doc](docs/architecture/deno-deploy-isolate-model.md) for the
> full decision framework.

```
┌────────────────────────────────────────────────────────────────┐
│                   DENO DEPLOY (orchestrator)                    │
│                                                                │
│  email-handler.ts (webhook) → receives email via Resend       │
│       │                                                        │
│       ├─ Email filtering (lib/email-filter.ts)                 │
│       ├─ Deduplication (fingerprint-based)                     │
│       ├─ Get/create user (PostgreSQL: users table)             │
│       ├─ Rate limit check (per-user, default 50/hr)            │
│       ├─ Daily spend limit check (per-user, default $5/day)    │
│       ├─ Route to agent (get/create from recipient address)    │
│       ├─ dispatchSandboxTask() → enqueue + return immediately  │
│       │    ├─ Create execution (status=queued)                 │
│       │    ├─ Fast path: connect + write queue file (if worker │
│       │    │  healthy) — no init, no script writes             │
│       │    ├─ Full path: provision volume, init dirs, deploy   │
│       │    │  scripts, create sandbox, spawn worker            │
│       │    └─ Cross-isolate: DB advisory lock coordinates      │
│       └─ (callback handler sends reply when execution done)    │
│                                                                │
│  email-handler.ts (callback) → /internal/sandbox-callback      │
│       │                                                        │
│       ├─ Worker lifecycle: started/heartbeat/stopped           │
│       ├─ Execution events: started/log/completed/failed        │
│       ├─ On completion: send reply email, process schedules    │
│       └─ On failure: send error email, reschedule if recurring │
│                                                                │
│  task-runner.ts (Deno.cron, every 15 min)                      │
│       │                                                        │
│       ├─ Query scheduled_tasks WHERE next_run_at <= now        │
│       ├─ Atomic claim with FOR UPDATE SKIP LOCKED              │
│       ├─ Daily spend limit check per user                      │
│       ├─ dispatchSandboxTask() → enqueue + return immediately  │
│       └─ Reset stale running tasks (>45 min)                   │
│                                                                │
│  sandbox-monitor.ts (Deno.cron, every 5 min)                   │
│       │                                                        │
│       ├─ Health-check all agents with recorded sandbox_id      │
│       ├─ Clean up stale sandbox references (404, gone, etc.)   │
│       ├─ Detect stale workers (heartbeat >45s), recover queue  │
│       ├─ Timeout stuck sandbox_executions (>45 min)            │
│       ├─ Clean up stale email data (>7 days)                   │
│       └─ Delete expired tokens and old unverified users        │
│                                                                │
│  cleanup-expired-auth (Deno.cron, every hour)                  │
│       └─ Clean up expired magic_tokens and sessions            │
│                                                                │
│  main.ts (http) → routes, auth, dashboard, admin, SSH, SSE    │
└───────────────────┬────────────────────────────────────────────┘
                    │
                    ▼
┌────────────────────────────────────────────────────────────────┐
│              DENO SANDBOX (per-agent microVM)                   │
│                                                                │
│  Long-lived queue-worker.mjs process:                          │
│  ├── Polls queue/pending/ for task JSON files (FIFO)           │
│  ├── For each item: clears inbox/outbox, writes task, runs     │
│  │   agent-loop.mjs, reads results, sends callback             │
│  ├── Sends heartbeat every 10s to /internal/sandbox-callback   │
│  └── Exits after 60s idle timeout                              │
│                                                                │
│  Agent-loop (spawned by worker per execution):                 │
│  ├── Runs: node /opt/agent/agent-loop.mjs                      │
│  ├── Model: Claude Sonnet (claude-sonnet-4-6)                  │
│  ├── Max turns: 100 per execution (configurable per-user)      │
│  ├── Uses: Claude Agent SDK with Bash/Read/Write/Edit/Glob/    │
│  │         Grep/WebFetch/WebSearch                              │
│  └── Mounts: agent's persistent volume at /home/app/           │
│                                                                │
│  /home/app/                                                    │
│  ├── CLAUDE.md        ← agent instructions (Claude edits it!)  │
│  ├── TODO.md          ← persistent task list                   │
│  ├── memories/        ← knowledge as markdown files            │
│  ├── raw/             ← immutable source documents (knowledge base)│
│  ├── wiki/            ← compiled wiki articles with [[backlinks]]│
│  ├── ideas/           ← captured ideas                         │
│  ├── people/          ← people directory                       │
│  ├── repos/           ← cloned git repositories                │
│  ├── workspace/       ← scratch area                           │
│  ├── scripts/         ← agent-created automation scripts       │
│  ├── .ssh/            ← SSH keys                               │
│  ├── .env.agent       ← user secrets/env vars (dotenv format)  │
│  ├── .mail/                                                    │
│  │   ├── inbox/       ← tasks arrive here (written by worker)  │
│  │   └── outbox/      ← responses go here (written by agent)   │
│  ├── .agent-results/  ← cycle metrics (turns, cost, timing)    │
│  ├── .agent-journal/  ← cross-session activity & suggestion logs│
│  ├── queue/                                                    │
│  │   ├── pending/     ← queued execution JSON files (FIFO)     │
│  │   └── processing/  ← currently claimed item (at most one)   │
│  └── [custom dirs]    ← agent creates new dirs as needed       │
└────────────────────────────────────────────────────────────────┘
```

## Project Plan

See **PLAN.md** for the project vision, roadmap, and feature backlog. When
implementing features:

- Check items off the roadmap in PLAN.md as they are completed
- After implementing a feature, consider whether it suggests new roadmap items
  or feature ideas — add them to PLAN.md if so
- Keep the "Current Status" section in PLAN.md accurate as the project evolves

## File Structure

```
emaila.gent/
  CLAUDE.md                    — This file. System docs and conventions.
  PLAN.md                      — Project vision, roadmap, and feature backlog.
  README.md                    — Project overview
  docs/
    architecture/
      deno-deploy-isolate-model.md — Deep-dive: isolate execution model, state management, synchronization
      task-lifecycle.md        — Deep-dive: dispatch → execution → callbacks → reply
      agent-loop.md            — Deep-dive: system prompt, tools, retry logic, workspace adaptation
  main.ts                      — HTTP server: routes, auth, dashboard, cron (Deno Deploy entry)
  email-handler.ts             — Email ingestion → filtering → verification or sandbox execution
  task-runner.ts               — Scheduled task polling → sandbox execution
  sandbox-monitor.ts           — Sandbox health monitoring + stale cleanup + data cleanup
  deno.json                    — Deno config (imports, tasks, compiler options)
  db/
    client.ts                  — PostgreSQL connection pool (postgresjs)
    schema.ts                  — Tables, migrations, query helpers (schema version 12)
  lib/
    auth.ts                    — Magic-link auth + session management + cleanup
    email.ts                   — Resend API integration (inbound webhooks + outgoing)
    email-filter.ts            — Spam/automated email detection (sender blocklist + header heuristics)
    pages.ts                   — HTML page templates (home, login, dashboard, admin, execution detail)
    sandbox-orchestrator.ts    — Volume CRUD, sandbox boot, worker dispatch, SSH, live log streaming
    sandbox-agent-loop.ts      — Source code for agent-loop.mjs + queue-worker.mjs (run in sandbox)
    sandbox-file-server.ts     — Source code for file-server.mjs (file browser, run in sandbox)
    sandbox-wiki-server.ts     — Source code for wiki-server.mjs (knowledge base viewer, run in sandbox)
    sandbox-claude-md.ts       — Builds CLAUDE.md for agent volumes
    agent-templates.ts         — Pre-configured agent templates (GTD, researcher, code reviewer, journal)
    scheduler.ts               — Natural language → ISO datetime (uses Claude)
```

## Key Design Principles

### 1. The Volume IS the User's Brain (and it Evolves)

All user state lives on each agent's persistent sandbox volume as plain files:

- **Memories** → `memories/*.md` (one file per topic, Claude organizes)
- **Tasks** → `TODO.md` (Claude maintains it directly)
- **Ideas** → `ideas/*.md` (one per idea)
- **People** → `people/*.md` (one per person)
- **Preferences** → embedded in `CLAUDE.md` (Claude edits it!)
- **Secrets** → `.env.agent` (dotenv format, loaded at agent boot)
- **Scripts** → `scripts/` (agent-created automation)
- **SSH keys** → `.ssh/` (standard Unix location)
- **Git repos** → `repos/` (persistent across sessions)
- **Custom directories** → agent creates new directories as needed based on
  usage patterns

No SQL for content storage. Claude manages files naturally because it has
Bash/Read/Write/Edit/WebFetch/WebSearch tools.

**The workspace is adaptive**: the agent is instructed to create new
directories, data structures, and scripts as it discovers recurring patterns in
the user's requests. The starting directories are a template — the agent evolves
them into a personalized system. The agent also modifies its own CLAUDE.md to
document new workflows and conventions it discovers.

### 2. PostgreSQL = Thin Routing Layer

PostgreSQL only stores what the orchestrator needs to operate:

- **users**: email → user mapping + rate/spend limits + admin controls
- **agents**: per-user email agents with independent volumes and sandboxes
- **pending_emails**: emails from unverified users (capped at 5 per user)
- **scheduled_tasks**: when to wake up a sandbox (task runner polls this,
  agent-aware)
- **sandbox_executions**: execution log with live log output, cost tracking,
  agent association
- **auth tables**: magic_tokens, email_verification_tokens, sessions
- **email_dedup**: short-lived deduplication with processing status
- **sandbox_snapshots**: snapshot history, staging state, default selection
- **system_config**: key-value store for system-wide settings
- **schema_version**: migration version tracking

### 3. Multi-Agent Architecture

Each user can have up to 5 agents (configurable via `max_agents` per user). Each
agent:

- Has its own `@emaila.gent` email address (e.g., `research@emaila.gent`)
- Maintains its own persistent volume (separate memories, files, CLAUDE.md)
- Has its own sandbox (independent execution environment)
- Tracks its own scheduled tasks and execution history

The default agent (`agent@emaila.gent`) is always exempt from the agent limit.
Agents are created automatically on first email to a new address, with names
derived from the local part (e.g., `my-assistant@emaila.gent` → "My Assistant").

Agents can optionally be created from a **template** — a pre-configured setup
for common use cases. Available templates: `gtd` (Getting Things Done),
`researcher` (deep research), `code-reviewer` (code review and development),
`journal` (daily journaling). Templates customize the agent's CLAUDE.md
instructions, persona traits, and initial files. Templates are defined in
`lib/agent-templates.ts`.

Legacy users (pre-multi-agent) are automatically migrated: their existing volume
is wrapped in a default agent record in the `agents` table.

### 4. The Sandbox Agent Does Everything

The agent-loop.mjs inside the sandbox uses the **Claude Agent SDK** with:

- `Bash` — run any command (git, npm, python, curl, etc.)
- `Read` — read any file
- `Write` — write any file
- `Edit` — edit files with diffs
- `Glob` — find files by pattern
- `Grep` — search file contents
- `WebFetch` — fetch and process web pages
- `WebSearch` — search the web for information

Claude reads CLAUDE.md on the volume, checks the inbox, decides what to do, does
it, and writes results to the outbox. The orchestrator just reads the output.

### 5. Inbox/Outbox File Convention

Communication between Deno Deploy and the sandbox is via files:

- **Orchestrator → Sandbox**: writes task files to `.mail/inbox/`
- **Sandbox → Orchestrator**: writes response files to `.mail/outbox/`
- **Schedule requests**: agent writes `.mail/outbox/schedule.json`
- **File attachments**: agent writes `.mail/outbox/response-{id}.files.json`

### Knowledge Base (wiki/ and raw/)

Agents compile forwarded content into a structured, interlinked wiki:

- **`raw/`** — Immutable source documents (forwarded articles, fetched URLs).
  Format: `YYYY-MM-DD-slug.md` with YAML frontmatter (source, title, date).
- **`wiki/`** — Compiled, interlinked articles with `[[backlinks]]` and
  `wiki/index.md` as the master catalog. Categories emerge from content.
- **Wiki server** (`wiki-server.mjs`) — Runs inside the sandbox on port 8081,
  renders markdown live. Same pattern as file browser (token auth, exposeHttp).
- `memories/` and `wiki/` coexist: `memories/` = personal context about the
  user, `wiki/` = compiled knowledge from external sources.

### 6. Sandbox Warm-Keep Strategy & Dispatch Design

Sandboxes are **not killed** after execution — they are disconnected but kept
alive with a short timeout (10 min) that gets extended on each worker heartbeat
and new task dispatch, so sandboxes stay warm only while actively being used.
Subsequent requests reconnect to the existing sandbox via
`Sandbox.connect({ id })`, reducing boot latency. The sandbox monitor cleans up
stale references.

#### The Core Dispatch Invariant

**If a sandbox is already running with a healthy worker, a new task MUST just
connect to that sandbox and drop a queue file — nothing more.** The worker's
FIFO polling loop (2s interval) picks it up automatically. Do NOT kill, replace,
or reinitialize the sandbox. Do NOT re-run directory creation, script writing,
or volume provisioning. This is the most common dispatch path and must be fast.

`dispatchSandboxTask()` has three paths, ordered by priority:

1. **Fast path** (worker healthy + sandbox_id known): `Sandbox.connect()` →
   write queue file → return. ~3 operations. No init, no dir creation, no script
   writing. This is the happy path for concurrent/sequential tasks.
2. **Cross-isolate fallback** (DB advisory lock held by another isolate):
   Connect to the known sandbox, enqueue the file, return. The running worker
   picks it up. Avoids creating a competing sandbox.
3. **Full init path** (no worker, stale worker, or first boot): Full volume
   provisioning, directory setup, script deployment, sandbox creation, worker
   spawn. Only needed when no sandbox exists or the existing one is definitively
   gone.

#### Concurrency Safety

- **In-memory lock** (`sandboxAcquisitionLocks` Map): Serializes within a single
  Deno Deploy isolate. Fast path, prevents intra-isolate races.
- **DB advisory lock** (`pg_try_advisory_lock(100001, agentId)`): Coordinates
  across Deno Deploy isolates. Non-blocking — if another isolate holds the lock,
  the current isolate falls back to enqueue-only (path 2 above).
- **Volume mount exclusivity**: Only one sandbox can mount a volume at a time.
  Never create a new sandbox while another sandbox has the same volume mounted.
  Always try `Sandbox.connect()` first with retries for transient failures. Only
  `Sandbox.create()` if the old sandbox is **definitively gone** (404,
  terminated, etc.), never on transient WebSocket errors.

#### Why This Matters

The queue-worker inside the sandbox is a long-lived process that polls
`queue/pending/` every 2 seconds and processes tasks sequentially. Multiple
tasks for the same agent are handled by the same worker — they just queue up as
files. There is no need to create a new sandbox or spawn a new worker when one
is already running. Attempting to do so causes volume mount conflicts
(`SANDBOX_WEBSOCKET_HANDSHAKE_ERROR: 500`) because the Deno Sandbox SDK enforces
that a volume can only be mounted by one sandbox at a time.

## Database

Uses **PostgreSQL** via `postgresjs`. Connection string from `DATABASE_URL` env
var.

### Schema Version

Schema migrations are tracked in the `schema_version` table (current: v13).
Migrations use PostgreSQL advisory locks to prevent concurrent migration races
across isolates. All schema changes are idempotent (`CREATE IF NOT EXISTS`,
`ADD COLUMN IF NOT EXISTS`).

### Tables

#### users

```sql
users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  status TEXT DEFAULT 'pending_verification',
  is_admin BOOLEAN DEFAULT FALSE,
  max_agents INTEGER,             -- per-user agent limit override (NULL = system default of 5)
  rate_limit_per_hour INTEGER,    -- per-user rate limit override (NULL = default 50/hr)
  daily_spend_limit_usd REAL DEFAULT 5.0, -- per-user daily spend limit (NULL = no limit)
  execution_timeout_seconds INTEGER,     -- per-user execution timeout override (NULL = default 1200s/20min)
  max_turns_per_execution INTEGER,       -- per-user max turns override (NULL = default 100)
  custom_anthropic_api_key TEXT,         -- per-user API key override (NULL = system ANTHROPIC_API_KEY env var)
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
-- status: 'pending_verification' | 'verified'
-- Note: volume_slug, volume_id, volume_region, sandbox_snapshot, sandbox_id
-- were dropped in v10 (migrated to agents table).
```

#### agents

```sql
agents (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  agent_address TEXT NOT NULL,    -- e.g. 'agent@emaila.gent', 'research@emaila.gent'
  agent_name TEXT NOT NULL,       -- derived from address, e.g. 'Agent', 'Research'
  is_default BOOLEAN DEFAULT FALSE,
  template TEXT,                  -- optional template slug (e.g. 'gtd', 'researcher', 'code-reviewer', 'journal')
  volume_slug TEXT UNIQUE,
  volume_id TEXT,
  volume_region TEXT DEFAULT 'ord',
  sandbox_snapshot TEXT DEFAULT 'agent-toolchain-v1',
  sandbox_id TEXT,
  worker_pid INTEGER,                  -- PID of the queue-worker process in the sandbox
  worker_status TEXT NOT NULL DEFAULT 'idle', -- 'idle' | 'starting' | 'running' | 'stopping'
  worker_session_id TEXT,              -- unique session ID for the current worker
  worker_started_at TIMESTAMPTZ,       -- when the current worker was spawned
  worker_last_heartbeat_at TIMESTAMPTZ, -- last heartbeat from the worker (stale if >30s)
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, agent_address)
)
-- Each user can have up to MAX_AGENTS_PER_USER (default 5) agents.
-- The default agent (agent@emaila.gent) is always exempt from the limit.
-- Worker columns track the long-lived queue-worker process running inside the sandbox.
```

#### pending_emails

```sql
pending_emails (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  subject TEXT,
  body TEXT NOT NULL,
  attachments_json TEXT,
  agent_address TEXT DEFAULT 'agent@emaila.gent',
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- Stores emails received before the user has verified. Capped at 5 per user.
```

#### email_verification_tokens

```sql
email_verification_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  token TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- 24-hour expiry. 10-minute cooldown between tokens (atomic check via INSERT...SELECT).
```

#### magic_tokens (web login)

```sql
magic_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  token TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- 1-hour expiry. For web dashboard login only.
```

#### sessions

```sql
sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  token TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- 30-day web sessions. HttpOnly cookie.
```

#### scheduled_tasks

```sql
scheduled_tasks (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  title TEXT NOT NULL,
  description TEXT,
  next_run_at TIMESTAMPTZ NOT NULL,
  schedule_description TEXT,
  is_recurring BOOLEAN DEFAULT FALSE,
  status TEXT DEFAULT 'pending',
  agent_id INTEGER REFERENCES agents(id),  -- which agent handles this task
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
-- status: 'pending' | 'running' | 'completed'
-- Atomic claiming via FOR UPDATE SKIP LOCKED prevents duplicate execution.
-- Stale running tasks (>45 min) are automatically reset to pending.
```

#### sandbox_executions

```sql
sandbox_executions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  trigger_type TEXT NOT NULL,     -- 'email' | 'scheduled_task' | 'admin' | 'voice'
  trigger_id TEXT,
  status TEXT DEFAULT 'started',  -- 'queued' | 'started' | 'running' | 'success' | 'failure' | 'timeout'
  turns INTEGER,
  cost_usd REAL,
  elapsed_ms INTEGER,
  error_message TEXT,
  log_output TEXT,                -- full agent loop stdout, truncated to 1MB
  task_title TEXT,                -- triggering email subject or task title (max 1000 chars)
  task_description TEXT,          -- triggering email body or task description (max 50000 chars)
  agent_id INTEGER REFERENCES agents(id),
  sandbox_id TEXT,                -- sandbox where execution ran
  stop_reason TEXT,               -- 'completed' | 'timeout' | 'error' | 'force_stopped'
  input_tokens INTEGER,           -- v13: fresh (uncached) input tokens billed
  output_tokens INTEGER,          -- v13: output tokens billed
  cache_read_input_tokens INTEGER,-- v13: tokens served from prompt cache (~10% of input price)
  cache_creation_input_tokens INTEGER, -- v13: tokens written to cache (~125% of input price)
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
)
-- Status 'queued' = dispatched to worker queue, waiting for worker to pick up.
-- Token columns (v13) let the spending page compute prompt-cache hit rate:
-- cache_read / (input + cache_read + cache_creation). cost_usd remains the
-- authoritative billing figure; the token columns are diagnostic.
```

#### email_dedup

```sql
email_dedup (
  fingerprint TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  status TEXT DEFAULT 'processing'
)
-- Short-lived deduplication for email webhook retries. Cleaned up after 1 hour.
-- Fingerprint: prefers emailId (Resend-stable), falls back to hash of from/subject/body.
```

#### voice_intake_log

```sql
voice_intake_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  cost_usd REAL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- Rate-limiting and cost tracking for voice intake Haiku calls. Cleaned up after 2 hours.
-- Costs are included in checkDailySpendLimit() alongside sandbox_executions.
-- Indexed on (user_id, created_at) for fast per-user hourly counts.
```

#### schema_version

```sql
schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ DEFAULT NOW()
)
-- Current version: 13. Advisory lock (pg_advisory_xact_lock(8675309)) prevents migration races.
```

#### sandbox_snapshots

```sql
sandbox_snapshots (
  id SERIAL PRIMARY KEY,
  snapshot_slug TEXT UNIQUE NOT NULL,
  snapshot_id TEXT,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT DEFAULT 'creating',
  is_default BOOLEAN DEFAULT FALSE,
  install_script TEXT,
  region TEXT DEFAULT 'ord',
  created_by_email TEXT,
  staging_volume_slug TEXT,
  staging_sandbox_id TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  finalized_at TIMESTAMPTZ
)
-- status: 'creating' | 'ready' | 'failed' | 'deleted'
-- Only one snapshot can have is_default = TRUE (enforced by partial unique index).
-- Tracks the full lifecycle: staging volume/sandbox → finalized snapshot.
```

#### system_config

```sql
system_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
-- Key-value store for system-wide settings.
-- Current keys: 'snapshot_install_script' (default install script template).
```

## Email Flow (Detailed)

### Inbound Email Processing

1. Email arrives via Resend webhook → `POST /webhook/email`
2. **Email filtering** — check sender blocklist and header heuristics
   (lib/email-filter.ts)
3. **Retrieve full email** — webhook payload lacks body/attachments, so fetch
   via Resend API
4. **Deduplication** — fingerprint-based check prevents webhook retries from
   duplicate processing
5. Get/create user from sender email
6. **If user is `pending_verification`** (new or unverified): a. Check pending
   email count (cap at 5) b. Store email in `pending_emails` table c. Send
   verification email with magic link (10-min cooldown) d. Stop — no sandbox
   execution until verified
7. **If user is `verified`** → normal processing: a. **Rate limit check** —
   count recent executions (default 50/hr) b. **Daily spend limit check** — sum
   recent costs (default $5/day) c. **Agent routing** — get/create agent from
   recipient address (e.g., `research@emaila.gent`) d. Call
   `dispatchSandboxTask()` (non-blocking):
   - Create execution record (status=`queued`)
   - Acquire in-memory + DB advisory lock (cross-isolate safe)
   - **Fast path**: if worker healthy → `Sandbox.connect()` + write queue file
     - return (skips all init — see "Sandbox Warm-Keep Strategy" above)
   - **Full path**: get/create volume → connect or create sandbox → init dirs →
     write scripts → enqueue → spawn queue-worker.mjs
   - **Cross-isolate fallback**: if DB lock held → connect to known sandbox →
     enqueue → return
   - Return immediately with executionId + sandboxId e. **Worker processes task
     asynchronously**:
   - Worker picks up queue item, clears inbox/outbox
   - Writes task to `.mail/inbox/`, spawns agent-loop.mjs
   - Agent reads CLAUDE.md, processes task, writes to outbox
   - Worker reads results, sends `execution_completed` callback f. **Callback
     handler** (`/internal/sandbox-callback`):
   - Complete execution in DB
   - Process schedule requests → insert into `scheduled_tasks`
   - Send response email with threading headers (In-Reply-To, References)

### Email Verification Flow

1. New user sends first email → stored in `pending_emails`, verification email
   sent
2. User clicks magic link → `GET /verify-email?token=...`
3. Token validated → user status set to `verified`, auto-logged in
4. All pending emails replayed through sandbox
5. Replies sent for each pending email

### Agent Limit Rejection

When a user emails a new address but has already reached their agent limit:

- A rejection email is sent listing all existing agents
- User is directed to email one of the existing agents instead

### Scheduled Task Flow

1. `task-runner.ts` fires every 15 min via `Deno.cron`
2. Atomically claim due tasks (FOR UPDATE SKIP LOCKED, limit 20)
3. Daily spend limit check per user (skip if exceeded, defer task)
4. For each: `dispatchSandboxTask()` (non-blocking, enqueues and returns)
5. Callback handler processes results: email user, reschedule recurring tasks
6. Reset stale running tasks (>30 min, no active sandbox execution)

### Volume Initialization

First time an agent needs a sandbox:

1. Create a persistent volume (slug based on agent, region: `ord`, capacity:
   1GB)
2. Record volume_slug in agents table
3. Boot sandbox with volume mounted at `/home/app`
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`,
   `raw/`, `wiki/`, etc.
5. Write initial CLAUDE.md, TODO.md
6. Install agent-loop.mjs and dependencies
7. All subsequent runs mount the same volume — memories, files, and agent state
   persist

## Email Filtering

Two layers of defense run before any database interaction (lib/email-filter.ts):

### Layer 1: Sender Address Blocklist

- **Blocked local parts**: `noreply`, `no-reply`, `bounce`, `mailer-daemon`,
  `postmaster`, `unsubscribe`, `newsletter`, `marketing`, `promo`,
  `notifications`, etc.
- **Blocked patterns**: bounce prefixes (`bounce-`), VERP (`prvs=`), SRS
  (`SRS0=`)
- **Blocked domains**: `amazonses.com`, `sendgrid.net`, `mailgun.org`,
  `mandrillapp.com`, `postmarkapp.com`, etc.

### Layer 2: Header Heuristics

Point-based scoring on RFC headers:

- `List-Unsubscribe` → 3 points (strong marketing signal)
- `Precedence: bulk|list|junk` → 3 points (mailing list)
- `Auto-Submitted` (not "no") → 3 points (RFC 3834 automated response)
- `X-Auto-Response-Suppress` → 2 points (automated infrastructure)
- Score >= 3 blocks the email

## Live Execution Monitoring

Execution logs are captured and streamed via SSE
(`GET /api/execution/:id/stream`):

### Dual-Mode Streaming

- **In-memory fast path**: When the execution is running in the current Deno
  Deploy isolate, logs are read directly from the sandbox filesystem every 2
  seconds
- **Cross-isolate DB fallback**: When the execution runs in a different isolate,
  the SSE endpoint polls the database for `log_output` updates every 3 seconds

### Running Execution Registry

A `runningSandboxes` Map tracks in-flight executions in the current isolate.
Functions `isExecutionRunning()` and `readRunningExecutionLog()` enable the SSE
fast path.

## SSH Access

Users can SSH directly into their agent's sandbox via `POST /api/ssh/:agentId`:

- Boots or reconnects the agent's sandbox
- Calls `sandbox.exposeSsh()` to get connection details
- Returns `{ hostname, username, command }`
- Sandbox stays warm after disconnect (not killed)

## HTTP Routes

### Public

- `GET /` — Public home page
- `GET /privacy` — Privacy & data practices
- `GET /login` — Login form
- `POST /auth/send-link` — Send magic link email
- `GET /auth/verify` — Verify magic link token
- `GET /auth/logout` — Clear session
- `GET /verify-email` — Verify email address (first-time users)

### Authenticated

- `GET /dashboard` — User dashboard (agents, executions, scheduled tasks)
- `GET /spending` — Spending analytics (daily trends, per-agent/trigger
  breakdown)
- `GET /execution/:id` — Execution detail page with live log streaming
- `DELETE /api/scheduled-tasks/:id` — Delete a scheduled task
- `POST /api/scheduled-tasks/:id/retry` — Retry a failed/completed scheduled
  task
- `POST /api/execution/:id/retry` — Retry a failed/timed-out execution (admins
  can retry any)
- `GET /api/templates` — List available agent templates
- `POST /api/agents` — Create a new agent (with optional template)
- `PATCH /api/agents/:id` — Rename an agent
- `DELETE /api/agents/:id` — Delete an agent (cascades scheduled tasks)
- `POST /api/ssh/:agentId` — Expose SSH for an agent's sandbox
- `POST /api/browse/:agentId` — Expose file browser for an agent's sandbox
- `GET /knowledge` — Knowledge base agent picker
- `GET /knowledge/:agentId` — Boot wiki server and redirect to knowledge base
- `POST /api/knowledge/:agentId` — API to boot wiki server, returns `{ url }`
- `GET /voice` — Voice task interface (browser Speech API)
- `POST /api/voice/task` — Submit voice task (conversational intake + dispatch)

### Admin

- `GET /admin` — Admin dashboard (all users, executions, costs)
- `GET /admin/user/:email` — Admin user detail page
- `POST /admin/update-max-agents` — Update a user's agent limit
- `POST /admin/user/:email/rate-limit` — Update a user's rate limit
- `POST /admin/user/:email/daily-spend-limit` — Update a user's daily spend
  limit
- `POST /admin/user/:email/execution-timeout` — Update a user's execution
  timeout
- `POST /admin/user/:email/max-turns` — Update a user's max turns per execution
- `POST /admin/user/:email/api-key` — Set a custom Anthropic API key for a user
- `DELETE /admin/user/:email/api-key` — Clear a user's custom API key (revert to
  system default)
- `GET /admin/execution/:id` — Admin execution detail page
- `GET /admin/snapshots` — Snapshot management page
- `POST /admin/snapshots/create-staging` — Create staging sandbox for snapshot
- `POST /admin/snapshots/save-install-script` — Update install script template
- `POST /admin/snapshots/:id/ssh` — Get SSH for staging snapshot sandbox
- `POST /admin/snapshots/:id/run-script` — Run install script in staging
- `POST /admin/snapshots/:id/finalize` — Finalize snapshot from staging volume
- `POST /admin/snapshots/:id/set-default` — Set snapshot as system default
- `POST /admin/snapshots/:id/delete` — Delete a snapshot

### API & Infrastructure

- `GET /api/execution/:id/stream` — SSE live execution log stream
- `GET /api/stats` — JSON stats endpoint (admin only)
- `POST /internal/sandbox-callback` — Worker callback (shared secret auth)
- `POST /webhook/email` — Resend inbound email webhook
- `GET /healthz` — Health check

## Cron Jobs

| Job                           | Schedule       | What It Does                                                                                      |
| ----------------------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `run-scheduled-tasks`         | `*/15 * * * *` | Processes due scheduled tasks with atomic claiming                                                |
| `monitor-sandboxes`           | `*/5 * * * *`  | Health-checks sandboxes, cleans stale refs, times out stuck executions, cleans stale email data   |
| `cleanup-expired-auth`        | `0 * * * *`    | Cleans up expired magic tokens and sessions                                                       |
| `purge-old-execution-content` | `0 3 * * *`    | Purges task_title, task_description, log_output, error_message from executions older than 30 days |

## Environment Variables

- **ANTHROPIC_API_KEY** — required. Passed into sandboxes for Claude API calls.
- **DATABASE_URL** — required. PostgreSQL connection string.
- **RESEND_API_KEY** — required. Email sending via Resend.
- **RESEND_WEBHOOK_SECRET** — optional. Webhook signature verification.
- **EMAIL_FROM** — optional. Sender address (default:
  `Email Agent <agent@emaila.gent>`).
- **INBOUND_DOMAIN** — optional. Domain for inbound email validation (default:
  `emaila.gent`). Webhook rejects emails not addressed to this domain.
- **SANDBOX_CALLBACK_SECRET** — required for production. Shared secret for
  authenticating worker→app callbacks via `/internal/sandbox-callback`.
- **BASE_URL** — optional. Base URL for callback URL construction (default:
  `https://emaila.gent`).
- **GITHUB_TOKEN** — available in the development environment. Used
  automatically by `gh` CLI and git operations.

## GitHub Access

The `GITHUB_TOKEN` env var is set automatically and provides authenticated
access to GitHub. Use these approaches:

- **`gh` CLI** (preferred for GitHub API operations): Already authenticated via
  `GITHUB_TOKEN`. Use for issues, PRs, repo info, API calls.
  - `gh issue list`, `gh pr list`, `gh pr create`, `gh api repos/...`
  - `gh repo view`, `gh pr view`, `gh issue view`
- **`git` CLI** (for push/pull/fetch): The remote uses a local proxy that
  handles auth. Standard `git push`, `git pull`, `git fetch` work directly.
- **`gh api`** (for raw GitHub API calls): Use instead of `curl` with manual
  auth headers. Example:
  `gh api repos/PaulKinlan/emaila.gent/pulls/123/comments`

**Do NOT**:

- Manually set `Authorization` headers or construct API URLs with tokens
- Use `curl` for GitHub API calls — use `gh api` instead
- Try to configure git credentials — the proxy handles it

**Token scopes**: `repo`, `workflow`, `user`, `project`, `codespace`, `gist`,
`notifications`, `write:discussion`, `write:packages`. Note: `read:org` is
missing — org-level queries may fail.

## Dependencies

- `postgresjs` — PostgreSQL client
  (`https://deno.land/x/postgresjs@v3.4.5/mod.js`)
- `@anthropic-ai/sdk@0.39.0` — Claude API client (for scheduler.ts)
- `marked@15` — Markdown parsing
- `@deno/sandbox` — Deno Sandbox SDK (Client for volumes, Sandbox for execution)

## Conventions

### Code Style

- TypeScript everywhere (.ts files only)
- File names in **kebab-case**
- Always use parameterized SQL queries
- Emoji prefixes in console.log for traceability

### Schema Documentation

- **IMPORTANT**: When changing `db/schema.ts` (adding columns, tables, or
  bumping `SCHEMA_VERSION`), you MUST update the corresponding documentation in
  this file (`CLAUDE.md`). Keep the schema version number, table definitions,
  and file structure comment in sync with the actual code.

### UI Visibility

- **IMPORTANT**: When adding backend functionality (API endpoints, DB
  operations) that users or admins should be able to trigger, always add
  corresponding UI elements (buttons, links, forms) in `lib/pages.ts`. Every
  user-facing API endpoint must be reachable from the dashboard or relevant
  detail pages. Admin-only endpoints must be accessible from the admin dashboard
  or admin detail pages.

### Error Handling

- Every sandbox execution is wrapped in try/catch
- Task failures still send a notification email
- Recurring tasks get rescheduled even on failure
- Sandbox boot failures return a user-friendly error message
- Instant failure detection retries once with fresh sandbox (<15s, 0 turns, no
  response)

### Sandbox Conventions

- Agent volumes are named based on the agent (user + agent address)
- Volume region: `ord`
- Sandbox lifetime: 10 min initial, extended on each heartbeat and task dispatch
- Agent execution timeout: default 20 min (configurable per-user, 60s–1800s)
- Agent max turns: default 100 (configurable per-user, 5–500)
- Agent model: `claude-sonnet-4-6`
- Agent loads `.env.agent` from its volume at boot (user-provided secrets)
- Agent receives a workspace snapshot (directory listing) at the start of each
  cycle
- Agent is instructed to self-modify: adapt CLAUDE.md, create dirs/scripts,
  evolve its workspace
- Default directories include `scripts/` for agent-created automation

### Prompt Caching (do not reinvent)

The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` v0.2.71) wraps the Claude
Code CLI, which **already applies `cache_control` automatically** to the system
prompt (1-hour ephemeral) and rolls cache markers across the last two messages
in the conversation. Verified by inspecting `cli.js` in the published tarball:
it emits `cache_control: { type: "ephemeral", ttl: "1h" }` on the system block
and tool-use blocks. Do **not** try to wire `cache_control` into our `queryOpts`
— the SDK strips unknown options and the caching is done inside the CLI child
process.

What this means for cost:

- Fresh input is billed at the full rate; cache reads are ~10% of that; cache
  writes are ~125%. The first request in a 1-hour window pays write cost for the
  system prompt, every subsequent request reads from cache.
- The `sandbox_executions` token columns (v13) record the actual per-run split.
  The Spending page surfaces the 30-day cache hit rate. A healthy agent with
  repeat traffic should show a hit rate well above 50%.
- To actually reduce costs, shrink what gets re-sent on every turn: prune
  CLAUDE.md, cap the workspace snapshot, drop large TODO.md sections that aren't
  referenced. Cache misses still cost write price.

### Rate Limiting & Cost Controls

- Email rate limit: default 50/hour per user (configurable per-user)
- Daily spend limit: default $5/day per user (configurable per-user, NULL = no
  limit)
- Agent limit: default 5 per user (configurable per-user)
- Execution timeout: default 1200s/20min per user (configurable per-user, range
  60–1800s)
- Max turns per execution: default 100 per user (configurable per-user, range
  5–500)
- Verification token cooldown: 10 minutes
- Pending email cap: 5 per unverified user

### Data Cleanup

- Email dedup entries: 1-hour TTL
- Pending emails: 2-day TTL
- Expired verification tokens: cleaned by sandbox monitor
- Unverified users older than 2 days: fully deleted with all dependent records
- Expired magic tokens and sessions: cleaned hourly
- Execution content (task_title, task_description, log_output, error_message):
  purged after 30 days, metadata retained

## Pre-Commit Review Checklist

**IMPORTANT**: Before committing and pushing any changes, review your work
against every item below. These are recurring issues found in past pull requests
that MUST be checked before submission.

### Deno Deploy Constraints

- **No fire-and-forget async work**: Never start detached promises after sending
  an HTTP response. Deno Deploy isolates can shut down after the response is
  sent, so background work may never complete. Always either: (a) await
  execution synchronously before responding, or (b) use a durable mechanism
  (DB-backed queue, `Deno.cron`, `scheduled_tasks` table) to defer work.
- **In-memory state is per-isolate only**: Module-level `Map`s, locks, flags,
  and caches only exist within a single Deno Deploy isolate. Concurrent requests
  may hit different isolates. Any coordination that must work across isolates
  (execution locks, reference counting, shared flags) MUST use a database-backed
  mechanism (e.g., `pg_advisory_xact_lock`, `FOR UPDATE SKIP LOCKED`, status
  columns).

### Rate Limits & Cost Guards

- **Every execution path must enforce limits**: Any new code path that triggers
  `executeSandboxTask()` — including retry endpoints, admin actions, and
  background jobs — MUST check both `rate_limit_per_hour` and
  `daily_spend_limit_usd` before executing. Never bypass these checks.
- **Use correct trigger types**: When logging to `sandbox_executions`, use the
  correct `trigger_type` value (`'email'`, `'scheduled_task'`, `'admin'`). Don't
  reuse `'email'` for retry or admin-triggered executions — it corrupts the
  audit trail.

### PostgreSQL & Connection Pooling

- **Session-scoped SQL on pooled connections is unsafe**: Never use `SET`
  statements, advisory locks, or other session-scoped PostgreSQL operations on a
  pooled connection outside a transaction. With `postgresjs`, use `sql.begin()`
  (transaction) or `sql.reserve()` (dedicated connection) to guarantee all
  statements run on the same connection.
- **Set state flags after transaction commit, not inside callbacks**: If you set
  a module-level flag (e.g., `dbInitialized = true`) inside a `sql.begin()`
  callback, it gets set before the COMMIT. If the commit fails, the flag is
  wrong. Set flags only after the `await sql.begin(...)` promise resolves.
- **Idempotent migrations**: Migration UPDATE/INSERT statements that run on
  every schema bump should be guarded with WHERE clauses to avoid unnecessarily
  rewriting rows or updating `updated_at` timestamps.

### Concurrency & Race Conditions

- **Make get-or-create patterns atomic**: Never do a separate SELECT then INSERT
  for get-or-create operations (e.g., `getOrCreateAgent`, `getOrCreateUser`).
  Two concurrent requests can both see "not found" and race to insert, causing
  UNIQUE constraint violations or exceeding limits. Use `INSERT ... ON CONFLICT`
  or wrap in a transaction with appropriate locking.
- **Guard async intervals against overlap**: When using
  `setInterval(async
  () => ...)`, add an in-flight flag so the next tick is
  skipped if the previous callback hasn't finished. Long-running async work can
  overlap and cause duplicate processing or corruption.
- **Use unique temp file paths**: Never use a fixed file path (e.g.,
  `/tmp/archive.tar.gz`) for concurrent operations. Use unique names (e.g.,
  include agent ID, timestamp, or random suffix) to prevent overwrites.
- **Respect per-agent locks for all sandbox operations**: Any operation that
  boots or connects to a sandbox (downloads, SSH, execution) must go through the
  per-agent acquisition lock to prevent race conditions and orphaned sandboxes.
- **Avoid re-entrant lock calls**: Never call a function that acquires a lock
  from within the same lock's callback. This creates a deadlock (promise that
  never resolves).
- **Never create a new sandbox when one is already running for an agent**: If
  the agent has a `sandbox_id` and the existing sandbox might still be alive,
  always try `Sandbox.connect()` (with retries for transient failures) before
  falling back to `Sandbox.create()`. Only create a new sandbox if the old one
  is **definitively gone** (404, "not found", "terminated"). Creating a second
  sandbox with the same volume causes `SANDBOX_WEBSOCKET_HANDSHAKE_ERROR` (500)
  because volume mounts are exclusive. This applies to ALL sandbox operations:
  dispatch, SSH, recovery, and monitoring.
- **Use the fast path for healthy workers**: When dispatching a task to an agent
  that already has a running worker (fresh heartbeat), just connect and write a
  queue file. Do NOT re-run volume provisioning, directory creation, CLAUDE.md
  checks, or script deployment. The worker's 2s poll loop picks up the file. See
  `_dispatchSandboxTaskInner()` fast path and "Sandbox Warm-Keep Strategy" in
  this document.

### Input Validation & Error Handling

- **Validate types before calling methods**: Always check `typeof` before
  calling `.trim()`, `.toLowerCase()`, etc. on request body fields. Untyped
  input can be `undefined`, `null`, or a non-string, causing TypeErrors that
  return 500s.
- **Use `e instanceof Error ? e.message : String(e)` in catch blocks**: Thrown
  values are not always Error objects. Accessing `.message` or `.stack` on a
  string or null causes a secondary exception that masks the original error.
- **Use `!= null` (not truthiness) for nullable config values**: Checking
  `!value` treats `0`, `""`, and `false` as missing. For optional config like
  timeouts, turn limits, and env vars, use `value == null` or
  `value === undefined` to allow zero/empty/false as valid values.
- **Derive error messages from constants**: When a limit is defined as a
  constant (e.g., `MAX_ATTACHMENT_SIZE`), reference the constant in error
  messages rather than hard-coding the number. This prevents documentation
  drift.
- **Don't swallow errors silently**: Catch blocks must either re-throw, log with
  sufficient context for debugging, or return an error to the caller. Empty
  catch blocks or `catch { /* ignore */ }` hide bugs. If an error is truly
  expected and safe to ignore, add a comment explaining why.

### Foreign Key & Cascade Safety

- **Handle all dependent tables on delete**: Before deleting a row that other
  tables reference via foreign key, either CASCADE the delete or SET NULL on all
  referencing tables. Check all tables — not just the obvious ones. For example,
  deleting an agent must also handle `sandbox_executions.agent_id`, not just
  `scheduled_tasks`.

### Warm Sandbox State

- **Apply config on reconnect, not just creation**: When reconnecting to a warm
  (already-running) sandbox, environment variables and configuration (e.g.,
  `AGENT_MAX_TURNS`, `AGENT_EXECUTION_TIMEOUT`) set only at creation time will
  be stale. Either re-apply config on reconnect or document the limitation.
- **Never kill a sandbox just because the worker is stale**: A stale worker
  heartbeat means the worker process may have died, not that the sandbox is
  gone. Clear the worker state columns and let `connectOrCreateWorkerSandbox()`
  reconnect to the existing sandbox and spawn a fresh worker. Killing the
  sandbox forces an expensive full re-creation and risks volume mount conflicts
  if another isolate is still connected.
- **`closeAgentWorkerSandbox()` defaults to disconnect, not kill**: Use
  `{ kill: true }` only for explicit admin force-stop. Normal worker shutdown
  (idle timeout) should disconnect (`close()`) to keep the sandbox warm for the
  next request.

### SSE & Streaming

- **Maintain keepalive on all streaming paths**: SSE connections must send
  periodic keepalive comments (`: keepalive\n\n`) on ALL code paths, including
  in-memory fast paths. Proxies and load balancers will timeout idle
  connections.
- **Handle SSE reconnect without duplicating output**: If a client reconnects to
  an SSE stream, the server should not resend data the client already received.
  Use byte offsets or sequence numbers to resume from the correct position.
- **Align SSE timeouts with execution timeouts**: SSE stream duration limits
  must account for the actual maximum execution timeout (e.g., if execution can
  run 20 min, the SSE timeout must be at least 20 min, not a lower hardcoded
  fallback).

### Security

- **Sanitize environment variable names from user input**: When loading
  user-provided env vars (e.g., from `.env.agent`), block dangerous variable
  names like `BASH_ENV`, `LD_PRELOAD`, `PROMPT_COMMAND`, `NODE_OPTIONS`, and
  other shell/runtime injection vectors.
- **Don't log PII in URL paths**: Request logging should redact or omit URL path
  segments that contain user email addresses or other personally identifiable
  information.
- **Don't expose secrets in workspace snapshots**: When generating directory
  listings or workspace snapshots, exclude `.env*` files and other sensitive
  content from the output sent to the agent.
- **Sanitize filenames from external input**: Never use raw filenames from
  inbound email attachments or user uploads to construct file paths. Strip or
  reject `../`, absolute paths, and special characters to prevent path traversal
  attacks.
- **Sanitize email headers before embedding**: When using inbound email headers
  (e.g., Message-ID) in outbound email headers (In-Reply-To, References), strip
  CR/LF characters to prevent header injection.

### UI Consistency

- **Update client-side state after mutations**: After a successful API call that
  modifies data (rename, delete, status change), update all related DOM elements
  — hidden inputs, table rows, labels — or reload the page. Don't leave stale
  values in the UI.
- **Use correct HTTP status codes**: Return 409 Conflict or 400 Bad Request for
  "not in the right state" errors, not 404 Not Found. 404 means the resource
  doesn't exist.
- **Ensure accessibility for interactive elements**: All clickable/interactive
  elements must be focusable (use `<button>` or `<a>`, not bare `<span>` or
  `<div>` with click handlers). Add `aria-label` for icon-only buttons. Don't
  rely solely on `title` tooltips for essential information.

### Documentation & Code Hygiene

- **Keep route lists in sync**: If `main.ts` has a comment listing all routes,
  update it when adding or removing routes.
- **Keep CLAUDE.md in sync with schema changes**: Already documented above but
  worth re-emphasizing — every schema change must be reflected here.
- **Run `deno fmt` before committing**: Ensure all code passes Deno's formatter.
  Unindented try/catch blocks and inconsistent formatting are common review
  findings.
- **Avoid unnecessary memory copies**: When handling large binary data (file
  downloads, archives), use streaming APIs rather than converting through
  multiple string/buffer representations (base64 → string → Uint8Array). Each
  conversion holds a full copy in memory.
- **Use bulk database operations instead of N+1 loops**: When updating multiple
  rows (e.g., marking agents stale, resetting tasks), use a single SQL statement
  with `WHERE id = ANY($1)` or `IN (...)` instead of issuing individual UPDATEs
  in a loop.

### Resource Cleanup

- **Close sandbox connections on all paths**: When acquiring a sandbox
  connection, ensure `sandbox.close()` is called in a `finally` block, not just
  on the success path. Leaked connections consume sandbox resources.
- **Clean up temp files on failure**: If you create temporary files (e.g., for
  base64 decoding, archive assembly), delete them in a `finally` block so they
  don't accumulate on error paths.
- **Track and clean persistent file accumulation**: Files written to persistent
  volumes (e.g., attachment downloads, scratch data) must have a cleanup
  strategy. Don't write files to a 1GB volume without eventual deletion or
  rotation.

## Running Locally

```bash
# Development (with file watching)
deno task dev

# Production
deno task start
```
