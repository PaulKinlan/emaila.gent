# emaila.gent

An email-based personal AI agent built on [Deno Deploy](https://deno.com/deploy). Interact entirely via email — send messages, tasks, ideas, and memories to **`agent@emaila.gent`** and the agent processes everything inside a persistent per-user sandbox.

## How It Works

Send an email. The agent reads it, figures out what you mean, and acts on it.

```
You → "Remind me Thursday to call the dentist"
     → "I like chickens"
     → "What's the latest news on WebAssembly?"
     → "Every Monday, give me a summary of my active tasks"
```

Under the hood:

1. **Receive** — Your email arrives via Resend webhook and is written to your personal sandbox inbox
2. **Boot** — A Deno sandbox spins up with your persistent volume mounted
3. **Execute** — Claude reads your `CLAUDE.md`, checks the inbox, and handles everything using full Linux tooling (Bash, file I/O, git, curl, etc.)
4. **Reply** — You get an email back with results, follow-up questions, and any generated file attachments (rendered as HTML with a plain-text fallback)

### Voice-Friendly

Emails sent via voice transcription work great. The agent is tuned for misspellings, run-on sentences, and implicit intent — it interprets what you *mean*, not what you literally typed.

## Sandbox Architecture

Each user gets their own **persistent Deno sandbox volume** — a private filesystem that acts as the agent's brain. There's no classifier step and no custom tool-use loop. The agent runs inside the sandbox using the **Claude Agent SDK** with native Linux tools.

```
┌───────────────────────────────────────────────────────┐
│             DENO DEPLOY (orchestrator)                 │
│                                                       │
│  email-handler.ts → receives email via Resend webhook │
│       ├─ Get/create user                              │
│       ├─ Write email to sandbox inbox                 │
│       ├─ Boot sandbox → run agent-loop.mjs            │
│       ├─ Read response from sandbox outbox            │
│       ├─ Process schedule.json → scheduled_tasks      │
│       └─ Send reply email (HTML + plain text)         │
│                                                       │
│  task-runner.ts → runs every 15 min (Deno.cron)       │
│       ├─ Query due scheduled_tasks                    │
│       ├─ Boot sandbox for each due task               │
│       └─ Email results, reschedule if recurring       │
└───────────────────┬───────────────────────────────────┘
                    │
                    ▼
┌───────────────────────────────────────────────────────┐
│          DENO SANDBOX (per-user microVM)               │
│                                                       │
│  Runs: node /opt/agent/agent-loop.mjs                 │
│  Uses: Claude Agent SDK with Bash/Read/Write/Edit/    │
│        Glob/Grep tools                                │
│  Mounts: user's persistent volume at /home/app/       │
│                                                       │
│  /home/app/                                           │
│  ├── CLAUDE.md        ← agent instructions            │
│  ├── TODO.md          ← persistent task list          │
│  ├── memories/        ← knowledge as markdown files   │
│  ├── ideas/           ← captured ideas                │
│  ├── people/          ← people directory              │
│  ├── repos/           ← cloned git repositories       │
│  ├── workspace/       ← scratch area                  │
│  ├── .ssh/            ← SSH keys                      │
│  └── .mail/                                           │
│      ├── inbox/       ← tasks arrive here             │
│      └── outbox/      ← responses go here             │
└───────────────────────────────────────────────────────┘
```

### The Volume IS the User's Brain

All user state lives on their persistent sandbox volume as plain files:

| What | Where |
|---|---|
| Memories & facts | `memories/*.md` (one file per topic, Claude organizes) |
| Tasks & reminders | `TODO.md` (Claude maintains it directly) |
| Ideas | `ideas/*.md` (one per idea) |
| People | `people/*.md` (one per person) |
| Preferences | Embedded in `CLAUDE.md` (Claude edits it!) |
| Git repos | `repos/` (persistent across sessions) |
| SSH keys | `.ssh/` (standard Unix location) |

No SQL for content storage. Claude manages files naturally because it has full filesystem access.

### Available Tools (in the sandbox)

The agent uses the Claude Agent SDK's built-in tools — not custom function calls:

| Tool | What It Does |
|---|---|
| `Bash` | Run any command — git, npm, python, curl, etc. |
| `Read` | Read any file on the volume |
| `Write` | Write any file on the volume |
| `Edit` | Edit files with diffs |
| `Glob` | Find files by pattern |
| `Grep` | Search file contents |

This means the agent can do multi-step work: search your memories with grep, fetch a web page with curl, cross-reference with your stored projects, save what it learned as a markdown file, clone a repo, run code — all in one email exchange.

## Task Types

| Type | Behavior | Example |
|---|---|---|
| **Instant** | Executes immediately, reply in same email | "What's the weather in London?" |
| **Future** | Scheduled for a specific time | "Remind me Thursday at 10am to call dentist" |
| **Recurring** | Repeats on a schedule | "Every Monday, summarize my active tasks" |

Future and recurring tasks are processed by a task runner that checks every 15 minutes via `Deno.cron`. The agent writes a `schedule.json` to its outbox, and the orchestrator picks it up and inserts it into the `scheduled_tasks` table.

## Per-User Personalization

Each user's sandbox has a `CLAUDE.md` that the agent reads at the start of every session. The agent can **edit this file directly** — so when you say:

- *"Be more casual and use emojis"*
- *"Call me Paul"*
- *"Always use bullet points"*

...the agent updates its own instructions. Changes persist across sessions because the volume is persistent.

## Attachments

Full bidirectional support:

- **Inbound** — Email attachments (CSV, JSON, text, code files, etc.) are included in the task description sent to the sandbox
- **Outbound** — The agent can generate files inside the sandbox, which are read from the outbox and sent back as email attachments

## Project Structure

```
emaila.gent/
  README.md                     ← You are here
  CLAUDE.md                     — Internal dev guide and conventions
  main.ts                       — HTTP server, routes, cron scheduler (Deno Deploy entry point)
  email-handler.ts              — Email ingestion → sandbox execution
  task-runner.ts                — Scheduled task processor (every 15 min)
  deno.json                     — Deno config with imports & tasks
  db/
    client.ts                   — PostgreSQL connection pool
    schema.ts                   — Database schema & query helpers
  lib/
    auth.ts                     — Magic-link auth + session management
    email.ts                    — Resend API integration (inbound + outbound)
    pages.ts                    — HTML templates (home, dashboard, admin)
    sandbox-orchestrator.ts     — Volume CRUD, sandbox boot, result reading
    sandbox-agent-loop.ts       — Source for agent-loop.mjs (runs in sandbox)
    sandbox-claude-md.ts        — Builds CLAUDE.md for user volumes
    scheduler.ts                — Natural language → ISO datetime
  old/                          — Legacy Val Town implementation (reference only)
```

### Tech Stack

- **Runtime**: [Deno Deploy](https://deno.com/deploy) (serverless Deno)
- **Agent**: [Claude Agent SDK](https://docs.anthropic.com/en/docs/build-with-claude/tool-use) running inside Deno sandboxes
- **Sandboxes**: Deno Sandbox SDK — per-user persistent volumes with full Linux tooling
- **Database**: PostgreSQL (thin routing layer only — users, scheduled tasks, execution logs)
- **Email**: [Resend](https://resend.com) (inbound webhooks + outgoing)
- **LLM**: Claude via Anthropic SDK (`@anthropic-ai/sdk@0.39.0`)

### Database (PostgreSQL)

PostgreSQL is a thin routing layer — it does **not** store user content (that lives on sandbox volumes):

| Table | Purpose |
|---|---|
| `users` | Email → user mapping, volume reference, admin flag |
| `pending_emails` | Emails from unverified users (waiting for verification) |
| `email_verification_tokens` | 24-hour tokens for email verification |
| `scheduled_tasks` | When to wake up a sandbox (task runner polls this) |
| `sandbox_executions` | Execution log for debugging and cost tracking |
| `magic_tokens` | 15-minute web login tokens |
| `sessions` | 30-day web sessions (HttpOnly cookie) |
| `email_dedup` | Short-lived deduplication for email retries |

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | Yes | Claude API calls (agent loop + scheduler) |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `RESEND_API_KEY` | Yes | Email sending via Resend |
| `RESEND_WEBHOOK_SECRET` | No | Webhook signature verification |
| `EMAIL_FROM` | No | Sender address (default: `Email Agent <agent@emaila.gent>`) |

## Running Locally

```bash
# Development (with file watching)
deno task dev

# Production
deno task start
```

## HTTP Routes

- `GET /` — Public home page
- `GET /login` — Login form
- `POST /auth/send-link` — Send magic link email
- `GET /auth/verify` — Verify magic link token
- `GET /auth/logout` — Clear session
- `GET /verify-email` — Verify email address (first-time users)
- `GET /dashboard` — Authenticated user dashboard
- `GET /admin` — Admin dashboard
- `GET /admin/user/:email` — Admin user detail
- `GET /api/stats` — JSON stats endpoint
- `POST /webhook/email` — Resend inbound email webhook
- `GET /healthz` — Health check

## Limitations

- **Sandbox boot latency** — ~2-5 seconds per execution; not ideal for trivial questions
- **Concurrency** — Deno Sandbox has a concurrent execution limit during pre-release; may need queuing with multiple simultaneous users
- **No admin auth** — HTTP admin endpoints are open
- **No rate limiting** — No flood protection
- **No cost alerting** — `sandbox_executions` logs cost but there's no per-user limits or alerts yet
- **File attachments (outbound)** — Stubbed but not yet fully implemented
- **SSH key management** — Infrastructure exists (`.ssh/` dir on volume) but no user-facing flow yet
- **Snapshot rollout** — No automated process for updating the sandbox toolchain across existing users

## License

Apache 2.0
