# Webhook Integrations Design

## Summary

Add webhook endpoints that let external services (GitHub, Zapier, custom apps,
IFTTT, etc.) trigger agent executions by POSTing to a unique URL. Each agent can
have multiple named webhooks, each with a unique secret token that serves as
both identifier and authentication.

## Problem

Agents currently only react to direct email, scheduled tasks, admin actions, or
voice input. Users cannot wire up external events (GitHub push, RSS update,
calendar change) to trigger their agent. This limits the agent to being reactive
only to human-initiated requests.

## Design

### Database: `agent_webhooks` table

```sql
agent_webhooks (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  name TEXT NOT NULL,                    -- user-friendly label, e.g. "GitHub Push"
  token TEXT UNIQUE NOT NULL,            -- UUID v4, used in the URL path
  is_active BOOLEAN DEFAULT TRUE,       -- soft disable without deleting
  last_triggered_at TIMESTAMPTZ,        -- when last invoked
  trigger_count INTEGER DEFAULT 0,      -- total invocations
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
)
```

Indexes:

- `UNIQUE(token)` — fast lookup on incoming webhook
- `idx_agent_webhooks_agent ON agent_webhooks(agent_id)` — list webhooks per
  agent

Schema version bump: v10 → v11.

### Routes

#### Public webhook endpoint

`POST /webhook/agent/:token` — External services POST here.

- No authentication required (the token IS the auth)
- Looks up webhook by token → resolves agent and user
- Checks: webhook active, user verified, rate limit, daily spend limit
- Extracts payload: reads request body as text (JSON, form data, or plain text)
- Dispatches via `dispatchSandboxTask()` with trigger_type `'webhook'`
- Returns 200 with `{ ok: true, executionId }` on success
- Returns 404 if token invalid, 429 if rate limited, 403 if spend limit exceeded

#### Authenticated API endpoints

- `POST /api/agents/:agentId/webhooks` — Create a webhook (name in body)
  - Validates agent belongs to user
  - Generates UUID token
  - Limit: 10 webhooks per agent
  - Returns the full webhook object including the URL
- `GET /api/agents/:agentId/webhooks` — List webhooks for an agent
- `DELETE /api/webhooks/:id` — Delete a webhook
  - Validates webhook belongs to user

### Task Format

When a webhook triggers, the agent receives:

- **Title**: `Webhook: {webhookName}`
- **Description**: The raw request body (truncated to 50KB), with metadata
  headers:
  ```
  [Webhook "{name}" triggered]
  Source IP: {ip}
  Content-Type: {contentType}

  {body}
  ```

The agent's CLAUDE.md already instructs it on how to process inbox tasks. The
agent will naturally decide what to do with the webhook payload based on its
instructions and the webhook name.

### Dashboard UI

In the "Your Agents" section, add a "Webhooks" button per agent that expands an
inline section showing:

1. List of existing webhooks with:
   - Name
   - URL (with copy button)
   - Active/inactive toggle
   - Last triggered timestamp
   - Trigger count
   - Delete button
2. "Add Webhook" form with a name input field

### Security Considerations

- Webhook tokens are UUID v4 (122 bits of entropy) — unguessable
- Rate limits and spend limits apply to webhook-triggered executions
- Request body truncated to 50KB to prevent abuse
- Webhook URLs should be treated as secrets by users
- Inactive webhooks return 404 (don't reveal they exist)

### Cost Controls

- Webhook executions use trigger_type `'webhook'` for accurate cost attribution
- Standard per-user rate limiting applies (default 50/hour)
- Standard daily spend limit applies (default $5/day)
- Webhook trigger_count provides visibility into usage

### Cleanup

- Deleting an agent cascades to its webhooks (FK + CASCADE or explicit DELETE)
- No automatic webhook expiry — users manage their own webhooks
