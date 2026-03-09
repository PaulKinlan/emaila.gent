# emaila.gent — Development Guide

An email-based personal AI agent built on Deno Deploy with PostgreSQL. Users interact entirely via email — sending messages, tasks, ideas, and memories to `agent@emaila.gent`. The agent processes requests inside per-user Deno Sandboxes with full Linux tooling.

## Architecture Overview

```
┌───────────────────────────────────────────────────────────────┐
│                   DENO DEPLOY (orchestrator)                   │
│                                                               │
│  email-handler.ts (webhook) → receives email via Resend      │
│       │                                                       │
│       ├─ Get/create user (PostgreSQL: users table)            │
│       ├─ Write email to user's sandbox inbox                  │
│       ├─ Boot sandbox → run agent-loop.mjs                    │
│       ├─ Read response from sandbox outbox                    │
│       ├─ Process schedule.json → scheduled_tasks table        │
│       └─ Send reply email                                     │
│                                                               │
│  task-runner.ts (Deno.cron, every 15 min)                     │
│       │                                                       │
│       ├─ Query scheduled_tasks WHERE next_run_at <= now       │
│       ├─ For each due task:                                   │
│       │    ├─ Write task to user's sandbox inbox              │
│       │    ├─ Boot sandbox → run agent-loop.mjs               │
│       │    ├─ Read response, email user                       │
│       │    └─ Reschedule if recurring                         │
│       └─ Done                                                 │
│                                                               │
│  sandbox-monitor.ts (Deno.cron, every 5 min)                  │
│       │                                                       │
│       ├─ List all live sandboxes via API                       │
│       ├─ Cross-reference with agent sandbox_id records         │
│       ├─ Clean up stale sandbox references                     │
│       ├─ Health-check live sandboxes                           │
│       ├─ Detect orphaned sandboxes                             │
│       └─ Timeout stuck sandbox_executions (>30 min)            │
│                                                               │
│  main.ts (http) → routes, auth, dashboard, admin              │
└───────────────────┬───────────────────────────────────────────┘
                    │
                    ▼
┌───────────────────────────────────────────────────────────────┐
│              DENO SANDBOX (per-user microVM)                   │
│                                                               │
│  Runs: node /opt/agent/agent-loop.mjs                         │
│  Uses: Claude Agent SDK with Bash/Read/Write/Edit/Glob/Grep/  │
│        WebFetch/WebSearch                                     │
│  Mounts: user's persistent volume at /home/app/               │
│                                                               │
│  /home/app/                                                   │
│  ├── CLAUDE.md        ← agent instructions (Claude edits it!) │
│  ├── TODO.md          ← persistent task list                  │
│  ├── memories/        ← knowledge as markdown files           │
│  ├── ideas/           ← captured ideas                        │
│  ├── people/          ← people directory                      │
│  ├── repos/           ← cloned git repositories               │
│  ├── workspace/       ← scratch area                          │
│  ├── .ssh/            ← SSH keys                              │
│  ├── .mail/                                                   │
│  │   ├── inbox/       ← tasks arrive here (written by deploy) │
│  │   └── outbox/      ← responses go here (written by agent)  │
│  └── .agent-results/  ← cycle metrics (turns, cost, timing)   │
└───────────────────────────────────────────────────────────────┘
```

## File Structure

```
emaila.gent/
  CLAUDE.md                    — This file. System docs and conventions.
  README.md                    — Project overview
  main.ts                      — HTTP server: routes, auth, dashboard, cron (Deno Deploy entry)
  email-handler.ts             — Email ingestion → verification or sandbox execution
  task-runner.ts               — Scheduled task polling → sandbox execution
  sandbox-monitor.ts           — Sandbox health monitoring + stale cleanup
  deno.json                    — Deno config (imports, tasks, compiler options)
  db/
    client.ts                  — PostgreSQL connection pool (postgresjs)
    schema.ts                  — Tables, migrations, query helpers
  lib/
    auth.ts                    — Magic-link auth + session management + cleanup
    email.ts                   — Resend API integration (inbound webhooks + outgoing)
    pages.ts                   — HTML page templates (home, login, dashboard, admin)
    sandbox-orchestrator.ts    — Volume CRUD, sandbox boot, result reading
    sandbox-agent-loop.ts      — Source code for agent-loop.mjs (runs in sandbox)
    sandbox-claude-md.ts       — Builds CLAUDE.md for user volumes
    scheduler.ts               — Natural language → ISO datetime (uses Claude)
  old/                         — Legacy Val Town implementation (reference only)
```

## Key Design Principles

### 1. The Volume IS the User's Brain
All user state lives on their persistent sandbox volume as plain files:
- **Memories** → `memories/*.md` (one file per topic, Claude organizes)
- **Tasks** → `TODO.md` (Claude maintains it directly)
- **Ideas** → `ideas/*.md` (one per idea)
- **People** → `people/*.md` (one per person)
- **Preferences** → embedded in `CLAUDE.md` (Claude edits it!)
- **SSH keys** → `.ssh/` (standard Unix location)
- **Git repos** → `repos/` (persistent across sessions)

No SQL for content storage. Claude manages files naturally because it has Bash/Read/Write/Edit/WebFetch/WebSearch tools.

### 2. PostgreSQL = Thin Routing Layer
PostgreSQL only stores what the orchestrator needs to operate:
- **users**: email → user mapping + volume reference
- **pending_emails**: emails from unverified users
- **scheduled_tasks**: when to wake up the sandbox (task runner polls this)
- **sandbox_executions**: execution log for debugging and cost tracking
- **auth tables**: magic_tokens, email_verification_tokens, sessions

### 3. The Sandbox Agent Does Everything
The agent-loop.mjs inside the sandbox uses the **Claude Agent SDK** with:
- `Bash` — run any command (git, npm, python, curl, etc.)
- `Read` — read any file
- `Write` — write any file
- `Edit` — edit files with diffs
- `Glob` — find files by pattern
- `Grep` — search file contents
- `WebFetch` — fetch and process web pages
- `WebSearch` — search the web for information

Claude reads CLAUDE.md on the volume, checks the inbox, decides what to do,
does it, and writes results to the outbox. The orchestrator just reads the output.

### 4. Inbox/Outbox File Convention
Communication between Deno Deploy and the sandbox is via files:
- **Orchestrator → Sandbox**: writes task files to `.mail/inbox/`
- **Sandbox → Orchestrator**: writes response files to `.mail/outbox/`
- **Schedule requests**: agent writes `.mail/outbox/schedule.json`
- **File attachments**: agent writes `.mail/outbox/response-{id}.files.json`

## Database

Uses **PostgreSQL** via `postgresjs`. Connection string from `DATABASE_URL` env var.

### Tables

#### users
```sql
users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  status TEXT DEFAULT 'pending_verification',
  is_admin BOOLEAN DEFAULT FALSE,
  volume_slug TEXT UNIQUE,
  volume_id TEXT,
  volume_region TEXT DEFAULT 'ord',
  sandbox_snapshot TEXT DEFAULT 'agent-toolchain-v1',
  sandbox_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
-- status: 'pending_verification' | 'verified'
```

#### pending_emails
```sql
pending_emails (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  subject TEXT,
  body TEXT NOT NULL,
  attachments_json TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- Stores emails received before the user has verified.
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
-- 24-hour expiry. Separate from web login magic_tokens.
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
-- 15-minute expiry. For web dashboard login only.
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
  status TEXT DEFAULT 'active',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
```

#### sandbox_executions
```sql
sandbox_executions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  trigger_type TEXT NOT NULL,
  trigger_id TEXT,
  status TEXT DEFAULT 'running',
  turns INTEGER,
  cost_usd REAL,
  elapsed_ms INTEGER,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
)
```

#### email_dedup
```sql
email_dedup (
  fingerprint TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
-- Short-lived deduplication for email webhook retries.
```

## Sandbox Lifecycle

### Email Flow
1. Email arrives via Resend webhook → `POST /webhook/email`
2. Get/create user from sender email
3. **If user is `pending_verification`** (new or unverified):
   a. Store email in `pending_emails` table
   b. Send verification email with magic link
   c. Stop — no sandbox execution until verified
4. **If user is `verified`** → normal processing:
   a. Call `executeSandboxTask()`:
      - Get/create user's volume (provisions if first time)
      - Write email content to `.mail/inbox/task-{id}-{slug}.md`
      - Boot sandbox, mount user's volume
      - Run `node /opt/agent/agent-loop.mjs`
      - Agent reads CLAUDE.md, reads inbox, processes task
      - Agent writes response to `.mail/outbox/response-{id}.md`
      - Agent optionally writes `schedule.json`, `files.json`
      - Orchestrator reads outbox, shuts down sandbox
   b. Process schedule requests → insert into `scheduled_tasks`
   c. Send response email to user

### Email Verification Flow
1. New user sends first email → stored in `pending_emails`, verification email sent
2. User clicks magic link → `GET /verify-email?token=...`
3. Token validated → user status set to `verified`
4. All pending emails replayed through sandbox
5. Replies sent for each pending email

### Scheduled Task Flow
1. `task-runner.ts` fires every 15 min via `Deno.cron`
2. Query `scheduled_tasks` for due tasks
3. For each: `executeSandboxTask()` (same as above)
4. Email results to user
5. Reschedule recurring tasks

### Volume Initialization
First time a user needs a sandbox:
1. Create a persistent volume (slug: `email-agent-user-{userId}`, region: `ord`, capacity: 1GB)
2. Record volume_slug in users table
3. Boot sandbox with volume mounted at `/home/app`
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`, etc.
5. Write initial CLAUDE.md, TODO.md
6. Install agent-loop.mjs and dependencies
7. All subsequent runs mount the same volume — memories, files, and agent state persist

## Environment Variables

- **ANTHROPIC_API_KEY** — required. Passed into sandboxes for Claude API calls.
- **DATABASE_URL** — required. PostgreSQL connection string.
- **RESEND_API_KEY** — required. Email sending via Resend.
- **RESEND_WEBHOOK_SECRET** — optional. Webhook signature verification.
- **EMAIL_FROM** — optional. Sender address (default: `Email Agent <agent@emaila.gent>`).

## Dependencies

- `postgresjs` — PostgreSQL client (`https://deno.land/x/postgresjs@v3.4.5/mod.js`)
- `@anthropic-ai/sdk@0.39.0` — Claude API client (for scheduler.ts)
- `marked@15` — Markdown parsing
- `@deno/sandbox` — Deno Sandbox SDK (Client for volumes, Sandbox for execution)

## Conventions

### Code Style
- TypeScript everywhere (.ts files only)
- File names in **kebab-case**
- Always use parameterized SQL queries
- Emoji prefixes in console.log for traceability

### Error Handling
- Every sandbox execution is wrapped in try/catch
- Task failures still send a notification email
- Recurring tasks get rescheduled even on failure
- Sandbox boot failures return a user-friendly error message

### Sandbox Conventions
- User volumes are named `email-agent-user-{userId}`
- Volume region: `ord`
- Sandbox timeout: 5 min per execution
- Agent cycle timeout: 3 min (inside the sandbox)
- Agent max turns: 30

## Running Locally

```bash
# Development (with file watching)
deno task dev

# Production
deno task start
```
