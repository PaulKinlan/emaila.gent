# Long-Running Task Continuation

## Problem

When an agent hits its turn limit (default 100) or execution timeout (default
20min) during a complex task, the work stops with no automatic way to continue.
The user must manually re-trigger the agent, and there's no explicit protocol
for the agent to signal "I need more time."

## Design

### Continuation Signal: `continue.json`

The agent writes `.mail/outbox/continue.json` when it needs more execution
cycles:

```json
{
  "reason": "Still cloning and analyzing the repository - 3 of 8 files reviewed so far",
  "progress_summary": "Completed initial clone, reviewed auth module and API routes. Remaining: database layer, tests, CI config, deployment, and documentation.",
  "estimated_remaining_cycles": 2
}
```

Fields:

- `reason` (required): Why continuation is needed
- `progress_summary` (optional): What's been done so far, for the progress email
- `estimated_remaining_cycles` (optional): Agent's estimate, informational only

### Execution Chain Tracking

Two new columns on `sandbox_executions`:

- `chain_id INTEGER` - Points to the first execution in the chain
  (self-referencing for the first execution)
- `chain_seq INTEGER DEFAULT 0` - Sequence number within the chain (0 = first, 1
  = first continuation, etc.)

### Continuation Flow

1. Agent writes `continue.json` to outbox during execution
2. Queue-worker reads it alongside other outbox files, includes in callback
   payload
3. Callback handler receives `execution_completed` with `continueRequest`
4. Handler checks: a. `chain_seq < MAX_CONTINUATIONS_PER_CHAIN` (5) b. User's
   daily spend limit not exceeded c. User's hourly rate limit not exceeded
5. If checks pass: dispatch new execution with same task context + continuation
   context
6. Send progress email to user (if `progress_summary` provided)
7. New execution gets `chain_id` = original chain_id, `chain_seq` = previous + 1

### Continuation Task Format

The continuation execution's inbox task includes:

```markdown
# Continuation: {original_title}

## Previous Progress

{progress_summary from continue.json}

## Continuation Context

This is continuation {seq+1} of a multi-cycle task (max {MAX_CONTINUATIONS}).
The original task was triggered by {trigger_type}.

## Original Task

{original task description}

---

Continue from where you left off. Check your workspace, TODO.md, and memories
for state you saved during the previous cycle.

When done, write your response to .mail/outbox/response-{id}.md If you need more
cycles, write continue.json to .mail/outbox/
```

### Progress Emails

On each continuation (not the first execution, not the final), send a brief
progress email:

> **Subject**: Progress: {task_title} **Body**: I'm still working on
> "{task_title}" and need more time.
>
> {progress_summary}
>
> This is cycle {seq+1} of up to {max}. I'll email you when I'm done.

### Safeguards

- **Max 5 continuations per chain** (constant `MAX_CONTINUATIONS_PER_CHAIN = 5`)
- **Daily spend limit enforced** before each continuation dispatch
- **Rate limit enforced** before each continuation dispatch
- **Continue.json ignored on failure** - only processed on successful execution
- **Trigger type preserved as `continuation`** for accurate tracking
- **Chain cost tracking** - sum costs across chain for visibility

### Dashboard Changes

- Execution detail page shows chain info when `chain_id` is set
- Link to other executions in the same chain
- Show total chain cost (sum of all executions in chain)

## Schema Changes

Schema version bump to 11:

```sql
ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS chain_id INTEGER REFERENCES sandbox_executions(id);
ALTER TABLE sandbox_executions ADD COLUMN IF NOT EXISTS chain_seq INTEGER DEFAULT 0;
```

## Files Modified

1. `db/schema.ts` - Add columns, bump version, add helper functions
2. `lib/sandbox-agent-loop.ts` - Queue worker reads continue.json, includes in
   callback
3. `email-handler.ts` - Callback handler processes continuation, dispatches next
   cycle
4. `lib/sandbox-claude-md.ts` - Add continuation instructions to agent CLAUDE.md
5. `lib/pages.ts` - Show chain info on execution detail page
6. `CLAUDE.md` - Update schema docs, add continuation trigger type
