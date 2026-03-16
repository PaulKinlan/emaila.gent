# Agent Management UI Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development
> (if subagents available) or superpowers:executing-plans to implement this
> plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add dashboard controls for renaming and deleting agents, addressing
the first near-term roadmap item in PLAN.md.

**Architecture:** Add two new API endpoints (`PATCH /api/agents/:id` for rename,
`DELETE /api/agents/:id` for delete) following the existing pattern used by
scheduled task deletion. Enhance the dashboard agent table with inline rename
and delete buttons. Agent deletion cascades to scheduled tasks and clears
sandbox/volume references.

**Tech Stack:** Deno/TypeScript, PostgreSQL (postgresjs), inline HTML/JS in
pages.ts

---

## File Structure

| File           | Action | Responsibility                                                          |
| -------------- | ------ | ----------------------------------------------------------------------- |
| `db/schema.ts` | Modify | Add `updateAgentName()` and `deleteAgent()` query functions             |
| `main.ts`      | Modify | Add `PATCH /api/agents/:id` and `DELETE /api/agents/:id` route handlers |
| `lib/pages.ts` | Modify | Add rename/delete buttons and JS functions to dashboard agent table     |

---

## Chunk 1: Database Layer

### Task 1: Add agent rename query function

**Files:**

- Modify: `db/schema.ts` (after `updateAgentVolume` function, ~line 1023)

- [ ] **Step 1: Add `updateAgentName` function**

Add after the `updateAgentVolume` function:

```typescript
export async function updateAgentName(
  agentId: number,
  userId: number,
  newName: string,
): Promise<boolean> {
  const result = await sql`
    UPDATE agents
    SET agent_name = ${newName}, updated_at = NOW()
    WHERE id = ${agentId} AND user_id = ${userId}
    RETURNING id
  `;
  return result.length > 0;
}
```

- [ ] **Step 2: Commit**

```bash
git add db/schema.ts
git commit -m "feat: add updateAgentName query function"
```

### Task 2: Add agent delete query function

**Files:**

- Modify: `db/schema.ts` (after `updateAgentName`)

- [ ] **Step 1: Add `deleteAgent` function**

This function deletes the agent and cascades to scheduled tasks. It refuses to
delete the default agent.

```typescript
export async function deleteAgent(
  agentId: number,
  userId: number,
): Promise<{ deleted: boolean; error?: string }> {
  // Check if agent exists and belongs to user
  const [agent] = await sql`
    SELECT id, is_default, agent_name FROM agents
    WHERE id = ${agentId} AND user_id = ${userId}
  `;
  if (!agent) return { deleted: false, error: "Agent not found" };
  if (agent.is_default) {
    return { deleted: false, error: "Cannot delete the default agent" };
  }

  // Delete in a transaction: scheduled tasks first, then the agent
  await sql.begin(async (tx) => {
    await tx`DELETE FROM scheduled_tasks WHERE agent_id = ${agentId}`;
    await tx`DELETE FROM agents WHERE id = ${agentId} AND user_id = ${userId}`;
  });

  console.log(
    `🗑️ Deleted agent "${agent.agent_name}" (id=${agentId}) for user ${userId}`,
  );
  return { deleted: true };
}
```

- [ ] **Step 2: Commit**

```bash
git add db/schema.ts
git commit -m "feat: add deleteAgent query function with cascade"
```

---

## Chunk 2: API Routes

### Task 3: Add rename API endpoint

**Files:**

- Modify: `main.ts` (~line 342, after the DELETE scheduled-tasks handler)

- [ ] **Step 1: Add import for new functions**

Add `updateAgentName` and `deleteAgent` to the imports from `db/schema.ts`.

- [ ] **Step 2: Add PATCH /api/agents/:id route**

```typescript
// ============ AGENT MANAGEMENT API ============

const agentApiMatch = url.pathname.match(/^\/api\/agents\/(\d+)$/);

if (agentApiMatch && req.method === "PATCH") {
  const user = await getSessionUser(req);
  if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

  const agentId = parseInt(agentApiMatch[1], 10);
  let body: { name?: string };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const newName = body.name?.trim();
  if (!newName || newName.length === 0) {
    return jsonResponse({ error: "Name cannot be empty" }, 400);
  }
  if (newName.length > 50) {
    return jsonResponse({ error: "Name too long (max 50 characters)" }, 400);
  }

  const updated = await updateAgentName(agentId, user.id, newName);
  if (!updated) return jsonResponse({ error: "Agent not found" }, 404);

  console.log(`✏️ User ${user.email} renamed agent ${agentId} to "${newName}"`);
  return jsonResponse({ ok: true, name: newName });
}
```

- [ ] **Step 3: Commit**

```bash
git add main.ts
git commit -m "feat: add PATCH /api/agents/:id rename endpoint"
```

### Task 4: Add delete API endpoint

**Files:**

- Modify: `main.ts` (immediately after the PATCH handler)

- [ ] **Step 1: Add DELETE /api/agents/:id route**

```typescript
if (agentApiMatch && req.method === "DELETE") {
  const user = await getSessionUser(req);
  if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

  const agentId = parseInt(agentApiMatch[1], 10);
  const result = await deleteAgent(agentId, user.id);

  if (!result.deleted) {
    const status = result.error === "Cannot delete the default agent"
      ? 400
      : 404;
    return jsonResponse({ error: result.error }, status);
  }

  return jsonResponse({ ok: true });
}
```

- [ ] **Step 2: Commit**

```bash
git add main.ts
git commit -m "feat: add DELETE /api/agents/:id endpoint"
```

---

## Chunk 3: Dashboard UI

### Task 5: Add rename and delete buttons to agent table

**Files:**

- Modify: `lib/pages.ts` (~lines 574-598, the agent table rendering)

- [ ] **Step 1: Add rename and delete buttons to each agent row**

Update the `agentRows` mapping to include:

- A rename button (pencil icon or "Rename" text) for all agents
- A delete button for non-default agents only
- An inline edit form (hidden by default) for the rename flow

The agent name cell becomes:

```html
<td>
  <span class="agent-name" id="agent-name-${a.id}">
    <strong>${escapeHtml(a.agent_name)}</strong>${defaultBadge}
  </span>
  <span
    class="agent-name-edit"
    id="agent-name-edit-${a.id}"
    style="display: none"
  >
    <input
      type="text"
      value="${escapeHtml(a.agent_name)}"
      maxlength="50"
      id="agent-name-input-${a.id}"
      class="input-inline"
    >
    <button class="btn-action" onclick="saveAgentName(${a.id})">Save</button>
    <button class="btn-action" onclick="cancelRename(${a.id})">Cancel</button>
  </span>
</td>
```

The actions cell adds:

```html
<button class="btn-action" onclick="startRename(${a.id})">Rename</button>
${!a.is_default ? `<button
  class="btn-action btn-danger"
  data-agent-id="${a.id}"
  onclick="deleteAgent(this)"
>
  Delete
</button>` : ""}
```

- [ ] **Step 2: Commit**

```bash
git add lib/pages.ts
git commit -m "feat: add rename/delete buttons to agent table"
```

### Task 6: Add JavaScript functions for rename and delete

**Files:**

- Modify: `lib/pages.ts` (~line 700, in the dashboard script tag)

- [ ] **Step 1: Add `startRename`, `saveAgentName`, `cancelRename`, and
      `deleteAgent` functions**

```javascript
function startRename(agentId) {
  document.getElementById("agent-name-" + agentId).style.display = "none";
  document.getElementById("agent-name-edit-" + agentId).style.display = "";
  document.getElementById("agent-name-input-" + agentId).focus();
}
function cancelRename(agentId) {
  document.getElementById("agent-name-" + agentId).style.display = "";
  document.getElementById("agent-name-edit-" + agentId).style.display = "none";
}
async function saveAgentName(agentId) {
  const input = document.getElementById("agent-name-input-" + agentId);
  const newName = input.value.trim();
  if (!newName) {
    alert("Name cannot be empty");
    return;
  }
  try {
    const res = await fetch("/api/agents/" + agentId, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
    });
    if (!res.ok) {
      const d = await res.json();
      throw new Error(d.error || "Failed");
    }
    const nameSpan = document.getElementById("agent-name-" + agentId);
    nameSpan.querySelector("strong").textContent = newName;
    cancelRename(agentId);
  } catch (err) {
    alert(err.message || "Failed to rename agent");
  }
}
async function deleteAgent(btn) {
  const agentId = btn.dataset.agentId;
  if (
    !confirm(
      "Delete this agent? This will also delete all its scheduled tasks. This cannot be undone.",
    )
  ) return;
  btn.disabled = true;
  btn.textContent = "Deleting…";
  try {
    const res = await fetch("/api/agents/" + agentId, { method: "DELETE" });
    if (!res.ok) {
      const d = await res.json();
      throw new Error(d.error || "Failed");
    }
    btn.closest("tr").remove();
  } catch (err) {
    alert(err.message || "Failed to delete agent");
    btn.textContent = "Delete";
    btn.disabled = false;
  }
}
```

- [ ] **Step 2: Add minimal CSS for inline edit**

Add to the dashboard styles (in the `<style>` section):

```css
.input-inline {
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  font-size: 0.9rem;
  background: var(--bg);
  color: var(--text);
}
.btn-danger {
  color: #e74c3c;
}
.btn-danger:hover {
  background: #e74c3c;
  color: white;
}
```

- [ ] **Step 3: Commit**

```bash
git add lib/pages.ts
git commit -m "feat: add rename/delete JavaScript and inline edit styling"
```

---

## Chunk 4: Documentation Updates

### Task 7: Update CLAUDE.md and README.md

**Files:**

- Modify: `CLAUDE.md` (HTTP routes section)
- Modify: `README.md` (HTTP routes section)
- Modify: `PLAN.md` (mark agent management UI as done)

- [ ] **Step 1: Add new API routes to documentation**

Add to the Authenticated routes section:

```
- `PATCH /api/agents/:id` — Rename an agent
- `DELETE /api/agents/:id` — Delete an agent (cascades scheduled tasks)
```

- [ ] **Step 2: Mark roadmap item as done in PLAN.md**

Change:

```
- [ ] **Agent management UI**
```

To:

```
- [x] **Agent management UI**
```

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md README.md PLAN.md
git commit -m "docs: update routes and mark agent management UI as done"
```
