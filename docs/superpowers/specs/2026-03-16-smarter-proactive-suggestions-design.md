# Smarter Proactive Suggestions — Design Spec

**Date**: 2026-03-16 **Status**: Approved **Priority**: P1 (Agentic Loop
Optimization)

## Problem

Agents currently have a "Proactive Insights" section in their CLAUDE.md with
generic guidance about surfacing stale TODOs and recurring themes. However,
agents lack **historical context** — they cannot see what was discussed in
previous execution cycles, what topics recur across sessions, or how patterns
evolve over time.

The workspace snapshot only shows the current state of files. Without structured
interaction history, agents cannot detect patterns like:

- "You've asked about X three times but never scheduled it"
- "Your TODO has items from 2 weeks ago that haven't moved"
- "You mentioned wanting to track Y — I've noticed this coming up repeatedly"

## Solution: Interaction Journal + Enhanced Proactive Analysis

### Design Principles

- **Agent-side intelligence**: All pattern detection happens inside the sandbox,
  not the orchestrator (consistent with "simple orchestration, smart agents")
- **File-based state**: History lives as plain files on the volume (consistent
  with "the volume IS the brain")
- **Incremental cost**: History journaling adds minimal overhead per cycle (~1
  turn); proactive analysis only runs during scheduled reviews (~3-5 turns)

### Component 1: Interaction Journal

After each execution cycle, the agent appends a one-line JSON entry to
`/home/app/.agent-history/YYYY-MM.jsonl`:

```json
{
  "ts": "2026-03-16T09:00:00Z",
  "trigger": "email",
  "subject": "Research quantum computing",
  "topics": ["quantum computing", "research"],
  "actions": ["web_search", "wrote_memory", "updated_todo"]
}
```

**Fields**:

- `ts`: ISO timestamp
- `trigger`: "email" or "scheduled_task"
- `subject`: Task/email subject (first 200 chars)
- `topics`: Key topics extracted from the interaction (agent's judgment, 1-5
  items)
- `actions`: What the agent did (standardized verbs: web_search, wrote_memory,
  updated_todo, created_file, ran_code, cloned_repo, scheduled_task, etc.)

**Monthly files**: One file per month keeps individual files small. Archival of
old months is deferred to a future enhancement — at typical email volumes (1-10
interactions/day), a month of JSONL entries is <50KB, so growth is manageable
for the foreseeable future.

**Note on workspace snapshot**: The `.agent-history/` directory is a dotfile
directory, so it is excluded from the workspace snapshot (which skips dotfiles
except `.env`). This is intentional — the agent knows about it from CLAUDE.md
instructions, not from the snapshot. This keeps the snapshot focused on
user-visible workspace content.

### Component 2: Enhanced CLAUDE.md Proactive Analysis Protocol

Replace the current generic "Proactive Insights" section with a structured
protocol. The existing schedule management instructions (for
cancelling/rescheduling the "Daily Review & Suggestions" task) are preserved —
only the analysis guidance is enhanced.

#### Analysis Categories

1. **Stale Tasks**: Scan TODO.md for items with dates >7 days old or items
   without dates that have been present for multiple cycles (cross-reference
   with interaction journal)
2. **Recurring Topics**: Read interaction journal, identify topics appearing 3+
   times without a dedicated tracking system (directory, memory file, or script)
3. **Unfollowed Commitments**: Look for patterns where user said they'd do
   something ("I'll", "I need to", "I should") but no follow-up action appeared
   in subsequent journal entries
4. **Workspace Optimization**: Identify repeated action patterns that could
   benefit from scripts, templates, or new directory structures
5. **Memory Freshness**: Flag memory files that haven't been updated in >30 days
   and may contain stale information

#### Output Format

Proactive suggestions should be categorized, actionable, and concise (the
analysis itself should not dominate the turn budget):

```markdown
## Proactive Suggestions

### Needs Attention

- Your TODO item "Call dentist" has been pending since March 1st (15 days)
- You've asked about "stock prices" 4 times — want me to set up a recurring
  tracker?

### Suggestions

- I notice you frequently ask me to summarize web articles. I could create a
  script to streamline this.
- Your memory file about "Project Alpha" hasn't been updated in 6 weeks. Should
  I archive or refresh it?
```

### Component 3: Agent-Loop Prompt Enhancement

Two changes to the agent-loop user prompt:

1. **Post-cycle journaling directive** (appended to the existing post-cycle
   reflection instruction):

```
After completing all work, append an interaction journal entry to /home/app/.agent-history/YYYY-MM.jsonl (using the current year-month). Each entry is a single JSON line: {"ts":"<ISO timestamp>","trigger":"email|scheduled_task","subject":"<task subject, max 200 chars>","topics":["<1-5 key topics>"],"actions":["<what you did>"]}. Use standard action verbs: web_search, wrote_memory, updated_todo, created_file, ran_code, cloned_repo, scheduled_task, sent_response. Append to the file (do not overwrite).
```

2. The proactive analysis protocol is triggered by the CLAUDE.md instructions
   (not the agent-loop prompt), since the agent reads CLAUDE.md at the start of
   each cycle and the protocol is only relevant during scheduled review tasks.

### Component 4: Volume & Directory Initialization

- Add `.agent-history` to `VOLUME_DIRS` in `sandbox-orchestrator.ts` for new
  volume initialization
- Add `.agent-history` to `ensureDirs()` in `sandbox-agent-loop.ts` so existing
  agents get the directory on next boot
- Add `.agent-history/` to the environment section of CLAUDE.md so the agent
  knows about it

**Migration**: Existing agent volumes do not have `.agent-history/`. Both
`VOLUME_DIRS` (orchestrator) and `ensureDirs()` (agent-loop) use `mkdir -p`, so
the directory is created on first execution after deployment. No manual
migration needed.

## Files Changed

| File                          | Change Description                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lib/sandbox-claude-md.ts`    | Add `.agent-history/` to environment section; replace "Proactive Insights" with detailed proactive analysis protocol + interaction journal docs; preserve schedule management instructions |
| `lib/sandbox-agent-loop.ts`   | Add `.agent-history` to `ensureDirs()`; add post-cycle journaling directive to user prompt                                                                                                 |
| `lib/sandbox-orchestrator.ts` | Add `.agent-history` to `VOLUME_DIRS`                                                                                                                                                      |
| `PLAN.md`                     | Check off "Smarter proactive suggestions"                                                                                                                                                  |

## What Does NOT Change

- No database schema changes
- No new API endpoints
- No new dependencies
- No orchestrator-side pattern detection logic
- No changes to email handling or task runner
- Schedule management instructions in CLAUDE.md are preserved

## Risks & Mitigations

| Risk                                       | Mitigation                                                                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Journal files grow large                   | Monthly rotation; at typical volumes (<10/day), monthly files stay <50KB. Archival deferred to future enhancement.                                                                                     |
| Proactive analysis consumes too many turns | Instructions emphasize brevity (~3-5 turns for analysis). Journal is structured JSONL for fast scanning via grep/read. If agent runs out of turns mid-analysis, partial suggestions are still emailed. |
| Agent doesn't write journal consistently   | Instructions are clear with exact format. Worst case is missing entries, not breakage — analysis degrades gracefully with partial data.                                                                |
| Topics extraction is noisy                 | Agent's judgment improves as it learns user patterns. False positives in suggestions are low-cost (user ignores them).                                                                                 |

## Success Criteria

1. Agents write interaction journal entries after each cycle
2. During scheduled reviews, agents produce categorized proactive suggestions
   based on historical patterns
3. Agents detect and surface stale TODO items with specific dates
4. Agents identify recurring topics and suggest dedicated tracking
5. No increase in orchestrator complexity
