/**
 * File server source code — runs INSIDE the Deno Sandbox.
 *
 * This file is NOT executed by Deno Deploy directly. It exports the source code
 * as a string constant that gets written to the sandbox and executed
 * with Node.js inside the sandbox.
 *
 * Provides a web-based file browser for agent volumes with token-based auth,
 * sensitive file filtering, directory listing, file viewing, and file editing.
 */

export const FILE_SERVER_SOURCE = `#!/usr/bin/env node
/**
 * file-server.mjs — Runs inside the Deno Sandbox
 *
 * Lightweight file browser HTTP server for agent volumes.
 * - Token-based auth (validated on first request, cookie thereafter)
 * - Directory listings with breadcrumb navigation
 * - File viewing with line numbers
 * - File editing (textarea + save) for text files under 1MB
 * - Sensitive file/directory filtering
 * - Auto-exits after 15 minutes of inactivity
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const PORT = 8080;
const HOME = "/home/app";
const HOME_PREFIX = HOME + "/"; // for safe startsWith checks
const TOKEN = process.env.FILE_SERVER_TOKEN || "";
const TOKEN_TTL_S = parseInt(process.env.FILE_SERVER_TOKEN_TTL_S || "3600", 10);
const TOKEN_EXPIRES = Date.now() + (TOKEN_TTL_S * 1000); // compute expiry locally to avoid clock skew
const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const MAX_EDIT_SIZE = 1 * 1024 * 1024; // 1MB
const MAX_VIEW_SIZE = 5 * 1024 * 1024; // 5MB
const COOKIE_NAME = "fs_session";

// Session secret — derived from the token so it's unique per server instance
const SESSION_SECRET = crypto.createHash("sha256").update(TOKEN + ":session").digest("hex");

// ============ BLOCKED PATHS ============

const BLOCKED_PREFIXES = [
  ".env",
  ".ssh",
  ".mail",
  "queue",
  ".agent-results",
  ".agent-journal",
  "node_modules",
];

const BLOCKED_ABSOLUTE = [
  "/opt",
];

function isBlocked(relativePath) {
  const parts = relativePath.split("/").filter(Boolean);
  for (const part of parts) {
    for (const prefix of BLOCKED_PREFIXES) {
      if (part === prefix || part.startsWith(prefix)) return true;
    }
  }
  const absPath = path.resolve(HOME, relativePath);
  for (const blocked of BLOCKED_ABSOLUTE) {
    if (absPath.startsWith(blocked)) return true;
  }
  return false;
}

// ============ AUTH ============

function makeSessionCookie() {
  const payload = TOKEN + ":" + TOKEN_EXPIRES;
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  return sig;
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
  // Check query param token
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken === TOKEN && Date.now() <= TOKEN_EXPIRES) {
    return { authenticated: true, setCookie: true, redirectPath: url.pathname };
  }
  // Check cookie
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
  if (activeRequests > 0) return; // don't exit while serving requests
  if (Date.now() - lastRequestTime > IDLE_TIMEOUT_MS) {
    console.log("[file-server] Idle timeout reached, shutting down");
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
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}

function formatDate(mtime) {
  return new Date(mtime).toISOString().replace("T", " ").slice(0, 19);
}

function encodePathSegments(p) {
  if (p === "/") return "/";
  return "/" + p.split("/").filter(Boolean).map(s => encodeURIComponent(s)).join("/");
}

function isTextFile(filename) {
  const textExts = new Set([
    ".txt", ".md", ".json", ".js", ".mjs", ".ts", ".tsx", ".jsx",
    ".css", ".html", ".htm", ".xml", ".yaml", ".yml", ".toml",
    ".ini", ".cfg", ".conf", ".sh", ".bash", ".zsh", ".fish",
    ".py", ".rb", ".rs", ".go", ".java", ".c", ".cpp", ".h",
    ".hpp", ".cs", ".php", ".sql", ".r", ".R", ".lua", ".pl",
    ".pm", ".swift", ".kt", ".scala", ".clj", ".ex", ".exs",
    ".erl", ".hs", ".ml", ".vim", ".el", ".lisp", ".csv",
    ".tsv", ".log", ".env", ".gitignore", ".dockerignore",
    ".editorconfig", ".prettierrc", ".eslintrc", ".babelrc",
    "", // extensionless files (Makefile, Dockerfile, etc.)
  ]);
  const ext = path.extname(filename).toLowerCase();
  const base = path.basename(filename).toLowerCase();
  // Known text filenames
  if (["makefile", "dockerfile", "gemfile", "rakefile", "procfile", "readme", "license", "changelog", "todo"].includes(base)) {
    return true;
  }
  return textExts.has(ext);
}

function mimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const types = {
    ".html": "text/html", ".htm": "text/html", ".css": "text/css",
    ".js": "application/javascript", ".mjs": "application/javascript",
    ".json": "application/json", ".xml": "application/xml",
    ".txt": "text/plain", ".md": "text/plain", ".csv": "text/csv",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
    ".pdf": "application/pdf", ".zip": "application/zip",
    ".gz": "application/gzip", ".tar": "application/x-tar",
  };
  return types[ext] || "application/octet-stream";
}

// ============ HTML TEMPLATES ============

function pageLayout(title, breadcrumbs, body) {
  return \`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>\${escapeHtml(title)} — File Browser</title>
<style>
  :root { --bg: #fff; --fg: #1a1a1a; --muted: #666; --border: #e0e0e0; --hover: #f5f5f5; --link: #0066cc; --code-bg: #f8f8f8; --btn-bg: #0066cc; --btn-fg: #fff; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #1a1a1a; --fg: #e0e0e0; --muted: #999; --border: #333; --hover: #252525; --link: #6db3f2; --code-bg: #222; --btn-bg: #3388ee; --btn-fg: #fff; }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; padding: 1rem; max-width: 960px; margin: 0 auto; }
  a { color: var(--link); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .breadcrumbs { padding: 0.5rem 0; font-size: 0.9rem; color: var(--muted); margin-bottom: 1rem; border-bottom: 1px solid var(--border); }
  .breadcrumbs a { margin: 0 0.25rem; }
  .breadcrumbs span { margin: 0 0.25rem; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; padding: 0.5rem; border-bottom: 2px solid var(--border); font-size: 0.85rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
  td { padding: 0.5rem; border-bottom: 1px solid var(--border); }
  tr:hover { background: var(--hover); }
  .icon { display: inline-block; width: 1.2em; margin-right: 0.4em; text-align: center; }
  .size, .date { color: var(--muted); font-size: 0.85rem; white-space: nowrap; }
  pre { background: var(--code-bg); padding: 1rem; overflow-x: auto; font-size: 0.85rem; line-height: 1.6; border: 1px solid var(--border); border-radius: 4px; }
  .line-num { color: var(--muted); display: inline-block; width: 4em; text-align: right; padding-right: 1em; user-select: none; }
  .actions { margin: 1rem 0; display: flex; gap: 0.5rem; flex-wrap: wrap; }
  .btn { display: inline-block; padding: 0.4rem 1rem; background: var(--btn-bg); color: var(--btn-fg); border: none; border-radius: 4px; cursor: pointer; font-size: 0.85rem; }
  .btn:hover { opacity: 0.9; }
  .btn-secondary { background: var(--border); color: var(--fg); }
  textarea { width: 100%; font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace; font-size: 0.85rem; line-height: 1.6; padding: 1rem; background: var(--code-bg); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; resize: vertical; }
  .status { padding: 0.5rem 1rem; border-radius: 4px; margin-bottom: 1rem; }
  .status-success { background: #d4edda; color: #155724; }
  .status-error { background: #f8d7da; color: #721c24; }
  @media (prefers-color-scheme: dark) {
    .status-success { background: #1a3a2a; color: #a3d9b1; }
    .status-error { background: #3a1a1a; color: #d9a3a3; }
  }
  h1 { font-size: 1.2rem; margin-bottom: 0.5rem; }
</style>
</head>
<body>
<div class="breadcrumbs">\${breadcrumbs}</div>
\${body}
</body>
</html>\`;
}

function buildBreadcrumbs(relativePath) {
  const parts = relativePath.split("/").filter(Boolean);
  let crumbs = '<a href="/">~/</a>';
  let accumulated = "";
  for (let i = 0; i < parts.length; i++) {
    accumulated += "/" + encodeURIComponent(parts[i]);
    if (i === parts.length - 1) {
      crumbs += \` <span>/</span> \${escapeHtml(parts[i])}\`;
    } else {
      crumbs += \` <span>/</span> <a href="\${accumulated}">\${escapeHtml(parts[i])}</a>\`;
    }
  }
  return crumbs;
}

// ============ REQUEST HANDLERS ============

async function handleDirectory(reqPath, fullPath) {
  const entries = await fs.readdir(fullPath, { withFileTypes: true });
  const encodedReqPath = encodePathSegments(reqPath);

  const items = [];
  for (const entry of entries) {
    const entryRelative = path.join(reqPath, entry.name);
    if (isBlocked(entryRelative)) continue;
    try {
      const stat = await fs.stat(path.join(fullPath, entry.name));
      items.push({
        name: entry.name,
        isDir: entry.isDirectory(),
        size: stat.size,
        mtime: stat.mtime,
        link: (encodedReqPath === "/" ? "/" : encodedReqPath + "/") + encodeURIComponent(entry.name),
      });
    } catch {
      // Skip entries we can't stat
    }
  }

  // Sort: directories first, then alphabetical
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  let tableRows = "";
  // Parent directory link
  if (reqPath !== "/") {
    const parent = path.dirname(reqPath) || "/";
    const encodedParent = encodePathSegments(parent);
    tableRows += \`<tr><td><span class="icon">\\u{1F519}</span><a href="\${encodedParent}">..</a></td><td class="size"></td><td class="date"></td></tr>\`;
  }

  for (const item of items) {
    const icon = item.isDir ? "\\u{1F4C1}" : "\\u{1F4C4}";
    const href = item.isDir ? item.link + "/" : item.link;
    tableRows += \`<tr>
      <td><span class="icon">\${icon}</span><a href="\${href}">\${escapeHtml(item.name)}\${item.isDir ? "/" : ""}</a></td>
      <td class="size">\${item.isDir ? "-" : formatSize(item.size)}</td>
      <td class="date">\${formatDate(item.mtime)}</td>
    </tr>\`;
  }

  const title = reqPath === "/" ? "~/" : reqPath;
  const body = \`<h1>\${escapeHtml(title)}</h1>
<table>
  <thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead>
  <tbody>\${tableRows}</tbody>
</table>\`;

  return pageLayout(title, buildBreadcrumbs(reqPath), body);
}

async function handleFile(reqPath, fullPath, mode) {
  const stat = await fs.stat(fullPath);
  const filename = path.basename(fullPath);
  const parentDir = path.dirname(reqPath) || "/";
  const encodedPath = encodePathSegments(reqPath);
  const encodedParent = encodePathSegments(parentDir);

  if (mode === "raw") {
    return { raw: true, fullPath, mime: mimeType(filename), size: stat.size };
  }

  const isText = isTextFile(filename);

  if (mode === "edit" && isText && stat.size <= MAX_EDIT_SIZE) {
    const content = await fs.readFile(fullPath, "utf-8");
    const body = \`<h1>Editing: \${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="\${encodedPath}" class="btn btn-secondary">Cancel</a>
</div>
<form method="POST" action="/_save?path=\${encodeURIComponent(reqPath)}">
  <textarea name="content" rows="30">\${escapeHtml(content)}</textarea>
  <div class="actions">
    <button type="submit" class="btn">Save</button>
    <a href="\${encodedPath}" class="btn btn-secondary">Cancel</a>
  </div>
</form>\`;
    return { html: pageLayout("Edit " + filename, buildBreadcrumbs(reqPath), body) };
  }

  if (isText && stat.size <= MAX_VIEW_SIZE) {
    const content = await fs.readFile(fullPath, "utf-8");
    const lines = content.split("\\n");
    const numbered = lines.map((line, i) =>
      \`<span class="line-num">\${i + 1}</span>\${escapeHtml(line)}\`
    ).join("\\n");

    const editBtn = stat.size <= MAX_EDIT_SIZE
      ? \`<a href="\${encodedPath}?mode=edit" class="btn">Edit</a>\`
      : "";

    const body = \`<h1>\${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="\${encodedParent}" class="btn btn-secondary">Back</a>
  <a href="\${encodedPath}?mode=raw" class="btn btn-secondary">Raw</a>
  \${editBtn}
</div>
<pre>\${numbered}</pre>\`;
    return { html: pageLayout(filename, buildBreadcrumbs(reqPath), body) };
  }

  // Binary or large file — offer download
  const body = \`<h1>\${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="\${encodedParent}" class="btn btn-secondary">Back</a>
  <a href="\${encodedPath}?mode=raw" class="btn">Download (\${formatSize(stat.size)})</a>
</div>
<p style="color:var(--muted);margin-top:1rem;">Binary or large file — download to view.</p>\`;
  return { html: pageLayout(filename, buildBreadcrumbs(reqPath), body) };
}

async function handleSave(reqPath, body) {
  const resolved = path.resolve(HOME, "." + reqPath);

  // Security: ensure path is within HOME
  if (resolved !== HOME && !resolved.startsWith(HOME_PREFIX)) {
    return { status: 403, html: "Forbidden" };
  }

  // Resolve symlinks and re-check containment
  try {
    const realPath = await fs.realpath(resolved);
    if (realPath !== HOME && !realPath.startsWith(HOME_PREFIX)) {
      return { status: 403, html: "Forbidden" };
    }
    const realRelativePath = realPath.slice(HOME.length);
    if (isBlocked(realRelativePath)) {
      return { status: 404, html: "Not found" };
    }
  } catch {
    // File doesn't exist yet — that's OK for new file creation, parent dir check suffices
    const parentResolved = path.dirname(resolved);
    try {
      const realParent = await fs.realpath(parentResolved);
      if (realParent !== HOME && !realParent.startsWith(HOME_PREFIX)) {
        return { status: 403, html: "Forbidden" };
      }
      // Also check if the real parent is a blocked path
      const realParentRelative = realParent.slice(HOME.length);
      if (isBlocked(realParentRelative)) {
        return { status: 404, html: "Not found" };
      }
    } catch {
      return { status: 404, html: "Not found" };
    }
  }

  // Enforce max edit size on incoming content
  if (Buffer.byteLength(body, "utf-8") > MAX_EDIT_SIZE) {
    return { status: 413, html: "File too large to save (max " + formatSize(MAX_EDIT_SIZE) + ")" };
  }

  // Check blocked
  const relativePath = resolved.slice(HOME.length);
  if (isBlocked(relativePath)) {
    return { status: 404, html: "Not found" };
  }

  try {
    await fs.writeFile(resolved, body, "utf-8");
    const filename = path.basename(reqPath);
    const parentDir = path.dirname(reqPath) || "/";
    const encodedPath = encodePathSegments(reqPath);
    const encodedParent = encodePathSegments(parentDir);
    const successBody = \`<h1>Saved: \${escapeHtml(filename)}</h1>
<div class="status status-success">File saved successfully.</div>
<div class="actions">
  <a href="\${encodedPath}" class="btn">View File</a>
  <a href="\${encodedParent}" class="btn btn-secondary">Back to Directory</a>
</div>\`;
    return { status: 200, html: pageLayout("Saved " + filename, buildBreadcrumbs(reqPath), successBody) };
  } catch (err) {
    const encodedPath = encodePathSegments(reqPath);
    const errBody = \`<div class="status status-error">Failed to save: \${escapeHtml(String(err.message || err))}</div>
<div class="actions"><a href="\${encodedPath}?mode=edit" class="btn btn-secondary">Try Again</a></div>\`;
    return { status: 500, html: pageLayout("Error", buildBreadcrumbs(reqPath), errBody) };
  }
}

// ============ SERVER ============

const server = http.createServer(async (req, res) => {
  resetIdleTimer();
  activeRequests++;
  res.on("close", () => { activeRequests--; resetIdleTimer(); });

  try {
    const url = new URL(req.url, "http://localhost");

    // Auth check
    const auth = checkAuth(req);
    if (!auth.authenticated) {
      res.writeHead(401, { "Content-Type": "text/html" });
      res.end(pageLayout("Unauthorized", "", "<h1>Unauthorized</h1><p>Access token is missing, invalid, or expired.</p>"));
      return;
    }

    // Set cookie and redirect (strip token from URL)
    if (auth.setCookie) {
      const cookieValue = makeSessionCookie();
      res.writeHead(302, {
        "Set-Cookie": \`\${COOKIE_NAME}=\${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Secure\`,
        "Location": auth.redirectPath || "/",
      });
      res.end();
      return;
    }

    // Handle save (POST /_save?path=...)
    if (req.method === "POST" && url.pathname === "/_save") {
      const savePath = url.searchParams.get("path");
      if (!savePath) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Missing path parameter");
        return;
      }

      // Read body with size limit
      const chunks = [];
      let totalSize = 0;
      const MAX_BODY_SIZE = MAX_EDIT_SIZE + 4096; // allow small overhead for form encoding
      for await (const chunk of req) {
        totalSize += chunk.length;
        if (totalSize > MAX_BODY_SIZE) {
          res.writeHead(413, { "Content-Type": "text/plain" });
          res.end("Request body too large (max " + formatSize(MAX_EDIT_SIZE) + ")");
          return;
        }
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf-8");

      // Parse form data — extract content field
      let content = rawBody;
      if (req.headers["content-type"]?.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(rawBody);
        content = params.get("content") || "";
      }

      const result = await handleSave(savePath, content);
      res.writeHead(result.status, { "Content-Type": "text/html" });
      res.end(result.html);
      return;
    }

    // Decode path
    let reqPath = decodeURIComponent(url.pathname);
    if (!reqPath.startsWith("/")) reqPath = "/" + reqPath;
    // Remove trailing slash except for root
    if (reqPath !== "/" && reqPath.endsWith("/")) reqPath = reqPath.slice(0, -1);

    // Security: prevent path traversal
    const resolved = path.resolve(HOME, "." + reqPath);
    if (resolved !== HOME && !resolved.startsWith(HOME_PREFIX)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    // Resolve symlinks and re-check containment
    let realPath;
    try {
      realPath = await fs.realpath(resolved);
    } catch {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end(pageLayout("Not Found", buildBreadcrumbs(reqPath), "<h1>Not Found</h1><p>File or directory not found.</p>"));
      return;
    }
    if (realPath !== HOME && !realPath.startsWith(HOME_PREFIX)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    // Check blocked paths (against both lexical and real paths)
    const relativePath = resolved.slice(HOME.length);
    const realRelativePath = realPath.slice(HOME.length);
    if (isBlocked(relativePath) || isBlocked(realRelativePath)) {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end(pageLayout("Not Found", buildBreadcrumbs(reqPath), "<h1>Not Found</h1><p>This path is not accessible.</p>"));
      return;
    }

    // Check if path exists
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end(pageLayout("Not Found", buildBreadcrumbs(reqPath), "<h1>Not Found</h1><p>File or directory not found.</p>"));
      return;
    }

    const htmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      "X-Content-Type-Options": "nosniff",
    };

    if (stat.isDirectory()) {
      const html = await handleDirectory(reqPath, resolved);
      res.writeHead(200, htmlHeaders);
      res.end(html);
    } else {
      const mode = url.searchParams.get("mode") || "view";
      const result = await handleFile(reqPath, resolved, mode);

      if (result.raw) {
        // Stream the raw file — always force download to prevent XSS via HTML files
        const { createReadStream } = await import("node:fs");
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(result.size),
          "Content-Disposition": \`attachment; filename="\${path.basename(result.fullPath)}"\`,
          "X-Content-Type-Options": "nosniff",
        });
        createReadStream(result.fullPath).pipe(res);
      } else {
        res.writeHead(200, htmlHeaders);
        res.end(result.html);
      }
    }
  } catch (err) {
    console.error("[file-server] Error:", err);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal Server Error");
  }
});

server.listen(PORT, () => {
  console.log("[file-server] Listening on port " + PORT);
});

process.on("SIGTERM", () => {
  console.log("[file-server] Received SIGTERM, shutting down");
  server.close(() => process.exit(0));
});

process.on("SIGINT", () => {
  console.log("[file-server] Received SIGINT, shutting down");
  server.close(() => process.exit(0));
});
`;
