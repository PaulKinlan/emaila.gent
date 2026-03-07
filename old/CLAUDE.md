# Email Agent System — Sandbox Architecture

An email-based personal AI agent built on Val Town. Users interact entirely via email — sending messages, tasks, ideas, and memories to `memory-do@valtown.email`. The agent processes requests inside per-user Deno Sandboxes with full Linux tooling.

## Architecture Overview

```
┌───────────────────────────────────────────────────────────────┐
│                    VAL TOWN (orchestrator)                     │
│                                                               │
│  email-handler-v2.ts (email) → receives email                │
│       │                                                       │
│       ├─ Get/create user (SQLite: users table)                │
│       ├─ Write email to user's sandbox inbox                  │
│       ├─ Boot sandbox → run agent-loop.mjs                    │
│       ├─ Read response from sandbox outbox                    │
│       ├─ Process schedule.json → scheduled_tasks table        │
│       └─ Send reply email                                     │
│                                                               │
│  task-runner-v2.ts (interval, every 15 min)                   │
│       │                                                       │
│       ├─ Query scheduled_tasks WHERE next_run_at <= now       │
│       ├─ For each due task:                                   │
│       │    ├─ Write task to user's sandbox inbox              │
│       │    ├─ Boot sandbox → run agent-loop.mjs               │
│       │    ├─ Read response, email user                       │
│       │    └─ Reschedule if recurring                         │
│       └─ Done                                                 │
│                                                               │
│  main.ts (http) → admin/status dashboard                      │
└───────────────────┬───────────────────────────────────────────┘
                    │
                    ▼
┌───────────────────────────────────────────────────────────────┐
│              DENO SANDBOX (per-user microVM)                   │
│                                                               │
│  Runs: node /opt/agent/agent-loop.mjs                         │
│  Uses: Claude Agent SDK with Bash/Read/Write/Edit/Glob/Grep   │
│  Mounts: user's persistent volume at /home/user/              │
│                                                               │
│  /home/user/                                                  │
│  ├── CLAUDE.md        ← agent instructions (Claude edits it!) │
│  ├── agents.md        ← persona/identity                      │
│  ├── TODO.md          ← persistent task list                  │
│  ├── memories/        ← knowledge as markdown files           │
│  ├── ideas/           ← captured ideas                        │
│  ├── people/          ← people directory                      │
│  ├── repos/           ← cloned git repositories               │
│  ├── workspace/       ← scratch area                          │
│  ├── .ssh/            ← SSH keys                              │
│  ├── .mail/                                                   │
│  │   ├── inbox/       ← tasks arrive here (written by VT)    │
│  │   └── outbox/      ← responses go here (written by agent) │
│  └── .agent-results/  ← cycle metrics (turns, cost, timing)  │
└───────────────────────────────────────────────────────────────┘
```

## File Structure

```
email-agent/
  CLAUDE.md              — This file. System docs and conventions.
  README.md              — Project overview

  email-handler-v2.ts    — Email ingestion → verification or sandbox execution (type: email)
  task-runner-v2.ts      — Scheduled task polling → sandbox execution (type: interval)
  main.ts                — HTTP: home page, auth, dashboard, email verification (type: http)
  db/
    schema-v2.ts         — Users, scheduled_tasks, sandbox_executions, pending_emails, auth tables
  lib/
    auth.ts              — Magic-link auth for web dashboard + cleanup helpers
    pages.ts             — HTML page templates (home, login, dashboard, verification)
    sandbox-orchestrator.ts  — Volume CRUD, sandbox boot, result reading
    sandbox-agent-loop.ts    — Source code for agent-loop.mjs (runs in sandbox)
    sandbox-claude-md.ts     — Builds CLAUDE.md and agents.md for user volumes
    scheduler.ts             — Natural language → ISO datetime
  admin/
    build-snapshot.ts        — Builds the toolchain sandbox snapshot
    test-orchestrator.ts     — Test harness for sandbox orchestration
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

No more SQL for content storage. No FTS tables. No entry_links graph.
Claude manages files naturally because it has Bash/Read/Write/Edit tools.

### 2. SQLite = Thin Routing Layer
SQLite only stores what Val Town needs to operate:
- **users**: email → user mapping + volume reference
- **scheduled_tasks**: when to wake up the sandbox (task runner polls this)
- **sandbox_executions**: execution log for debugging and cost tracking

### 3. The Sandbox Agent Does Everything
No more classifier, no more custom tool definitions, no more agent.ts loop.
The agent-loop.mjs inside the sandbox uses the **Claude Agent SDK** with:
- `Bash` — run any command (git, npm, python, curl, etc.)
- `Read` — read any file
- `Write` — write any file
- `Edit` — edit files with diffs
- `Glob` — find files by pattern
- `Grep` — search file contents

Claude reads CLAUDE.md on the volume, checks the inbox, decides what to do,
does it, and writes results to the outbox. The orchestrator just reads the output.

### 4. Inbox/Outbox File Convention
Communication between Val Town and the sandbox is via files:
- **Orchestrator → Sandbox**: writes task files to `.mail/inbox/`
- **Sandbox → Orchestrator**: writes response files to `.mail/outbox/`
- **Schedule requests**: agent writes `.mail/outbox/schedule.json`
- **File attachments**: agent writes `.mail/outbox/response-{id}.files.json`

## Database

Uses **project-scoped SQLite** (`std/sqlite/main.ts`). Do NOT change to `std/sqlite` or `std/sqlite/global.ts`.

### Tables

#### users
```sql
users (
  id, email, name, status, volume_slug, volume_id,
  volume_region, sandbox_snapshot, created_at, updated_at
)
-- status: 'pending_verification' | 'verified'
-- Existing users default to 'verified'. New users start as 'pending_verification'.
```

#### pending_emails
```sql
pending_emails (
  id, user_id, subject, body, attachments_json, created_at
)
-- Stores emails received before the user has verified.
-- Deleted after all pending emails are processed post-verification.
```

#### email_verification_tokens
```sql
email_verification_tokens (
  id, user_id, token, expires_at, used_at, created_at
)
-- 24-hour expiry. Separate from web login magic_tokens.
```

#### magic_tokens (web login)
```sql
magic_tokens (
  id, user_id, token, expires_at, used_at, created_at
)
-- 15-minute expiry. For web dashboard login only.
```

#### sessions
```sql
sessions (
  id, user_id, token, expires_at, created_at
)
-- 30-day web sessions. HttpOnly cookie.
```

#### scheduled_tasks
```sql
scheduled_tasks (
  id, user_id, title, description, next_run_at,
  schedule_description, is_recurring, status, created_at, updated_at
)
```

#### sandbox_executions
```sql
sandbox_executions (
  id, user_id, trigger_type, trigger_id,
  status, turns, cost_usd, elapsed_ms, error_message,
  created_at, completed_at
)
```

## Sandbox Lifecycle

### Email Flow
1. Email arrives → `email-handler-v2.ts`
2. Get/create user from sender email
3. **If user is `pending_verification`** (new or unverified):
   a. Store email in `pending_emails` table (subject, body, serialized attachments)
   b. Send verification email with magic link + welcome instructions (new users) or reminder (repeat)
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
2. User clicks magic link → `GET /verify-email?token=...` in `main.ts`
3. Token validated → user status set to `verified`
4. All pending emails replayed through sandbox (background, non-blocking)
5. Replies sent for each pending email

### Scheduled Task Flow
1. `task-runner-v2.ts` fires every 15 min
2. Query `scheduled_tasks` for due tasks
3. For each: `executeSandboxTask()` (same as above)
4. Email results to user
5. Reschedule recurring tasks

### Volume Initialization
First time a user needs a sandbox:
1. Create a persistent volume via `Client.volumes.create()` (slug: `email-agent-user-{userId}`, region: `ord`, capacity: `1GB`)
2. Record volume_slug in users table
3. Boot sandbox with volume mounted at `/home/app` via `Sandbox.create({ volumes: { "/home/app": slug } })`
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`, etc.
5. Write initial CLAUDE.md, agents.md, TODO.md
6. Install agent-loop.mjs and dependencies
7. All subsequent runs mount the same volume — memories, files, and agent state persist

## Environment Variables

- **ANTHROPIC_API_KEY** — required. Passed into sandboxes for Claude API calls.

## Dependencies

- `jsr:@deno/sandbox` — Deno Sandbox SDK (Client for volumes, Sandbox for execution)
- `npm:@anthropic-ai/sdk@0.39.0` — Claude API client (for scheduler.ts)
- `https://esm.town/v/std/sqlite/main.ts` — project-scoped SQLite
- `https://esm.town/v/std/email` — Val Town email sending

## Conventions

### Code Style
- TypeScript everywhere (.ts files only)
- File and val names in **kebab-case**
- Always use parameterized SQL queries (`args`)
- Emoji prefixes in console.log: 📧 📝 🧠 📊 💾 💡 ⏰ 🔄 ⚡ ✅ ❌ 📤 🔧 📋 🚀

### Error Handling
- Every sandbox execution is wrapped in try/catch
- Task failures still send a notification email
- Recurring tasks get rescheduled even on failure
- Sandbox boot failures return a user-friendly error message

### Sandbox Conventions
- User volumes are named `email-agent-user-{userId}`
- Sandbox region: `us-east-1` (configurable in orchestrator)
- Sandbox timeout: 5 min per execution
- Agent cycle timeout: 3 min (inside the sandbox)
- Agent max turns: 30

## Known Limitations & Future Work

- **Sandbox boot latency**: ~2-5 seconds per execution. Not ideal for trivial questions. Consider a fast-path that skips the sandbox for simple queries.
- **Concurrency**: Deno Sandbox has a 5 concurrent limit during pre-release. With multiple users emailing simultaneously, may need queuing.
- **Volume persistence model**: Each user gets a dedicated Deno Sandbox volume (slug: `email-agent-user-{userId}`) mounted at `/home/app`. Files persist across sandbox sessions. Volumes are created via `Client.volumes.create()` and mounted via `Sandbox.create({ volumes: { "/home/app": slug } })`.
- **File attachments**: Outbound file attachment support (reading files from sandbox, converting to email attachments) is stubbed but not yet implemented.
- **No auth on HTTP admin**: The endpoints are open.
- **No rate limiting**: No protection against flooding.
- **Cost tracking**: Sandbox compute time + Claude API calls need monitoring. The `sandbox_executions` table logs this but there's no alerting or per-user limits yet.
- **SSH key management**: The infrastructure is there (`.ssh/` dir on volume, SSH config in snapshot) but no user-facing flow for generating/managing keys yet.
- **Snapshot management**: Need a process for updating the toolchain (new Node.js version, new tools, updated agent-loop.mjs) and rolling out to existing users.
