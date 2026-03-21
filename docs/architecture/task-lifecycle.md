# Task Lifecycle: Dispatch, Execution, and Callbacks

> Deep-dive into how a task moves from "email received" to "reply sent",
> including every status transition, the callback protocol, and how live
> streaming works across Deno Deploy isolates.

## TL;DR

```
Email arrives → orchestrator enqueues a file → returns immediately
                 ↓
Queue-worker (inside sandbox VM) picks up the file
                 ↓
Worker posts back status via HTTP callbacks to /internal/sandbox-callback
                 ↓
Orchestrator updates DB, sends reply email when done
```

The orchestrator **never blocks waiting for execution**. It writes a JSON file
to the sandbox filesystem and returns. The sandbox VM runs a long-lived
queue-worker process that polls for files, runs the agent, and posts results
back via webhooks.

---

## 1. Execution Status Transitions

```
queued → running → success | failure | timeout
```

| Status    | Set by          | Where                        | Meaning                                                   |
| --------- | --------------- | ---------------------------- | --------------------------------------------------------- |
| `queued`  | Orchestrator    | `dispatchSandboxTask()`      | Task file written to `queue/pending/`, waiting for worker |
| `running` | Worker callback | `execution_started` event    | Worker picked up the file, agent-loop is executing        |
| `success` | Worker callback | `execution_completed` event  | Agent finished, response written to outbox                |
| `failure` | Worker callback | `execution_failed` event     | Agent errored or exited non-zero                          |
| `timeout` | Worker callback | `execution_failed` + timeout | Agent exceeded execution timeout                          |

**Key insight**: The transition from `queued` to `running` happens when the
**worker inside the VM** picks up the file and calls back. The orchestrator does
NOT know when this happens — it finds out via the callback webhook.

---

## 2. Dispatch Phase (Orchestrator → Sandbox)

**File**: `lib/sandbox-orchestrator.ts` **Function**: `dispatchSandboxTask()`
**Returns**: `{ executionId, sandboxId }` (non-blocking)

### What happens:

```
1. Create execution record in DB (status='queued')
2. Acquire per-agent in-memory lock (prevents intra-isolate races)
3. Check if worker is healthy (heartbeat < 45s old):
   ├─ YES (fast path): Connect to sandbox, write queue file, return
   └─ NO (full path):
       ├─ Acquire DB advisory lock (prevents cross-isolate races)
       ├─ Get/create volume
       ├─ Connect to existing sandbox OR create new one
       ├─ Kill any stale worker process
       ├─ Release DB advisory lock
       ├─ Initialize workspace dirs + scripts if needed
       ├─ Write queue file
       ├─ Spawn queue-worker.mjs process
       └─ Return
```

### The queue file

Written to: `{HOME}/queue/pending/{timestamp}-{executionId}.json`

```json
{
  "executionId": 42,
  "agentId": 7,
  "userId": 3,
  "triggerType": "email",
  "triggerId": "msg_abc123",
  "title": "Research quantum computing",
  "description": "Full email body here...",
  "senderEmail": "user@example.com",
  "subject": "Research quantum computing",
  "replyMessageId": "msg_abc123",
  "enqueuedAt": "2026-03-20T12:00:00.000Z",
  "scheduledTaskId": null,
  "attachments": []
}
```

### What the orchestrator does NOT do:

- It does NOT wait for the agent to finish
- It does NOT stream logs directly
- It does NOT send the reply email
- It does NOT process schedule requests

All of those happen in the callback handler (Phase 4).

---

## 3. Queue-Worker Phase (Inside the Sandbox VM)

**File**: `lib/sandbox-agent-loop.ts` (QUEUE_WORKER_SOURCE constant)
**Process**: `queue-worker.mjs` (long-lived, runs inside sandbox)

### Worker lifecycle:

```
Startup
  └─ POST callback: worker_started { agentId, pid, sandboxId }

Poll loop (every 2 seconds):
  ├─ List files in queue/pending/ (sorted by name = FIFO)
  ├─ If file found:
  │   ├─ Move file: pending/{file} → processing/{executionId}.json
  │   ├─ Clear inbox + outbox dirs
  │   ├─ Write task to .mail/inbox/task-{executionId}-{slug}.md
  │   ├─ POST callback: execution_started { executionId }
  │   ├─ Spawn: node agent-loop.mjs (child process)
  │   ├─ Stream stdout → log file, POST callback: execution_log (every 5s)
  │   ├─ Wait for agent to exit (with hard timeout)
  │   ├─ Read results from outbox
  │   ├─ POST callback: execution_completed OR execution_failed
  │   └─ Remove processing/{executionId}.json
  └─ If no file found:
      ├─ Increment idle counter
      └─ If idle > 60s: POST callback: worker_stopped, exit

Heartbeat (every 10 seconds):
  └─ POST callback: worker_heartbeat { agentId, pid, activeExecutionId }

Shutdown (SIGTERM, idle timeout, or fatal error):
  └─ POST callback: worker_stopped { agentId, reason }
```

### Why the worker is long-lived:

The worker **stays running** between tasks. This means:

- Second task for the same agent doesn't need sandbox boot (~30s saved)
- Worker polls `queue/pending/` every 2s, picks up new files immediately
- Multiple tasks queue up as files, processed FIFO
- Worker exits after 60s of no tasks (sandbox stays warm longer)

---

## 4. Callback Protocol (Sandbox → Orchestrator)

**Endpoint**: `POST /internal/sandbox-callback` **Auth**: `x-sandbox-secret`
header must match `SANDBOX_CALLBACK_SECRET` **File**: `email-handler.ts` →
`handleSandboxCallback()`

### Callback events:

#### Worker lifecycle (no executionId)

| Event              | Payload                                  | DB Update                                              |
| ------------------ | ---------------------------------------- | ------------------------------------------------------ |
| `worker_started`   | `{ agentId, pid, sandboxId, sessionId }` | worker_status='running', worker_pid, worker_started_at |
| `worker_heartbeat` | `{ agentId, pid, activeExecutionId? }`   | worker_last_heartbeat_at = NOW()                       |
| `worker_stopped`   | `{ agentId, reason }`                    | Clear all worker_* columns                             |

#### Execution events (require executionId)

| Event                 | Payload                                        | DB Update                           |
| --------------------- | ---------------------------------------------- | ----------------------------------- |
| `execution_started`   | `{ executionId }`                              | status='running'                    |
| `execution_log`       | `{ executionId, logChunk }`                    | Append to log_output                |
| `execution_completed` | `{ executionId, status, turns, costUsd, ... }` | status='success', turns, cost, etc. |
| `execution_failed`    | `{ executionId, error, ... }`                  | status='failure' or 'timeout'       |

### What happens on `execution_completed`:

```
1. Complete execution in DB (status, turns, cost, elapsed, log)
2. Process schedule requests from agent:
   ├─ Parse natural language schedules via Claude
   └─ Insert into scheduled_tasks table
3. Process schedule management (cancel/reschedule existing tasks)
4. Send reply email to user:
   ├─ From: agent name <agent@emaila.gent>
   ├─ Subject: "Re: {original subject}"
   ├─ Body: agent's markdown response → HTML
   ├─ Attachments: any files the agent flagged
   └─ Threading: In-Reply-To + References headers
```

### What happens on `execution_failed`:

```
1. Complete execution in DB (status='failure', error message)
2. Send error notification email to user
3. If this was a recurring scheduled task: reschedule next run anyway
```

---

## 5. Live Log Streaming (SSE)

**Endpoint**: `GET /api/execution/:id/stream` **Response**: Server-Sent Events
(text/event-stream) **File**: `main.ts`

### The problem:

Deno Deploy has multiple isolates. The execution might be running in isolate A,
but the SSE request hits isolate B. We need to stream logs regardless.

### Dual-path solution:

```
SSE request arrives
  ├─ Is execution already terminal (success/failure/timeout)?
  │   └─ YES → Send stored log_output from DB, close stream
  └─ NO → Start streaming:
      ├─ Is execution running in THIS isolate?
      │   └─ YES (fast path): Read /tmp/agent-{id}.log from sandbox
      │       filesystem directly, send delta every 2s
      └─ NO (cross-isolate fallback): Poll DB log_output column
          every 3s, send delta based on byte offset
```

### Client reconnection:

- Client passes `?offset=N` query parameter
- Server skips first N bytes of log, only sends new content
- Prevents duplicate output on page refresh or network hiccup

### Keepalive:

- SSE sends `: keepalive\n\n` comment every ~20s
- Prevents proxies/load balancers from timing out idle connections

---

## 6. The "Waiting" State in the UI

When a user views an execution in the dashboard:

```
Status: queued
  → UI shows "Waiting for agent to pick up task..."
  → SSE stream is open, sending keepalives
  → No log output yet

Worker picks up task, sends execution_started callback:
  → DB status changes to 'running'
  → SSE stream detects status change
  → UI updates to "Running..."
  → Log output starts flowing

Worker sends execution_log callbacks periodically:
  → DB log_output grows
  → SSE stream sends delta content
  → UI scrolls with live output

Worker sends execution_completed/failed callback:
  → DB status changes to 'success'/'failure'/'timeout'
  → SSE stream sends final status event, closes
  → UI shows final state with complete log
```

---

## 7. Concurrency and Locking

### Two-layer locking for sandbox operations:

```
Layer 1: In-memory Map (per Deno Deploy isolate)
  - sandboxAcquisitionLocks: Map<agentId, Promise>
  - Serializes all sandbox ops for an agent within one isolate
  - Fast, no DB overhead

Layer 2: DB advisory lock (cross-isolate)
  - pg_try_advisory_lock(100001, agentId)
  - Held on a reserved connection ONLY during sandbox connect/create
  - Released before slow work (npm install, dir init, worker spawn)
  - If lock not acquired → cross-isolate enqueue fallback with retries
```

### Why we need both:

- In-memory lock: prevents two requests in the same isolate from racing
- DB lock: prevents two isolates from both calling `Sandbox.create()` for the
  same agent (would cause volume mount conflict)

### Fast path avoids both:

When the worker is healthy (heartbeat < 45s), we skip the full init path
entirely. Just connect to sandbox, write a file, return. The worker's 2s poll
loop picks it up. No locks needed beyond the in-memory serializer.

---

## 8. Error Recovery

### Stale worker (heartbeat > 45s):

```
1. Kill the specific stale worker PID (not blanket pkill)
2. Clear worker state in DB
3. Clean up orphaned queue files
4. Fail orphaned executions in DB
5. Proceed with fresh worker spawn
```

### Stuck execution (> 45 min):

```
Sandbox monitor cron (every 5 min):
  → Query executions in 'queued', 'running', 'started' for > 45 min
  → Mark as 'timeout' in DB
  → Send timeout notification email
```

### Cross-isolate contention:

```
If DB advisory lock is held by another isolate:
  → Retry 5 times with 2s/4s/6s/8s/10s backoff
  → Each retry: re-read agent from DB, check for sandbox_id
  → If sandbox_id available: connect + enqueue + return
  → If still no sandbox_id: other isolate still booting, keep waiting
  → After 5 retries: fail execution, user can retry
```

### Queue recovery (items stuck in processing/):

```
recoverProcessingQueueFiles():
  → Connect to sandbox (with 3 retries for transient failures)
  → List files in queue/processing/
  → Move each back to queue/pending/ with new timestamp prefix
  → Next worker poll picks them up
```

---

## 9. Sequence Diagram

```
User                Orchestrator           Sandbox VM              Agent
  │                      │                      │                     │
  │── email ──────────>  │                      │                     │
  │                      │── write queue file -->│                     │
  │                      │<─ return immediately  │                     │
  │                      │                       │                     │
  │                      │                  [worker polls]             │
  │                      │                       │── read queue file   │
  │                      │<── execution_started ─│                     │
  │                      │   (status→running)    │── spawn agent ────>│
  │                      │                       │                     │── process task
  │                      │<── execution_log ─────│                     │── use tools
  │                      │<── execution_log ─────│                     │── write outbox
  │                      │                       │<── exit ───────────│
  │                      │<── execution_completed│                     │
  │                      │   (status→success)    │                     │
  │                      │── process schedules   │                     │
  │<── reply email ──────│                       │                     │
  │                      │                       │                     │
```

---

## Related Documents

- [agent-loop.md](agent-loop.md) — Agent's perspective: system prompt, tools,
  retry logic, workspace adaptation
- [CLAUDE.md](../../CLAUDE.md) — System overview, schema, conventions
- [PLAN.md](../../PLAN.md) — Roadmap and feature backlog
- `lib/sandbox-orchestrator.ts` — Dispatch implementation
- `lib/sandbox-agent-loop.ts` — Worker + agent-loop source code
- `email-handler.ts` — Callback handler + reply email logic
- `main.ts` — SSE streaming endpoint
