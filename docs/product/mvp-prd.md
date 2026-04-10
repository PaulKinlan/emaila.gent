# emaila.gent MVP — Product Requirements Document

## 1. Product Vision & Positioning

**One-liner**: emaila.gent is a personal knowledge base that grows every time
you send an email.

**What it is**: An AI agent with a persistent, evolving workspace. You forward
articles, notes, links, ideas — the agent compiles them into a structured,
interlinked personal wiki. You browse it on a Wikipedia-style dashboard. Over
time, the agent cross-references everything, spots patterns, and builds an
increasingly rich picture of what you know and care about.

**What it is NOT (MVP)**:

- Not an email client or inbox manager
- Not a chatbot with memory bolted on
- Not a Notion/Obsidian competitor (no manual editing required)
- Not trying to be a general-purpose assistant at launch

**Key insight**: The agent builds the knowledge base for itself (crawlable file
system with backlinks and index), and the user gets to see it. The wiki is both
the agent's memory and the user's reading surface.

**Target user**: Knowledge workers, researchers, curious people who consume lots
of content and want it organized without effort. "I read 50 articles a week and
remember none of them."

**Inspiration**:

- [Karpathy's LLM Knowledge Bases](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
  — two-tier `raw/` + compiled wiki architecture, no RAG, just markdown
- [Farza's Farzapedia](https://x.com/FarzaTV/status/2040563939797504467) — 2,500
  diary entries compiled into 400-article personal Wikipedia with backlinks.
  "This Wiki was not built for me! I built it for my agent!"

## 2. Core Interaction Loop

```
Forward email/link/note → Agent ingests → Agent compiles wiki → User browses dashboard
       ↑                                                              |
       └──────────── User asks follow-up question via email ──────────┘
```

**Three surfaces**:

1. **Email** (input) — forward content, ask questions, give instructions
2. **Dashboard** (output) — browse your compiled knowledge base
3. **Agent workspace** (invisible) — `raw/`, `wiki/`, `index.md`, backlinks —
   the user never touches this directly

**What happens when you forward an article**:

1. Email arrives at `research@emaila.gent` (or whatever agent address)
2. Agent saves original to `raw/` (immutable source of truth)
3. Agent reads the article, extracts key concepts, entities, claims
4. Agent updates the wiki: creates/updates topic pages, adds backlinks, updates
   `index.md`
5. Agent replies with a short summary + "Added to your knowledge base: [topics
   updated]"
6. Dashboard reflects the new content immediately

**What happens when you ask a question**:

1. Email arrives: "What do I know about transformer architectures?"
2. Agent reads `index.md`, navigates to relevant wiki pages
3. Agent synthesizes an answer from compiled knowledge
4. Reply email with the answer + links to relevant wiki pages on dashboard

## 3. Onboarding Flow

**Goal**: First value in under 2 minutes. Forward one thing, see it show up.

1. **Sign up** — enter email, receive verification link
2. **Welcome email** — "Forward me anything interesting. I'll build your
   knowledge base."
   - Includes 1-2 example prompts: "Try forwarding an article you read today"
   - Links to the dashboard (empty state)
3. **User forwards first article** — agent processes it
4. **Response email** — summary + "View in your knowledge base →" link to
   dashboard
5. **Dashboard** — shows first wiki article. Empty state replaced with content.
   The "aha."
6. **Second forward** — agent starts cross-referencing. User sees connections
   forming.

**Empty state on dashboard**: Not a blank page. Show:

- "Forward your first article to `[agent]@emaila.gent`"
- Quick examples of what to forward (articles, notes, links, ideas)
- What the knowledge base will look like (screenshot/preview of a populated
  wiki)

## 4. Consumer Dashboard (MVP)

**The dashboard IS the knowledge base viewer.** Not a monitoring tool.

### Pages

**1. Knowledge Base (home / default view)**

- Renders `index.md` as the entry point — a catalog of all articles
- Grouped by topic/category (as organized by the agent)
- Each entry links to its wiki article page
- Shows article count, last updated, recent additions
- Search bar at top

**2. Article Page**

- Renders a single wiki markdown file as HTML
- Backlinks section at bottom: "Referenced by: [other articles]"
- Source link: "Compiled from: [original article/note]"
- Last updated timestamp
- Breadcrumb navigation back to index

**3. Sources**

- List of everything you've forwarded (contents of `raw/`)
- Date received, title/subject, which wiki articles it contributed to
- Simple chronological list

**4. Activity**

- Recent wiki changes (new articles, updated articles, new connections)
- Lightweight — not execution logs, not admin metrics

### What's NOT in MVP dashboard

- Inline editing of wiki articles
- Manual organization / drag-and-drop
- File browser (keep for admin/power users)
- Execution logs (keep for admin dashboard)
- Agent settings / configuration UI
- Multi-agent switching (MVP = one knowledge base agent)

## 5. Agent Knowledge Base Workflow

Changes to `sandbox-claude-md.ts` — new instructions for the knowledge base
compilation pattern.

### Directory structure on agent volume

```
/home/app/
├── raw/                    ← immutable source documents
│   ├── 2026-04-04-transformer-paper.md
│   ├── 2026-04-05-react-server-components.md
│   └── ...
├── wiki/                   ← compiled, interlinked articles
│   ├── index.md            ← catalog of all articles (agent maintains)
│   ├── transformers.md     ← topic page with backlinks
│   ├── react.md
│   ├── people/
│   │   └── andrej-karpathy.md
│   └── ...
├── memories/               ← existing (personal context, not knowledge base)
├── TODO.md                 ← existing
└── ...existing dirs...
```

### Compilation rules for the agent

- `raw/` is append-only. Agent never modifies source files.
- `wiki/` is agent-maintained. User reads, agent writes.
- `index.md` is the master catalog — title, one-line summary, category, date for
  each article.
- Every wiki page includes a `## Backlinks` section listing pages that reference
  it.
- Every wiki page includes a `## Sources` section linking to the `raw/` files it
  was compiled from.
- When a new source arrives, agent updates existing wiki pages if relevant (not
  just creates new ones).
- Agent periodically runs "health checks" — consistency, missing backlinks,
  stale content.

### Markdown conventions (so dashboard can parse)

- Backlinks format: `- [[page-name]] — context sentence`
- Source references: `- [Source title](../raw/filename.md) — date ingested`
- Front matter (optional): `title`, `category`, `updated`, `sources[]`

## 6. Technical Architecture (MVP)

### New routes

- `GET /kb/:agentId` — Knowledge base home (renders index.md)
- `GET /kb/:agentId/:page` — Article page (renders wiki/\*.md)
- `GET /kb/:agentId/sources` — Sources list (reads raw/)
- `GET /kb/:agentId/activity` — Recent changes
- `GET /api/kb/:agentId/search?q=` — Full-text search across wiki/

### How dashboard reads agent files

Two options:

**A. Via sandbox file server** (extend existing)

- Already runs inside the sandbox, serves files over HTTP
- Add routes for wiki rendering (markdown → HTML)
- Pro: reuses existing infra. Con: requires sandbox to be running.

**B. Via volume mount from Deno Deploy** (direct read)

- Deno Sandbox SDK can read volume files without booting the sandbox
- Mount volume read-only, read markdown, render server-side
- Pro: works even when sandbox is cold. Con: may need new SDK patterns.

**Recommendation**: Option B for the dashboard (read-only, always available) +
keep option A for the file browser power-user feature. Users shouldn't have to
wait for a sandbox boot to browse their wiki.

### Markdown rendering

- Already have `marked` as a dependency
- Render wiki markdown to HTML server-side
- Parse backlinks (`[[page-name]]`) into clickable links to
  `/kb/:agentId/page-name`
- Minimal CSS — clean, readable, Wikipedia-inspired

## 7. Out of Scope (MVP)

- Multi-agent (MVP = one knowledge base agent per user)
- PDF/image attachment ingestion (text articles only for MVP)
- Real-time collaboration / sharing
- Mobile app
- API access to knowledge base
- AI-powered search (just full-text for MVP)
- Export / download wiki
- Version history for wiki articles
- Comments / annotations

## Related Issues

- #158 — Consumer dashboard / design system
- #159 — Knowledge base feature (detailed implementation issue)
