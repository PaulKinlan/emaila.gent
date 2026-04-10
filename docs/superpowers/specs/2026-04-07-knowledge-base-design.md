# Searchable Knowledge Base — Design Spec

## Problem

Users forward articles, papers, links, and notes to their agent. Today the agent
stores knowledge as flat files in `memories/` — one markdown file per topic, no
structure, no cross-references, no way to browse. The user has no visibility
into what the agent "knows" beyond reading raw files in the file browser.

What's missing:

- **Structured knowledge**: No wiki-style compilation with backlinks, entity
  pages, or synthesis across sources
- **Browsable dashboard**: No way to view, navigate, or search the agent's
  knowledge from the web
- **Source tracking**: No distinction between original sources (immutable) and
  compiled knowledge (evolving)
- **Cross-references**: No backlink graph connecting related topics

Inspired by
[Karpathy's LLM Knowledge Bases](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
and [Farza's Farzapedia](https://x.com/FarzaTV/status/2040563939797504467) —
compile raw sources into a structured, interlinked wiki that both humans and
agents can navigate. No RAG, no vector DB — just markdown at personal scale.

## Design

### Approach: Three-Tier Volume Structure + Dashboard Viewer

Add two new directories to each agent's volume (`raw/` and `wiki/`) alongside
the existing `memories/`. The agent compiles forwarded content into wiki
articles with backlinks. A new dashboard section renders the wiki as a
browsable, searchable knowledge base.

This approach was chosen because:

- **Coexist with memories/** — `memories/` stores personal context about the
  user (preferences, relationships, work details). `wiki/` stores compiled
  knowledge from external sources. Different input triggers, different purposes,
  no migration needed.
- **No RAG/vector DB** — At personal scale (hundreds of articles), an `index.md`
  catalog + LLM navigation works better than embedding search. Karpathy and
  Farza both validated this.
- **Thin orchestrator** — All compilation intelligence lives in the sandbox
  (CLAUDE.md instructions). The orchestrator only reads files and renders HTML.

### Components

#### 1. Volume Directory Structure

Two new directories added to `VOLUME_DIRS` in `sandbox-orchestrator.ts`:

```
raw/       — Immutable source documents (forwarded articles, fetched URLs, PDFs)
wiki/      — Compiled, interlinked articles with backlinks and cross-references
```

Relationship to existing directories:

| Directory   | Purpose                         | Input trigger                  |
| ----------- | ------------------------------- | ------------------------------ |
| `memories/` | Personal context about the user | User tells agent about self    |
| `wiki/`     | Compiled knowledge from sources | User forwards external content |
| `people/`   | Relationship directory          | User mentions a person         |
| `ideas/`    | Explicitly captured ideas       | User says "save this idea"     |
| `raw/`      | Original source material        | Auto-saved during ingestion    |

#### 2. Raw Source Format

When the agent receives forwarded content:

**Filename**: `raw/YYYY-MM-DD-slug.md`

```markdown
---
source: https://arxiv.org/abs/1706.03762
title: Attention Is All You Need
ingested: 2026-04-07
from: vivian@example.com
subject: FW: Check out this paper
---

[Full article content as markdown, fetched via WebFetch if URL]
```

Files in `raw/` are **never modified** after creation — they're the immutable
source of truth.

#### 3. Wiki Article Format

**Filename**: `wiki/topic-slug.md` (subdirectories allowed:
`wiki/ai/transformers.md`)

```markdown
# Transformer Architecture

Self-attention mechanisms, encoder-decoder structure, and key innovations...

## Core Mechanism: Self-Attention

[Compiled content with synthesis across multiple sources]

The decoder-only variant has become dominant. See [[scaling-laws]] for why scale
matters more than architecture details at the frontier.

## Sources

- [Attention Is All You Need](../raw/2026-04-07-attention-paper.md) — ingested
  2026-04-07
- [The Illustrated Transformer](../raw/2026-04-05-illustrated-transformer.md) —
  ingested 2026-04-05

## Backlinks

- [[RLHF-and-constitutional-ai]] — references transformers as base architecture
- [[GPT]] — decoder-only transformer variant
```

Key conventions:

- **`[[page-name]]`** — cross-reference to another wiki article. Maps to
  filename without `.md` extension. The dashboard parses these into clickable
  links.
- **`## Sources`** section — links to files in `raw/` using relative paths
- **`## Backlinks`** section — maintained by the agent, lists articles that
  reference this one

#### 4. Index File (`wiki/index.md`)

The master catalog maintained by the agent:

```markdown
# Knowledge Base Index

## AI & ML

- [Transformer Architecture](transformer-architecture.md) — Self-attention,
  encoder-decoder, modern variants (Updated: 2026-04-07)
- [RLHF and Constitutional AI](rlhf-and-constitutional-ai.md) — Reward modeling
  and alignment approaches (Updated: 2026-04-05)
- [Scaling Laws](scaling-laws.md) — Compute-optimal training and emergent
  capabilities (Updated: 2026-04-03)

## Programming

- [Deno Sandbox Architecture](deno-sandbox-architecture.md) — V8 isolates,
  persistent volumes (Updated: 2026-04-06)

## People

- [Andrej Karpathy](andrej-karpathy.md) — Tesla AI, OpenAI, LLM Knowledge Bases
  (Updated: 2026-04-02)
```

The agent organizes articles into categories and maintains one-line summaries.
Categories emerge from content — they aren't predefined.

#### 5. Compilation Workflow (CLAUDE.md Instructions)

When the agent receives forwarded content:

1. Save original to `raw/YYYY-MM-DD-slug.md` with metadata frontmatter
2. If the source includes a URL, fetch full content via WebFetch
3. Read `wiki/index.md` to find related existing articles
4. Create new wiki pages or **update existing ones** — a single source can touch
   multiple articles (entity pages, concept pages, comparison updates)
5. Add `[[backlinks]]` in both directions — new article links to existing ones,
   existing ones updated to link back
6. Update `wiki/index.md` with new/modified entries
7. Reply with a summary of what was compiled + list of wiki topics
   created/updated

#### 6. Lint/Maintenance Pass

A periodic task (weekly, via scheduled task) where the agent:

1. Checks every wiki page's backlinks for broken references
2. Scans for orphaned pages (not in index.md or linked from anywhere)
3. Looks for contradictions between related pages
4. Checks `raw/` for sources never compiled into any wiki page
5. Updates index.md if any wiki pages were added/removed outside normal flow

This is purely agent-side intelligence — no orchestrator code needed.

#### 7. Knowledge Base Viewer (Standalone at `/kb`)

The KB ships as a standalone feature at `/kb` first — separate from the existing
dashboard. Once we're happy with the feature, we'll integrate it into a
redesigned dashboard later.

New routes in `main.ts`:

| Route                         | Page                                                |
| ----------------------------- | --------------------------------------------------- |
| `GET /kb`                     | Agent picker (redirects to default agent if only 1) |
| `GET /kb/:agentId`            | KB home — renders `wiki/index.md` as article list   |
| `GET /kb/:agentId/article/*`  | Article page — renders a wiki markdown file         |
| `GET /kb/:agentId/sources`    | Sources list — `raw/` directory listing             |
| `GET /api/kb/:agentId/search` | Search endpoint — filters index.md by query         |

**KB Home** (`/kb/:agentId`):

- Agent selector dropdown
- Search bar (searches article titles and summaries from index.md)
- Stats row: article count, source count, category count, cross-link count
- Category sidebar (parsed from index.md groupings)
- Article cards with title, summary, category badge, source count, backlink
  count, recency

**Article Page** (`/kb/:agentId/article/*`):

- Breadcrumb: KB Home > Category > Article Title
- Rendered markdown body with `[[wiki-links]]` converted to clickable links
- Sources sidebar (original raw materials with domain and ingest date)
- Backlinks sidebar (articles that link to this one)
- Last updated timestamp

**Sources Page** (`/kb/:agentId/sources`):

- Chronological list of everything in `raw/`
- Filename, source URL, ingest date, file size

**Navigation**: Add "Knowledge Base" link to `buildNav()` in `pages.ts`. This
links to `/kb` as a standalone section. Dashboard integration happens in a later
phase with a full dashboard redesign.

#### 8. How the Dashboard Reads Volume Files

Reuse the running sandbox when available, boot an ephemeral one when not.

New function in `sandbox-orchestrator.ts`:

`readVolumeFiles(agent, paths[])` → `Map<path, content>`

- If the agent's sandbox is already warm (worker healthy), connect and read
  files — near-instant
- If cold, create an ephemeral sandbox with short timeout (~2 min), read files,
  disconnect
- Batch all reads for a single page into one call to avoid multiple connections
- Apply path allowlisting: only `wiki/` and `raw/` readable through KB routes

Companion function:

`listVolumeDirectory(agent, dirPath)` → `Array<{name, isDir, size, mtime}>`

For listing raw/ contents and wiki/ structure.

#### 9. Markdown Rendering

Reuse the existing `marked` dependency (v15, already used in email-handler.ts).

New utility: `renderWikiMarkdown(markdown, agentId)` in `pages.ts`:

1. Pre-process: convert `[[page-name]]` →
   `[page-name](/kb/${agentId}/article/page-name)`
2. Run `marked.parse()`
3. Apply article-specific CSS classes

#### 10. Search (MVP)

Client-side search over `wiki/index.md` content. The
`/api/kb/:agentId/search?q=` endpoint reads index.md, filters entries matching
the query string against titles and summaries, returns JSON results. Simple and
sufficient at personal scale.

Future enhancement: agent maintains `wiki/search-index.json` with extracted
keywords and content snippets for richer full-text search.

## Files Changed

| File                          | Change                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/sandbox-orchestrator.ts` | Add `raw`, `wiki` to `VOLUME_DIRS`. Add `readVolumeFiles()` and `listVolumeDirectory()`                                                                                |
| `lib/sandbox-claude-md.ts`    | Add `raw/`, `wiki/` to environment listing. Add "Knowledge Base" section with ingestion workflow, wiki format, index maintenance, cross-referencing, lint instructions |
| `lib/pages.ts`                | Add `knowledgeBaseHome()`, `knowledgeBaseArticle()`, `knowledgeBaseSources()`, `renderWikiMarkdown()`. Add KB CSS. Add "Knowledge Base" to `buildNav()`                |
| `main.ts`                     | Add routes: `/kb`, `/kb/:agentId`, `/kb/:agentId/article/*`, `/kb/:agentId/sources`, `/api/kb/:agentId/search`                                                         |
| `CLAUDE.md`                   | Document new routes and KB feature in project docs                                                                                                                     |

## Volume Directory Addition

```
/home/app/
├── CLAUDE.md
├── TODO.md
├── memories/          ← unchanged (personal context)
├── ideas/             ← unchanged
├── people/            ← unchanged
├── raw/               ← NEW: immutable source documents
│   ├── 2026-04-07-attention-paper.md
│   └── 2026-04-05-illustrated-transformer.md
├── wiki/              ← NEW: compiled knowledge articles
│   ├── index.md       ← master catalog
│   ├── transformer-architecture.md
│   ├── scaling-laws.md
│   └── rlhf-and-constitutional-ai.md
├── repos/
├── workspace/
├── scripts/
└── ...
```

## Phased Delivery

**Phase 1 — Standalone KB** (ships first):

- Volume directories (`raw/`, `wiki/`)
- CLAUDE.md ingestion + compilation instructions
- Standalone `/kb` routes: home, article, sources pages
- `readVolumeFiles()` for sandbox file access
- Wiki markdown rendering with `[[backlink]]` support
- Nav link to `/kb` from existing pages

**Phase 2 — Search + Polish**:

- Search endpoint and search UI
- Lint/maintenance scheduled task
- Empty state + onboarding ("Forward your first article to
  research@emaila.gent")
- Activity feed (recent wiki changes)

**Phase 2.5 — Additional Input Channels**:

- Browser extension (Chrome) for one-click save + highlight clipping
- Twitter/X bookmark auto-import
- Mobile share sheet integration (share → agent email)
- RSS feed subscriptions (agent auto-ingests)

**Phase 3 — Dashboard Integration**:

- Redesign dashboard to incorporate KB as a first-class section
- Unified navigation between dashboard views and KB
- PDF text extraction for forwarded attachments
- "View in your knowledge base" links in reply emails
- Agent-maintained `wiki/search-index.json` for richer search
- `log.md` chronological append-only record (Karpathy's second special file)

## Risks and Mitigations

| Risk                                                                                          | Mitigation                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cold-start latency** — booting ephemeral sandbox takes 5-10s for users with no warm sandbox | If worker is healthy, reads are instant. For cold starts, stream page shell immediately while content loads. Browser caching with `Cache-Control` headers prevents redundant reads. |
| **Agent format compliance** — agent may not perfectly follow wiki conventions                 | Instructions are specific but the dashboard rendering is forgiving — any valid markdown renders fine, backlink parsing is an enhancement layer. Weekly lint pass catches drift.     |
| **Volume size** — wiki could grow large                                                       | At personal scale (hundreds of articles), a markdown wiki is tiny — well under 10MB on a 1GB volume. Not a concern for MVP.                                                         |
| **Backlink consistency** — agent may forget to update bidirectional links                     | Weekly lint pass detects and fixes broken backlinks. Dashboard could also compute backlinks dynamically by scanning all wiki files.                                                 |
| **Existing user impact** — adding directories to existing volumes                             | `ensureDirectories()` uses `mkdir -p` (idempotent). Existing `memories/` untouched. New CLAUDE.md sections are additive.                                                            |

## Open Questions for Discussion

These were discussed during design and have recommended answers, but are worth
reviewing with the team:

### 1. Should `wiki/` coexist with or replace `memories/`?

**Recommendation: Coexist.** The distinction maps to different input signals:

| Signal                            | Directory        | Example                              |
| --------------------------------- | ---------------- | ------------------------------------ |
| User tells agent about themselves | `memories/`      | "Remember I prefer morning meetings" |
| User forwards external content    | `raw/` → `wiki/` | FW: article about transformers       |
| User asks for research            | `wiki/`          | "Research quantum computing"         |

The agent doesn't need perfect classification — forwarded emails have FW:/Fwd:
headers, links are obviously external, and conversational emails about the user
are clearly personal. The gray area is small, and the weekly lint pass can catch
misfilings.

**Question for Paul**: Does this feel right, or should the agent have more
explicit rules for when something is a "memory" vs "knowledge"? Would users be
confused by the distinction?

### 2. How should the dashboard read files from agent volumes?

**Recommendation: Reuse running sandbox, boot ephemeral one if cold.** The Deno
Sandbox SDK requires a running sandbox to access volume files — no direct volume
read API.

The alternatives considered:

- **Extend file server** (rejected) — requires sandbox to be running, doesn't
  integrate with dashboard styling, adds proxy complexity
- **Cache wiki to PostgreSQL** (rejected) — adds DB storage, sync complexity,
  staleness issues. Violates "volume is the brain" principle.

**Question for Paul**: Is there a lighter-weight way to read volume files
without booting a full sandbox? Does the Deno Sandbox SDK support any
volume-read API we're not using? The ephemeral sandbox approach works but adds
latency for users with cold sandboxes.

### 3. What scope for MVP?

**Recommendation: Read-only viewer + search.** No editing from the dashboard —
users "edit" by emailing the agent. This matches the "email in, dashboard out"
principle and ships fastest.

**Question for Paul**: Are there use cases where users need to directly edit
wiki articles from the dashboard? Or is "email the agent to update knowledge"
sufficient for v1?

### 4. Should the knowledge base integrate with the smart routing feature (#162)?

If smart routing is built, a user could email `agent@emaila.gent` with a
forwarded article and the router could automatically dispatch it to
`research@emaila.gent` for knowledge base compilation.

**Question for Paul**: Should we design the KB assuming single-agent usage (most
users just use the default agent) or multi-agent (dedicated research agent for
KB)? This affects the CLAUDE.md instructions and the dashboard navigation.

## Future Input Channels

Email forwarding is the MVP input method — zero friction, works on any device.
But other ingestion channels could expand the knowledge base over time:

| Channel                    | How it works                              | Friction level              |
| -------------------------- | ----------------------------------------- | --------------------------- |
| **Email forwarding** (MVP) | Forward articles/newsletters to agent     | Low — works everywhere      |
| **Browser extension**      | One-click save from Chrome/Firefox/Safari | Lowest — highlight + clip   |
| **Twitter/X bookmarks**    | Auto-import bookmarked tweets/threads     | Passive — just bookmark     |
| **Mobile share sheet**     | Share from any app → agent email          | Low — native OS integration |
| **RSS feeds**              | Agent subscribes to feeds, auto-ingests   | Passive — set and forget    |
| **Kindle/Readwise**        | Import highlights and annotations         | Batch — periodic sync       |
| **File upload**            | Drag-and-drop PDFs/docs in dashboard      | Medium — requires dashboard |

The browser extension is likely the highest-impact addition after email — it
enables highlighting specific passages and saving them with context (source URL,
selection text, user note). This pairs naturally with the `raw/` → `wiki/`
compilation pipeline.

These are all Phase 3+ features. The architecture supports them because they all
produce the same output: content saved to `raw/` that triggers compilation into
`wiki/`.

## Related

- #159 (Knowledge base: auto-compiled wiki from forwarded emails and sources)
- #158 (Consumer dashboard — same initiative)
- #162 (Smart routing: single inbox with auto-dispatch)
- `lib/sandbox-claude-md.ts` — agent instructions
- `lib/sandbox-orchestrator.ts` — sandbox lifecycle
- `lib/pages.ts` — dashboard pages
- `lib/sandbox-file-server.ts` — existing file browser (reference for file
  access patterns)
