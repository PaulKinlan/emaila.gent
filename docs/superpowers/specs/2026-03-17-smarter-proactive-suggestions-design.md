# Smarter Proactive Suggestions — Design Spec

## Problem

The current daily review is a single recurring task that tells the agent to scan
files and produce bullet points. It lacks:

- **Cross-session memory**: No structured record of what the agent saw,
  suggested, or noticed in previous reviews
- **Pattern detection**: Can't detect repeated themes, recurring requests, or
  escalating patterns across time
- **Suggestion deduplication**: May suggest the same thing repeatedly without
  knowing it already did
- **Temporal awareness**: No easy way to know how long items have been stale or
  how many times a topic recurred

## Design

### Approach: Activity Journal + Enhanced Instructions

Introduce an **activity journal** directory (`.agent-journal/`) on each agent's
volume. The agent maintains structured log files after each execution and during
daily reviews. This gives the daily review cross-session context for genuine
pattern detection.

This approach was chosen over alternatives because:

- **Instruction-only changes** (rejected): Without cross-session data, the agent
  can only use file modification dates. Not enough for pattern detection.
- **Orchestrator-computed analytics** (rejected): Would require DB queries and
  orchestrator code changes, coupling the orchestrator more tightly to agent
  intelligence. Violates the "thin orchestrator, smart agent" principle.

### Components

#### 1. Activity Journal (`.agent-journal/activity-log.jsonl`)

After each execution cycle, the agent appends a single JSON line:

```json
{
  "timestamp": "2026-03-17T14:30:00Z",
  "trigger": "email|scheduled_task",
  "summary": "Brief description of what was requested and done",
  "topics": ["topic1", "topic2"],
  "actions": ["created memories/project-x.md", "updated TODO.md"],
  "files_touched": ["memories/project-x.md", "TODO.md"],
  "pending_items": ["Research competitor Y", "Follow up with Alice"]
}
```

This is maintained by enhanced post-cycle reflection instructions in the agent's
system prompt.

#### 2. Suggestion History (`.agent-journal/suggestions-log.jsonl`)

During daily reviews, the agent logs what it suggested:

```json
{
  "timestamp": "2026-03-17T09:00:00Z",
  "suggestions": [
    {
      "topic": "stale-todo",
      "text": "Your TODO item 'Research X' has been there for 2 weeks"
    },
    {
      "topic": "repeated-theme",
      "text": "You've mentioned project Y in 3 recent emails"
    }
  ]
}
```

On the next review, the agent reads previous suggestions and checks:

- Was the suggestion acted upon? (file changed, TODO item completed, etc.)
- Should it escalate (suggest more strongly) or drop it (user clearly not
  interested)?

#### 3. Enhanced Daily Review Task Description

The daily review task description gets more specific heuristics:

- **Stale TODO detection**: Check `TODO.md` modification time and individual
  item ages. Flag items older than 1 week.
- **Repeated theme detection**: Scan `activity-log.jsonl` for topics that appear
  3+ times without corresponding completed actions.
- **Ignored suggestion detection**: Read `suggestions-log.jsonl` and identify
  suggestions made 2+ times that were never acted upon. Either escalate with
  more context or stop suggesting.
- **Momentum tracking**: Notice when the user has been active on a topic
  recently and offer to continue the thread.
- **Temporal patterns**: Detect if certain topics cluster on specific
  days/times.

#### 4. Enhanced CLAUDE.md Proactive Section

The agent's CLAUDE.md gets updated instructions for:

- When and how to write activity journal entries
- How to use the journal during daily reviews
- Guidelines for suggestion quality (escalate, drop, or evolve suggestions)

### Files Changed

| File                           | Change                                                                   |
| ------------------------------ | ------------------------------------------------------------------------ |
| `lib/sandbox-claude-md.ts`     | Add activity journal section, enhance proactive insights section         |
| `lib/sandbox-agent-loop.ts`    | Add post-cycle journal entry instructions to agent system prompt         |
| `lib/proactive-suggestions.ts` | Enhanced daily review task description with pattern detection heuristics |
| `lib/sandbox-orchestrator.ts`  | Create `.agent-journal/` directory on volume initialization              |

### Volume Directory Addition

```
/home/app/
  .agent-journal/           <-- NEW
    activity-log.jsonl      <-- agent maintains after each cycle
    suggestions-log.jsonl   <-- agent maintains during daily reviews
```

### No Orchestrator Logic Changes

All intelligence stays in the sandbox. The orchestrator only creates the
directory; the agent decides what to log and how to use it. This keeps the "thin
orchestrator, smart agent" principle intact.

### Risks and Mitigations

- **Journal growth**: JSONL files grow over time. Mitigation: agent instructions
  include guidance to keep only the last 90 days of entries and archive older
  ones.
- **Agent compliance**: The agent may not always write journal entries
  perfectly. Mitigation: instructions are specific about format but flexible
  about content. The daily review works with whatever data is available.
- **Token cost**: Reading journal files adds to context. Mitigation: agent is
  instructed to read only the last 30 entries (tail of JSONL), not the full
  history.
