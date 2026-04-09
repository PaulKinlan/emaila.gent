# Knowledge Base — Implementation Spec

Relates to [#159](https://github.com/PaulKinlan/emaila.gent/issues/159). Updates
and replaces the earlier design spec (`2026-04-07-knowledge-base-design.md`)
with implementation decisions made from Paul's feedback and adversarial review.

## Guiding Principle

> "The memory artifact is explicit and navigable... you can see exactly what the
> AI does and does not know." — Karpathy on Farzapedia

The knowledge base is **markdown files on the volume**. Readable by the agent,
readable by the user, portable, not locked in any database or rendered cache.
The viewer is just a nice way to browse what's already there.

## Key Decision: Wiki Server Inside the Sandbox

The wiki is served by a lightweight HTTP server (`wiki-server.mjs`) running
inside the agent's sandbox — the same pattern as the existing file browser. When
a user clicks "Knowledge" in the nav:

1. Boot/connect to the agent's sandbox (reuses existing `getOrCreateSandbox`)
2. Start `wiki-server.mjs` — renders markdown from `wiki/` with nice typography
3. `sandbox.exposeHttp()` returns a URL
4. User browses the wiki directly — all subsequent page loads go to the sandbox

No pre-rendered HTML. No build step. No DB content storage. No
`readVolumeFiles()`. The markdown files are the product. The server renders them
live.

### Why This Approach

- **Markdown is the artifact** — aligns with Karpathy's principle: explicit,
  navigable, yours, in universal format. Not hidden behind a build pipeline.
- **Same proven pattern** — the file browser (`sandbox-file-server.ts`) already
  does exactly this. Wiki server is a prettier version for markdown.
- **No volume mount conflicts** — doesn't create ephemeral sandboxes. Uses the
  existing sandbox lifecycle with proper locking.
- **No per-request orchestrator reads** — once the sandbox is up, all page
  navigation goes directly to the wiki server. No lock contention.
- **Clean upgrade to sharing** — Phase 3 can deploy the wiki as a static Deno
  Deploy app for public access.

### Trade-offs

- **Cold-start latency**: First visit requires sandbox boot (5-10s if cold).
  Same trade-off as the file browser. Subsequent navigation is instant.
- **Requires warm sandbox**: If the sandbox times out while browsing, the next
  click requires a reconnect. The wiki server extends the sandbox timeout via
  activity, same as the worker heartbeat.

## Architecture

```
User forwards article to research@emaila.gent
        │
        ▼
Agent wakes up, processes email
        │
        ├── 1. Save source to raw/YYYY-MM-DD-slug.md (immutable)
        ├── 2. Compile/update wiki articles in wiki/ (with [[backlinks]])
        ├── 3. Update wiki/index.md catalog
        └── 4. Reply with summary of what was compiled

User visits emaila.gent/knowledge
        │
        ├── Session auth check (same as dashboard)
        ├── Verify user owns the agent
        ├── Boot/connect agent's sandbox (existing getOrCreateSandbox)
        ├── Start wiki-server.mjs if not running
        ├── sandbox.exposeHttp() → get URL
        └── Redirect/proxy to wiki server
                │
                ▼
Wiki server (inside sandbox)
        │
        ├── Reads wiki/*.md files directly from volume
        ├── Renders markdown → HTML with [[backlink]] resolution
        ├── Serves index, articles, sources, search
        └── Stays alive while user browses (idle timeout: 15 min)
```

## Volume Directory Structure

Two new directories added to `VOLUME_DIRS` in `sandbox-orchestrator.ts`:

```
/home/app/
├── raw/               ← NEW: immutable source documents
│   ├── 2026-04-08-attention-paper.md
│   └── 2026-04-07-illustrated-transformer.md
├── wiki/              ← NEW: compiled markdown articles
│   ├── index.md       ← master catalog (agent-maintained)
│   ├── transformer-architecture.md
│   ├── scaling-laws.md
│   └── ai/
│       └── rlhf.md    ← subdirectories allowed
├── memories/          ← unchanged (personal context)
├── ideas/             ← unchanged
├── people/            ← unchanged
└── ...
```

### Relationship Between Directories

| Directory   | Purpose                         | Input trigger               |
| ----------- | ------------------------------- | --------------------------- |
| `memories/` | Personal context about the user | User tells agent about self |
| `raw/`      | Original source material        | Auto-saved during ingestion |
| `wiki/`     | Compiled knowledge from sources | Forwarded content, research |
| `people/`   | Relationship directory          | User mentions a person      |
| `ideas/`    | Explicitly captured ideas       | User says "save this idea"  |

`memories/` and `wiki/` coexist. `memories/` = personal context ("I prefer
morning meetings"). `wiki/` = compiled knowledge from external sources
(forwarded articles, research). Different input triggers, different purposes.

## File Formats

### Raw Source (`raw/YYYY-MM-DD-slug.md`)

```markdown
---
source: https://arxiv.org/abs/1706.03762
title: Attention Is All You Need
ingested: 2026-04-08
from: vivian@example.com
subject: "FW: Check out this paper"
---

[Full article content as markdown, fetched via WebFetch if URL]
```

Files in `raw/` are never modified after creation — immutable source of truth.

### Wiki Article (`wiki/topic-slug.md`)

```markdown
# Transformer Architecture

Self-attention mechanisms, encoder-decoder structure, and key innovations.

The decoder-only variant has become dominant. See [[scaling-laws]] for why scale
matters more than architecture details at the frontier.

## Sources

- [Attention Is All You Need](../raw/2026-04-08-attention-paper.md) — ingested
  2026-04-08
- [The Illustrated Transformer](../raw/2026-04-07-illustrated-transformer.md) —
  ingested 2026-04-07

## Backlinks

- [[rlhf-and-constitutional-ai]] — references transformers as base architecture
- [[gpt]] — decoder-only transformer variant
```

Conventions:

- **`[[page-name]]`** — cross-reference to another wiki article. Maps to
  filename without `.md`. Subdirectories use `[[subdir/page-name]]`.
- **`## Sources`** — links to `raw/` files using relative paths.
- **`## Backlinks`** — maintained by the agent, lists articles that reference
  this one. Updated bidirectionally when new articles are created.

### Wiki Index (`wiki/index.md`)

```markdown
# Knowledge Base Index

## AI & ML

- [Transformer Architecture](transformer-architecture.md) — Self-attention,
  encoder-decoder, modern variants (Updated: 2026-04-08)
- [Scaling Laws](scaling-laws.md) — Compute-optimal training and emergent
  capabilities (Updated: 2026-04-06)

## Programming

- [Deno Sandbox Architecture](deno-sandbox-architecture.md) — V8 isolates,
  persistent volumes (Updated: 2026-04-07)
```

Agent organizes articles into categories. Categories emerge from content — not
predefined. One-line summary per article with last updated date.

## Wiki Server (`wiki-server.mjs`)

Runs inside the sandbox, same pattern as `file-server.mjs`. Source lives in a
new `lib/sandbox-wiki-server.ts` file, exported as a string constant
(`WIKI_SERVER_SOURCE`).

### What It Does

- Serves `wiki/` markdown files rendered as HTML
- Resolves `[[backlinks]]` to clickable links
- Renders `wiki/index.md` as the home page with categories and article cards
- Falls back to scanning `wiki/*.md` for titles if `index.md` is missing or
  unparseable (resilience against agent formatting drift)
- Lists `raw/` directory as a sources page
- Provides a search endpoint over article titles and summaries
- Token-based auth (same approach as file-server.mjs)
- Auto-exits after 15 minutes of inactivity

### Routes (Inside Wiki Server)

| Route                        | What it serves                                                 |
| ---------------------------- | -------------------------------------------------------------- |
| `GET /`                      | Wiki home — renders `index.md` as article list with categories |
| `GET /article/:slug`         | Article page — renders `wiki/{slug}.md` with backlinks sidebar |
| `GET /article/:subdir/:slug` | Nested article — renders `wiki/{subdir}/{slug}.md`             |
| `GET /sources`               | Chronological list of `raw/` files with metadata               |
| `GET /search?q=`             | Search over article titles and content from `index.md`         |
| `GET /raw/:filename`         | View a raw source file (rendered markdown)                     |

### Markdown Rendering

The wiki server renders markdown to HTML using `marked` (added to the agent's
`package.json`). Additional processing:

1. **Backlink resolution**: `[[page-name]]` →
   `<a href="/article/page-name">page-name</a>`. Always use absolute paths from
   the wiki root (`/article/ai/rlhf`, not `../ai/rlhf`) to avoid broken relative
   links across directory depths.
2. **Source links**: Relative paths to `raw/` → links to `/raw/filename`
3. **Backlink sidebar**: Parse `## Backlinks` section into a sidebar component
4. **Sources sidebar**: Parse `## Sources` section into a sidebar component

### Template & Styling

Wikipedia-style layout with design system from #158 (Radix color scales, Geist
fonts). The template is embedded in the wiki-server source code:

- Clean typography optimized for reading
- Article title + content area
- Backlinks sidebar (articles that reference this one)
- Sources sidebar (raw materials this article was compiled from)
- Category navigation (parsed from index.md)
- Search bar
- Breadcrumbs: Home > Category > Article

### Security

- **Token-based auth**: Same approach as file-server.mjs. Token passed via query
  param on first request, stored in HttpOnly cookie.
- **Path traversal prevention**: Resolve all paths with `path.resolve()`, verify
  they start with `/home/app/wiki/` or `/home/app/raw/`. Reject `..`, null
  bytes, and absolute paths before resolution.
- **Blocked paths**: Same `BLOCKED_PREFIXES` as file-server (`.env`, `.ssh`,
  `.mail`, `queue`, etc.)
- **Content-Security-Policy**: `default-src 'none'; style-src 'unsafe-inline'`
- **Cache-Control**: `private, max-age=300, stale-while-revalidate=3600` on
  rendered pages. Content is user-specific and changes infrequently.

## CLAUDE.md Changes (`sandbox-claude-md.ts`)

Add to the environment listing:

```
- **Raw Sources**: `${USER_HOME}/raw/`
- **Knowledge Base (wiki)**: `${USER_HOME}/wiki/`
```

Add a new "Knowledge Base" section to the agent instructions:

### Knowledge Base Workflow

When the agent receives forwarded content (FW:/Fwd: prefix, contains URLs, or
user explicitly says to save/research something):

1. **Save source**: Write original to `raw/YYYY-MM-DD-slug.md` with frontmatter
   (source URL, title, ingest date, sender email, subject line). If the source
   includes a URL, fetch full content via WebFetch.
2. **Read index**: Check `wiki/index.md` for related existing articles.
3. **Compile**: Create new wiki pages or update existing ones. A single source
   can touch multiple articles (entity pages, concept pages, comparisons).
4. **Cross-reference**: Add `[[backlinks]]` in both directions — new article
   links to existing ones, existing ones updated to link back.
5. **Update index**: Add/update entries in `wiki/index.md` with category,
   summary, and date.
6. **Reply**: Summarize what was compiled and which wiki topics were
   created/updated.

### Compilation Guidelines

- One article per distinct topic. Merge information from multiple sources into
  the same article when they cover the same topic.
- Create entity pages for people, companies, and projects that appear across
  multiple sources.
- Subdirectories in `wiki/` are allowed for organization (e.g., `wiki/ai/`,
  `wiki/people/`). Reflect the structure in `index.md`.
- Keep articles concise and synthesized — not just summaries of individual
  sources, but knowledge that connects across sources.
- The `## Sources` section links to `raw/` files. The `## Backlinks` section
  lists articles that reference the current article.

## Orchestrator Changes (`sandbox-orchestrator.ts`)

### Volume Directories

Add `raw` and `wiki` to `VOLUME_DIRS`. (Not `wiki-build` — no pre-rendering.)

### Exposing the Wiki Server

New function: `exposeSandboxWikiServer(agent, user)`

Follows the same pattern as `exposeSandboxFileBrowser()`:

1. Acquire interactive sandbox lock (same lock as SSH/browse — avoids blocking
   behind agent executions)
2. `getOrCreateSandbox()` — boot or connect to existing sandbox
3. Check if wiki-server.mjs is already running (PID file or process check)
4. If not running: write wiki-server.mjs to `/opt/agent/`, start it
5. `sandbox.exposeHttp(8081)` — use port 8081 (file server uses 8080)
6. Return `{ url, hostname }` with auth token in query param
7. Disconnect sandbox connection (server keeps running independently)

### Agent Ownership Validation

Every `/knowledge` route must verify `agent.user_id === session.user_id` before
proceeding. Same pattern as SSH and file browser routes.

## Routes (Main App — `main.ts`)

| Route                          | What it does                                                        |
| ------------------------------ | ------------------------------------------------------------------- |
| `GET /knowledge`               | Agent picker. Redirects to default agent if user has only one.      |
| `GET /knowledge/:agentId`      | Verify ownership → expose wiki server → redirect to wiki server URL |
| `POST /api/knowledge/:agentId` | API endpoint to boot wiki server, returns `{ url }` (for AJAX)      |

The main app routes are thin — they just boot the wiki server and redirect. All
actual content serving happens inside the sandbox.

### Empty State

When `wiki/index.md` doesn't exist (checked by the wiki server):

- Friendly onboarding message explaining how to use the knowledge base
- "Forward an article to {agent-address} to get started"
- Example of what a compiled KB looks like

### Navigation

Add "Knowledge" link to `buildNav()` in `pages.ts`, pointing to `/knowledge`.

## Files Changed

| File                                    | Change                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `lib/sandbox-orchestrator.ts`           | Add `raw`, `wiki` to `VOLUME_DIRS`. Add `exposeSandboxWikiServer()`.                                          |
| `lib/sandbox-claude-md.ts`              | Add `raw/`, `wiki/` to environment listing. Add "Knowledge Base" section with ingestion/compilation workflow. |
| `lib/sandbox-wiki-server.ts` (new file) | `WIKI_SERVER_SOURCE` — the wiki-server.mjs source code.                                                       |
| `lib/pages.ts`                          | Add "Knowledge" to `buildNav()`. Add agent-picker page for `/knowledge`.                                      |
| `main.ts`                               | Add routes: `/knowledge`, `/knowledge/:agentId`, `POST /api/knowledge/:agentId`.                              |
| `CLAUDE.md`                             | Document new routes, KB feature, volume directories.                                                          |

## Risks and Mitigations

| Risk                                                                   | Mitigation                                                                                                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Cold-start latency** — sandbox boot takes 5-10s if cold              | Same trade-off as file browser. Show loading state. Sandbox stays warm while browsing.                                                                 |
| **Agent format compliance** — agent may not follow wiki conventions    | Wiki server rendering is forgiving — any valid markdown renders fine. Backlink resolution is an enhancement layer, not a requirement.                  |
| **Volume size** — wiki + raw could grow                                | At personal scale (hundreds of articles), total is well under 50MB on a 1GB volume. Not a concern for MVP.                                             |
| **Backlink consistency** — agent may forget bidirectional updates      | Acceptable for MVP. Phase 2 lint task can detect and fix broken backlinks. Wiki server could also compute backlinks dynamically by scanning all files. |
| **Wiki server port conflict** — if file server is also running on 8080 | Wiki server uses port 8081. Both can run concurrently.                                                                                                 |
| **Path traversal** — malicious article slugs in URL                    | Resolve all paths, verify prefix, reject `..` and null bytes. Same security model as file server.                                                      |

## Phased Delivery

**Phase 1** (this branch — `knowledge`):

- Volume directories (`raw/`, `wiki/`)
- CLAUDE.md ingestion + compilation instructions
- Wiki server (`wiki-server.mjs`) with markdown rendering and backlink support
- `exposeSandboxWikiServer()` following file browser pattern
- `/knowledge` routes with session auth and agent ownership checks
- Nav link from dashboard
- Empty state / onboarding

**Phase 2** (follow-up):

- Search within wiki server
- Weekly lint/maintenance scheduled task (backlink consistency, orphan
  detection)
- Activity feed (recent wiki changes)

**Phase 3** (sharing):

- Deploy app publishing for public/shared KBs (Paul's deploy-to-app suggestion)
- Per-article sharing controls
- Public URLs with custom domains

## Related

- [#159](https://github.com/PaulKinlan/emaila.gent/issues/159) — Knowledge base
  issue
- [#158](https://github.com/PaulKinlan/emaila.gent/issues/158) — Consumer
  dashboard / design system
- Earlier design spec:
  `docs/superpowers/specs/2026-04-07-knowledge-base-design.md`
- Paul's feedback: publish-to-deploy-app for serving, coexist with memories
- Karpathy on Farzapedia: explicit, yours, file over app, BYOAI
