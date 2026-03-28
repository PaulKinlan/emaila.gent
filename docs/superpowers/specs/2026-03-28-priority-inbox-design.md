# Priority Inbox — Design Spec

## Summary

Add priority-aware email handling so the agent can triage incoming work and
control how responses are delivered. The agent assesses each task's priority and
writes metadata alongside its response. The orchestrator uses this metadata to
control email delivery: high/normal items get full replies, low-priority items
get tagged replies for easy filtering, and silent items are handled without
sending any email.

## Problem

Currently, every agent response generates an email reply with equal weight. This
means trivial acknowledgments ("saved to memories", "noted") get the same
treatment as important analysis or urgent alerts. Users get notification
fatigue, and there's no way for the agent to handle routine housekeeping
silently.

## Design

### Priority Levels

| Level    | Behavior                                                 |
| -------- | -------------------------------------------------------- |
| `high`   | Full reply, subject prefixed with `[Important]`          |
| `normal` | Full reply (default, current behavior)                   |
| `low`    | Full reply, subject prefixed with `[Low Priority]`       |
| `silent` | No email sent. Work is logged in execution history only. |

### Agent-Side: Priority Metadata File

The agent writes a JSON file alongside its response to indicate priority:

```
.mail/outbox/response-{id}.priority.json
```

Format:

```json
{
  "priority": "low",
  "reason": "Simple memory storage, no actionable content to report"
}
```

- `priority`: one of `"high"`, `"normal"`, `"low"`, `"silent"`
- `reason`: short explanation for logging/debugging (optional)

If no priority file exists, default is `"normal"` (preserving current behavior).

### Agent System Prompt Changes

Add a "Response Priority" section to CLAUDE.md instructing the agent on when and
how to use priority levels:

- **high**: Urgent findings, time-sensitive information, errors the user needs
  to act on, completed high-stakes work
- **normal**: Standard task responses, research results, most email replies
- **low**: Simple confirmations ("saved", "noted"), routine updates, minor
  informational responses
- **silent**: Pure housekeeping (filing memories, updating TODO.md, workspace
  maintenance) where the user didn't ask a question and there's nothing
  meaningful to report

The agent should default to `normal` if unsure. Silent should only be used when
the agent is confident the user doesn't need or expect a response.

### Orchestrator Changes

#### sandbox-agent-loop.ts (queue worker)

Add `readResponsePriority()` function that reads the priority JSON file for each
response. Include priority in the callback payload's outboxResponses array.

#### email-handler.ts (callback handler)

In the response-sending loop:

1. Read priority from each outbox response
2. If `silent`: skip email sending, log that it was suppressed
3. If `high`: prefix subject with `[Important]`
4. If `low`: prefix subject with `[Low Priority]`
5. If `normal`: no change (current behavior)

Store the priority in the execution record for dashboard display.

### Database Changes

Add `priority` column to `sandbox_executions`:

```sql
ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS priority TEXT;
```

Values: `'high'`, `'normal'`, `'low'`, `'silent'`, or NULL (treated as normal).

### Dashboard Changes

Show priority as a badge/label in execution list and detail views. Color-coded:

- High: red/orange badge
- Normal: no badge (default)
- Low: gray badge
- Silent: gray badge with "silent" label

### Schema Version

Bump to v11 for the new column.

## Trade-offs

**Approach chosen: Agent-driven priority with metadata files**

- Pro: Leverages existing outbox file convention, no new IPC mechanism needed
- Pro: Agent has full context to assess priority intelligently
- Pro: Default to normal preserves backward compatibility
- Con: Agent may misjudge priority initially; improves as it learns the user

**Alternative considered: Orchestrator-driven priority heuristics**

- Pro: No agent changes needed
- Con: Orchestrator lacks context to assess priority well
- Con: Would require NLP/keyword matching on response content — fragile

**Alternative considered: User-configurable priority rules**

- Pro: User controls what's important
- Con: Requires UI for rule management, adds complexity
- Con: Can be added later on top of agent-driven priority

## Files Changed

1. `lib/sandbox-claude-md.ts` — Add priority instructions to agent system prompt
2. `lib/sandbox-agent-loop.ts` — Add `readResponsePriority()`, include in
   callback
3. `email-handler.ts` — Handle priority in response sending, store in DB
4. `db/schema.ts` — Add `priority` column, bump schema version
5. `lib/pages.ts` — Show priority badge in execution views
