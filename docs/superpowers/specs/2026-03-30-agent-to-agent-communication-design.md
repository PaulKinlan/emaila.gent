# Agent-to-Agent Communication Design

## Problem

Users with multiple agents (e.g., `research@emaila.gent`, `tasks@emaila.gent`)
have no way for those agents to communicate with each other. If the research
agent finds something relevant to the tasks agent, it can't forward it. This
limits the value of the multi-agent architecture.

## Design

### Approach: Outbox-Based Inter-Agent Messaging

Agents send messages to sibling agents by writing to a new outbox file. The
existing callback handler reads these messages and dispatches them as tasks to
the target agents via the standard `dispatchSandboxTask()` pipeline.

This approach:

- Reuses 100% of existing infrastructure (queue worker, callbacks, email
  replies)
- Requires no new database tables
- Requires no cross-volume access or shared mounts
- Fits naturally into the outbox convention agents already know

### Components

#### 1. Sibling Agent Awareness (sandbox-claude-md.ts)

Add a new section to the agent's CLAUDE.md listing all sibling agents owned by
the same user. This gives each agent knowledge of who it can communicate with.

```markdown
## Your Sibling Agents

You are part of a team of agents owned by the same user. You can send messages
to your siblings:

| Agent    | Address              |
| -------- | -------------------- |
| Research | research@emaila.gent |
| Tasks    | tasks@emaila.gent    |

To send a message to another agent, write `.mail/outbox/agent-messages.json`.
```

The sibling list is built at volume init time and updated when new agents are
created. It excludes the current agent.

#### 2. New Outbox Convention (agent-messages.json)

Agents write `.mail/outbox/agent-messages.json`:

```json
[
  {
    "to": "tasks@emaila.gent",
    "subject": "Research findings for Project X",
    "message": "I found the following relevant information about Project X..."
  }
]
```

Fields:

- `to` (required): Target agent's email address
- `subject` (required): Subject line for the message
- `message` (required): Markdown message body

#### 3. Callback Handler Extension (email-handler.ts)

When processing `execution_completed` callbacks, the handler already reads
schedule requests and file attachments. Add a new step to read
`agent-messages.json` from the outbox.

For each message:

1. Look up the target agent by address (must belong to same user)
2. Dispatch a task to the target agent via `dispatchSandboxTask()`
3. Use `trigger_type: 'agent_message'` with a reference to the source agent

#### 4. Queue Worker Extension (sandbox-agent-loop.ts)

The queue worker needs to:

1. Read `.mail/outbox/agent-messages.json` after execution completes
2. Include the messages in the callback payload

#### 5. Task File Format for Inter-Agent Messages

When the target agent receives an inter-agent message, the task file written to
its inbox should clearly identify the source:

```markdown
# Research findings for Project X

## Message from: Research (research@emaila.gent)

I found the following relevant information about Project X...

---

Reply by writing your response to .mail/outbox/response-{id}.md

This message was sent by your sibling agent. Your response will be emailed to
the user (not back to the source agent).
```

#### 6. Rate Limiting

Inter-agent messages count toward the user's rate limit and daily spend cap,
just like email-triggered executions. This prevents runaway agent-to-agent
loops.

Additionally, a per-execution cap of 3 inter-agent messages prevents a single
execution from flooding siblings.

### What This Does NOT Include

- **Bidirectional conversations**: The target agent's response goes to the user
  via email, not back to the source agent. True back-and-forth would risk
  infinite loops and is deferred.
- **Cross-user messaging**: Agents can only message siblings owned by the same
  user.
- **Priority/urgency**: All inter-agent messages are treated as normal priority.

### Files Changed

1. `lib/sandbox-claude-md.ts` — Add sibling agent section to CLAUDE.md builder
2. `lib/sandbox-agent-loop.ts` — Queue worker reads agent-messages.json
3. `email-handler.ts` — Callback handler processes inter-agent messages
4. `lib/sandbox-orchestrator.ts` — Pass sibling agent info during volume init
5. `db/schema.ts` — Add `getUserAgents` query (already exists)
6. `CLAUDE.md` — Document the new convention

### Execution Flow

```
Agent A (research@emaila.gent) processing email task
  │
  ├── Writes .mail/outbox/response-123.md  (reply to user)
  ├── Writes .mail/outbox/agent-messages.json
  │     [{ to: "tasks@emaila.gent", subject: "...", message: "..." }]
  │
  └── Execution completes → callback fires
        │
        ├── Send email reply to user (existing flow)
        │
        └── For each agent message:
              ├── Look up target agent (tasks@emaila.gent)
              ├── Check rate limit + spend cap
              └── dispatchSandboxTask(user, targetAgent, task, {type: "agent_message"})
                    │
                    └── Task queued for target agent's worker
                          │
                          └── Target agent wakes up, processes message
                                │
                                └── Response emailed to user
```
