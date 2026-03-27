# Secure Environment Variables — Implementation Plan

## Overview

Move user secrets/env vars from plain-text `.env.agent` files on the volume to
encrypted DB storage, with injection via the Deno Sandbox SDK's `secrets` and
`env` APIs at sandbox creation time. Add a dashboard UI for management.

## Two Variable Types

1. **Plain env vars** (`type: 'env'`) — Injected via
   `Sandbox.create({ env: {...} })`. Appears in `process.env`. For non-sensitive
   config, CLI tool settings, feature flags.

2. **Host-restricted secrets** (`type: 'secret'`) — Injected via
   `Sandbox.create({ secrets: {...} })`. Value NEVER in `process.env` — only
   materialized on outbound HTTP requests to approved hosts. For API keys
   (OpenAI, Stripe, etc.).

## 1. Database Schema (next schema bump, currently v8 → v9)

New table `agent_env_vars`:

```sql
agent_env_vars (
  id SERIAL PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  var_name TEXT NOT NULL,           -- e.g. 'OPENAI_API_KEY'
  encrypted_value TEXT NOT NULL,    -- AES-256-GCM encrypted, base64-encoded
  iv TEXT NOT NULL,                 -- initialization vector, base64-encoded
  var_type TEXT NOT NULL DEFAULT 'env',  -- 'env' | 'secret'
  allowed_hosts TEXT[],             -- for type='secret': hosts where value is injected
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(agent_id, var_name)
)
```

## 2. Encryption (`lib/crypto.ts`)

- New module for encrypt/decrypt using Web Crypto API (available in Deno Deploy)
- AES-256-GCM with a master key from `ENCRYPTION_KEY` env var
- `ENCRYPTION_KEY` = 32-byte hex string (64 hex chars)
- Each value gets a random 12-byte IV
- Functions: `encryptValue(plaintext) → { encrypted, iv }`,
  `decryptValue(encrypted, iv) → plaintext`

## 3. DB Query Helpers (`db/schema.ts`)

- `getAgentEnvVars(agentId)` — returns all vars for an agent (decrypted)
- `upsertAgentEnvVar(agentId, name, value, type, allowedHosts?)` — insert or
  update
- `deleteAgentEnvVar(agentId, name)` — delete a var
- `listAgentEnvVarNames(agentId)` — returns names + types only (no values, for
  UI listing)

## 4. Env Var Name Sanitization (`lib/env-sanitize.ts`)

Two layers of validation:

**Layer 1: Format allowlist** — Names must match `/^[A-Z_][A-Z0-9_]*$/`
(shell-safe identifiers only). Rejects names like `MY-VAR`, `my key`, `123ABC`
that can't be reliably referenced as `$VAR_NAME` in shell commands.

**Layer 2: Blocklist** of dangerous variable names that could enable code
injection:

- `BASH_ENV`, `ENV`, `BASH_FUNC_*`, `PROMPT_COMMAND`
- `LD_PRELOAD`, `LD_LIBRARY_PATH`
- `NODE_OPTIONS`, `NODE_PATH`
- `PYTHONSTARTUP`, `PYTHONPATH`
- `RUBYOPT`, `PERL5OPT`
- `EMAILAGENT_*` (reserved for system use)
- `ANTHROPIC_API_KEY` (managed by system)
- `HOME`, `PATH`, `AGENT_*` (reserved)

Function: `validateEnvVarName(name) → { valid: boolean, reason?: string }`

## 5. Orchestrator Changes (`lib/sandbox-orchestrator.ts`)

At sandbox creation (`connectOrCreateSandbox` and
`connectOrCreateWorkerSandbox`):

1. Query `agent_env_vars` for the agent
2. Split into `env` vars and `secret` vars
3. Merge user env vars into the existing `env` object
4. Merge user secrets into the existing `secrets` object
5. Pass both to `Sandbox.create()`

For the **fast path** (worker already running): User env vars were set at
sandbox creation time and persist in the sandbox process environment.
New/changed dashboard vars won't take effect until the sandbox is recreated. To
handle this:

- When the dashboard UI saves an env var change, mark the agent's sandbox as
  needing a config refresh (e.g., set a `env_vars_stale` flag or bump an
  `env_version` counter on the agent record)
- On the fast path, check if the agent's env vars have changed since the sandbox
  was created. If so, gracefully stop the current worker (idle disconnect),
  clear `sandbox_id`, and let the next dispatch take the full init path — which
  will create a fresh sandbox with the updated env/secrets
- The dashboard UI should show a notice: "Changes will take effect on the next
  execution" (or offer a "Restart sandbox now" button)

For the **queue-worker spawn**: env vars passed to `sandbox.spawn()` should also
include user plain env vars (so the worker process and child agent-loop have
them).

## 6. API Endpoints (in `main.ts`)

All authenticated, scoped to the user's own agents:

- `GET /api/agents/:agentId/env` — List env var names, types, hosts (no values)
- `POST /api/agents/:agentId/env` — Create/update an env var (body:
  `{ name, value, type, allowedHosts? }`)
- `DELETE /api/agents/:agentId/env/:name` — Delete an env var

## 7. Dashboard UI (`lib/pages.ts`)

Add an "Environment Variables" section to the agent detail or dashboard page:

- Table showing: Name, Type (env/secret), Allowed Hosts, Actions (edit/delete)
- Values shown as "••••••••" (never sent to browser after initial save)
- "Add Variable" form: name input, value input (password field), type dropdown,
  hosts input (comma-separated, shown only for type=secret)
- Inline validation for blocked names
- When type is "secret", require at least one allowed host
- **Host validation**: Normalize and validate `allowed_hosts` entries — must be
  hostname-only (no scheme, no path), lowercased, no wildcards unless explicitly
  supported. Reject malformed entries like `https://api.example.com` (should be
  `api.example.com`) or empty strings

## 8. Email-Based Secret Management (keep as fallback)

Keep the current `.env.agent` approach working. The agent can still read
`.env.agent` via `loadUserEnv()`. But update the agent's CLAUDE.md instructions
(`lib/sandbox-claude-md.ts`) to:

- Tell the agent that env vars set via the dashboard are preferred
- For email-based secrets, the agent still writes to `.env.agent` as before
- Note that `.env.agent` vars are less secure (visible in the volume)
- Dashboard-managed plain env vars (`type: 'env'`) take precedence because they
  are set at the sandbox level before `loadUserEnv()` runs (and `loadUserEnv()`
  skips keys already in `process.env`)

**Important: `.env.agent` conflict with host-restricted secrets
(`type: 'secret'`)**

For `type: 'secret'` vars, the dashboard value is injected via the SDK secrets
API and never appears in `process.env`. This means if a user migrates e.g.
`OPENAI_API_KEY` to a dashboard secret but leaves the old line in `.env.agent`,
`loadUserEnv()` will still load the stale plaintext value into `process.env`. To
prevent this:

- Modify `loadUserEnv()` to accept a set of dashboard-managed var names (passed
  via a well-known file or env var at sandbox creation, e.g.
  `MANAGED_ENV_VARS=OPENAI_API_KEY,STRIPE_KEY`)
- `loadUserEnv()` skips any key that is in the managed set, even if it's not in
  `process.env`
- **Apply the same `validateEnvVarName()` checks to `.env.agent` entries**:
  `loadUserEnv()` must run the format allowlist (`/^[A-Z_][A-Z0-9_]*$/`) and
  dangerous-name blocklist on every key parsed from the file, skipping (with a
  warning log) any entry that fails validation. This closes the gap where
  `.env.agent` could bypass the sanitization applied to dashboard-managed vars
- The agent's CLAUDE.md instructions should tell the agent to remove lines from
  `.env.agent` when the user adds them via the dashboard

## 9. Migration Strategy

- Bump schema to v9
- Create `agent_env_vars` table
- `.env.agent` continues to work unchanged — no forced migration
- Users can gradually move secrets to dashboard-managed vars
- Document in CLAUDE.md instructions that dashboard vars are the secure option

## 10. File Changes Summary

| File                          | Changes                                               |
| ----------------------------- | ----------------------------------------------------- |
| `lib/crypto.ts`               | **New** — AES-256-GCM encrypt/decrypt                 |
| `lib/env-sanitize.ts`         | **New** — env var name validation                     |
| `db/schema.ts`                | Add `agent_env_vars` table, bump to v9, query helpers |
| `lib/sandbox-orchestrator.ts` | Inject user env vars / secrets at sandbox creation    |
| `main.ts`                     | Add 3 API endpoints                                   |
| `lib/pages.ts`                | Add env var management UI section                     |
| `lib/sandbox-claude-md.ts`    | Update agent instructions about env var options       |
| `CLAUDE.md`                   | Document new table, env var, endpoints                |

## 11. Security Considerations

- Master `ENCRYPTION_KEY` env var must be set in Deno Deploy
- Values encrypted at rest, decrypted only when building sandbox config
- Host-restricted secrets never appear in `process.env` inside the sandbox
- Env var names sanitized against injection vectors
- Values never returned to the browser after initial save (only names/types
  shown)
- DELETE CASCADE on `agent_id` handles agent deletion
