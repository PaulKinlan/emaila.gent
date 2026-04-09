/**
 * Knowledge Base Viewer
 *
 * Reads wiki/ and raw/ files from the agent's sandbox volume,
 * renders markdown server-side with marked, and caches the result.
 * Serves the knowledge base at emaila.gent/knowledge/* — no
 * sandbox URLs, no TLS issues.
 */

import { marked } from "marked";
import type { AgentV2, UserV2 } from "../db/schema.ts";
import { Client, Sandbox } from "jsr:@deno/sandbox";
import {
  ensureAgentVolume,
  getOrCreateSandbox,
  withInteractiveSandboxLock,
} from "./sandbox-orchestrator.ts";

const USER_HOME = "/home/app";
const WIKI_DIR = `${USER_HOME}/wiki`;
const RAW_DIR = `${USER_HOME}/raw`;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ============ TYPES ============

interface WikiArticle {
  slug: string;
  title: string;
  html: string;
  sourcesHtml: string;
  backlinksHtml: string;
}

interface WikiCategory {
  name: string;
  articles: Array<{
    title: string;
    slug: string;
    summary: string;
    updated: string;
  }>;
}

interface RawSource {
  filename: string;
  title: string;
  source: string;
  ingested: string;
  html: string;
}

interface KnowledgeCache {
  categories: WikiCategory[];
  articles: Map<string, WikiArticle>;
  sources: RawSource[];
  timestamp: number;
  sidebarHtml: string;
}

// Per-agent in-memory cache
const cacheMap = new Map<number, KnowledgeCache>();

// ============ ESCAPING ============

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ============ MARKDOWN RENDERING ============

// Sanitize raw HTML in markdown to prevent XSS
marked.use({
  renderer: {
    html({ raw }: { raw: string }) {
      return escapeHtml(raw);
    },
  },
});

function resolveWikiLinks(html: string, agentId: number): string {
  return html.replace(
    /\[\[([^\]]+)\]\]/g,
    (_match: string, pageName: string) => {
      const slug = pageName.trim();
      const displayName = slug.split("/").pop() || slug;
      return `<a href="/knowledge/${agentId}/article/${
        encodeURIComponent(slug)
      }" class="wiki-link">${escapeHtml(displayName)}</a>`;
    },
  );
}

function rewriteSourceLinks(html: string, agentId: number): string {
  return html.replace(
    /href="\.\.\/raw\/([^"]+)"/g,
    (_match: string, filename: string) => {
      return `href="/knowledge/${agentId}/raw/${encodeURIComponent(filename)}"`;
    },
  );
}

function extractSection(
  html: string,
  sectionName: string,
): { sectionHtml: string; remainingHtml: string } {
  const regex = new RegExp(
    `<h2[^>]*>${sectionName}</h2>([\\s\\S]*?)(?=<h2|$)`,
  );
  const match = html.match(regex);
  if (!match) return { sectionHtml: "", remainingHtml: html };
  return {
    sectionHtml: match[1].trim(),
    remainingHtml: html.replace(match[0], "").trim(),
  };
}

// ============ INDEX PARSING ============

function parseIndexContent(content: string): WikiCategory[] {
  const categories: WikiCategory[] = [];
  let currentCategory: WikiCategory | null = null;

  for (const line of content.split("\n")) {
    const h2Match = line.match(/^## (.+)/);
    if (h2Match) {
      currentCategory = { name: h2Match[1].trim(), articles: [] };
      categories.push(currentCategory);
      continue;
    }
    if (!currentCategory) continue;

    // Format 1: - [Title](file.md) — summary (Updated: date)
    const linkMatch = line.match(/^- \[(.+?)\]\((.+?\.md)\)(.*)$/);
    if (linkMatch) {
      const title = linkMatch[1];
      const file = linkMatch[2];
      const rest = linkMatch[3];
      const slug = file.replace(/\.md$/, "");
      const summaryMatch = rest.match(
        /(?:\u2014|--) (.+?)(?:\(Updated: (.+?)\)|\(([\d-]+)\))?$/,
      );
      const summary = summaryMatch ? summaryMatch[1].trim() : "";
      const updated = summaryMatch
        ? (summaryMatch[2] || summaryMatch[3] || "").trim()
        : "";
      currentCategory.articles.push({ title, slug, summary, updated });
      continue;
    }

    // Format 2: - [[slug]] — summary (date)
    const wikiMatch = line.match(/^- \[\[(.+?)\]\](.*)$/);
    if (wikiMatch) {
      const slug = wikiMatch[1].trim();
      const rest = wikiMatch[2];
      const words = (slug.split("/").pop() || slug).split("-");
      const title = words
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
      const summaryMatch = rest.match(
        /(?:\u2014|--) (.+?)(?:\(([\d-]+)\))?$/,
      );
      const summary = summaryMatch ? summaryMatch[1].trim() : "";
      const updated = summaryMatch && summaryMatch[2]
        ? summaryMatch[2].trim()
        : "";
      currentCategory.articles.push({ title, slug, summary, updated });
    }
  }

  return categories;
}

function parseFrontmatter(
  content: string,
): { meta: Record<string, string>; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: content };
  const meta: Record<string, string> = {};
  match[1].split("\n").forEach((line) => {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      meta[key] = val;
    }
  });
  return { meta, body: match[2] };
}

// ============ SANDBOX FILE READING ============

async function readKnowledgeFiles(
  user: UserV2,
  agent: AgentV2,
): Promise<{
  wikiFiles: Map<string, string>;
  rawFiles: Map<string, string>;
  indexContent: string;
}> {
  const { sandbox } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(client, user, agent, volumeSlug);
    },
  );

  try {
    const wikiFiles = new Map<string, string>();
    const rawFiles = new Map<string, string>();
    let indexContent = "";

    // List wiki files
    let wikiList = "";
    try {
      wikiList = await sandbox
        .sh`find ${WIKI_DIR} -name '*.md' -type f 2>/dev/null || true`
        .text();
    } catch {
      // No wiki dir yet
    }

    // Read wiki files
    for (const filePath of wikiList.split("\n").filter(Boolean)) {
      try {
        const content = await sandbox.fs.readTextFile(filePath);
        const relativePath = filePath.slice(WIKI_DIR.length + 1); // e.g. "transformer-architecture.md"
        if (relativePath === "index.md") {
          indexContent = content;
        } else {
          const slug = relativePath.replace(/\.md$/, "");
          wikiFiles.set(slug, content);
        }
      } catch {
        // Skip unreadable files
      }
    }

    // List raw files
    let rawList = "";
    try {
      rawList = await sandbox
        .sh`find ${RAW_DIR} -name '*.md' -type f 2>/dev/null || true`
        .text();
    } catch {
      // No raw dir yet
    }

    // Read raw files
    for (const filePath of rawList.split("\n").filter(Boolean)) {
      try {
        const content = await sandbox.fs.readTextFile(filePath);
        const filename = filePath.split("/").pop() || filePath;
        rawFiles.set(filename, content);
      } catch {
        // Skip unreadable files
      }
    }

    return { wikiFiles, rawFiles, indexContent };
  } finally {
    try {
      await sandbox.close();
    } catch {
      // ignore close errors
    }
  }
}

// ============ CACHE BUILDING ============

function buildCache(
  agentId: number,
  wikiFiles: Map<string, string>,
  rawFiles: Map<string, string>,
  indexContent: string,
): KnowledgeCache {
  // Parse index
  let categories = indexContent ? parseIndexContent(indexContent) : [];

  // Fallback: scan wiki files if index is empty/broken
  const totalArticles = categories.reduce(
    (sum, c) => sum + c.articles.length,
    0,
  );
  if (totalArticles === 0 && wikiFiles.size > 0) {
    const articles = [...wikiFiles.keys()].map((slug) => {
      const words = (slug.split("/").pop() || slug).split("-");
      const title = words
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
      return { title, slug, summary: "", updated: "" };
    });
    categories = [{ name: "Articles", articles }];
  }

  // Render articles
  const articles = new Map<string, WikiArticle>();
  for (const [slug, content] of wikiFiles) {
    let html = marked.parse(content) as string;
    html = resolveWikiLinks(html, agentId);
    html = rewriteSourceLinks(html, agentId);

    const sources = extractSection(html, "Sources");
    html = sources.remainingHtml;
    const backlinks = extractSection(html, "Backlinks");
    html = backlinks.remainingHtml;

    // Extract title from first h1
    const titleMatch = html.match(/<h1[^>]*>(.*?)<\/h1>/);
    const title = titleMatch
      ? titleMatch[1].replace(/<[^>]+>/g, "")
      : slug.split("/").pop() || slug;

    articles.set(slug, {
      slug,
      title,
      html,
      sourcesHtml: sources.sectionHtml,
      backlinksHtml: backlinks.sectionHtml,
    });
  }

  // Render raw sources
  const sources: RawSource[] = [];
  for (const [filename, content] of rawFiles) {
    const { meta, body } = parseFrontmatter(content);
    const html = marked.parse(body) as string;
    sources.push({
      filename,
      title: meta.title || filename.replace(/\.md$/, ""),
      source: meta.source || "",
      ingested: meta.ingested || "",
      html,
    });
  }
  sources.sort((a, b) => b.ingested.localeCompare(a.ingested));

  // Build sidebar HTML
  let sidebarHtml = '<div class="nav-section"><h3>Navigation</h3>' +
    '<a href="AGENT_PREFIX/">Main page</a>' +
    '<a href="AGENT_PREFIX/sources">Sources</a>' +
    "</div>";
  for (const cat of categories) {
    sidebarHtml += '<div class="nav-section"><h3>' +
      escapeHtml(cat.name) + "</h3>";
    for (const a of cat.articles) {
      sidebarHtml += '<a href="AGENT_PREFIX/article/' +
        encodeURIComponent(a.slug) + '">' + escapeHtml(a.title) + "</a>";
    }
    sidebarHtml += "</div>";
  }

  return {
    categories,
    articles,
    sources,
    timestamp: Date.now(),
    sidebarHtml,
  };
}

// ============ PUBLIC API ============

async function getCache(
  user: UserV2,
  agent: AgentV2,
): Promise<KnowledgeCache> {
  const existing = cacheMap.get(agent.id);
  if (existing && Date.now() - existing.timestamp < CACHE_TTL_MS) {
    return existing;
  }

  const { wikiFiles, rawFiles, indexContent } = await readKnowledgeFiles(
    user,
    agent,
  );
  const cache = buildCache(agent.id, wikiFiles, rawFiles, indexContent);
  cacheMap.set(agent.id, cache);
  return cache;
}

/**
 * Invalidate cache for an agent (e.g., after agent execution completes)
 */
export function invalidateKnowledgeCache(agentId: number): void {
  cacheMap.delete(agentId);
}

// ============ HTML TEMPLATES ============

const CSS = `
@font-face { font-family: "Geist"; src: url("https://cdn.vercel.com/geist/font/sans/GeistVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
@font-face { font-family: "Geist Mono"; src: url("https://cdn.vercel.com/geist/font/mono/GeistMonoVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
:root { --bg: #f8f9fa; --fg: #202122; --muted: #54595d; --border: #a2a9b1; --link: #0645ad; --link-visited: #0b0080; --link-hover: #3366cc; --content-bg: #fff; --sidebar-bg: #f8f9fa; --header-bg: #fff; --header-border: #a7d7f9; --code-bg: #f8f9fa; --toc-bg: #f8f9fa; --highlight: #eaf3ff; --font: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; --font-mono: "Geist Mono", "SF Mono", "Consolas", monospace; }
@media (prefers-color-scheme: dark) { :root { --bg: #101418; --fg: #c8ccd1; --muted: #8a8e93; --border: #3a3f47; --link: #6b9fde; --link-visited: #8b7fcf; --link-hover: #89b4e8; --content-bg: #181c20; --sidebar-bg: #14181c; --header-bg: #1a1e24; --header-border: #2a4a6a; --code-bg: #1e2228; --toc-bg: #1a1e22; --highlight: #1a2a3a; } }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: var(--font); background: var(--bg); color: var(--fg); font-size: 14px; line-height: 1.6; -webkit-font-smoothing: antialiased; }
a { color: var(--link); text-decoration: none; } a:visited { color: var(--link-visited); } a:hover { text-decoration: underline; color: var(--link-hover); }
.wiki-link { }
.site-header { background: var(--header-bg); border-bottom: 3px solid var(--header-border); padding: 0.5rem 1rem; display: flex; align-items: center; justify-content: space-between; }
.site-title { font-size: 1.5rem; font-weight: normal; font-variant: small-caps; letter-spacing: 0.02em; } .site-title a { color: var(--fg); }
.site-subtitle { font-size: 0.75rem; color: var(--muted); }
.header-right { display: flex; align-items: center; gap: 0.75rem; }
.search-box { padding: 0.3rem 0.5rem; border: 1px solid var(--border); border-radius: 2px; font-size: 0.8rem; background: var(--content-bg); color: var(--fg); width: 160px; font-family: var(--font); }
.page-wrapper { display: flex; min-height: calc(100vh - 50px); }
.sidebar { width: 200px; flex-shrink: 0; background: var(--sidebar-bg); border-right: 1px solid var(--border); padding: 1rem 0.75rem; font-size: 0.8rem; overflow-y: auto; }
.sidebar .nav-section { margin-bottom: 1rem; }
.sidebar .nav-section h3 { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 0.25rem; padding-bottom: 0.15rem; border-bottom: 1px solid var(--border); }
.sidebar .nav-section a { display: block; padding: 0.15rem 0; color: var(--link); font-size: 0.8rem; line-height: 1.4; }
.content-area { flex: 1; max-width: 960px; background: var(--content-bg); border-right: 1px solid var(--border); padding: 1.5rem 2rem; }
.right-panel { width: 220px; flex-shrink: 0; padding: 1rem; font-size: 0.85rem; }
.article h1 { font-size: 1.8rem; font-weight: normal; margin-bottom: 0.25rem; border-bottom: 1px solid var(--border); padding-bottom: 0.25rem; }
.article h2 { font-size: 1.2rem; font-weight: normal; margin-top: 1.5rem; margin-bottom: 0.25rem; border-bottom: 1px solid var(--border); padding-bottom: 0.15rem; }
.article h3 { font-size: 1rem; font-weight: bold; margin-top: 1.25rem; margin-bottom: 0.25rem; }
.article p { margin-bottom: 0.75rem; }
.article ul, .article ol { margin-bottom: 0.75rem; padding-left: 2.5rem; } .article li { margin-bottom: 0.2rem; }
.article pre { background: var(--code-bg); padding: 0.75rem 1rem; overflow-x: auto; border: 1px solid var(--border); margin-bottom: 0.75rem; font-family: var(--font-mono); font-size: 0.9em; }
.article code { font-family: var(--font-mono); font-size: 0.9em; background: var(--code-bg); padding: 0.1rem 0.3rem; } .article pre code { background: none; padding: 0; }
.article blockquote { border-left: 3px solid var(--border); padding: 0.25rem 1rem; color: var(--muted); margin-bottom: 0.75rem; background: var(--highlight); }
.panel { background: var(--toc-bg); border: 1px solid var(--border); padding: 0.75rem; margin-bottom: 1rem; }
.panel h3 { font-size: 0.8rem; font-weight: bold; margin-bottom: 0.5rem; border-bottom: 1px solid var(--border); padding-bottom: 0.25rem; }
.panel ul { list-style: none; padding: 0; margin: 0; font-size: 0.85rem; } .panel li { padding: 0.15rem 0; }
.category { margin-bottom: 1.5rem; }
.category h2 { font-size: 1.1rem; font-weight: normal; border-bottom: 1px solid var(--border); padding-bottom: 0.15rem; margin-bottom: 0.5rem; }
.article-card { padding: 0.3rem 0; } .article-card .summary { color: var(--muted); font-size: 0.85rem; } .article-card .meta { color: var(--muted); font-size: 0.75rem; }
.source-item { padding: 0.5rem 0; border-bottom: 1px solid var(--border); } .source-item .meta { color: var(--muted); font-size: 0.8rem; }
.empty-state { text-align: center; padding: 4rem 2rem; color: var(--muted); } .empty-state h2 { font-size: 1.3rem; margin-bottom: 1rem; color: var(--fg); } .empty-state p { max-width: 500px; margin: 0 auto 1rem; }
.stats { font-size: 0.8rem; color: var(--muted); margin-bottom: 1rem; }
@media (max-width: 768px) { .sidebar, .right-panel { display: none; } .content-area { max-width: 100%; } }
`.trim();

function wikiPageLayout(
  title: string,
  content: string,
  sidebarHtml: string,
  agentId: number,
  rightPanel?: string,
): string {
  const prefix = `/knowledge/${agentId}`;
  const sidebar = sidebarHtml.replace(/AGENT_PREFIX\//g, prefix + "/");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} \u2014 Knowledge Base</title>
<style>${CSS}</style>
</head>
<body>
<div class="site-header">
<div><div class="site-title"><a href="${prefix}">Knowledge Base</a></div><div class="site-subtitle">Personal Encyclopedia</div></div>
<div class="header-right">
<form action="${prefix}/search" method="GET" style="margin:0;">
<input type="text" name="q" placeholder="Search articles..." class="search-box">
</form>
</div>
</div>
<div class="page-wrapper">
<div class="sidebar">${sidebar}</div>
<div class="content-area">${content}</div>
${rightPanel ? `<div class="right-panel">${rightPanel}</div>` : ""}
</div>
</body>
</html>`;
}

// ============ PAGE RENDERERS ============

export async function renderKnowledgeIndex(
  user: UserV2,
  agent: AgentV2,
): Promise<string> {
  const cache = await getCache(user, agent);

  if (cache.categories.length === 0) {
    return wikiPageLayout(
      "Knowledge Base",
      `<div class="empty-state">
        <h2>Your knowledge base is empty</h2>
        <p>Forward an article, URL, or research request to your agent to get started.</p>
        <p>The agent will save the source and compile it into interlinked wiki articles.</p>
      </div>`,
      cache.sidebarHtml,
      agent.id,
    );
  }

  let totalArticles = 0;
  let categoriesHtml = "";
  for (const cat of cache.categories) {
    totalArticles += cat.articles.length;
    let articlesHtml = "";
    for (const a of cat.articles) {
      articlesHtml += `<div class="article-card">
        <a href="/knowledge/${agent.id}/article/${
        encodeURIComponent(a.slug)
      }">${escapeHtml(a.title)}</a>
        ${
        a.summary
          ? `<span class="summary"> \u2014 ${escapeHtml(a.summary)}</span>`
          : ""
      }
        ${
        a.updated ? `<span class="meta"> (${escapeHtml(a.updated)})</span>` : ""
      }
      </div>`;
    }
    categoriesHtml += `<div class="category">
      <h2>${escapeHtml(cat.name)}</h2>
      ${articlesHtml}
    </div>`;
  }

  const stats = `<p class="stats">${totalArticles} article${
    totalArticles !== 1 ? "s" : ""
  } across ${cache.categories.length} categor${
    cache.categories.length !== 1 ? "ies" : "y"
  }</p>`;

  return wikiPageLayout(
    "Knowledge Base",
    stats + categoriesHtml,
    cache.sidebarHtml,
    agent.id,
  );
}

export async function renderKnowledgeArticle(
  user: UserV2,
  agent: AgentV2,
  slug: string,
): Promise<string | null> {
  // Reject path traversal
  if (slug.includes("..") || slug.includes("\0")) return null;

  const cache = await getCache(user, agent);
  const article = cache.articles.get(slug);
  if (!article) return null;

  let rightPanel = "";
  if (article.sourcesHtml) {
    rightPanel +=
      `<div class="panel"><h3>Sources</h3>${article.sourcesHtml}</div>`;
  }
  if (article.backlinksHtml) {
    rightPanel +=
      `<div class="panel"><h3>Backlinks</h3>${article.backlinksHtml}</div>`;
  }

  return wikiPageLayout(
    article.title,
    `<div class="article">${article.html}</div>`,
    cache.sidebarHtml,
    agent.id,
    rightPanel,
  );
}

export async function renderKnowledgeSources(
  user: UserV2,
  agent: AgentV2,
): Promise<string> {
  const cache = await getCache(user, agent);

  if (cache.sources.length === 0) {
    return wikiPageLayout(
      "Sources",
      `<div class="empty-state">
        <h2>No sources yet</h2>
        <p>Forward articles and URLs to your agent. The originals are saved here.</p>
      </div>`,
      cache.sidebarHtml,
      agent.id,
    );
  }

  let html =
    `<h1 style="font-size:1.8rem;font-weight:normal;border-bottom:1px solid var(--border);padding-bottom:0.25rem;margin-bottom:0.5rem;">Sources</h1>`;
  html += `<p class="stats">${cache.sources.length} source document${
    cache.sources.length !== 1 ? "s" : ""
  }</p>`;

  for (const s of cache.sources) {
    const sourceLink = s.source
      ? `<br><a href="${escapeHtml(s.source)}" rel="noopener">${
        escapeHtml(s.source)
      }</a>`
      : "";
    html += `<div class="source-item">
      <div><a href="/knowledge/${agent.id}/raw/${
      encodeURIComponent(s.filename)
    }">${escapeHtml(s.title)}</a></div>
      <div class="meta">Ingested: ${escapeHtml(s.ingested)}${sourceLink}</div>
    </div>`;
  }

  return wikiPageLayout("Sources", html, cache.sidebarHtml, agent.id);
}

export async function renderKnowledgeRaw(
  user: UserV2,
  agent: AgentV2,
  filename: string,
): Promise<string | null> {
  if (filename.includes("..") || filename.includes("\0")) return null;

  const cache = await getCache(user, agent);
  const source = cache.sources.find((s) => s.filename === filename);
  if (!source) return null;

  let metaHtml = "";
  if (source.source || source.ingested) {
    metaHtml = `<div class="panel"><h3>Source Info</h3><ul>`;
    if (source.source) {
      metaHtml += `<li><strong>URL</strong>: <a href="${
        escapeHtml(source.source)
      }" rel="noopener">${escapeHtml(source.source)}</a></li>`;
    }
    if (source.ingested) {
      metaHtml += `<li><strong>Ingested</strong>: ${
        escapeHtml(source.ingested)
      }</li>`;
    }
    metaHtml += `</ul></div>`;
  }

  return wikiPageLayout(
    source.title,
    `<div class="article"><h1>${
      escapeHtml(source.title)
    }</h1>${source.html}</div>`,
    cache.sidebarHtml,
    agent.id,
    metaHtml,
  );
}

export async function renderKnowledgeSearch(
  user: UserV2,
  agent: AgentV2,
  query: string,
): Promise<string> {
  const cache = await getCache(user, agent);
  const q = query.toLowerCase();
  const results: Array<{
    title: string;
    slug: string;
    category: string;
    summary: string;
  }> = [];

  for (const cat of cache.categories) {
    for (const a of cat.articles) {
      if (
        a.title.toLowerCase().includes(q) ||
        a.summary.toLowerCase().includes(q)
      ) {
        results.push({ ...a, category: cat.name });
      }
    }
  }

  let html =
    `<h1 style="font-size:1.8rem;font-weight:normal;border-bottom:1px solid var(--border);padding-bottom:0.25rem;margin-bottom:0.5rem;">Search: &ldquo;${
      escapeHtml(query)
    }&rdquo;</h1>`;
  if (results.length === 0) {
    html +=
      '<p style="color:var(--muted);margin-top:1rem;">No articles found.</p>';
  } else {
    html += `<p class="stats">${results.length} result${
      results.length !== 1 ? "s" : ""
    }</p>`;
    for (const r of results) {
      html += `<div class="article-card">
        <a href="/knowledge/${agent.id}/article/${
        encodeURIComponent(r.slug)
      }">${escapeHtml(r.title)}</a>
        <span class="meta"> in ${escapeHtml(r.category)}</span>
        ${
        r.summary
          ? `<br><span class="summary">${escapeHtml(r.summary)}</span>`
          : ""
      }
      </div>`;
    }
  }

  return wikiPageLayout("Search", html, cache.sidebarHtml, agent.id);
}
