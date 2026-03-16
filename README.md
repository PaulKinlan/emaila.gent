# emaila.gent

An email-based personal AI agent built on
[Deno Deploy](https://deno.com/deploy). Interact entirely via email — send
messages, tasks, ideas, and memories to **`agent@emaila.gent`** and the agent
processes everything inside a persistent per-user sandbox.

## How It Works

Send an email. The agent reads it, figures out what you mean, and acts on it.

```
You → "Remind me Thursday to call the dentist"
     → "I like chickens"
     → "What's the latest news on WebAssembly?"
     → "Every Monday, give me a summary of my active tasks"
```

Under the hood:

1. **Receive** — Your email arrives via Resend webhook and is written to your
   personal sandbox inbox
2. **Filter** — Automated/spam emails are blocked before any processing (sender
   blocklist + header heuristics)
3. **Boot** — A Deno sandbox spins up with your persistent volume mounted
4. **Execute** — Claude reads your `CLAUDE.md`, checks the inbox, and handles
   everything using full Linux tooling (Bash, file I/O, git, curl, etc.)
5. **Reply** — You get an email back with results, follow-up questions, and any
   generated file attachments (rendered as HTML with a plain-text fallback)

### Voice-Friendly

Emails sent via voice transcription work great. The agent is tuned for
misspellings, run-on sentences, and implicit intent — it interprets what you
_mean_, not what you literally typed.

## Architecture Overview

```
┌────────────────────────────────────────────────────────────────┐
│                   DENO DEPLOY (orchestrator)                    │
│                                                                │
│  email-handler.ts (webhook) → receives email via Resend       │
│       │                                                        │
│       ├─ Email filtering (spam/automated sender detection)     │
│       ├─ Deduplication (fingerprint-based, prevents retries)   │
│       ├─ Get/create user (PostgreSQL: users table)             │
│       ├─ Rate limit check (per-user, default 50/hr)            │
│       ├─ Daily spend limit check (per-user, default $5/day)    │
│       ├─ Route to agent (multi-agent: *@emaila.gent)           │
│       ├─ Write email to agent's sandbox inbox                  │
│       ├─ Boot sandbox → run agent-loop.mjs                     │
│       ├─ Read response from sandbox outbox                     │
│       ├─ Process schedule.json → scheduled_tasks table         │
│       └─ Send reply email (with threading headers)             │
│                                                                │
│  task-runner.ts (Deno.cron, every 15 min)                      │
│       │                                                        │
│       ├─ Query scheduled_tasks WHERE next_run_at <= now        │
│       ├─ Atomic claim with FOR UPDATE SKIP LOCKED              │
│       ├─ Daily spend limit check per user                      │
│       ├─ For each due task:                                    │
│       │    ├─ Write task to agent's sandbox inbox              │
│       │    ├─ Boot sandbox → run agent-loop.mjs                │
│       │    ├─ Read response, email user                        │
│       │    └─ Reschedule if recurring                          │
│       └─ Reset stale running tasks (>30 min)                   │
│                                                                │
│  sandbox-monitor.ts (Deno.cron, every 5 min)                   │
│       │                                                        │
│       ├─ Health-check all agents with recorded sandbox_id      │
│       ├─ Clean up stale sandbox references (404, gone, etc.)   │
│       ├─ Timeout stuck sandbox_executions (>30 min)            │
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
│  Runs: node /opt/agent/agent-loop.mjs                          │
│  Model: Claude Sonnet (claude-sonnet-4-6)                      │
│  Max turns: 30 per execution cycle                             │
│  Uses: Claude Agent SDK with Bash/Read/Write/Edit/Glob/Grep/  │
│        WebFetch/WebSearch                                      │
│  Mounts: agent's persistent volume at /home/app/               │
│                                                                │
│  /home/app/                                                    │
│  ├── CLAUDE.md        ← agent instructions (Claude edits it!)  │
│  ├── TODO.md          ← persistent task list                   │
│  ├── memories/        ← knowledge as markdown files            │
│  ├── ideas/           ← captured ideas                         │
│  ├── people/          ← people directory                       │
│  ├── repos/           ← cloned git repositories                │
│  ├── workspace/       ← scratch area                           │
│  ├── .ssh/            ← SSH keys                               │
│  ├── .mail/                                                    │
│  │   ├── inbox/       ← tasks arrive here (written by deploy)  │
│  │   └── outbox/      ← responses go here (written by agent)   │
│  └── .agent-results/  ← cycle metrics (turns, cost, timing)    │
└────────────────────────────────────────────────────────────────┘
```

## Multi-Agent Support

Each user can create up to **5 distinct agents** (configurable per-user by
admins), each with its own `@emaila.gent` email address and independent
persistent sandbox. Agents are created automatically when you email a new
address:

```
agent@emaila.gent      → Default agent (created on first use)
research@emaila.gent   → A research-focused agent
journal@emaila.gent    → A journaling agent
work@emaila.gent       → A work assistant agent
```

Each agent has:

- Its own persistent volume (separate memories, files, preferences)
- Its own sandbox (independent execution environment)
- Its own CLAUDE.md (separate personality and instructions)
- Its own scheduled tasks

Agents are isolated — they don't share state. The default agent
(`agent@emaila.gent`) is always exempt from the agent limit.

## The Volume IS the User's Brain

All user state lives on each agent's persistent sandbox volume as plain files:

| What              | Where                                                  |
| ----------------- | ------------------------------------------------------ |
| Memories & facts  | `memories/*.md` (one file per topic, Claude organizes) |
| Tasks & reminders | `TODO.md` (Claude maintains it directly)               |
| Ideas             | `ideas/*.md` (one per idea)                            |
| People            | `people/*.md` (one per person)                         |
| Preferences       | Embedded in `CLAUDE.md` (Claude edits it!)             |
| Git repos         | `repos/` (persistent across sessions)                  |
| SSH keys          | `.ssh/` (standard Unix location)                       |

No SQL for content storage. Claude manages files naturally because it has full
filesystem access.

## Available Tools (in the sandbox)

The agent uses the Claude Agent SDK's built-in tools — not custom function
calls:

| Tool        | What It Does                                   |
| ----------- | ---------------------------------------------- |
| `Bash`      | Run any command — git, npm, python, curl, etc. |
| `Read`      | Read any file on the volume                    |
| `Write`     | Write any file on the volume                   |
| `Edit`      | Edit files with diffs                          |
| `Glob`      | Find files by pattern                          |
| `Grep`      | Search file contents                           |
| `WebFetch`  | Fetch and process web pages                    |
| `WebSearch` | Search the web for information                 |

This means the agent can do multi-step work: search your memories with grep,
fetch a web page, cross-reference with your stored projects, save what it
learned as a markdown file, clone a repo, run code — all in one email exchange.

## Task Types

| Type          | Behavior                                  | Example                                      |
| ------------- | ----------------------------------------- | -------------------------------------------- |
| **Instant**   | Executes immediately, reply in same email | "What's the weather in London?"              |
| **Future**    | Scheduled for a specific time             | "Remind me Thursday at 10am to call dentist" |
| **Recurring** | Repeats on a schedule                     | "Every Monday, summarize my active tasks"    |

Future and recurring tasks are processed by a task runner that checks every 15
minutes via `Deno.cron`. The agent writes a `schedule.json` to its outbox, and
the orchestrator picks it up and inserts it into the `scheduled_tasks` table.

## Per-User Personalization

Each agent's sandbox has a `CLAUDE.md` that the agent reads at the start of
every session. The agent can **edit this file directly** — so when you say:

- _"Be more casual and use emojis"_
- _"Call me Paul"_
- _"Always use bullet points"_

...the agent updates its own instructions. Changes persist across sessions
because the volume is persistent.

## Attachments

Full bidirectional support:

- **Inbound** — Email attachments (CSV, JSON, text, code files, etc.) are
  included in the task description sent to the sandbox
- **Outbound** — The agent can generate files inside the sandbox, which are read
  from the outbox and sent back as email attachments

## Email Filtering

Two layers of automated email detection run before any database interaction:

1. **Sender Blocklist** — Blocks known no-reply/automated local parts
   (`noreply`, `bounce`, `mailer-daemon`, etc.) and bulk email infrastructure
   domains (`amazonses.com`, `sendgrid.net`, etc.)
2. **Header Heuristics** — Point-based scoring on RFC headers
   (`List-Unsubscribe`, `Precedence: bulk`, `Auto-Submitted`, etc.). Score >= 3
   blocks the email.

## Rate Limiting & Cost Controls

- **Email rate limit** — Default 50 emails/hour per user (configurable per-user
  by admins)
- **Daily spend limit** — Default $5/day per user in Claude API costs
  (configurable per-user by admins, or disabled)
- Tasks that hit the daily spend limit are deferred; recurring tasks still
  reschedule

## Live Execution Monitoring

Sandbox execution logs are captured and can be streamed live via Server-Sent
Events:

- Execution detail pages show real-time output from the agent loop
- Dual-mode streaming: in-memory fast path (2s intervals) or cross-isolate DB
  polling (3s intervals)
- Full logs persisted in the database after completion (truncated to 1MB)

## SSH Access

Users can SSH directly into their agent's sandbox for interactive access:

- Available via the dashboard for each agent
- Boots the sandbox if not already running, keeps it warm after disconnect
- Full Linux shell access to the agent's persistent volume

## Email Verification Flow

1. New user sends first email → stored in `pending_emails`, verification email
   sent
2. User clicks magic link → `GET /verify-email?token=...`
3. Token validated → user status set to `verified`, auto-logged in
4. All pending emails (up to 5) replayed through sandbox
5. Replies sent for each pending email

## Sandbox Lifecycle

### Email Flow

1. Email arrives via Resend webhook → `POST /webhook/email`
2. Email filtering (spam/automated detection)
3. Deduplication check (fingerprint-based)
4. Get/create user from sender email
5. **If user is `pending_verification`**: store in `pending_emails`, send
   verification email
6. **If user is `verified`**: a. Rate limit check, daily spend limit check b.
   Route to agent (get/create agent from recipient address) c.
   `executeSandboxTask()`:
   - Get/create agent's volume (provisions if first time)
   - Write email content to `.mail/inbox/task-{id}-{slug}.md`
   - Boot or reconnect sandbox, mount agent's volume
   - Run `node /opt/agent/agent-loop.mjs`
   - Stream execution logs to database
   - Agent reads CLAUDE.md, reads inbox, processes task
   - Agent writes response to `.mail/outbox/response-{id}.md`
   - Agent optionally writes `schedule.json`, `files.json`
   - Orchestrator reads outbox, keeps sandbox warm (30m lifetime) d. Process
     schedule requests → insert into `scheduled_tasks` e. Send response email
     with threading headers

### Instant Failure Retry

If an execution completes in <15 seconds with 0 turns and no response, it's
treated as a suspected failure and automatically retried once with a fresh
sandbox.

### Volume Initialization

First time an agent needs a sandbox:

1. Create a persistent volume (slug based on agent, region: `ord`, capacity:
   1GB)
2. Record volume_slug in agents table
3. Boot sandbox with volume mounted at `/home/app`
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`, etc.
5. Write initial CLAUDE.md, TODO.md
6. Install agent-loop.mjs and dependencies
7. All subsequent runs mount the same volume — memories, files, and agent state
   persist

### Sandbox Warm-Keep

Sandboxes are **not killed** after execution — they're disconnected but kept
alive for 30 minutes. Subsequent requests reconnect to the existing sandbox,
reducing boot latency. The sandbox monitor cleans up stale references.

## Project Structure

```
emaila.gent/
  README.md                     ← You are here
  CLAUDE.md                     — Internal dev guide and conventions
  main.ts                       — HTTP server, routes, cron scheduler (Deno Deploy entry point)
  email-handler.ts              — Email ingestion → filtering → sandbox execution
  task-runner.ts                — Scheduled task processor (every 15 min)
  sandbox-monitor.ts            — Sandbox health monitoring + stale cleanup
  deno.json                     — Deno config with imports & tasks
  db/
    client.ts                   — PostgreSQL connection pool
    schema.ts                   — Database schema, migrations, query helpers
  lib/
    auth.ts                     — Magic-link auth + session management + cleanup
    email.ts                    — Resend API integration (inbound + outbound)
    email-filter.ts             — Spam/automated email detection (sender + header)
    pages.ts                    — HTML templates (home, dashboard, admin, execution detail)
    sandbox-orchestrator.ts     — Volume CRUD, sandbox boot, result reading, SSH, live logs
    sandbox-agent-loop.ts       — Source for agent-loop.mjs (runs in sandbox)
    sandbox-claude-md.ts        — Builds CLAUDE.md for agent volumes
    scheduler.ts                — Natural language → ISO datetime
```

## Tech Stack

- **Runtime**: [Deno Deploy](https://deno.com/deploy) (serverless Deno)
- **Agent**:
  [Claude Agent SDK](https://docs.anthropic.com/en/docs/build-with-claude/tool-use)
  running inside Deno sandboxes
- **Model**: Claude Sonnet (`claude-sonnet-4-6`) with 30 turns per execution
- **Sandboxes**: Deno Sandbox SDK — per-agent persistent volumes with full Linux
  tooling
- **Database**: PostgreSQL (thin routing layer only — users, agents, scheduled
  tasks, execution logs)
- **Email**: [Resend](https://resend.com) (inbound webhooks + outgoing, with
  threading support)
- **LLM**: Claude via Anthropic SDK (`@anthropic-ai/sdk@0.39.0`)

## Database (PostgreSQL)

PostgreSQL is a thin routing layer — it does **not** store user content (that
lives on sandbox volumes):

| Table                       | Purpose                                                                |
| --------------------------- | ---------------------------------------------------------------------- |
| `users`                     | Email → user mapping, admin flag, rate limit, spend limit, max agents  |
| `agents`                    | Per-user email agents — each with its own volume, sandbox, and address |
| `pending_emails`            | Emails from unverified users (waiting for verification, capped at 5)   |
| `email_verification_tokens` | 24-hour tokens for email verification (10-min cooldown)                |
| `scheduled_tasks`           | When to wake up a sandbox (task runner polls this, agent-aware)        |
| `sandbox_executions`        | Execution log with live log output, cost tracking, agent association   |
| `magic_tokens`              | 15-minute web login tokens                                             |
| `sessions`                  | 30-day web sessions (HttpOnly cookie)                                  |
| `email_dedup`               | Short-lived deduplication with processing status (1-hour TTL)          |
| `schema_version`            | Migration version tracking (current: v4)                               |

## HTTP Routes

### Public

- `GET /` — Public home page
- `GET /login` — Login form
- `POST /auth/send-link` — Send magic link email
- `GET /auth/verify` — Verify magic link token
- `GET /auth/logout` — Clear session
- `GET /verify-email` — Verify email address (first-time users)

### Authenticated

- `GET /dashboard` — User dashboard (agents, executions, scheduled tasks)
- `GET /execution/:id` — Execution detail page with live log streaming
- `DELETE /api/scheduled-tasks/:id` — Delete a scheduled task
- `PATCH /api/agents/:id` — Rename an agent
- `DELETE /api/agents/:id` — Delete an agent (cascades scheduled tasks)
- `POST /api/ssh/:agentId` — Expose SSH for an agent's sandbox

### Admin

- `GET /admin` — Admin dashboard (all users, executions, costs)
- `GET /admin/user/:email` — Admin user detail page
- `POST /admin/update-max-agents` — Update a user's agent limit
- `POST /admin/user/:email/rate-limit` — Update a user's rate limit
- `POST /admin/user/:email/daily-spend-limit` — Update a user's daily spend
  limit
- `GET /admin/execution/:id` — Admin execution detail page

### API & Infrastructure

- `GET /api/execution/:id/stream` — SSE live execution log stream
- `GET /api/stats` — JSON stats endpoint (admin only)
- `POST /webhook/email` — Resend inbound email webhook
- `GET /healthz` — Health check

## Cron Jobs

| Job                    | Schedule     | What It Does                                                           |
| ---------------------- | ------------ | ---------------------------------------------------------------------- |
| `run-scheduled-tasks`  | Every 15 min | Processes due scheduled tasks with atomic claiming                     |
| `monitor-sandboxes`    | Every 5 min  | Health-checks sandboxes, cleans stale refs, times out stuck executions |
| `cleanup-expired-auth` | Every hour   | Cleans up expired magic tokens and sessions                            |

## Environment Variables

| Variable                | Required | Description                                                 |
| ----------------------- | -------- | ----------------------------------------------------------- |
| `ANTHROPIC_API_KEY`     | Yes      | Claude API calls (agent loop + scheduler)                   |
| `DATABASE_URL`          | Yes      | PostgreSQL connection string                                |
| `RESEND_API_KEY`        | Yes      | Email sending via Resend                                    |
| `RESEND_WEBHOOK_SECRET` | No       | Webhook signature verification                              |
| `EMAIL_FROM`            | No       | Sender address (default: `Email Agent <agent@emaila.gent>`) |

## Running Locally

```bash
# Development (with file watching)
deno task dev

# Production
deno task start
```

## Limitations

- **Concurrency** — Deno Sandbox has a concurrent execution limit during
  pre-release; may need queuing with multiple simultaneous users
- **No cost alerting** — Daily spend limit enforces cutoff but there are no
  email notifications when approaching the limit
- **Snapshot rollout** — No automated process for updating the sandbox toolchain
  across existing users

## License

Apache 2.0
