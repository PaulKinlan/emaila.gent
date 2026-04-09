/**
 * Wiki server source code — runs INSIDE the Deno Sandbox.
 *
 * This file is NOT executed by Deno Deploy directly. It exports the source code
 * as string constants that get written to the sandbox and executed
 * with Node.js inside the sandbox.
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

// Sanitize: escape raw HTML in markdown to prevent XSS from external sources
marked.setOptions({ renderer: new marked.Renderer(), breaks: false });
marked.use({
  renderer: {
    html(token) { return escapeHtml(token.raw || token.text || ""); }
  }
});

const PORT = 8081;
const HOME = "/home/app";
const HOME_PREFIX = HOME + "/";
const WIKI_DIR = HOME + "/wiki";
const WIKI_PREFIX = WIKI_DIR + "/";
const RAW_DIR = HOME + "/raw";
const RAW_PREFIX = RAW_DIR + "/";
const TOKEN = process.env.WIKI_SERVER_TOKEN || "";
const TOKEN_TTL_S = parseInt(process.env.WIKI_SERVER_TOKEN_TTL_S || "3600", 10);
const TOKEN_EXPIRES = Date.now() + (TOKEN_TTL_S * 1000);
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const COOKIE_NAME = "wiki_session";
const MAX_FILE_SIZE = 5 * 1024 * 1024;

const SESSION_SECRET = crypto.createHash("sha256").update(TOKEN + ":wiki-session").digest("hex");

// ============ BLOCKED PATHS (defense-in-depth) ============

const BLOCKED_PREFIXES = [".env", ".ssh", ".mail", "queue", ".agent-results", ".agent-journal", "node_modules"];

function isBlocked(relativePath) {
  const parts = relativePath.split("/").filter(Boolean);
  for (const part of parts) {
    for (const prefix of BLOCKED_PREFIXES) {
      if (part === prefix || part.startsWith(prefix)) return true;
    }
  }
  return false;
}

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

/** Resolve [[wiki-links]] to <a> tags using absolute paths from wiki root */
function resolveWikiLinks(html) {
  return html.replace(/\\[\\[([^\\]]+)\\]\\]/g, (match, pageName) => {
    const slug = pageName.trim();
    const displayName = slug.split("/").pop();
    return '<a href="/article/' + encodeURIComponent(slug) + '" class="wiki-link">' + escapeHtml(displayName) + '</a>';
  });
}

/** Rewrite relative ../raw/ links to absolute /raw/ links */
function rewriteSourceLinks(html) {
  return html.replace(/href="(\\.\\.\\/raw\\/[^"]+)"/g, (match, relPath) => {
    const filename = relPath.split("/").pop();
    return 'href="/raw/' + encodeURIComponent(filename) + '"';
  });
}

/** Extract a ## Section from markdown content, returning {sectionHtml, remainingHtml} */
function extractSection(html, sectionName) {
  // Match <h2>SectionName</h2> ... until next <h2> or end
  const regex = new RegExp('<h2>' + sectionName + '</h2>([\\\\s\\\\S]*?)(?=<h2>|$)');
  const match = html.match(regex);
  if (!match) return { sectionHtml: "", remainingHtml: html };
  const sectionHtml = match[1].trim();
  const remainingHtml = html.replace(match[0], "").trim();
  return { sectionHtml, remainingHtml };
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
  if (userPath.includes("\\0")) return null;
  if (userPath.includes("..")) return null;
  const resolved = path.resolve(base, userPath);
  if (resolved !== base && !resolved.startsWith(base + "/")) return null;
  // Check blocked prefixes
  const relativePath = resolved.slice(base.length);
  if (isBlocked(relativePath)) return null;
  return resolved;
}

/** Safely resolve a path and verify via realpath (follows symlinks) */
async function safePathReal(base, userPath) {
  const resolved = safePath(base, userPath);
  if (!resolved) return null;
  try {
    const real = await fs.realpath(resolved);
    const realBase = await fs.realpath(base);
    if (real !== realBase && !real.startsWith(realBase + "/")) return null;
    const realRelative = real.slice(realBase.length);
    if (isBlocked(realRelative)) return null;
    return real;
  } catch {
    return resolved; // file may not exist yet
  }
}

/** Parse index.md into categories and articles */
async function parseIndex() {
  let content;
  try {
    content = await fs.readFile(path.join(WIKI_DIR, "index.md"), "utf-8");
  } catch {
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
    // Match format 1: - [Title](file.md) — summary (Updated: date)
    const linkMatch = line.match(/^- \\[(.+?)\\]\\((.+?\\.md)\\)(.*)$/);
    if (linkMatch && currentCategory) {
      const title = linkMatch[1];
      const file = linkMatch[2];
      const rest = linkMatch[3];
      const slug = file.replace(/\\.md$/, "");
      const summaryMatch = rest.match(/(?:\\u2014|--) (.+?)(?:\\(Updated: (.+?)\\)|\\(([\\d-]+)\\))?$/);
      const summary = summaryMatch ? summaryMatch[1].trim() : "";
      const updated = summaryMatch ? (summaryMatch[2] || summaryMatch[3] || "").trim() : "";
      currentCategory.articles.push({ title, slug, summary, updated });
      continue;
    }
    // Match format 2: - [[slug]] — summary (date)
    const wikiMatch = line.match(/^- \\[\\[(.+?)\\]\\](.*)$/);
    if (wikiMatch && currentCategory) {
      const slug = wikiMatch[1].trim();
      const rest = wikiMatch[2];
      const words = slug.split("/").pop().split("-");
      const title = words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
      const summaryMatch = rest.match(/(?:\\u2014|--) (.+?)(?:\\(([\\d-]+)\\))?$/);
      const summary = summaryMatch ? summaryMatch[1].trim() : "";
      const updated = summaryMatch && summaryMatch[2] ? summaryMatch[2].trim() : "";
      currentCategory.articles.push({ title, slug, summary, updated });
    }
  }

  const totalArticles = categories.reduce((sum, c) => sum + c.articles.length, 0);
  if (categories.length === 0 || totalArticles === 0) return await scanWikiFiles();
  return categories;
}

/** Fallback: scan wiki directory for .md files when index.md is missing/broken */
async function scanWikiFiles(dir, prefix) {
  dir = dir || WIKI_DIR;
  prefix = prefix || "";
  const articles = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "index.md") continue;
      if (entry.isDirectory()) {
        const subArticles = await scanWikiFiles(path.join(dir, entry.name), prefix + entry.name + "/");
        articles.push(...subArticles);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const slug = prefix + entry.name.replace(/\\.md$/, "");
        const words = entry.name.replace(/\\.md$/, "").split("-");
        const title = words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
        articles.push({ title, slug, summary: "", updated: "" });
      }
    }
  } catch { /* empty */ }
  if (!prefix && articles.length === 0) return [];
  if (!prefix) return [{ name: "Articles", articles }];
  return articles;
}

// ============ HTML TEMPLATE ============

// Cache for sidebar navigation (rebuilt on each server start)
let _sidebarCache = null;
let _sidebarCacheTime = 0;

async function getSidebarNav() {
  // Cache for 30s to avoid re-reading index on every page
  if (_sidebarCache && Date.now() - _sidebarCacheTime < 30000) return _sidebarCache;
  const categories = await parseIndex();
  let html = '';
  html += '<div class="nav-section"><h3>Navigation</h3>';
  html += '<a href="/">Main page</a>';
  html += '<a href="/sources">Sources</a>';
  html += '</div>';
  for (const cat of categories) {
    html += '<div class="nav-section"><h3>' + escapeHtml(cat.name) + '</h3>';
    for (const a of cat.articles) {
      html += '<a href="/article/' + encodeURIComponent(a.slug) + '">' + escapeHtml(a.title) + '</a>';
    }
    html += '</div>';
  }
  _sidebarCache = html;
  _sidebarCacheTime = Date.now();
  return html;
}

async function pageLayout(title, content, rightPanel) {
  const sidebarNav = await getSidebarNav();
  rightPanel = rightPanel || "";
  return '<!DOCTYPE html>' +
'<html lang="en">' +
'<head>' +
'<meta charset="utf-8">' +
'<meta name="viewport" content="width=device-width, initial-scale=1">' +
'<title>' + escapeHtml(title) + ' \\u2014 Knowledge Base</title>' +
'<style>' +
'@font-face { font-family: "Geist"; src: url("https://cdn.vercel.com/geist/font/sans/GeistVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }' +
'@font-face { font-family: "Geist Mono"; src: url("https://cdn.vercel.com/geist/font/mono/GeistMonoVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }' +
':root { --bg: #f8f9fa; --fg: #202122; --muted: #54595d; --border: #a2a9b1; --link: #0645ad; --link-visited: #0b0080; --link-hover: #3366cc; --content-bg: #fff; --sidebar-bg: #f8f9fa; --header-bg: #fff; --header-border: #a7d7f9; --code-bg: #f8f9fa; --toc-bg: #f8f9fa; --highlight: #eaf3ff; --font: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", "Roboto", sans-serif; --font-mono: "Geist Mono", "SF Mono", "Fira Code", "Consolas", monospace; }' +
'@media (prefers-color-scheme: dark) { :root { --bg: #101418; --fg: #c8ccd1; --muted: #8a8e93; --border: #3a3f47; --link: #6b9fde; --link-visited: #8b7fcf; --link-hover: #89b4e8; --content-bg: #181c20; --sidebar-bg: #14181c; --header-bg: #1a1e24; --header-border: #2a4a6a; --code-bg: #1e2228; --toc-bg: #1a1e22; --highlight: #1a2a3a; } }' +
'* { box-sizing: border-box; margin: 0; padding: 0; }' +
'body { font-family: var(--font); background: var(--bg); color: var(--fg); font-size: 14px; line-height: 1.6; -webkit-font-smoothing: antialiased; }' +
'a { color: var(--link); text-decoration: none; } a:visited { color: var(--link-visited); } a:hover { text-decoration: underline; color: var(--link-hover); }' +
'.wiki-link { } .wiki-link.broken { color: #ba0000; }' +
/* Header */
'.site-header { background: var(--header-bg); border-bottom: 3px solid var(--header-border); padding: 0.5rem 1rem; display: flex; align-items: center; justify-content: space-between; }' +
'.site-title { font-family: var(--font); font-size: 1.5rem; font-weight: normal; font-variant: small-caps; letter-spacing: 0.02em; }' +
'.site-title a { color: var(--fg); }' +
'.site-subtitle { font-size: 0.75rem; color: var(--muted); font-family: var(--font); }' +
'.header-right { display: flex; align-items: center; gap: 0.75rem; }' +
'.search-box { padding: 0.3rem 0.5rem; border: 1px solid var(--border); border-radius: 2px; font-size: 0.8rem; background: var(--content-bg); color: var(--fg); width: 160px; font-family: var(--font); }' +
/* Layout: sidebar + content */
'.page-wrapper { display: flex; min-height: calc(100vh - 50px); }' +
'.sidebar { width: 200px; flex-shrink: 0; background: var(--sidebar-bg); border-right: 1px solid var(--border); padding: 1rem 0.75rem; font-family: var(--font); font-size: 0.8rem; overflow-y: auto; }' +
'.sidebar .nav-section { margin-bottom: 1rem; }' +
'.sidebar .nav-section h3 { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 0.25rem; padding-bottom: 0.15rem; border-bottom: 1px solid var(--border); }' +
'.sidebar .nav-section a { display: block; padding: 0.15rem 0; color: var(--link); font-size: 0.8rem; line-height: 1.4; }' +
'.content-area { flex: 1; max-width: 960px; background: var(--content-bg); border-right: 1px solid var(--border); padding: 1.5rem 2rem; }' +
'.right-panel { width: 220px; flex-shrink: 0; padding: 1rem; font-family: var(--font); font-size: 0.85rem; }' +
/* Article styling */
'.article h1 { font-family: var(--font); font-size: 1.8rem; font-weight: normal; margin-bottom: 0.25rem; border-bottom: 1px solid var(--border); padding-bottom: 0.25rem; }' +
'.article h2 { font-family: var(--font); font-size: 1.2rem; font-weight: normal; margin-top: 1.5rem; margin-bottom: 0.25rem; border-bottom: 1px solid var(--border); padding-bottom: 0.15rem; }' +
'.article h3 { font-family: var(--font); font-size: 1rem; font-weight: bold; margin-top: 1.25rem; margin-bottom: 0.25rem; }' +
'.article p { margin-bottom: 0.75rem; }' +
'.article ul, .article ol { margin-bottom: 0.75rem; padding-left: 2.5rem; }' +
'.article li { margin-bottom: 0.2rem; }' +
'.article pre { background: var(--code-bg); padding: 0.75rem 1rem; overflow-x: auto; border: 1px solid var(--border); margin-bottom: 0.75rem; font-family: var(--font-mono); font-size: 0.9em; }' +
'.article code { font-family: var(--font-mono); font-size: 0.9em; background: var(--code-bg); padding: 0.1rem 0.3rem; }' +
'.article pre code { background: none; padding: 0; }' +
'.article blockquote { border-left: 3px solid var(--border); padding: 0.25rem 1rem; color: var(--muted); margin-bottom: 0.75rem; background: var(--highlight); }' +
/* Table of contents */
'.toc { background: var(--toc-bg); border: 1px solid var(--border); display: inline-block; padding: 0.75rem 1.5rem 0.75rem 0.75rem; margin: 0 0 1rem 0; font-family: var(--font); font-size: 0.85rem; min-width: 200px; }' +
'.toc-title { font-weight: bold; text-align: center; margin-bottom: 0.5rem; }' +
'.toc ol { padding-left: 1.5rem; margin: 0; } .toc li { padding: 0.1rem 0; }' +
/* Sidebar panels (sources/backlinks) */
'.panel { background: var(--toc-bg); border: 1px solid var(--border); padding: 0.75rem; margin-bottom: 1rem; font-family: var(--font); }' +
'.panel h3 { font-size: 0.8rem; font-weight: bold; margin-bottom: 0.5rem; border-bottom: 1px solid var(--border); padding-bottom: 0.25rem; }' +
'.panel ul { list-style: none; padding: 0; margin: 0; font-size: 0.85rem; }' +
'.panel li { padding: 0.15rem 0; }' +
/* Index page */
'.category { margin-bottom: 1.5rem; }' +
'.category h2 { font-family: var(--font); font-size: 1.1rem; font-weight: normal; color: var(--fg); border-bottom: 1px solid var(--border); padding-bottom: 0.15rem; margin-bottom: 0.5rem; }' +
'.article-card { padding: 0.3rem 0; } .article-card a { font-weight: normal; }' +
'.article-card .summary { color: var(--muted); font-size: 0.85rem; font-family: var(--font); }' +
'.article-card .meta { color: var(--muted); font-size: 0.75rem; font-family: var(--font); }' +
/* Source page */
'.source-item { padding: 0.5rem 0; border-bottom: 1px solid var(--border); }' +
'.source-item .title { font-weight: normal; }' +
'.source-item .meta { color: var(--muted); font-size: 0.8rem; font-family: var(--font); }' +
/* Empty state */
'.empty-state { text-align: center; padding: 4rem 2rem; color: var(--muted); font-family: var(--font); }' +
'.empty-state h2 { font-size: 1.3rem; margin-bottom: 1rem; color: var(--fg); }' +
'.empty-state p { max-width: 500px; margin: 0 auto 1rem; }' +
'.empty-state code { background: var(--code-bg); padding: 0.2rem 0.5rem; border-radius: 2px; font-family: var(--font-mono); }' +
/* Stats */
'.stats { font-family: var(--font); font-size: 0.8rem; color: var(--muted); margin-bottom: 1rem; }' +
/* Responsive */
'@media (max-width: 768px) { .sidebar, .right-panel { display: none; } .content-area { max-width: 100%; } }' +
'</style>' +
'</head>' +
'<body>' +
'<div class="site-header">' +
'<div><div class="site-title"><a href="/">Knowledge Base</a></div><div class="site-subtitle">Personal Encyclopedia</div></div>' +
'<div class="header-right">' +
'<form action="/search" method="GET" style="margin:0;">' +
'<input type="text" name="q" placeholder="Search articles..." class="search-box">' +
'</form>' +
'</div>' +
'</div>' +
'<div class="page-wrapper">' +
'<div class="sidebar">' + sidebarNav + '</div>' +
'<div class="content-area">' + content + '</div>' +
(rightPanel ? '<div class="right-panel">' + rightPanel + '</div>' : '') +
'</div>' +
'</body>' +
'</html>';
}

// ============ PAGE HANDLERS ============

async function handleIndex() {
  const categories = await parseIndex();

  if (categories.length === 0) {
    return await pageLayout("Knowledge Base",
      '<div class="empty-state">' +
      '<h2>Your knowledge base is empty</h2>' +
      '<p>Forward an article, URL, or research request to your agent to get started.</p>' +
      '<p>The agent will save the source and compile it into interlinked wiki articles.</p>' +
      '</div>');
  }

  let totalArticles = 0;
  let categoriesHtml = "";
  for (const cat of categories) {
    totalArticles += cat.articles.length;
    let articlesHtml = "";
    for (const a of cat.articles) {
      articlesHtml += '<div class="article-card">' +
        '<a href="/article/' + encodeURIComponent(a.slug) + '">' + escapeHtml(a.title) + '</a>' +
        (a.summary ? ' <span class="summary">\\u2014 ' + escapeHtml(a.summary) + '</span>' : "") +
        (a.updated ? ' <span class="meta">(Updated: ' + escapeHtml(a.updated) + ')</span>' : "") +
        '</div>';
    }
    categoriesHtml += '<div class="category">' +
      '<h2>' + escapeHtml(cat.name) + '</h2>' +
      articlesHtml +
      '</div>';
  }

  const stats = '<p style="color:var(--muted);font-size:0.9rem;margin-bottom:1.5rem;">' +
    totalArticles + ' article' + (totalArticles !== 1 ? 's' : '') +
    ' across ' + categories.length + ' categor' + (categories.length !== 1 ? 'ies' : 'y') +
    '</p>';

  return await pageLayout("Knowledge Base", stats + categoriesHtml);
}

async function handleArticle(slug) {
  const filePath = await safePathReal(WIKI_DIR, slug + ".md");
  if (!filePath) return null;

  let content;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_FILE_SIZE) return await pageLayout(slug, '<p>Article too large to display.</p>');
    content = await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }

  let html = marked.parse(content);
  html = resolveWikiLinks(html);
  html = rewriteSourceLinks(html);

  // Extract Sources and Backlinks into sidebar panels
  const sources = extractSection(html, "Sources");
  html = sources.remainingHtml;
  const backlinks = extractSection(html, "Backlinks");
  html = backlinks.remainingHtml;

  let rightPanel = "";
  if (sources.sectionHtml) {
    rightPanel += '<div class="panel"><h3>Sources</h3>' + sources.sectionHtml + '</div>';
  }
  if (backlinks.sectionHtml) {
    rightPanel += '<div class="panel"><h3>Backlinks</h3>' + backlinks.sectionHtml + '</div>';
  }

  const displayTitle = slug.split("/").pop() || slug;
  return await pageLayout(displayTitle, '<div class="article">' + html + '</div>', rightPanel);
}

async function handleSources() {
  let entries;
  try {
    entries = await fs.readdir(RAW_DIR, { withFileTypes: true });
  } catch {
    return await pageLayout("Sources",
      '<div class="empty-state">' +
      '<h2>No sources yet</h2>' +
      '<p>Forward articles and URLs to your agent. The originals are saved here.</p>' +
      '</div>');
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

  files.sort((a, b) => new Date(b.mtime).getTime() - new Date(a.mtime).getTime());

  if (files.length === 0) {
    return await pageLayout("Sources",
      '<div class="empty-state">' +
      '<h2>No sources yet</h2>' +
      '<p>Forward articles and URLs to your agent. The originals are saved here.</p>' +
      '</div>');
  }

  let html = '<h1>Sources</h1>' +
    '<p style="color:var(--muted);font-size:0.9rem;margin-bottom:1.5rem;">' +
    files.length + ' source document' + (files.length !== 1 ? 's' : '') + '</p>';
  for (const f of files) {
    const title = f.meta.title || f.name.replace(/\\.md$/, "");
    const source = f.meta.source ? '<br><a href="' + escapeHtml(f.meta.source) + '" rel="noopener">' + escapeHtml(f.meta.source) + '</a>' : "";
    const ingested = f.meta.ingested || formatDate(f.mtime);
    html += '<div class="source-item">' +
      '<div class="title"><a href="/raw/' + encodeURIComponent(f.name) + '">' + escapeHtml(title) + '</a></div>' +
      '<div class="meta">Ingested: ' + escapeHtml(ingested) + ' \\u00b7 ' + formatSize(f.size) + source + '</div>' +
      '</div>';
  }

  return await pageLayout("Sources", html);
}

async function handleRaw(filename) {
  const filePath = await safePathReal(RAW_DIR, filename);
  if (!filePath) return null;

  let content;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_FILE_SIZE) return await pageLayout(filename, '<p>File too large to display.</p>');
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
        metaHtml += '<li><strong>' + escapeHtml(k) + '</strong>: <a href="' + escapeHtml(v) + '" rel="noopener">' + escapeHtml(v) + '</a></li>';
      } else {
        metaHtml += '<li><strong>' + escapeHtml(k) + '</strong>: ' + escapeHtml(v) + '</li>';
      }
    }
    metaHtml += '</ul></div>';
  }

  const title = meta.title || filename.replace(/\\.md$/, "");
  return await pageLayout(title,
    '<div class="article">' +
    '<h1>' + escapeHtml(title) + '</h1>' +
    metaHtml +
    html +
    '</div>');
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

  let html = '<h1>Search: "' + escapeHtml(query) + '"</h1>';
  if (results.length === 0) {
    html += '<p style="color:var(--muted);margin-top:1rem;">No articles found.</p>';
  } else {
    html += '<p style="color:var(--muted);font-size:0.9rem;margin-bottom:1rem;">' + results.length + ' result' + (results.length !== 1 ? 's' : '') + '</p>';
    for (const r of results) {
      html += '<div class="article-card">' +
        '<a href="/article/' + encodeURIComponent(r.slug) + '">' + escapeHtml(r.title) + '</a>' +
        ' <span class="meta">in ' + escapeHtml(r.category) + '</span>' +
        (r.summary ? '<br><span class="summary">' + escapeHtml(r.summary) + '</span>' : '') +
        '</div>';
    }
  }

  return await pageLayout("Search", html);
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
      res.end(await pageLayout("Unauthorized", "<h1>Unauthorized</h1><p>Access token is missing, invalid, or expired.</p>"));
      return;
    }

    if (auth.setCookie) {
      const cookieValue = makeSessionCookie();
      res.writeHead(302, {
        "Set-Cookie": \`\${COOKIE_NAME}=\${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Secure\`,
        "Location": auth.redirectPath || "/",
      });
      res.end();
      return;
    }

    const htmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src https://cdn.vercel.com; img-src 'self'",
      "Cache-Control": "private, max-age=300, stale-while-revalidate=3600",
      "X-Content-Type-Options": "nosniff",
    };

    const pathname = decodeURIComponent(url.pathname);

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
        res.end(await pageLayout("Not Found", "<h1>Article not found</h1><p>This article does not exist in the wiki.</p>"));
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
        res.end(await pageLayout("Not Found", "<h1>Source not found</h1>"));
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

    res.writeHead(404, htmlHeaders);
    res.end(await pageLayout("Not Found", "<h1>Page not found</h1>"));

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
