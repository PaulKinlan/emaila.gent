/**
 * File Browser Viewer
 *
 * Server-side file browser served on the browse.emaila.gent subdomain.
 * Reads files from the agent's sandbox volume and renders HTML server-side.
 * Runs on a separate origin from emaila.gent to prevent XSS from
 * user-generated content accessing main-domain cookies/APIs.
 *
 * Modeled on knowledge-viewer.ts but handles arbitrary files:
 * directory listings, text file viewing, file editing, and raw downloads.
 */

import {
  type AgentV2,
  getAgentById,
  getUserV2,
  type UserV2,
} from "../db/schema.ts";
import { Client, type Sandbox } from "@deno/sandbox";
import {
  ensureAgentVolume,
  getOrCreateSandbox,
  withInteractiveSandboxLock,
} from "./sandbox-orchestrator.ts";

const USER_HOME = "/home/app";
const USER_HOME_PREFIX = USER_HOME + "/";
const MAX_VIEW_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_EDIT_SIZE = 1 * 1024 * 1024; // 1MB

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

const BLOCKED_ABSOLUTE = ["/opt"];

function isBlocked(relativePath: string): boolean {
  const parts = relativePath.split("/").filter(Boolean);
  for (const part of parts) {
    for (const prefix of BLOCKED_PREFIXES) {
      if (part === prefix || part.startsWith(prefix)) return true;
    }
  }
  for (const blocked of BLOCKED_ABSOLUTE) {
    if (relativePath.startsWith(blocked)) return true;
  }
  return false;
}

// ============ HELPERS ============

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) {
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}

function formatDate(mtime: string): string {
  return new Date(mtime).toISOString().replace("T", " ").slice(0, 19);
}

function encodePathSegments(p: string): string {
  if (p === "/") return "/";
  return (
    "/" +
    p
      .split("/")
      .filter(Boolean)
      .map((s) => encodeURIComponent(s))
      .join("/")
  );
}

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".json",
  ".js",
  ".mjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".css",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".py",
  ".rb",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".php",
  ".sql",
  ".r",
  ".R",
  ".lua",
  ".pl",
  ".pm",
  ".swift",
  ".kt",
  ".scala",
  ".clj",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".ml",
  ".vim",
  ".el",
  ".lisp",
  ".csv",
  ".tsv",
  ".log",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  ".babelrc",
  "", // extensionless files
]);

const TEXT_FILENAMES = new Set([
  "makefile",
  "dockerfile",
  "gemfile",
  "rakefile",
  "procfile",
  "readme",
  "license",
  "changelog",
  "todo",
]);

function isTextFile(filename: string): boolean {
  const base = filename.split("/").pop()?.toLowerCase() || "";
  if (TEXT_FILENAMES.has(base)) return true;
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx >= 0 ? base.slice(dotIdx).toLowerCase() : "";
  return TEXT_EXTENSIONS.has(ext);
}

// ============ SANDBOX OPERATIONS ============

interface FileEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: string;
}

async function withSandbox<T>(
  user: UserV2,
  agent: AgentV2,
  fn: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const { sandbox } = await withInteractiveSandboxLock(
    agent.id,
    async () => {
      const client = new Client();
      const volumeSlug = await ensureAgentVolume(client, user, agent);
      return await getOrCreateSandbox(client, user, agent, volumeSlug);
    },
  );

  try {
    return await fn(sandbox);
  } finally {
    try {
      await sandbox.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Resolve a relative path to an absolute path within USER_HOME,
 * checking for path traversal and blocked paths.
 * Returns null if the path is invalid.
 */
function resolveSafePath(relativePath: string): string | null {
  // Reject null bytes
  if (relativePath.includes("\0")) return null;

  // Normalize: remove leading/trailing slashes, resolve . and ..
  const parts = relativePath.split("/").filter(Boolean);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0) resolved.pop();
      else return null; // trying to escape USER_HOME
    } else {
      resolved.push(part);
    }
  }

  const normalizedRelative = resolved.join("/");
  if (isBlocked(normalizedRelative)) return null;

  const absPath = resolved.length > 0
    ? USER_HOME + "/" + normalizedRelative
    : USER_HOME;
  return absPath;
}

async function listDirectory(
  sandbox: Sandbox,
  absPath: string,
): Promise<FileEntry[]> {
  // Use ls -la to get file info, parse the output
  const output = await sandbox
    .sh`ls -la --time-style=long-iso ${absPath} 2>/dev/null || true`
    .text();

  const entries: FileEntry[] = [];
  const lines = output.split("\n").filter(Boolean);

  for (const line of lines) {
    // Skip total line and . / .. entries
    if (line.startsWith("total ")) continue;

    // Parse ls -la output: permissions links owner group size date time name
    const match = line.match(
      /^([drwxlsStT-]{10})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/,
    );
    if (!match) continue;

    const perms = match[1];
    const size = parseInt(match[2], 10);
    const date = match[3];
    const time = match[4];
    let name = match[5];

    // Skip . and ..
    if (name === "." || name === "..") continue;

    // Handle symlinks: "name -> target"
    const symlinkIdx = name.indexOf(" -> ");
    if (symlinkIdx >= 0) {
      name = name.slice(0, symlinkIdx);
    }

    const isDir = perms.startsWith("d");
    const mtime = `${date}T${time}:00Z`;

    // Check if this entry is blocked
    const relFromHome = absPath === USER_HOME
      ? name
      : absPath.slice(USER_HOME.length + 1) + "/" + name;
    if (isBlocked(relFromHome)) continue;

    entries.push({ name, isDir, size, mtime });
  }

  // Sort: directories first, then alphabetical
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return entries;
}

async function readTextFile(
  sandbox: Sandbox,
  absPath: string,
): Promise<string> {
  return await sandbox.fs.readTextFile(absPath);
}

async function getFileStat(
  sandbox: Sandbox,
  absPath: string,
): Promise<{ size: number; isDir: boolean; mtime: string } | null> {
  try {
    const output = await sandbox
      .sh`stat --format='%s %F %Y' ${absPath} 2>/dev/null`.text();
    const trimmed = output.trim();
    if (!trimmed) return null;
    const parts = trimmed.split(" ");
    const size = parseInt(parts[0], 10);
    const fileType = parts.slice(1, -1).join(" ");
    const mtimeEpoch = parseInt(parts[parts.length - 1], 10);
    const isDir = fileType === "directory";
    const mtime = new Date(mtimeEpoch * 1000).toISOString();
    return { size, isDir, mtime };
  } catch {
    return null;
  }
}

async function readBinaryFile(
  sandbox: Sandbox,
  absPath: string,
): Promise<Uint8Array> {
  return await sandbox.fs.readFile(absPath);
}

async function writeTextFile(
  sandbox: Sandbox,
  absPath: string,
  content: string,
): Promise<void> {
  await sandbox.fs.writeTextFile(absPath, content);
}

// ============ HTML TEMPLATES ============

const CSS = `
@font-face { font-family: "Geist"; src: url("https://cdn.vercel.com/geist/font/sans/GeistVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
@font-face { font-family: "Geist Mono"; src: url("https://cdn.vercel.com/geist/font/mono/GeistMonoVF.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
:root { --bg: #fff; --fg: #1a1a1a; --muted: #666; --border: #e0e0e0; --hover: #f5f5f5; --link: #0066cc; --code-bg: #f8f8f8; --btn-bg: #0066cc; --btn-fg: #fff; --font: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; --font-mono: "Geist Mono", "SF Mono", Consolas, "Liberation Mono", Menlo, monospace; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #1a1a1a; --fg: #e0e0e0; --muted: #999; --border: #333; --hover: #252525; --link: #6db3f2; --code-bg: #222; --btn-bg: #3388ee; --btn-fg: #fff; }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: var(--font); background: var(--bg); color: var(--fg); line-height: 1.5; padding: 1rem; max-width: 960px; margin: 0 auto; -webkit-font-smoothing: antialiased; }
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
.btn { display: inline-block; padding: 0.4rem 1rem; background: var(--btn-bg); color: var(--btn-fg); border: none; border-radius: 4px; cursor: pointer; font-size: 0.85rem; text-decoration: none; font-family: var(--font); }
.btn:hover { opacity: 0.9; text-decoration: none; }
.btn-secondary { background: var(--border); color: var(--fg); }
textarea { width: 100%; font-family: var(--font-mono); font-size: 0.85rem; line-height: 1.6; padding: 1rem; background: var(--code-bg); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; resize: vertical; }
.status { padding: 0.5rem 1rem; border-radius: 4px; margin-bottom: 1rem; }
.status-success { background: #d4edda; color: #155724; }
.status-error { background: #f8d7da; color: #721c24; }
@media (prefers-color-scheme: dark) {
  .status-success { background: #1a3a2a; color: #a3d9b1; }
  .status-error { background: #3a1a1a; color: #d9a3a3; }
}
h1 { font-size: 1.2rem; margin-bottom: 0.5rem; }
`.trim();

function pageLayout(
  title: string,
  breadcrumbs: string,
  body: string,
): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} \u2014 File Browser</title>
<style>${CSS}</style>
</head>
<body>
<div class="breadcrumbs">${breadcrumbs}</div>
${body}
</body>
</html>`;
}

function buildBreadcrumbs(relativePath: string, tokenPrefix: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  let crumbs = `<a href="${tokenPrefix}/">\u007E/</a>`;
  let accumulated = tokenPrefix;
  for (let i = 0; i < parts.length; i++) {
    accumulated += "/" + encodeURIComponent(parts[i]);
    if (i === parts.length - 1) {
      crumbs += ` <span>/</span> ${escapeHtml(parts[i])}`;
    } else {
      crumbs += ` <span>/</span> <a href="${accumulated}">${
        escapeHtml(parts[i])
      }</a>`;
    }
  }
  return crumbs;
}

// ============ PAGE RENDERERS ============

/**
 * Render a directory listing page.
 */
export async function renderDirectory(
  user: UserV2,
  agent: AgentV2,
  relativePath: string,
  token: string,
): Promise<string> {
  const absPath = resolveSafePath(relativePath);
  if (!absPath) return pageLayout("Forbidden", "", "<h1>Forbidden</h1>");

  const tokenPrefix = `/${token}`;

  return await withSandbox(user, agent, async (sandbox) => {
    const entries = await listDirectory(sandbox, absPath);
    const encodedRelPath = encodePathSegments(relativePath || "/");
    const fullEncodedPath = tokenPrefix +
      (encodedRelPath === "/" ? "" : encodedRelPath);

    let tableRows = "";

    // Parent directory link
    if (relativePath && relativePath !== "/" && relativePath !== "") {
      const parts = relativePath.split("/").filter(Boolean);
      parts.pop();
      const parentRel = parts.length > 0 ? parts.join("/") : "";
      const parentHref = tokenPrefix + "/" +
        (parentRel
          ? parentRel.split("/").map((s) => encodeURIComponent(s)).join("/")
          : "");
      tableRows +=
        `<tr><td><span class="icon">\u{1F519}</span><a href="${parentHref}">..</a></td><td class="size"></td><td class="date"></td></tr>`;
    }

    for (const entry of entries) {
      const icon = entry.isDir ? "\u{1F4C1}" : "\u{1F4C4}";
      const href = (fullEncodedPath === "" ? tokenPrefix : fullEncodedPath) +
        "/" + encodeURIComponent(entry.name) + (entry.isDir ? "/" : "");
      tableRows += `<tr>
        <td><span class="icon">${icon}</span><a href="${href}">${
        escapeHtml(entry.name)
      }${entry.isDir ? "/" : ""}</a></td>
        <td class="size">${entry.isDir ? "-" : formatSize(entry.size)}</td>
        <td class="date">${formatDate(entry.mtime)}</td>
      </tr>`;
    }

    const displayPath = relativePath || "/";
    const title = displayPath === "/" ? "~/" : displayPath;
    const body = `<h1>${escapeHtml(title)}</h1>
<table>
  <thead><tr><th>Name</th><th>Size</th><th>Modified</th></tr></thead>
  <tbody>${tableRows}</tbody>
</table>`;

    return pageLayout(title, buildBreadcrumbs(relativePath, tokenPrefix), body);
  });
}

/**
 * Render a file view or edit page.
 */
export async function renderFile(
  user: UserV2,
  agent: AgentV2,
  relativePath: string,
  mode: string,
  token: string,
): Promise<Response> {
  const absPath = resolveSafePath(relativePath);
  if (!absPath) {
    return new Response(pageLayout("Forbidden", "", "<h1>Forbidden</h1>"), {
      status: 403,
      headers: htmlHeaders(),
    });
  }

  const tokenPrefix = `/${token}`;

  return await withSandbox(user, agent, async (sandbox) => {
    const stat = await getFileStat(sandbox, absPath);
    if (!stat) {
      const html = pageLayout(
        "Not Found",
        buildBreadcrumbs(relativePath, tokenPrefix),
        "<h1>Not Found</h1><p>File or directory not found.</p>",
      );
      return new Response(html, { status: 404, headers: htmlHeaders() });
    }

    // If it's a directory, render directory listing
    if (stat.isDir) {
      const html = await renderDirectory(user, agent, relativePath, token);
      return new Response(html, { status: 200, headers: htmlHeaders() });
    }

    const filename = relativePath.split("/").pop() || relativePath;
    const parts = relativePath.split("/").filter(Boolean);
    parts.pop();
    const parentRel = parts.join("/");
    const encodedPath = tokenPrefix + encodePathSegments(relativePath);
    const encodedParent = tokenPrefix + "/" +
      (parentRel
        ? parentRel.split("/").map((s) => encodeURIComponent(s)).join("/")
        : "");

    // Raw download mode
    if (mode === "raw") {
      const data = await readBinaryFile(sandbox, absPath);
      return new Response(data, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.byteLength),
          "Content-Disposition": `attachment; filename="${
            encodeURIComponent(filename)
          }"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const isText = isTextFile(filename);

    // Edit mode
    if (mode === "edit" && isText && stat.size <= MAX_EDIT_SIZE) {
      const content = await readTextFile(sandbox, absPath);
      const body = `<h1>Editing: ${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="${encodedPath}" class="btn btn-secondary">Cancel</a>
</div>
<form method="POST" action="${tokenPrefix}/_save?path=${
        encodeURIComponent("/" + relativePath)
      }">
  <textarea name="content" rows="30">${escapeHtml(content)}</textarea>
  <div class="actions">
    <button type="submit" class="btn">Save</button>
    <a href="${encodedPath}" class="btn btn-secondary">Cancel</a>
  </div>
</form>`;
      const html = pageLayout(
        "Edit " + filename,
        buildBreadcrumbs(relativePath, tokenPrefix),
        body,
      );
      return new Response(html, { status: 200, headers: htmlHeaders() });
    }

    // Text file view
    if (isText && stat.size <= MAX_VIEW_SIZE) {
      const content = await readTextFile(sandbox, absPath);
      const lines = content.split("\n");
      const numbered = lines
        .map(
          (line, i) =>
            `<span class="line-num">${i + 1}</span>${escapeHtml(line)}`,
        )
        .join("\n");

      const editBtn = stat.size <= MAX_EDIT_SIZE
        ? `<a href="${encodedPath}?mode=edit" class="btn">Edit</a>`
        : "";

      const body = `<h1>${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="${encodedParent}" class="btn btn-secondary">Back</a>
  <a href="${encodedPath}?mode=raw" class="btn btn-secondary">Raw</a>
  ${editBtn}
</div>
<pre>${numbered}</pre>`;
      const html = pageLayout(
        filename,
        buildBreadcrumbs(relativePath, tokenPrefix),
        body,
      );
      return new Response(html, { status: 200, headers: htmlHeaders() });
    }

    // Binary or large file — offer download
    const body = `<h1>${escapeHtml(filename)}</h1>
<div class="actions">
  <a href="${encodedParent}" class="btn btn-secondary">Back</a>
  <a href="${encodedPath}?mode=raw" class="btn">Download (${
      formatSize(stat.size)
    })</a>
</div>
<p style="color:var(--muted);margin-top:1rem;">Binary or large file \u2014 download to view.</p>`;
    const html = pageLayout(
      filename,
      buildBreadcrumbs(relativePath, tokenPrefix),
      body,
    );
    return new Response(html, { status: 200, headers: htmlHeaders() });
  });
}

/**
 * Handle a file save (POST).
 */
export async function handleSave(
  user: UserV2,
  agent: AgentV2,
  relativePath: string,
  content: string,
  token: string,
): Promise<Response> {
  const absPath = resolveSafePath(relativePath);
  if (!absPath) {
    return new Response("Forbidden", {
      status: 403,
      headers: { "Content-Type": "text/plain" },
    });
  }

  if (absPath !== USER_HOME && !absPath.startsWith(USER_HOME_PREFIX)) {
    return new Response("Forbidden", {
      status: 403,
      headers: { "Content-Type": "text/plain" },
    });
  }

  // Enforce max edit size
  const byteLength = new TextEncoder().encode(content).byteLength;
  if (byteLength > MAX_EDIT_SIZE) {
    const html = pageLayout(
      "Error",
      "",
      `<div class="status status-error">File too large to save (max ${
        formatSize(MAX_EDIT_SIZE)
      })</div>`,
    );
    return new Response(html, { status: 413, headers: htmlHeaders() });
  }

  const tokenPrefix = `/${token}`;
  const filename = relativePath.split("/").pop() || relativePath;
  const parts = relativePath.split("/").filter(Boolean);
  parts.pop();
  const parentRel = parts.join("/");
  const encodedPath = tokenPrefix + encodePathSegments(relativePath);
  const encodedParent = tokenPrefix + "/" +
    (parentRel
      ? parentRel.split("/").map((s) => encodeURIComponent(s)).join("/")
      : "");

  try {
    await withSandbox(user, agent, async (sandbox) => {
      await writeTextFile(sandbox, absPath, content);
    });

    const body = `<h1>Saved: ${escapeHtml(filename)}</h1>
<div class="status status-success">File saved successfully.</div>
<div class="actions">
  <a href="${encodedPath}" class="btn">View File</a>
  <a href="${encodedParent}" class="btn btn-secondary">Back to Directory</a>
</div>`;
    const html = pageLayout(
      "Saved " + filename,
      buildBreadcrumbs(relativePath, tokenPrefix),
      body,
    );
    return new Response(html, { status: 200, headers: htmlHeaders() });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const body = `<div class="status status-error">Failed to save: ${
      escapeHtml(errMsg)
    }</div>
<div class="actions"><a href="${encodedPath}?mode=edit" class="btn btn-secondary">Try Again</a></div>`;
    const html = pageLayout(
      "Error",
      buildBreadcrumbs(relativePath, tokenPrefix),
      body,
    );
    return new Response(html, { status: 500, headers: htmlHeaders() });
  }
}

// ============ RESPONSE HELPERS ============

function htmlHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
  };
}

/**
 * Main request handler for the browse subdomain.
 * Parses the token from the URL path and routes to the appropriate handler.
 */
export async function handleBrowseRequest(
  req: Request,
  url: URL,
  session: { user_id: number; agent_id: number },
  token: string,
): Promise<Response> {
  const tokenPrefix = `/${token}`;

  // Strip the token prefix from the path to get the file path
  let filePath = url.pathname.slice(tokenPrefix.length);
  if (!filePath || filePath === "/") filePath = "";

  // Decode the path
  try {
    filePath = decodeURIComponent(filePath);
  } catch {
    return new Response(
      pageLayout("Bad Request", "", "<h1>Bad Request</h1><p>Invalid URL.</p>"),
      { status: 400, headers: htmlHeaders() },
    );
  }

  // Remove leading slash for relative path
  if (filePath.startsWith("/")) filePath = filePath.slice(1);
  // Remove trailing slash
  if (filePath.endsWith("/")) filePath = filePath.slice(0, -1);

  const user = await getUserV2(session.user_id);
  if (!user) {
    return new Response("Session expired", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  }

  const agent = await getAgentById(session.agent_id);
  if (!agent) {
    return new Response("Agent not found", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
  }

  // Handle POST /{token}/_save?path=/path/to/file
  if (req.method === "POST" && filePath === "_save") {
    const savePath = url.searchParams.get("path");
    if (!savePath) {
      return new Response("Missing path parameter", {
        status: 400,
        headers: { "Content-Type": "text/plain" },
      });
    }

    // Read body with size limit
    const body = await req.text();
    if (new TextEncoder().encode(body).byteLength > MAX_EDIT_SIZE + 4096) {
      return new Response(
        `Request body too large (max ${formatSize(MAX_EDIT_SIZE)})`,
        {
          status: 413,
          headers: { "Content-Type": "text/plain" },
        },
      );
    }

    // Parse form data
    let content = body;
    const contentType = req.headers.get("content-type") || "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(body);
      content = params.get("content") || "";
    }

    // Remove leading slash from save path
    let relSavePath = savePath;
    if (relSavePath.startsWith("/")) relSavePath = relSavePath.slice(1);

    return await handleSave(user, agent, relSavePath, content, token);
  }

  // Only GET allowed for non-save routes
  if (req.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { "Content-Type": "text/plain" },
    });
  }

  const mode = url.searchParams.get("mode") || "view";

  try {
    // Determine if path is a directory or file
    return await renderFile(user, agent, filePath, mode, token);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`\u274C File browser error: ${errMsg}`);
    const html = pageLayout(
      "Error",
      buildBreadcrumbs(filePath, tokenPrefix),
      `<h1>Error</h1><p>${escapeHtml(errMsg)}</p>`,
    );
    return new Response(html, { status: 500, headers: htmlHeaders() });
  }
}
