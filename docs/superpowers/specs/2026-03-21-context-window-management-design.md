# Context Window Management — Design Spec

## Problem

As agent volumes grow over time, three sources of unbounded context consumption
degrade agent performance:

1. **TODO.md** — Completed and someday items accumulate, consuming tokens for
   content the agent doesn't need during active work.
2. **Workspace snapshot** — No caps on directory count or children per
   directory. Agents that create many custom directories generate large
   snapshots.
3. **CLAUDE.md** — The agent's self-modifying instruction file grows as it adds
   workflow sections and workspace extensions with no size guidance.
4. **Memories** — No indexing strategy; agents may load all memory files into
   context when only a subset is relevant.

## Design Philosophy

Two-pronged approach aligned with the "thin orchestrator, smart agent"
principle:

1. **Orchestrator-side (deterministic)**: Apply hard caps in
   `sandbox-agent-loop.ts` to prevent worst-case context blowup. These are
   mechanical transformations that don't require intelligence.
2. **Agent-side (intelligent)**: Update CLAUDE.md instructions in
   `sandbox-claude-md.ts` to teach the agent self-management strategies for
   keeping its workspace lean.

## Orchestrator-Side Changes

### 1. TODO.md Pre-Processing (`readTodo()`)

**Current**: Reads and returns the full `TODO.md` content.

**New**: Extract only the `## Active` section (the items the agent needs to act
on). Fall back to the full content (capped) if no section headers exist.

```
function preprocessTodo(raw):
  if raw has "## Active" header:
    extract text from "## Active" to the next "##" header (or EOF)
    cap at MAX_TODO_ACTIVE_LINES (100 lines)
    append note: "(Completed/Someday sections omitted — read TODO.md directly if needed)"
  else:
    return raw capped at MAX_TODO_RAW_CHARS (3000 chars)
```

**Constants**:

- `MAX_TODO_ACTIVE_LINES = 100`
- `MAX_TODO_RAW_CHARS = 3000`

### 2. Workspace Snapshot Caps (`snapshotWorkspace()`)

**Current**: Lists all non-hidden top-level directories with up to 10 children
each.

**New**: Apply hard caps to prevent unbounded growth.

**Constants**:

- `MAX_SNAPSHOT_DIRS = 20` — Only show first 20 top-level entries
- `MAX_CHILDREN_PER_DIR = 5` — Only show first 5 children per directory
- `MAX_SNAPSHOT_CHARS = 2000` — Hard character cap on total snapshot output

When caps are hit, append a note: "(N more directories not shown — use Glob to
explore)"

### 3. CLAUDE.md Size Cap (`readSystemPrompt()`)

**Current**: Reads and returns the full CLAUDE.md content.

**New**: If CLAUDE.md exceeds `MAX_SYSTEM_PROMPT_CHARS`, truncate and append a
note directing the agent to read the full file if needed.

**Constants**:

- `MAX_SYSTEM_PROMPT_CHARS = 12000` — Approximately 3000 tokens

```
function readSystemPrompt():
  raw = readFile("CLAUDE.md")
  if raw.length > MAX_SYSTEM_PROMPT_CHARS:
    truncated = raw.substring(0, MAX_SYSTEM_PROMPT_CHARS)
    // Cut at last complete line
    truncated = truncated.substring(0, truncated.lastIndexOf("\n"))
    return truncated + "\n\n---\n(CLAUDE.md truncated at " + MAX_SYSTEM_PROMPT_CHARS +
      " chars. Read the full file with the Read tool if you need sections beyond this point.)"
  return raw
```

## Agent-Side Changes (CLAUDE.md Template)

### 1. Memory Index System

Add guidance to `sandbox-claude-md.ts` instructing the agent to maintain
`memories/INDEX.md` — a brief directory of what each memory file contains.

```markdown
## Memory Organization

...existing content...

### Memory Index

Maintain `memories/INDEX.md` as a brief directory of your memory files:
```

- preferences.md — Communication style, formatting, timezone
- work.md — Current employer, role, active projects
- family.md — Family members, important dates

```
When you need to recall context, read INDEX.md first, then selectively load
only the relevant files. This prevents loading all memories into context.
Update INDEX.md whenever you create, rename, or significantly change a
memory file.
```

### 2. TODO Archival Instructions

Add guidance for the agent to periodically archive completed items:

```markdown
### TODO Archival

When `TODO.md` has more than ~30 completed items in the `## Completed` section,
archive them to `TODO-archive.md` (append with a date header). Keep only the
most recent ~5 completed items in TODO.md for recent context.
```

### 3. CLAUDE.md Size Management

Add guidance for the agent to keep its instruction file manageable:

```markdown
### Keeping This File Manageable

This file is loaded as your system prompt each cycle. To keep context focused:

- Target ~200-300 lines for this file
- When a workflow section grows beyond ~20 lines, extract the details to a
  separate file (e.g., `workflows/research-process.md`) and keep a brief
  summary + pointer here
- Periodically review and prune sections that are no longer relevant
```

## Files Changed

| File                        | Change                                                                      |
| --------------------------- | --------------------------------------------------------------------------- |
| `lib/sandbox-agent-loop.ts` | Add `preprocessTodo()`, cap `snapshotWorkspace()`, cap `readSystemPrompt()` |
| `lib/sandbox-claude-md.ts`  | Add memory index, TODO archival, and CLAUDE.md size management guidance     |

## Testing

- Verify TODO.md pre-processing extracts only Active section correctly
- Verify fallback when TODO.md has no section headers (returns raw capped)
- Verify workspace snapshot respects directory and character caps
- Verify CLAUDE.md truncation with note when oversized
- Verify existing agent volumes continue to work unchanged (no breaking changes)

## Non-Goals

- Not implementing automated summarization (that's a separate feature)
- Not changing memory file format or structure
- Not adding new database tables or columns
