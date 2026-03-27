# Deno Deploy Isolate Model

> How Deno Deploy's execution model affects state management, synchronization,
> and architectural decisions in emaila.gent.

## TL;DR

Deno Deploy runs your code in **short-lived, stateless isolates**. Each HTTP
request may land on a different isolate. In-memory state (module-level Maps,
locks, flags, caches) is **not shared** between isolates and can vanish at any
time. Any state that must survive across requests or be consistent across
concurrent requests **must** live in PostgreSQL or another external store.

---

## 1. What Is an Isolate?

Deno Deploy runs each request handler inside a V8 isolate — a lightweight,
sandboxed JavaScript execution environment. Key properties:

| Property               | Implication                                                                  |
| ---------------------- | ---------------------------------------------------------------------------- |
| **Ephemeral**          | An isolate can be created and destroyed at any time                          |
| **No shared memory**   | Two concurrent requests may run in completely separate isolates              |
| **No sticky sessions** | Consecutive requests from the same user may hit different isolates           |
| **Cold starts**        | A new isolate re-runs module-level initialization code                       |
| **Warm reuse**         | An isolate _may_ be reused for multiple requests, but this is not guaranteed |

**The critical mental model**: Treat every request as if it's running on a fresh
machine with no memory of previous requests. If something works because of
in-memory state, it works _by accident_ in production.

---

## 2. What This Means in Practice

### In-Memory State Is Unreliable

```typescript
// BAD: This Map only exists in one isolate.
// Another isolate processing a concurrent request won't see it.
const activeLocks = new Map<string, Promise<void>>();

// BAD: This flag may be true in one isolate but false in another.
let dbInitialized = false;
```

These patterns **do** provide value as optimizations within a single isolate
(e.g., preventing duplicate work within one request burst), but they **cannot**
be relied upon for correctness. They are best-effort, not guarantees.

### What Must Use External Storage

| Need                 | Wrong approach        | Correct approach                                                                                                 |
| -------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Cross-request locks  | In-memory Map         | `pg_advisory_xact_lock` / `pg_try_advisory_lock` via `sql.begin()` or `sql.reserve()` / `FOR UPDATE SKIP LOCKED` |
| Deduplication        | In-memory Set         | Database table with unique constraint                                                                            |
| Initialization flags | Module-level boolean  | Database schema_version table                                                                                    |
| Rate limiting        | In-memory counter     | Database COUNT query with time window                                                                            |
| Execution tracking   | In-memory registry    | `sandbox_executions` table                                                                                       |
| Shared configuration | Module-level variable | Database or environment variables                                                                                |

### What Can Safely Use In-Memory State

In-memory state is still useful for **performance optimizations** where
staleness or loss is acceptable:

- **Intra-isolate lock coalescing**: Preventing duplicate sandbox acquisitions
  within the same isolate (our `sandboxAcquisitionLocks` Map). If the lock is
  lost on isolate restart, the DB advisory lock still provides correctness.
- **Caching read-heavy data**: Caching config or user data that changes rarely.
  Must tolerate serving stale data briefly.
- **In-flight request tracking**: Tracking which executions are running _in this
  isolate_ for the SSE fast path. Falls back to DB polling if the isolate
  changes.

The pattern is: **in-memory for speed, database for correctness**.

---

## 3. How emaila.gent Handles This

### Layered Locking

We use a two-layer locking strategy for sandbox dispatch:

1. **In-memory lock** (`sandboxAcquisitionLocks` Map): Fast path — prevents
   duplicate work within a single isolate. Zero latency, but only works
   intra-isolate.
2. **Database advisory lock** (`pg_try_advisory_lock` on a `sql.reserve()`d
   connection): Correctness layer — coordinates across all isolates. If another
   isolate holds the lock, we fall back to a safe enqueue-only path.

Neither layer alone is sufficient. The in-memory lock prevents unnecessary DB
round-trips. The DB lock prevents cross-isolate races.

**Important**: With `postgresjs`, advisory locks are session-scoped — they bind
to a specific PostgreSQL connection. In a connection pool, consecutive
statements may run on different connections. Always use `sql.reserve()`
(dedicated connection) for session-level locks like `pg_try_advisory_lock`, or
`sql.begin()` (transaction) for transaction-scoped locks like
`pg_advisory_xact_lock`. Never call advisory lock functions on the bare `sql`
pool — the lock may be acquired on one connection while the critical section
runs on another.

### Execution Tracking

The `runningSandboxes` Map tracks in-flight executions for the SSE live-log fast
path (reading logs directly from the sandbox filesystem). But:

- If the SSE request lands on a different isolate than the one running the
  execution, the Map lookup misses.
- Fallback: poll the `sandbox_executions` table for `log_output` updates.
- Both paths produce the same result; the in-memory path is just faster.

### Deduplication

Email deduplication uses a database table (`email_dedup`), not an in-memory Set.
Webhook retries from Resend can arrive at any isolate, so the dedup check must
be globally visible.

### Schema Migrations

Migrations use `pg_advisory_xact_lock` (transaction-scoped, via `sql.begin()`)
to prevent multiple isolates from running migrations concurrently on startup. A
module-level `dbInitialized` flag serves as a best-effort per-isolate
optimization to skip the migration check on subsequent requests within the same
isolate — but correctness relies on the database lock, not the flag. If the
isolate restarts, the flag resets and the migration path re-checks safely.

---

## 4. Common Pitfalls

### Fire-and-Forget Async Work

```typescript
// BAD: The isolate may shut down before this completes.
response = new Response("OK", { status: 200 });
doExpensiveWorkInBackground(); // May never finish!
return response;

// GOOD: Finish work before responding, or use a durable queue.
await doExpensiveWork();
return new Response("OK", { status: 200 });
```

After an HTTP response is sent, Deno Deploy may terminate the isolate at any
time. Never rely on post-response async work completing. Use a durable mechanism
— for example, a database-backed queue (the `scheduled_tasks` table) or
scheduled jobs (`Deno.cron`) — for background work that must complete.

### Assuming Isolate Reuse

```typescript
// BAD: Assumes the same isolate handles the "start" and "check" requests.
const jobStatus = new Map();
// POST /start → jobStatus.set(id, "running")
// GET /check  → jobStatus.get(id)  // May be undefined in a different isolate!

// GOOD: Use the database.
// POST /start → UPDATE sandbox_executions SET status = 'running'
// GET /check  → SELECT status FROM sandbox_executions
```

### Setting Flags Inside Transactions

```typescript
// BAD: Flag is set before COMMIT. If commit fails, flag is wrong.
await sql.begin(async (tx) => {
  await tx`CREATE TABLE ...`;
  initialized = true; // Set too early!
});

// GOOD: Set flag after transaction resolves.
await sql.begin(async (tx) => {
  await tx`CREATE TABLE ...`;
});
initialized = true; // Only after successful commit
```

---

## 5. Decision Framework

When adding new state or synchronization, ask:

1. **Does this need to be correct across concurrent requests?** → Database.
2. **Does this need to survive isolate restarts?** → Database.
3. **Is this purely an optimization where staleness is OK?** → In-memory is
   fine, with a database fallback.
4. **Is this only used within a single request lifecycle?** → Local variables
   are fine (no module-level state needed).

When in doubt, use the database. The latency cost of a PostgreSQL query is small
compared to the cost of a subtle cross-isolate bug that only manifests under
load.
