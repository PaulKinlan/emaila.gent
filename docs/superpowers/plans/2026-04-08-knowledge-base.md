# Knowledge Base Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a browsable knowledge base feature where agents compile forwarded content into interlinked wiki articles, served by a wiki server inside the sandbox.

**Architecture:** Users forward articles/URLs to their agent. The agent saves sources to `raw/` and compiles interlinked wiki articles in `wiki/`. A `wiki-server.mjs` (same pattern as the existing file browser) renders the markdown live inside the sandbox. The orchestrator boots the sandbox, exposes HTTP, and redirects the user. All content stays as markdown files on the volume.

**Tech Stack:** Deno Deploy (TypeScript), Deno Sandbox SDK, Node.js (inside sandbox), marked (markdown rendering in sandbox)

**Spec:** `docs/superpowers/specs/2026-04-08-knowledge-base-implementation.md`

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `lib/sandbox-orchestrator.ts` | Modify | Add `raw`, `wiki` to `VOLUME_DIRS`. Add `exposeSandboxWikiServer()`. |
| `lib/sandbox-claude-md.ts` | Modify | Add `raw/`, `wiki/` to environment listing. Add "Knowledge Base" workflow section. |
| `lib/sandbox-wiki-server.ts` | Create | Export `WIKI_SERVER_SOURCE` and `WIKI_SERVER_PACKAGE_JSON` string constants. |
| `lib/pages.ts` | Modify | Add "Knowledge" to `buildNav()`. Add `knowledgeAgentPicker()` page template. |
| `main.ts` | Modify | Add `/knowledge`, `/knowledge/:agentId`, `POST /api/knowledge/:agentId` routes. |
| `CLAUDE.md` | Modify | Document new routes, volume directories, KB feature. |

---

### Task 1: Add Volume Directories

**Files:**
- Modify: `lib/sandbox-orchestrator.ts:251-264` (VOLUME_DIRS array)

- [ ] **Step 1: Add `raw` and `wiki` to VOLUME_DIRS**

In `lib/sandbox-orchestrator.ts`, find the `VOLUME_DIRS` array (line 251) and add the two new directories:

```typescript
const VOLUME_DIRS = [
  ".mail/inbox",
  ".mail/outbox",
  ".agent-results",
  ".agent-journal",
  ".agent-journal/archive",
  "memories",
  "repos",
  "workspace",
  "ideas",
  "people",
  "scripts",
  ".ssh",
  "raw",
  "wiki",
];
```

- [ ] **Step 2: Verify the change**

Run: `deno check lib/sandbox-orchestrator.ts`
Expected: No type errors.

- [ ] **Step 3: Commit**

```bash
git add lib/sandbox-orchestrator.ts
git commit -m "Add raw/ and wiki/ to VOLUME_DIRS for knowledge base"
```

---

### Task 2: Update Agent CLAUDE.md Instructions

**Files:**
- Modify: `lib/sandbox-claude-md.ts:37-46` (environment listing)
- Modify: `lib/sandbox-claude-md.ts` (add Knowledge Base section after Memory Organization)

- [ ] **Step 1: Add raw/ and wiki/ to environment listing**

In `lib/sandbox-claude-md.ts`, find the environment listing in `buildSandboxClaudeMd()` (around line 37). Add the two new directories after "Activity Journal":

```typescript
  return `# Agent Workspace

You are **${agentName}**, a personal AI agent. You communicate with your user via email.
The user reaches you at **${agentAddress}**. ${agentIdentity}
You wake up periodically to process new messages and complete tasks.
${nameSection}

## Your Environment

- **Home**: ${USER_HOME}
- **Inbox** (new work arrives here): \`${USER_HOME}/.mail/inbox/\`
- **Outbox** (write your responses here): \`${USER_HOME}/.mail/outbox/\`
- **Memories & Knowledge**: \`${USER_HOME}/memories/\`
- **Task List**: \`${USER_HOME}/TODO.md\`
- **Ideas**: \`${USER_HOME}/ideas/\`
- **People**: \`${USER_HOME}/people/\`
- **Git Repos**: \`${USER_HOME}/repos/\`
- **SSH Keys**: \`${USER_HOME}/.ssh/\`
- **Workspace** (scratch area): \`${USER_HOME}/workspace/\`
- **Secrets / Env vars**: \`${USER_HOME}/.env.agent\` (loaded into your environment at boot)
- **Activity Journal**: \`${USER_HOME}/.agent-journal/\` (cross-session pattern tracking)
- **Raw Sources**: \`${USER_HOME}/raw/\` (immutable source documents for knowledge base)
- **Knowledge Base (wiki)**: \`${USER_HOME}/wiki/\` (compiled, interlinked articles)
`;
```

- [ ] **Step 2: Add Knowledge Base section**

After the "Memory Organization" section (around line 119) and before the "TODO.md Format" section, add the Knowledge Base workflow instructions. Insert the following block:

```typescript
## Knowledge Base

You maintain a personal knowledge base — a structured wiki compiled from external content
the user forwards to you. The knowledge base lives in two directories:

- **\`raw/\`** — Immutable source documents. Never modified after creation.
- **\`wiki/\`** — Compiled, interlinked articles with cross-references.

\`raw/\` and \`wiki/\` are separate from \`memories/\`. Use \`memories/\` for personal context
about the user (preferences, relationships, work). Use \`raw/\` + \`wiki/\` for knowledge
compiled from external content (forwarded articles, research, URLs).

### When to Use the Knowledge Base

Trigger the knowledge base workflow when:
- Email subject starts with FW: or Fwd: (forwarded content)
- Email body is primarily a URL or article content (not conversational)
- User explicitly says "save this", "add to my knowledge base", "research this"
- User asks you to research a topic

Do NOT use the knowledge base for:
- Conversational messages about the user's life → use \`memories/\`
- Direct task requests ("summarize this repo", "check my TODO") → just do the task
- Ideas the user wants to capture → use \`ideas/\`

### Ingestion Workflow

When you identify content for the knowledge base:

1. **Save source**: Write the original to \`raw/YYYY-MM-DD-slug.md\` with frontmatter:
   \`\`\`markdown
   ---
   source: https://example.com/article
   title: Article Title
   ingested: 2026-04-08
   from: sender@example.com
   subject: "FW: Original subject line"
   ---

   [Full article content as markdown]
   \`\`\`
   If the source includes a URL, fetch full content via WebFetch. Files in \`raw/\` are
   **never modified** after creation — they are the immutable source of truth.

2. **Read index**: Check \`wiki/index.md\` for related existing articles. If \`index.md\`
   doesn't exist yet, create it.

3. **Compile**: Create new wiki pages or update existing ones in \`wiki/\`. A single source
   can touch multiple articles (entity pages, concept pages, comparison updates).

4. **Cross-reference**: Add \`[[backlinks]]\` in both directions — new article links to
   existing ones, and existing articles are updated to link back to the new one.

5. **Update index**: Add or update entries in \`wiki/index.md\` with category, one-line
   summary, and date.

6. **Reply**: Tell the user what was compiled — list the wiki topics created or updated,
   with brief summaries of what was added.

### Wiki Article Format

Write wiki articles as markdown files in \`wiki/\`:

\`\`\`markdown
# Topic Title

Compiled content with synthesis across multiple sources. Connect ideas,
don't just summarize individual sources.

See [[related-topic]] for more on this.

## Sources

- [Article Title](../raw/2026-04-08-article-slug.md) — ingested 2026-04-08
- [Another Source](../raw/2026-04-07-another.md) — ingested 2026-04-07

## Backlinks

- [[other-article]] — references this topic
- [[another-article]] — compares this with alternatives
\`\`\`

Conventions:
- **\`[[page-name]]\`** — cross-reference to another wiki article. Maps to the filename
  without \`.md\`. For subdirectories: \`[[subdir/page-name]]\`.
- **\`## Sources\`** — links to files in \`raw/\` using relative paths.
- **\`## Backlinks\`** — articles that reference this one. Update both directions when
  creating new cross-references.
- **One article per distinct topic**. Merge information from multiple sources when they
  cover the same topic.
- **Synthesize, don't summarize** — connect ideas across sources, identify patterns,
  create entity pages for people/companies/projects that appear repeatedly.
- Subdirectories are allowed: \`wiki/ai/\`, \`wiki/people/\`, etc.

### Wiki Index (\`wiki/index.md\`)

Maintain \`wiki/index.md\` as the master catalog:

\`\`\`markdown
# Knowledge Base Index

## AI & ML
- [Transformer Architecture](transformer-architecture.md) — Self-attention, modern variants (Updated: 2026-04-08)
- [Scaling Laws](scaling-laws.md) — Compute-optimal training (Updated: 2026-04-06)

## Programming
- [Deno Sandbox Architecture](deno-sandbox-architecture.md) — V8 isolates, volumes (Updated: 2026-04-07)
\`\`\`

Categories emerge from content — don't predefine them. One-line summary per article
with last updated date.
```

- [ ] **Step 3: Verify the change**

Run: `deno check lib/sandbox-claude-md.ts`
Expected: No type errors.

- [ ] **Step 4: Commit**

```bash
git add lib/sandbox-claude-md.ts
git commit -m "Add knowledge base workflow instructions to agent CLAUDE.md"
```

---

### Task 3: Create Wiki Server Source

**Files:**
- Create: `lib/sandbox-wiki-server.ts`

This is the largest task. The wiki server is a Node.js HTTP server that runs inside the sandbox, similar to `lib/sandbox-file-server.ts`. It renders `wiki/` markdown files as HTML with `[[backlink]]` resolution, category navigation, and a sources page.

- [ ] **Step 1: Create `lib/sandbox-wiki-server.ts`**

Create the file with the full wiki server source. The structure follows `sandbox-file-server.ts` exactly: export string constants that get written into the sandbox.

```typescript
/**
 * Wiki server source code — runs INSIDE the Deno Sandbox.
 *
 * This file is NOT executed by Deno Deploy directly. It exports the source code
 * as string constants that get written to the sandbox and executed with Node.js.
 *
 * Provides a Wikipedia-style knowledge base viewer for agent wiki/ directories
 * with token-based auth, markdown rendering, [[backlink]] resolution, and search.
 */

export const WIKI_SERVER_PACKAGE_JSON = JSON.stringify(
  {
    name: "wiki-server",
    version: "1.0.0",
    type: "module",
    dependencies: {
      marked: "^15.0.0",
    },
  },
  null,
  2,
);

export const WIKI_SERVER_SOURCE = `#!/usr/bin/env node
/**
 * wiki-server.mjs — Runs inside the Deno Sandbox
 *
 * Wikipedia-style knowledge base viewer for agent wiki/ directories.
 * - Token-based auth (validated on first request, cookie thereafter)
 * - Markdown rendering via marked
 * - [[backlink]] resolution to clickable links
 * - Category navigation from index.md
 * - Sources page from raw/ directory
 * - Search over article titles and summaries
 * - Auto-exits after 15 minutes of inactivity
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { marked } from "marked";

const PORT = 8081;
const HOME = "/home/app";
const WIKI_DIR = HOME + "/wiki";
const RAW_DIR = HOME + "/raw";
const TOKEN = process.env.WIKI_SERVER_TOKEN || "";
const TOKEN_TTL_S = parseInt(process.env.WIKI_SERVER_TOKEN_TTL_S || "3600", 10);
const TOKEN_EXPIRES = Date.now() + (TOKEN_TTL_S * 1000);
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const COOKIE_NAME = "wiki_session";
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const SESSION_SECRET = crypto.createHash("sha256").update(TOKEN + ":wiki-session").digest("hex");

// ============ AUTH ============

function makeSessionCookie() {
  const payload = TOKEN + ":" + TOKEN_EXPIRES;
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
}

function validateSessionCookie(cookieValue) {
  if (!cookieValue) return false;
  if (Date.now() > TOKEN_EXPIRES) return false;
  return cookieValue === makeSessionCookie();
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(";").forEach((c) => {
    const [key, ...rest] = c.trim().split("=");
    if (key) cookies[key.trim()] = rest.join("=").trim();
  });
  return cookies;
}

function checkAuth(req) {
  const url = new URL(req.url, "http://localhost");
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken === TOKEN && Date.now() <= TOKEN_EXPIRES) {
    return { authenticated: true, setCookie: true, redirectPath: url.pathname };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (validateSessionCookie(cookies[COOKIE_NAME])) {
    return { authenticated: true, setCookie: false };
  }
  return { authenticated: false };
}

// ============ IDLE TIMEOUT ============

let lastRequestTime = Date.now();
let activeRequests = 0;

function resetIdleTimer() {
  lastRequestTime = Date.now();
}

setInterval(() => {
  if (activeRequests > 0) return;
  if (Date.now() - lastRequestTime > IDLE_TIMEOUT_MS) {
    console.log("[wiki-server] Idle timeout reached, shutting down");
    process.exit(0);
  }
}, 30000);

// ============ HELPERS ============

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function formatDate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

/** Resolve [[wiki-links]] to <a> tags using absolute paths */
function resolveWikiLinks(html) {
  return html.replace(/\\[\\[([^\\]]+)\\]\\]/g, (match, pageName) => {
    const slug = pageName.trim();
    const displayName = slug.split("/").pop();
    return \\\`<a href="/article/\\\${encodeURIComponent(slug)}" class="wiki-link">\\\${escapeHtml(displayName)}</a>\\\`;
  });
}

/** Parse frontmatter from raw source files */
function parseFrontmatter(content) {
  const match = content.match(/^---\\n([\\s\\S]*?)\\n---\\n([\\s\\S]*)$/);
  if (!match) return { meta: {}, body: content };
  const meta = {};
  match[1].split("\\n").forEach(line => {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      meta[key] = val;
    }
  });
  return { meta, body: match[2] };
}

/** Safely resolve a path within a base directory. Returns null if traversal detected. */
function safePath(base, userPath) {
  // Reject null bytes
  if (userPath.includes("\\\\0") || userPath.includes("\\0")) return null;
  const resolved = path.resolve(base, userPath);
  if (resolved !== base && !resolved.startsWith(base + "/")) return null;
  return resolved;
}

/** Parse index.md into categories and articles */
async function parseIndex() {
  let content;
  try {
    content = await fs.readFile(path.join(WIKI_DIR, "index.md"), "utf-8");
  } catch {
    // Fallback: scan wiki/*.md files
    return await scanWikiFiles();
  }

  const categories = [];
  let currentCategory = null;
  for (const line of content.split("\\n")) {
    const h2Match = line.match(/^## (.+)/);
    if (h2Match) {
      currentCategory = { name: h2Match[1].trim(), articles: [] };
      categories.push(currentCategory);
      continue;
    }
    const linkMatch = line.match(/^- \\\\[(.+?)\\\\]\\\\((.+?\\\\.md)\\\\)(.*)$/);
    if (linkMatch && currentCategory) {
      const title = linkMatch[1];
      const file = linkMatch[2];
      const rest = linkMatch[3];
      const slug = file.replace(/\\\\.md$/, "");
      const summaryMatch = rest.match(/\\\\u2014 (.+?)(?:\\\\(Updated: (.+?)\\\\))?$/);
      const summary = summaryMatch ? summaryMatch[1].trim() : "";
      const updated = summaryMatch && summaryMatch[2] ? summaryMatch[2].trim() : "";
      currentCategory.articles.push({ title, slug, summary, updated });
    }
  }
  return categories;
}

/** Fallback: scan wiki directory for .md files when index.md is missing/broken */
async function scanWikiFiles() {
  const articles = [];
  try {
    const entries = await fs.readdir(WIKI_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "index.md") continue;
      const slug = entry.name.replace(/\\\\.md$/, "");
      const title = slug.split("-").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
      articles.push({ title, slug, summary: "", updated: "" });
    }
  } catch { /* empty */ }
  if (articles.length === 0) return [];
  return [{ name: "Articles", articles }];
}

// ============ HTML TEMPLATE ============

function pageLayout(title, content, nav) {
  const navHtml = nav || "";
  return \\\`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>\\\${escapeHtml(title)} — Knowledge Base</title>
<style>
  :root {
    --bg: #fff; --fg: #1a1a1a; --muted: #666; --border: #e0e0e0;
    --hover: #f5f5f5; --link: #0066cc; --code-bg: #f8f8f8;
    --sidebar-bg: #fafafa; --accent: #0066cc;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1a1a1a; --fg: #e0e0e0; --muted: #999; --border: #333;
      --hover: #252525; --link: #6db3f2; --code-bg: #222;
      --sidebar-bg: #1e1e1e; --accent: #6db3f2;
    }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--fg); line-height: 1.6;
  }
  a { color: var(--link); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .wiki-link { border-bottom: 1px dashed var(--link); }
  .wiki-link:hover { border-bottom-style: solid; }

  /* Layout */
  .header {
    border-bottom: 1px solid var(--border); padding: 0.75rem 1.5rem;
    display: flex; align-items: center; gap: 1rem;
  }
  .header h1 { font-size: 1.1rem; font-weight: 600; }
  .header h1 a { color: var(--fg); }
  .header nav a { font-size: 0.85rem; color: var(--muted); margin-left: 1rem; }
  .header nav a:hover { color: var(--fg); }

  .main { max-width: 900px; margin: 0 auto; padding: 2rem 1.5rem; }

  /* Article */
  .article h1 { font-size: 1.8rem; margin-bottom: 0.5rem; border-bottom: 1px solid var(--border); padding-bottom: 0.5rem; }
  .article h2 { font-size: 1.3rem; margin-top: 2rem; margin-bottom: 0.5rem; }
  .article h3 { font-size: 1.1rem; margin-top: 1.5rem; margin-bottom: 0.5rem; }
  .article p { margin-bottom: 1rem; }
  .article ul, .article ol { margin-bottom: 1rem; padding-left: 1.5rem; }
  .article li { margin-bottom: 0.25rem; }
  .article pre { background: var(--code-bg); padding: 1rem; overflow-x: auto; border-radius: 4px; margin-bottom: 1rem; border: 1px solid var(--border); }
  .article code { font-size: 0.9em; }
  .article blockquote { border-left: 3px solid var(--border); padding-left: 1rem; color: var(--muted); margin-bottom: 1rem; }

  /* Sidebar panels */
  .sidebar-panel {
    background: var(--sidebar-bg); border: 1px solid var(--border);
    border-radius: 4px; padding: 1rem; margin-top: 1.5rem;
  }
  .sidebar-panel h3 { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 0.5rem; }
  .sidebar-panel ul { list-style: none; padding: 0; }
  .sidebar-panel li { padding: 0.25rem 0; font-size: 0.9rem; }

  /* Index page */
  .category { margin-bottom: 2rem; }
  .category h2 { font-size: 1.2rem; color: var(--muted); border-bottom: 1px solid var(--border); padding-bottom: 0.25rem; margin-bottom: 0.75rem; }
  .article-card { padding: 0.5rem 0; border-bottom: 1px solid var(--border); }
  .article-card:last-child { border-bottom: none; }
  .article-card a { font-weight: 500; }
  .article-card .summary { color: var(--muted); font-size: 0.9rem; }
  .article-card .meta { color: var(--muted); font-size: 0.8rem; }

  /* Sources page */
  .source-item { padding: 0.75rem 0; border-bottom: 1px solid var(--border); }
  .source-item .title { font-weight: 500; }
  .source-item .meta { color: var(--muted); font-size: 0.85rem; }

  /* Empty state */
  .empty-state { text-align: center; padding: 4rem 2rem; color: var(--muted); }
  .empty-state h2 { font-size: 1.5rem; margin-bottom: 1rem; color: var(--fg); }
  .empty-state p { max-width: 500px; margin: 0 auto 1rem; }
  .empty-state code { background: var(--code-bg); padding: 0.2rem 0.5rem; border-radius: 3px; }

  /* Search */
  .search-box { padding: 0.4rem 0.8rem; border: 1px solid var(--border); border-radius: 4px; font-size: 0.9rem; background: var(--bg); color: var(--fg); width: 200px; }
  .search-results { margin-top: 1rem; }
</style>
</head>
<body>
<div class="header">
  <h1><a href="/">Knowledge Base</a></h1>
  <nav>
    <a href="/">Index</a>
    <a href="/sources">Sources</a>
  </nav>
</div>
<div class="main">
\\\${content}
</div>
</body>
</html>\\\`;
}

// ============ PAGE HANDLERS ============

async function handleIndex() {
  const categories = await parseIndex();

  if (categories.length === 0) {
    return pageLayout("Knowledge Base", \\\`
      <div class="empty-state">
        <h2>Your knowledge base is empty</h2>
        <p>Forward an article, URL, or research request to your agent to get started.</p>
        <p>The agent will save the source and compile it into interlinked wiki articles.</p>
      </div>
    \\\`);
  }

  let totalArticles = 0;
  let categoriesHtml = "";
  for (const cat of categories) {
    totalArticles += cat.articles.length;
    let articlesHtml = "";
    for (const a of cat.articles) {
      articlesHtml += \\\`<div class="article-card">
        <a href="/article/\\\${encodeURIComponent(a.slug)}">\\\${escapeHtml(a.title)}</a>
        \\\${a.summary ? \\\`<span class="summary"> — \\\${escapeHtml(a.summary)}</span>\\\` : ""}
        \\\${a.updated ? \\\`<span class="meta"> (Updated: \\\${escapeHtml(a.updated)})</span>\\\` : ""}
      </div>\\\`;
    }
    categoriesHtml += \\\`<div class="category">
      <h2>\\\${escapeHtml(cat.name)}</h2>
      \\\${articlesHtml}
    </div>\\\`;
  }

  const statsHtml = \\\`<p style="color:var(--muted);font-size:0.9rem;margin-bottom:1.5rem;">\\\${totalArticles} article\\\${totalArticles !== 1 ? "s" : ""} across \\\${categories.length} categor\\\${categories.length !== 1 ? "ies" : "y"}</p>\\\`;

  return pageLayout("Knowledge Base", statsHtml + categoriesHtml);
}

async function handleArticle(slug) {
  const filePath = safePath(WIKI_DIR, slug + ".md");
  if (!filePath) return null;

  let content;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_FILE_SIZE) return pageLayout(slug, '<p>Article too large to display.</p>');
    content = await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }

  // Render markdown, then resolve wiki links
  let html = marked.parse(content);
  html = resolveWikiLinks(html);

  return pageLayout(slug.split("/").pop() || slug, \\\`<div class="article">\\\${html}</div>\\\`);
}

async function handleSources() {
  let entries;
  try {
    entries = await fs.readdir(RAW_DIR, { withFileTypes: true });
  } catch {
    return pageLayout("Sources", \\\`
      <div class="empty-state">
        <h2>No sources yet</h2>
        <p>Forward articles and URLs to your agent. The originals are saved here.</p>
      </div>
    \\\`);
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    try {
      const stat = await fs.stat(path.join(RAW_DIR, entry.name));
      const content = await fs.readFile(path.join(RAW_DIR, entry.name), "utf-8");
      const { meta } = parseFrontmatter(content);
      files.push({ name: entry.name, meta, size: stat.size, mtime: stat.mtime });
    } catch { /* skip */ }
  }

  // Sort newest first
  files.sort((a, b) => new Date(b.mtime).getTime() - new Date(a.mtime).getTime());

  if (files.length === 0) {
    return pageLayout("Sources", \\\`
      <div class="empty-state">
        <h2>No sources yet</h2>
        <p>Forward articles and URLs to your agent. The originals are saved here.</p>
      </div>
    \\\`);
  }

  let html = \\\`<h1>Sources</h1><p style="color:var(--muted);font-size:0.9rem;margin-bottom:1.5rem;">\\\${files.length} source document\\\${files.length !== 1 ? "s" : ""}</p>\\\`;
  for (const f of files) {
    const title = f.meta.title || f.name.replace(/\\\\.md$/, "");
    const source = f.meta.source ? \\\`<br><a href="\\\${escapeHtml(f.meta.source)}" rel="noopener">\\\${escapeHtml(f.meta.source)}</a>\\\` : "";
    const ingested = f.meta.ingested || formatDate(f.mtime);
    html += \\\`<div class="source-item">
      <div class="title"><a href="/raw/\\\${encodeURIComponent(f.name)}">\\\${escapeHtml(title)}</a></div>
      <div class="meta">Ingested: \\\${escapeHtml(ingested)} · \\\${formatSize(f.size)}\\\${source}</div>
    </div>\\\`;
  }

  return pageLayout("Sources", html);
}

async function handleRaw(filename) {
  const filePath = safePath(RAW_DIR, filename);
  if (!filePath) return null;

  let content;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_FILE_SIZE) return pageLayout(filename, '<p>File too large to display.</p>');
    content = await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }

  const { meta, body } = parseFrontmatter(content);
  let html = marked.parse(body);

  let metaHtml = "";
  if (Object.keys(meta).length > 0) {
    metaHtml = '<div class="sidebar-panel"><h3>Source Info</h3><ul>';
    for (const [k, v] of Object.entries(meta)) {
      if (k === "source" && v.startsWith("http")) {
        metaHtml += \\\`<li><strong>\\\${escapeHtml(k)}</strong>: <a href="\\\${escapeHtml(v)}" rel="noopener">\\\${escapeHtml(v)}</a></li>\\\`;
      } else {
        metaHtml += \\\`<li><strong>\\\${escapeHtml(k)}</strong>: \\\${escapeHtml(v)}</li>\\\`;
      }
    }
    metaHtml += "</ul></div>";
  }

  const title = meta.title || filename.replace(/\\\\.md$/, "");
  return pageLayout(title, \\\`
    <div class="article">
      <h1>\\\${escapeHtml(title)}</h1>
      \\\${metaHtml}
      \\\${html}
    </div>
  \\\`);
}

async function handleSearch(query) {
  const categories = await parseIndex();
  const q = query.toLowerCase();
  const results = [];
  for (const cat of categories) {
    for (const a of cat.articles) {
      if (a.title.toLowerCase().includes(q) || a.summary.toLowerCase().includes(q)) {
        results.push({ ...a, category: cat.name });
      }
    }
  }

  let html = \\\`<h1>Search: "\\\${escapeHtml(query)}"</h1>\\\`;
  if (results.length === 0) {
    html += '<p style="color:var(--muted);margin-top:1rem;">No articles found.</p>';
  } else {
    html += \\\`<p style="color:var(--muted);font-size:0.9rem;margin-bottom:1rem;">\\\${results.length} result\\\${results.length !== 1 ? "s" : ""}</p>\\\`;
    for (const r of results) {
      html += \\\`<div class="article-card">
        <a href="/article/\\\${encodeURIComponent(r.slug)}">\\\${escapeHtml(r.title)}</a>
        <span class="meta"> in \\\${escapeHtml(r.category)}</span>
        \\\${r.summary ? \\\`<br><span class="summary">\\\${escapeHtml(r.summary)}</span>\\\` : ""}
      </div>\\\`;
    }
  }

  return pageLayout("Search", html);
}

// ============ SERVER ============

const server = http.createServer(async (req, res) => {
  resetIdleTimer();
  activeRequests++;
  res.on("close", () => { activeRequests--; resetIdleTimer(); });

  try {
    const url = new URL(req.url, "http://localhost");

    const auth = checkAuth(req);
    if (!auth.authenticated) {
      res.writeHead(401, { "Content-Type": "text/html" });
      res.end(pageLayout("Unauthorized", "<h1>Unauthorized</h1><p>Access token is missing, invalid, or expired.</p>"));
      return;
    }

    if (auth.setCookie) {
      const cookieValue = makeSessionCookie();
      res.writeHead(302, {
        "Set-Cookie": \\\`\\\${COOKIE_NAME}=\\\${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Secure\\\`,
        "Location": auth.redirectPath || "/",
      });
      res.end();
      return;
    }

    const htmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'",
      "Cache-Control": "private, max-age=300, stale-while-revalidate=3600",
      "X-Content-Type-Options": "nosniff",
    };

    const pathname = decodeURIComponent(url.pathname);

    // Routes
    if (pathname === "/" || pathname === "") {
      const html = await handleIndex();
      res.writeHead(200, htmlHeaders);
      res.end(html);
      return;
    }

    const articleMatch = pathname.match(/^\\/article\\/(.+)$/);
    if (articleMatch) {
      const slug = articleMatch[1];
      const html = await handleArticle(slug);
      if (html) {
        res.writeHead(200, htmlHeaders);
        res.end(html);
      } else {
        res.writeHead(404, htmlHeaders);
        res.end(pageLayout("Not Found", "<h1>Article not found</h1><p>This article does not exist in the wiki.</p>"));
      }
      return;
    }

    if (pathname === "/sources") {
      const html = await handleSources();
      res.writeHead(200, htmlHeaders);
      res.end(html);
      return;
    }

    const rawMatch = pathname.match(/^\\/raw\\/(.+)$/);
    if (rawMatch) {
      const filename = rawMatch[1];
      const html = await handleRaw(filename);
      if (html) {
        res.writeHead(200, htmlHeaders);
        res.end(html);
      } else {
        res.writeHead(404, htmlHeaders);
        res.end(pageLayout("Not Found", "<h1>Source not found</h1>"));
      }
      return;
    }

    if (pathname === "/search") {
      const query = url.searchParams.get("q") || "";
      if (!query) {
        res.writeHead(302, { "Location": "/" });
        res.end();
        return;
      }
      const html = await handleSearch(query);
      res.writeHead(200, htmlHeaders);
      res.end(html);
      return;
    }

    // 404
    res.writeHead(404, htmlHeaders);
    res.end(pageLayout("Not Found", "<h1>Page not found</h1>"));

  } catch (err) {
    console.error("[wiki-server] Error:", err);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal Server Error");
  }
});

server.listen(PORT, () => {
  console.log("[wiki-server] Listening on port " + PORT);
});

process.on("SIGTERM", () => {
  console.log("[wiki-server] Received SIGTERM, shutting down");
  server.close(() => process.exit(0));
});

process.on("SIGINT", () => {
  console.log("[wiki-server] Received SIGINT, shutting down");
  server.close(() => process.exit(0));
});
`;
```

**Important note for the implementer:** The wiki server source is a string constant with heavy escaping. The template literals inside the string use `\\\`` (triple-escaped backticks) because this is JavaScript source code stored as a TypeScript string constant. Follow the exact escaping pattern used in `lib/sandbox-file-server.ts`. The actual file will need careful attention to get the escaping right — compare with the file server's approach when in doubt.

- [ ] **Step 2: Verify the file compiles**

Run: `deno check lib/sandbox-wiki-server.ts`
Expected: No type errors.

- [ ] **Step 3: Commit**

```bash
git add lib/sandbox-wiki-server.ts
git commit -m "Add wiki server source for knowledge base viewer"
```

---

### Task 4: Add `exposeSandboxWikiServer` to Orchestrator

**Files:**
- Modify: `lib/sandbox-orchestrator.ts` (add import + new function at end of file)

- [ ] **Step 1: Add import for wiki server source**

At the top of `lib/sandbox-orchestrator.ts`, add the import alongside the existing file server import (around line 46):

```typescript
import { FILE_SERVER_SOURCE } from "./sandbox-file-server.ts";
import {
  WIKI_SERVER_PACKAGE_JSON,
  WIKI_SERVER_SOURCE,
} from "./sandbox-wiki-server.ts";
```

- [ ] **Step 2: Add the WIKI_SERVER_DIR constant**

Near the existing `FILE_SERVER_DIR` constant (search for it), add:

```typescript
const WIKI_SERVER_DIR = `${AGENT_DIR}/wiki-server`;
```

- [ ] **Step 3: Add `exposeSandboxWikiServer` function**

Add this function at the end of the file, before the final closing. It follows the same pattern as `exposeSandboxFileBrowser`:

```typescript
/**
 * Expose a wiki server for browsing an agent's knowledge base.
 * Same pattern as exposeSandboxFileBrowser — boots sandbox, starts
 * wiki-server.mjs on port 8081, exposes HTTP, returns URL with token.
 */
export async function exposeSandboxWikiServer(
  user: UserV2,
  agent: AgentV2,
): Promise<{ url: string }> {
  const { sandbox } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(client, user, agent, volumeSlug);
    },
  );

  try {
    // Ensure directories exist (includes raw/ and wiki/)
    try {
      await ensureDirectories(sandbox);
    } catch (err) {
      const message = `Wiki server setup failed at ensureDirectories: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Check if workspace needs initialization
    let needsInit = false;
    try {
      await sandbox.sh`test -f ${USER_HOME}/CLAUDE.md`;
    } catch {
      needsInit = true;
    }

    if (needsInit) {
      await initializeVolume(sandbox, user, agent);
    }

    // Write the wiki server script and package.json
    try {
      await sandbox.sh`mkdir -p ${WIKI_SERVER_DIR}`;
      await sandbox.fs.writeTextFile(
        `${WIKI_SERVER_DIR}/wiki-server.mjs`,
        WIKI_SERVER_SOURCE,
      );
      await sandbox.fs.writeTextFile(
        `${WIKI_SERVER_DIR}/package.json`,
        WIKI_SERVER_PACKAGE_JSON,
      );
    } catch (err) {
      const message = `Wiki server setup failed writing scripts: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Install dependencies (marked)
    try {
      await sandbox.sh`cd ${WIKI_SERVER_DIR} && npm install --production 2>&1`;
    } catch (err) {
      const message = `Wiki server setup failed installing dependencies: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Kill any existing wiki server on port 8081
    try {
      await sandbox
        .sh`if [ -f /tmp/wiki-server.pid ]; then kill $(cat /tmp/wiki-server.pid) 2>/dev/null; fi; pkill -f 'wiki-server.mjs' 2>/dev/null || true; rm -f /tmp/wiki-server.pid`;
      await sandbox.sh`sleep 1`;
    } catch {
      // Ignore — no existing server
    }

    // Generate auth token
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const tokenTtlSeconds = "3600";

    // Start wiki server in the background
    try {
      await sandbox
        .sh`cd ${WIKI_SERVER_DIR} && WIKI_SERVER_TOKEN=${token} WIKI_SERVER_TOKEN_TTL_S=${tokenTtlSeconds} nohup node wiki-server.mjs > /tmp/wiki-server.log 2>&1 & echo $! > /tmp/wiki-server.pid`;
    } catch (err) {
      const message = `Wiki server setup failed starting process: ${
        err instanceof Error ? err.message : String(err)
      }`;
      throw new Error(message, { cause: err });
    }

    // Wait for server to be ready
    let ready = false;
    for (let i = 0; i < 15; i++) {
      try {
        await sandbox.sh`kill -0 $(cat /tmp/wiki-server.pid) 2>/dev/null`;
        const statusCode = (
          await sandbox
            .sh`curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/`
            .text()
        ).trim();
        if (
          statusCode === "200" || statusCode === "302" ||
          statusCode === "401"
        ) {
          ready = true;
          break;
        }
        await sandbox.sh`sleep 0.5`;
      } catch {
        await sandbox.sh`sleep 0.5`;
      }
    }

    if (!ready) {
      let logOutput = "";
      try {
        logOutput = await sandbox.fs.readTextFile("/tmp/wiki-server.log");
      } catch {
        // ignore
      }
      throw new Error(
        `Wiki server failed to start${
          logOutput ? ": " + logOutput.slice(0, 500) : ""
        }`,
      );
    }

    // Expose HTTP on port 8081
    const httpUrl = await sandbox.exposeHttp({ port: 8081 });
    console.log(
      `📚 Wiki server exposed for agent ${agent.id} (${agent.agent_name}): ${httpUrl}`,
    );

    return { url: `${httpUrl}?token=${token}` };
  } finally {
    try {
      await sandbox.close();
    } catch (closeErr) {
      console.error(
        `⚠️ Failed to close sandbox after wiki server: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      );
    }
  }
}
```

- [ ] **Step 4: Verify the change**

Run: `deno check lib/sandbox-orchestrator.ts`
Expected: No type errors.

- [ ] **Step 5: Commit**

```bash
git add lib/sandbox-orchestrator.ts
git commit -m "Add exposeSandboxWikiServer following file browser pattern"
```

---

### Task 5: Add Navigation and Agent Picker Page

**Files:**
- Modify: `lib/pages.ts:176-195` (buildNav function)
- Modify: `lib/pages.ts` (add knowledgeAgentPicker function)

- [ ] **Step 1: Add "Knowledge" link to buildNav**

In `lib/pages.ts`, find the `buildNav` function (line 176). Add the Knowledge link between Dashboard and Voice:

```typescript
function buildNav(user?: UserV2 | null): string {
  const adminLink = user?.is_admin ? `<a href="/admin">Admin</a>` : "";
  return user
    ? `<nav>
        <a href="/" class="logo">Email Agent</a>
        <div class="nav-right">
          <span class="nav-user">${escapeHtml(user.email)}</span>
          <a href="/dashboard">Dashboard</a>
          <a href="/knowledge">Knowledge</a>
          <a href="/voice">Voice</a>
          ${adminLink}
          <a href="/auth/logout">Sign out</a>
        </div>
      </nav>`
    : `<nav>
        <a href="/" class="logo">Email Agent</a>
        <div class="nav-right">
          <a href="/login">Sign in</a>
        </div>
      </nav>`;
}
```

- [ ] **Step 2: Add knowledgeAgentPicker page function**

Add a new exported function near the other page functions in `lib/pages.ts`. This page is shown when a user has multiple agents — they pick which agent's knowledge base to view:

```typescript
export function knowledgeAgentPicker(
  user: UserV2,
  agents: AgentV2[],
): string {
  let agentListHtml = "";
  for (const agent of agents) {
    agentListHtml += `
      <div style="padding: 0.75rem 0; border-bottom: 1px solid var(--border);">
        <form method="POST" action="/api/knowledge/${agent.id}" style="display: inline;">
          <button type="submit" style="background: none; border: none; color: var(--link); cursor: pointer; font-size: 1rem; font-weight: 500; padding: 0;">
            ${escapeHtml(agent.agent_name)}
          </button>
        </form>
        <span style="color: var(--muted); font-size: 0.85rem; margin-left: 0.5rem;">${escapeHtml(agent.agent_address)}</span>
      </div>`;
  }

  return buildPage(
    "Knowledge Base",
    user,
    `<div style="max-width: 600px; margin: 2rem auto;">
      <h1 style="margin-bottom: 0.5rem;">Knowledge Base</h1>
      <p style="color: var(--muted); margin-bottom: 1.5rem;">Choose an agent to browse its knowledge base.</p>
      ${agentListHtml}
    </div>`,
  );
}
```

**Note:** Check how `buildPage` works in the existing code — it wraps content in the standard page layout with nav. If the codebase uses a different pattern (e.g., a raw HTML string builder), follow that pattern instead. Also verify the `AgentV2` type is imported.

- [ ] **Step 3: Verify the change**

Run: `deno check lib/pages.ts`
Expected: No type errors.

- [ ] **Step 4: Commit**

```bash
git add lib/pages.ts
git commit -m "Add Knowledge nav link and agent picker page"
```

---

### Task 6: Add Routes in main.ts

**Files:**
- Modify: `main.ts` (add knowledge routes near the file browser routes)

- [ ] **Step 1: Add the import**

At the top of `main.ts`, add the import for `exposeSandboxWikiServer` alongside the existing orchestrator imports, and `knowledgeAgentPicker` alongside the existing page imports. Also ensure `getAgentById` and `getUserAgents` (or equivalent) are imported from the schema.

- [ ] **Step 2: Add GET /knowledge route**

Find the authenticated route section in `main.ts` (near the dashboard routes). Add:

```typescript
// ============ KNOWLEDGE BASE ============

if (url.pathname === "/knowledge" && req.method === "GET") {
  const user = await getSessionUser(req);
  if (!user) return redirectResponse("/login");

  const agents = await getUserAgents(user.id);
  if (agents.length === 0) {
    return redirectResponse("/dashboard");
  }

  // If only one agent, go directly to its KB
  if (agents.length === 1) {
    // Boot wiki server and redirect
    try {
      const result = await exposeSandboxWikiServer(user, agents[0]);
      return redirectResponse(result.url);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`❌ Wiki server error for agent ${agents[0].id}:`, errMsg);
      return htmlResponse(
        knowledgeAgentPicker(user, agents),
        500,
      );
    }
  }

  // Multiple agents — show picker
  return htmlResponse(knowledgeAgentPicker(user, agents));
}
```

**Note:** Check how `getUserAgents` works in the existing code — it may be called differently. Search for how the dashboard fetches agents for the current user and follow that pattern. Also check how redirects and HTML responses are returned — the codebase may use helper functions like `redirectResponse()` or construct `new Response()` directly.

- [ ] **Step 3: Add POST /api/knowledge/:agentId route**

Add after the GET route, following the same pattern as `POST /api/browse/:agentId`:

```typescript
const knowledgePathMatch = url.pathname.match(/^\/api\/knowledge\/(\d+)$/);
if (knowledgePathMatch && req.method === "POST") {
  const user = await getSessionUser(req);
  if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

  const agentId = parseInt(knowledgePathMatch[1], 10);

  const agent = await getAgentById(agentId);
  if (!agent) return jsonResponse({ error: "Agent not found" }, 404);
  if (agent.user_id !== user.id) {
    return jsonResponse({ error: "Forbidden" }, 403);
  }

  try {
    const result = await exposeSandboxWikiServer(user, agent);
    return jsonResponse(result);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `❌ Wiki server error for agent ${agentId}:`,
      errMsg,
    );
    return jsonResponse({
      error: "Failed to start wiki server",
      code: "WIKI_FAILED",
    }, 500);
  }
}
```

- [ ] **Step 4: Add GET /knowledge/:agentId route**

This route handles direct links and the agent picker form submission:

```typescript
const knowledgeAgentMatch = url.pathname.match(/^\/knowledge\/(\d+)$/);
if (knowledgeAgentMatch && req.method === "GET") {
  const user = await getSessionUser(req);
  if (!user) return redirectResponse("/login");

  const agentId = parseInt(knowledgeAgentMatch[1], 10);

  const agent = await getAgentById(agentId);
  if (!agent) return htmlResponse("<h1>Agent not found</h1>", 404);
  if (agent.user_id !== user.id) {
    return htmlResponse("<h1>Forbidden</h1>", 403);
  }

  try {
    const result = await exposeSandboxWikiServer(user, agent);
    return redirectResponse(result.url);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`❌ Wiki server error for agent ${agentId}:`, errMsg);
    return htmlResponse(
      `<h1>Failed to start knowledge base</h1><p>${escapeHtml(errMsg)}</p>`,
      500,
    );
  }
}
```

**Note:** The above uses `escapeHtml` — check if it's available in `main.ts` or needs to be imported from `pages.ts`.

- [ ] **Step 5: Verify the change**

Run: `deno check main.ts`
Expected: No type errors.

- [ ] **Step 6: Commit**

```bash
git add main.ts
git commit -m "Add /knowledge routes for knowledge base viewer"
```

---

### Task 7: Update Project CLAUDE.md

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: Add knowledge base routes to the HTTP Routes section**

In `CLAUDE.md`, find the "### Authenticated" section under "## HTTP Routes". Add the knowledge routes:

```markdown
- `GET /knowledge` — Knowledge base agent picker (redirects if single agent)
- `GET /knowledge/:agentId` — Boot wiki server and redirect to knowledge base
- `POST /api/knowledge/:agentId` — API to boot wiki server, returns `{ url }`
```

- [ ] **Step 2: Add volume directories to the Volume Initialization section**

Find the "### Volume Initialization" section. The directory list in step 4 should include `raw/` and `wiki/`:

```markdown
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`, `raw/`, `wiki/`, etc.
```

- [ ] **Step 3: Add Knowledge Base section to Key Design Principles**

Add a brief section after "### 5. Inbox/Outbox File Convention":

```markdown
### Knowledge Base (wiki/ and raw/)

Agents compile forwarded content into a structured, interlinked wiki:

- **`raw/`** — Immutable source documents (forwarded articles, fetched URLs).
  Format: `YYYY-MM-DD-slug.md` with YAML frontmatter (source, title, date).
- **`wiki/`** — Compiled, interlinked articles with `[[backlinks]]` and
  `wiki/index.md` as the master catalog. Categories emerge from content.
- **Wiki server** (`wiki-server.mjs`) — Runs inside the sandbox on port 8081,
  renders markdown live. Same pattern as file browser (token auth, exposeHttp).
- `memories/` and `wiki/` coexist: `memories/` = personal context about the
  user, `wiki/` = compiled knowledge from external sources.
```

- [ ] **Step 4: Update the File Structure comment**

In the file structure section, add the new file:

```markdown
  lib/
    sandbox-wiki-server.ts     — Source code for wiki-server.mjs (knowledge base viewer, run in sandbox)
```

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md
git commit -m "Document knowledge base feature in project CLAUDE.md"
```

---

### Task 8: Manual Verification

This project has no test infrastructure. Verify the implementation manually.

- [ ] **Step 1: Type check all modified files**

Run: `deno check main.ts lib/sandbox-orchestrator.ts lib/sandbox-claude-md.ts lib/sandbox-wiki-server.ts lib/pages.ts`
Expected: No type errors.

- [ ] **Step 2: Format check**

Run: `deno fmt --check`
Expected: No formatting issues. If there are, run `deno fmt` to fix.

- [ ] **Step 3: Verify dev server starts**

Run: `deno task dev` (or `deno task start`)
Expected: Server starts without errors. Check that `/knowledge` is accessible when logged in.

- [ ] **Step 4: Review the wiki server escaping**

Read `lib/sandbox-wiki-server.ts` and verify:
- Template literal escaping matches the pattern in `lib/sandbox-file-server.ts`
- All `\`` inside the source string are properly escaped
- String interpolation (`${...}`) inside the source string uses escaped `\${...}` so it's treated as literal JavaScript, not evaluated by TypeScript

This is the most error-prone part of the implementation. Compare line by line with `sandbox-file-server.ts` escaping.

- [ ] **Step 5: Commit any fixes**

If formatting or type checks required changes:

```bash
git add -A
git commit -m "Fix formatting and type errors from verification"
```
