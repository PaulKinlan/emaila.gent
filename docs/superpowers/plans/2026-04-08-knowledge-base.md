# Knowledge Base Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a browsable knowledge base feature where agents compile forwarded
content into interlinked wiki articles, served by a wiki server inside the
sandbox.

**Architecture:** Users forward articles/URLs to their agent. The agent saves
sources to `raw/` and compiles interlinked wiki articles in `wiki/`. A
`wiki-server.mjs` (same pattern as the existing file browser) renders the
markdown live inside the sandbox. The orchestrator boots the sandbox, exposes
HTTP, and redirects the user. All content stays as markdown files on the volume.

**Tech Stack:** Deno Deploy (TypeScript), Deno Sandbox SDK, Node.js (inside
sandbox), marked (markdown rendering in sandbox)

**Spec:** `docs/superpowers/specs/2026-04-08-knowledge-base-implementation.md`

---

## File Map

| File                          | Action          | Responsibility                                                                           |
| ----------------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| `lib/sandbox-orchestrator.ts` | Modify          | Add `raw`, `wiki` to `VOLUME_DIRS`. Add `exposeSandboxWikiServer()`.                     |
| `lib/sandbox-claude-md.ts`    | Modify          | Add `raw/`, `wiki/` to environment listing. Add "Knowledge Base" workflow section.       |
| `lib/sandbox-wiki-server.ts`  | Already created | Exports `WIKI_SERVER_SOURCE` and `WIKI_SERVER_PACKAGE_JSON`. Verified with `deno check`. |
| `lib/pages.ts`                | Modify          | Add "Knowledge" to `buildNav()`. Export `escapeHtml()`. Add `knowledgeAgentPicker()`.    |
| `main.ts`                     | Modify          | Add `/knowledge`, `/knowledge/:agentId`, `POST /api/knowledge/:agentId` routes.          |
| `CLAUDE.md`                   | Modify          | Document new routes, volume directories, KB feature.                                     |

---

### Task 1: Add Volume Directories

**Files:**

- Modify: `lib/sandbox-orchestrator.ts:251-264` (VOLUME_DIRS array)

- [ ] **Step 1: Add `raw` and `wiki` to VOLUME_DIRS**

In `lib/sandbox-orchestrator.ts`, find the `VOLUME_DIRS` array (line 251) and
add the two new directories:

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

Run: `~/.deno/bin/deno check lib/sandbox-orchestrator.ts` Expected: No type
errors.

- [ ] **Step 3: Commit**

```bash
git add lib/sandbox-orchestrator.ts
git commit -m "Add raw/ and wiki/ to VOLUME_DIRS for knowledge base"
```

---

### Task 2: Update Agent CLAUDE.md Instructions

**Files:**

- Modify: `lib/sandbox-claude-md.ts`

- [ ] **Step 1: Add raw/ and wiki/ to environment listing**

In `lib/sandbox-claude-md.ts`, find the environment listing in
`buildSandboxClaudeMd()` (around line 37-47). After the "Activity Journal" line,
add:

```
- **Raw Sources**: \`\${USER_HOME}/raw/\` (immutable source documents for knowledge base)
- **Knowledge Base (wiki)**: \`\${USER_HOME}/wiki/\` (compiled, interlinked articles)
```

- [ ] **Step 2: Add Knowledge Base section**

After the "Memory Organization" section (around line 119) and before the
"TODO.md Format" section, add a new "Knowledge Base" section. This section
should include:

1. **Introduction**: Explain that `raw/` + `wiki/` are for compiled knowledge
   from external content, separate from `memories/` (personal context).
2. **When to use**: Trigger on FW:/Fwd: emails, URLs, "save this", "research
   this". Do NOT use for conversational messages (→ memories), tasks (→ just do
   it), or ideas (→ ideas/).
3. **Ingestion workflow** (6 steps): Save source to `raw/YYYY-MM-DD-slug.md`
   with YAML frontmatter → Read `wiki/index.md` → Compile/update wiki articles →
   Add `[[backlinks]]` bidirectionally → Update `wiki/index.md` → Reply with
   summary.
4. **Wiki article format**: Show example with `[[backlinks]]`, `## Sources`,
   `## Backlinks` sections. Explain conventions.
5. **Wiki index format**: Show `wiki/index.md` example with categories, one-line
   summaries, dates.
6. **Compilation guidelines**: One article per topic, synthesize don't
   summarize, subdirectories allowed, entity pages for recurring
   people/companies/projects.

See the spec for the exact content to include:
`docs/superpowers/specs/2026-04-08-knowledge-base-implementation.md`, section
"CLAUDE.md Changes".

- [ ] **Step 3: Verify the change**

Run: `~/.deno/bin/deno check lib/sandbox-claude-md.ts` Expected: No type errors.

- [ ] **Step 4: Commit**

```bash
git add lib/sandbox-claude-md.ts
git commit -m "Add knowledge base workflow instructions to agent CLAUDE.md"
```

---

### Task 3: Verify Wiki Server Source

**Files:**

- Verify: `lib/sandbox-wiki-server.ts` (already created and type-checked)

The wiki server file has already been created. It exports `WIKI_SERVER_SOURCE`
(the Node.js server code) and `WIKI_SERVER_PACKAGE_JSON` (with `marked`
dependency).

- [ ] **Step 1: Verify the file exists and compiles**

Run: `~/.deno/bin/deno check lib/sandbox-wiki-server.ts` Expected: No type
errors.

- [ ] **Step 2: Verify escaping is correct**

Read `lib/sandbox-wiki-server.ts` and verify:

- The outer string uses backtick template literal
  (`` export const WIKI_SERVER_SOURCE = `...` ``)
- Inner template literals use `\`` (single-escaped backtick) — only the
  Set-Cookie line uses this
- Inner interpolations use `\${}` (single-escaped) — only the Set-Cookie line
  uses this
- All other HTML is built with string concatenation (`+`) to avoid escaping
  complexity
- Regex patterns like `\\[\\[` use double-backslash in the TypeScript source,
  which produces `\[\[` in the JavaScript output, which is correct regex
  escaping
- `\\n` in string contexts (like `.split("\\n")`) produces `\n` in the JS output
  (literal newline in string)

- [ ] **Step 3: Commit if any fixes were needed**

```bash
git add lib/sandbox-wiki-server.ts
git commit -m "Add wiki server source for knowledge base viewer"
```

---

### Task 4: Add `exposeSandboxWikiServer` to Orchestrator

**Files:**

- Modify: `lib/sandbox-orchestrator.ts` (add import + constant + function)

- [ ] **Step 1: Add import for wiki server source**

At the top of `lib/sandbox-orchestrator.ts`, alongside the existing file server
import (line 46):

```typescript
import { FILE_SERVER_SOURCE } from "./sandbox-file-server.ts";
import {
  WIKI_SERVER_PACKAGE_JSON,
  WIKI_SERVER_SOURCE,
} from "./sandbox-wiki-server.ts";
```

- [ ] **Step 2: Add the WIKI_SERVER_DIR constant**

Near the existing `FILE_SERVER_DIR` constant (search for `FILE_SERVER_DIR`),
add:

```typescript
const WIKI_SERVER_DIR = `${AGENT_DIR}/wiki-server`;
```

- [ ] **Step 3: Add `exposeSandboxWikiServer` function**

Add this function at the end of the file. It follows the exact same pattern as
`exposeSandboxFileBrowser` (search for it and use it as your reference). Key
differences:

- Uses `WIKI_SERVER_DIR` instead of `FILE_SERVER_DIR`
- Writes `wiki-server.mjs` + `package.json` instead of `file-server.mjs`
- Runs `npm install --production` **only if `node_modules/marked` doesn't
  exist** (check first to avoid 5-15s penalty on every boot)
- Uses port **8081** instead of 8080
- Uses `WIKI_SERVER_TOKEN` env var instead of `FILE_SERVER_TOKEN`
- PID file at `/tmp/wiki-server.pid` instead of `/tmp/file-server.pid`
- Log file at `/tmp/wiki-server.log`
- Polls up to **15 times** (not 10) to allow for npm install time on first boot

```typescript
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

    // Write wiki server scripts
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

    // Install marked only if not already installed
    try {
      await sandbox.sh`test -d ${WIKI_SERVER_DIR}/node_modules/marked`;
    } catch {
      try {
        await sandbox
          .sh`cd ${WIKI_SERVER_DIR} && npm install --production 2>&1`;
      } catch (err) {
        const message = `Wiki server setup failed installing dependencies: ${
          err instanceof Error ? err.message : String(err)
        }`;
        throw new Error(message, { cause: err });
      }
    }

    // Kill any existing wiki server on port 8081
    try {
      await sandbox
        .sh`if [ -f /tmp/wiki-server.pid ]; then kill $(cat /tmp/wiki-server.pid) 2>/dev/null; fi; pkill -f 'wiki-server.mjs' 2>/dev/null || true; rm -f /tmp/wiki-server.pid`;
      await sandbox.sh`sleep 1`;
    } catch {
      // Ignore
    }

    // Generate auth token
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const tokenTtlSeconds = "3600";

    // Start wiki server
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
          statusCode === "200" || statusCode === "302" || statusCode === "401"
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
      } catch { /* ignore */ }
      throw new Error(
        `Wiki server failed to start${
          logOutput ? ": " + logOutput.slice(0, 500) : ""
        }`,
      );
    }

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

Run: `~/.deno/bin/deno check lib/sandbox-orchestrator.ts` Expected: No type
errors.

- [ ] **Step 5: Commit**

```bash
git add lib/sandbox-orchestrator.ts
git commit -m "Add exposeSandboxWikiServer following file browser pattern"
```

---

### Task 5: Add Navigation, Agent Picker Page, and Routes

**Why combined:** The nav link and routes must ship together — adding a nav link
to `/knowledge` without the route handler would 404. Also, the agent picker form
submits to the route handler.

**Files:**

- Modify: `lib/pages.ts` (buildNav + escapeHtml export + knowledgeAgentPicker)
- Modify: `main.ts` (imports + routes)

- [ ] **Step 1: Export `escapeHtml` from pages.ts**

In `lib/pages.ts`, find `function escapeHtml` (line 276). Change it from a
private function to an exported function:

```typescript
export function escapeHtml(s: string): string {
```

- [ ] **Step 2: Add "Knowledge" link to buildNav**

In `lib/pages.ts`, find the `buildNav` function (line 176). Add the Knowledge
link between Dashboard and Voice:

```typescript
<a href="/dashboard">Dashboard</a>
<a href="/knowledge">Knowledge</a>
<a href="/voice">Voice</a>
```

- [ ] **Step 3: Add knowledgeAgentPicker page function**

Add a new exported function in `lib/pages.ts`. This is the page shown at
`/knowledge` — lists the user's agents with a link to launch each one's KB:

```typescript
export function knowledgeAgentPicker(
  user: UserV2,
  agents: AgentV2[],
): string {
  let agentListHtml = "";
  for (const agent of agents) {
    agentListHtml += `
      <div style="padding: 0.75rem 0; border-bottom: 1px solid var(--border);">
        <a href="/knowledge/${agent.id}" style="font-weight: 500; font-size: 1rem;">
          ${escapeHtml(agent.agent_name)}
        </a>
        <span style="color: var(--muted); font-size: 0.85rem; margin-left: 0.5rem;">${
      escapeHtml(agent.agent_address)
    }</span>
      </div>`;
  }

  return baseLayout(
    "Knowledge Base",
    `<div style="max-width: 600px; margin: 2rem auto;">
      <h1 style="margin-bottom: 0.5rem;">Knowledge Base</h1>
      <p style="color: var(--muted); margin-bottom: 1.5rem;">Choose an agent to browse its knowledge base.</p>
      ${agentListHtml}
    </div>`,
    user,
  );
}
```

Note: `baseLayout(title, content, user)` is the correct signature — check line
227 of `lib/pages.ts`.

- [ ] **Step 4: Add imports in main.ts**

In `main.ts`, update the imports from `./lib/pages.ts` (around line 88-104) to
add the new functions:

```typescript
import {
  // ... existing imports ...
  escapeHtml,
  knowledgeAgentPicker,
  // ... existing imports ...
} from "./lib/pages.ts";
```

Add the orchestrator import (around line 105-110):

```typescript
import {
  // ... existing imports ...
  exposeSandboxWikiServer,
} from "./lib/sandbox-orchestrator.ts";
```

- [ ] **Step 5: Add GET /knowledge route in main.ts**

Find the authenticated route section (near dashboard routes). Add the knowledge
routes. Note: use `redirect()`, `htmlResponse()`, and `jsonResponse()` — these
are the actual helper functions exported from `lib/pages.ts`.

```typescript
// ============ KNOWLEDGE BASE ============

if (url.pathname === "/knowledge" && req.method === "GET") {
  const user = await getSessionUser(req);
  if (!user) return redirect("/login");

  const agents = await getUserAgents(user.id);
  if (agents.length === 0) {
    return redirect("/dashboard");
  }

  // Always show picker — avoids silent 5-10s sandbox boot on auto-redirect
  return htmlResponse(knowledgeAgentPicker(user, agents));
}
```

- [ ] **Step 6: Add GET /knowledge/:agentId route**

```typescript
const knowledgeAgentMatch = url.pathname.match(/^\/knowledge\/(\d+)$/);
if (knowledgeAgentMatch && req.method === "GET") {
  const user = await getSessionUser(req);
  if (!user) return redirect("/login");

  const agentId = parseInt(knowledgeAgentMatch[1], 10);
  const agent = await getAgentById(agentId);
  if (!agent) return htmlResponse("<h1>Agent not found</h1>", 404);
  if (agent.user_id !== user.id) return htmlResponse("<h1>Forbidden</h1>", 403);

  try {
    const result = await exposeSandboxWikiServer(user, agent);
    return redirect(result.url);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`❌ Wiki server error for agent ${agentId}:`, errMsg);
    return htmlResponse(
      baseLayout(
        "Error",
        `<h1>Failed to start knowledge base</h1><p>${escapeHtml(errMsg)}</p>`,
        user,
      ),
      500,
    );
  }
}
```

Note: `baseLayout` is not exported — it's a private function in `pages.ts`. If
you need it in `main.ts`, either export it or build the error HTML inline
without it. Check how other error responses are constructed in `main.ts` and
follow that pattern.

- [ ] **Step 7: Add POST /api/knowledge/:agentId route**

This is the JSON API endpoint (for future AJAX usage):

```typescript
const knowledgeApiMatch = url.pathname.match(/^\/api\/knowledge\/(\d+)$/);
if (knowledgeApiMatch && req.method === "POST") {
  const user = await getSessionUser(req);
  if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

  const agentId = parseInt(knowledgeApiMatch[1], 10);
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
    console.error(`❌ Wiki server error for agent ${agentId}:`, errMsg);
    return jsonResponse({
      error: "Failed to start wiki server",
      code: "WIKI_FAILED",
    }, 500);
  }
}
```

- [ ] **Step 8: Verify both files**

Run: `~/.deno/bin/deno check main.ts lib/pages.ts` Expected: No type errors.

- [ ] **Step 9: Commit**

```bash
git add lib/pages.ts main.ts
git commit -m "Add /knowledge routes, nav link, and agent picker page"
```

---

### Task 6: Update Project CLAUDE.md

**Files:**

- Modify: `CLAUDE.md`

- [ ] **Step 1: Add knowledge base routes to HTTP Routes section**

In `CLAUDE.md`, find "### Authenticated" under "## HTTP Routes". Add:

```markdown
- `GET /knowledge` — Knowledge base agent picker
- `GET /knowledge/:agentId` — Boot wiki server and redirect to knowledge base
- `POST /api/knowledge/:agentId` — API to boot wiki server, returns `{ url }`
```

- [ ] **Step 2: Update Volume Initialization section**

Find "### Volume Initialization". The directory list in step 4 should include
`raw/` and `wiki/`:

```markdown
4. Create directory structure: `.mail/inbox`, `.mail/outbox`, `memories/`,
   `raw/`, `wiki/`, etc.
```

- [ ] **Step 3: Add volume directories to the ASCII diagram**

Find the ASCII art volume structure diagram under "Architecture Overview". Add
`raw/` and `wiki/` to the `/home/app/` directory listing:

```
│  /home/app/
│  ├── CLAUDE.md        ← agent instructions (Claude edits it!)
│  ├── TODO.md          ← persistent task list
│  ├── memories/        ← knowledge as markdown files
│  ├── raw/             ← immutable source documents (knowledge base)
│  ├── wiki/            ← compiled wiki articles with [[backlinks]]
│  ├── ideas/           ← captured ideas
```

- [ ] **Step 4: Add Knowledge Base section**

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

- [ ] **Step 5: Update File Structure comment**

Add the new file to the file structure:

```markdown
sandbox-wiki-server.ts — Source code for wiki-server.mjs (knowledge base viewer,
run in sandbox)
```

- [ ] **Step 6: Commit**

```bash
git add CLAUDE.md
git commit -m "Document knowledge base feature in project CLAUDE.md"
```

---

### Task 7: Format and Verify

- [ ] **Step 1: Format all files**

Run: `~/.deno/bin/deno fmt` Expected: Formats any inconsistencies.

- [ ] **Step 2: Type check all modified files**

Run:
`~/.deno/bin/deno check main.ts lib/sandbox-orchestrator.ts lib/sandbox-claude-md.ts lib/sandbox-wiki-server.ts lib/pages.ts`
Expected: No type errors.

- [ ] **Step 3: Verify dev server starts**

Run: `~/.deno/bin/deno task dev` (or `~/.deno/bin/deno task start`) Expected:
Server starts without errors.

- [ ] **Step 4: Commit any fixes**

```bash
git add -A
git commit -m "Fix formatting and type errors from verification"
```
