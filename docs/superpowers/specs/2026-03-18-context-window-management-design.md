# Context Window Management — Design Spec

**Date**: 2026-03-18 **Status**: Draft **Priority**: P1 (Agentic Loop
Optimization)

## Problem

As agent volumes grow over time — more memories, longer TODO.md, self-modified
CLAUDE.md with added sections, growing activity journals, accumulated ideas and
people files — the agent's context window fills up with low-relevance
information, reducing the turns and work it can do per execution cycle.

### What fills the context today

The agent's context is composed of:

1. **System prompt** — the full CLAUDE.md from the volume (~350 lines initially,
   grows unbounded as the agent self-modifies)
2. **User prompt** — inbox tasks (full email body), full TODO.md, workspace
   snapshot (directory listing)
3. **Conversation turns** — tool calls and results accumulate during the cycle

The Claude Agent SDK compresses prior messages automatically as context
approaches limits, but this only helps with (3). Items (1) and (2) are loaded in
full at cycle start and cannot be compressed — they consume context before the
agent starts working.

### Specific growth vectors

- **CLAUDE.md**: Agent is instructed to add sections for new workflows,
  conventions, and workspace documentation. After months of use, this could grow
  to 1000+ lines.
- **TODO.md**: Includes Active, Completed, and Someday sections. Completed items
  accumulate indefinitely. A power user could have hundreds of completed items.
- **Workspace snapshot**: Currently lists all top-level directories with up to
  10 children each. As agents create more directories and files, this grows.
- **Activity journal**: Agent reads last 30 entries (~30 lines of JSON), but
  individual entries vary in size.
- **Memory files**: Not auto-loaded, but the agent reads them during work. With
  dozens of memory files, the agent may read many irrelevant ones while
  searching for context.

## Solution: Smart Context Assembly

Manage context through a combination of orchestrator-side pre-processing (for
deterministic caps) and agent-side instructions (for intelligent organization).

### Design Principle

Stay aligned with the project's "thin orchestrator, smart agent" philosophy. The
orchestrator applies simple, deterministic caps to prevent worst-case bloat. The
agent handles intelligent organization through updated CLAUDE.md instructions.

## Changes

### 1. TODO.md Pre-Processing (orchestrator-side)

**File**: `lib/sandbox-agent-loop.ts` — `readTodo()` function

Currently `readTodo()` returns the full file. Change it to return only the
**Active** section, capped at 100 lines:

```
async function readTodo() {
  try {
    const raw = await readFile(join(HOME, "TODO.md"), "utf-8");
    // Extract only the Active section, skip Completed and Someday
    const lines = raw.split("\\n");
    const activeLines = [];
    let inActive = false;
    for (const line of lines) {
      if (/^##\\s+Active/i.test(line)) { inActive = true; activeLines.push(line); continue; }
      if (/^##\\s+/.test(line) && inActive) break; // Hit next section
      if (inActive) activeLines.push(line);
    }
    if (activeLines.length === 0) return raw.substring(0, 2000); // fallback
    const result = activeLines.slice(0, 100).join("\\n");
    const truncated = activeLines.length > 100;
    return result + (truncated ? "\\n\\n_(TODO.md truncated — " + activeLines.length + " active items total, showing first 100)_" : "");
  } catch {
    return null;
  }
}
```

**Why orchestrator-side**: This is a deterministic cap that prevents a known
worst case. The agent can still read the full file if needed.

### 2. Workspace Snapshot Caps (orchestrator-side)

**File**: `lib/sandbox-agent-loop.ts` — `snapshotWorkspace()` function

Add caps to prevent the snapshot from growing unbounded:

- Limit to 20 top-level entries (currently unlimited)
- Limit children preview to 5 items per directory (currently 10)
- Cap total snapshot output to 2000 characters

### 3. Memory Index System (agent instructions)

**File**: `lib/sandbox-claude-md.ts` — Memory Organization section

Add instructions for the agent to maintain a `memories/INDEX.md` file:

```markdown
## Memory Organization

Store knowledge in `memories/` as markdown files. Maintain a `memories/INDEX.md`
as a quick-reference index:

### INDEX.md Format

# Memory Index

- **preferences.md** — Communication style, formatting preferences, timezone
- **work.md** — Current employer, role, team, projects
- **family.md** — Family members, birthdays, key relationships

When you create or update a memory file, update INDEX.md too. During work
cycles, read INDEX.md first, then read only the memory files relevant to the
current task. Do NOT read all memory files every cycle.
```

**Why agent-side**: The agent is best positioned to decide which memories are
relevant. The index is a lightweight pointer that helps it make that decision
without reading every file.

### 4. CLAUDE.md Size Management (agent instructions)

**File**: `lib/sandbox-claude-md.ts` — "Updating These Instructions" section

Add guidance to keep CLAUDE.md focused:

```markdown
### Size Management

Keep this CLAUDE.md under ~300 lines. It is loaded as your system prompt on
every cycle — every line here costs context space for actual work.

When this file grows beyond 300 lines:

- Move detailed workflow documentation to `docs/workflows/<name>.md`
- Move detailed data structure docs to `docs/schemas/<name>.md`
- Keep only a brief summary and pointer here
- Example: instead of a 50-line research workflow, write: "Research workflow
  documented in `docs/workflows/research.md`"

The "Workspace Extensions" section should contain only brief one-liners pointing
to detailed docs elsewhere.
```

### 5. Activity Journal Entry Size Cap (agent instructions)

**File**: `lib/sandbox-claude-md.ts` — Activity Journal section

Add a cap on individual journal entries:

```markdown
**Important**: Keep entries concise — each JSON line should be under 500
characters. Use short topic tags, brief summaries, and abbreviated action
descriptions. This log is for pattern detection, not detailed records.
```

### 6. Completed TODO Archival (agent instructions)

**File**: `lib/sandbox-claude-md.ts` — TODO.md Format section

Add instructions to archive completed items:

```markdown
### Archival

When the Completed section exceeds ~30 items, archive older completed items to
`TODO-archive.md` (move them, don't copy). Only the Active section is loaded
into your context automatically — keeping Completed small helps.
```

## Files Changed

| File                        | Change                                                   | Type               |
| --------------------------- | -------------------------------------------------------- | ------------------ |
| `lib/sandbox-agent-loop.ts` | Pre-process TODO.md (active only, 100-line cap)          | Orchestrator       |
| `lib/sandbox-agent-loop.ts` | Cap workspace snapshot (20 dirs, 5 children, 2000 chars) | Orchestrator       |
| `lib/sandbox-claude-md.ts`  | Add memory index instructions                            | Agent instructions |
| `lib/sandbox-claude-md.ts`  | Add CLAUDE.md size management guidance                   | Agent instructions |
| `lib/sandbox-claude-md.ts`  | Add activity journal entry size cap                      | Agent instructions |
| `lib/sandbox-claude-md.ts`  | Add completed TODO archival instructions                 | Agent instructions |
| `PLAN.md`                   | Check off "Context window management" item               | Documentation      |

## What This Does NOT Change

- **System prompt loading**: CLAUDE.md is still loaded in full as the system
  prompt. The size management is advisory — the agent keeps it lean by moving
  detail to docs/.
- **Agent SDK configuration**: No changes to model, max turns, or SDK settings.
- **Database schema**: No schema changes needed.
- **Email handling**: No changes to email flow or sandbox orchestration.

## Risks and Mitigations

| Risk                                               | Mitigation                                                                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Agent ignores size management instructions         | Orchestrator caps (TODO, snapshot) provide deterministic bounds for the largest growth vectors                                    |
| Memory INDEX.md gets out of sync                   | Agent is instructed to update it alongside memory files; worst case, agent reads files directly                                   |
| TODO active-only extraction misses custom sections | Fallback returns first 2000 chars of raw TODO if no Active section found                                                          |
| Existing users with large CLAUDE.md files          | No breaking change — large files still work, just consume more context. Agent will gradually trim on next self-modification cycle |

## Testing

- Verify TODO.md pre-processing extracts only Active section correctly
- Verify fallback when TODO.md has no section headers
- Verify workspace snapshot respects caps
- Verify new CLAUDE.md instructions are well-formed
- Check that existing agent volumes continue to work unchanged
