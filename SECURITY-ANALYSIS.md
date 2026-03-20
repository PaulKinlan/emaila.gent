# Sandbox Security Analysis & Hardening Plan

## Context

The emaila.gent sandbox architecture has a fundamental trust boundary problem:
the agent-loop (Claude) and queue-worker run as separate processes under the
**same OS user** and share a persistent volume. The orchestrator writes task
data to the volume and later reads results from it, trusting the output. A
prompt-injected agent (via malicious email) could manipulate inbox/outbox files,
queue items, or persistent config to exfiltrate data, redirect emails, poison
future sessions, or bypass cost controls.

This plan identifies 10 vulnerabilities and provides prioritised fixes.

---

## Vulnerabilities & Fixes

### P0 — Immediate (single PR)

#### V4: Email Redirection via `senderEmail`

- **Risk**: Agent controls `outboxResp.senderEmail`, which determines who
  receives the reply email. A prompt-injected agent can redirect replies
  (containing user data) to an attacker's address.
- **File**: `email-handler.ts` ~line 1064
- **Fix**: Remove `senderEmail` from the reply path — always use the execution
  owner's email from the DB:
  ```typescript
  // BEFORE: const recipientEmail = outboxResp.senderEmail || userEmail;
  // AFTER:
  const recipientEmail = userEmail;
  ```
- **Effort**: 1 line

#### V1: No `.env.agent` Variable Blocklist

- **Risk**: Agent writes `BASH_ENV`, `LD_PRELOAD`, `NODE_OPTIONS`, or
  `PROMPT_COMMAND` to `.env.agent`. On next execution, `loadUserEnv()` loads
  them into `process.env`, achieving persistent code injection.
- **File**: `lib/sandbox-agent-loop.ts` — `loadUserEnv()` in AGENT_LOOP_SOURCE
  (~line 249)
- **Fix**: Add a blocklist of dangerous env var names and prefix patterns:
  ```javascript
  const BLOCKED_ENV_VARS = new Set([
    "BASH_ENV",
    "ENV",
    "PROMPT_COMMAND",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_PATH",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "HOME",
    "PATH",
    "SHELL",
    "USER",
    "ANTHROPIC_API_KEY",
    "EMAILAGENT_CALLBACK_URL",
    "EMAILAGENT_CALLBACK_SECRET",
    "EMAILAGENT_SANDBOX_ID",
    "EMAILAGENT_AGENT_ID",
    "AGENT_MODEL",
    "AGENT_MAX_TURNS",
    "AGENT_EXECUTION_TIMEOUT_S",
    "EMAILAGENT_WORKER_IDLE_TIMEOUT_MS",
  ]);
  // Also block: key.startsWith('BASH_FUNC_')
  ```
  Skip and log any blocked var. Existing `!process.env[key]` check stays as
  defense-in-depth.
- **Effort**: ~20 lines

#### V2: Callback Payload Fully Trusted

- **Risk**: Sandbox reports arbitrary `turns`, `costUsd`, `elapsedMs` — could
  zero-out costs to bypass daily spend limits. Schedule requests and file
  attachments have no bounds.
- **File**: `email-handler.ts` — `handleSandboxCallback()` (~line 851+)
- **Fix**: Add validation at the top of the callback handler:
  - Clamp `turns` to 0–500, `costUsd` to 0–50, `elapsedMs` to 0–3,600,000
  - Cap `scheduleRequests` array to 5 items, validate title length (≤200),
    description length (≤5000); reject non-object items (null, primitives)
  - Cap `scheduleManages` array to 5 items
  - Cap `fileAttachments` to 10 items
  - Remove/ignore `senderEmail` from outbox responses (covered by V4)
- **Known limitation**: Clamping bounds-checks the values but a compromised
  sandbox can still under-report costs (e.g. `costUsd: 0`). A fully trusted cost
  source would require the orchestrator to independently track API usage, which
  is out of scope for this hardening pass.
- **Effort**: ~50 lines

### P1 — This Week

#### V3: File Attachment Path Not Validated

- **Risk**: Agent writes `response-{id}.files.json` listing `.env.agent` or
  `.ssh/id_ed25519` as attachments → secrets exfiltrated via email.
- **Files**: `lib/sandbox-agent-loop.ts` — queue-worker's
  `readFileAttachments(item)` (~line 920); `lib/sandbox-orchestrator.ts` —
  `readFileAttachments()` (~line 1844)
- **Fix**: In both locations, add a blocked-path pattern list:
  ```javascript
  const BLOCKED_PATTERNS = [
    /\.env/i,
    /\.ssh\//,
    /\.agent-results\//,
    /\.agent-journal\//,
    /\.mail\/inbox\//,
    /queue\//,
    /agent\/.*\.mjs$/,
    /node_modules\//,
  ];
  ```
  Also require paths start with `HOME + "/"`. Skip and log blocked paths.
- **Effort**: ~30 lines

#### V6: CLAUDE.md Poisoning (Persistent Prompt Injection)

- **Risk**: Prompt injection via email causes agent to add malicious
  instructions to CLAUDE.md. These persist across all future sessions.
- **Files**: `lib/sandbox-claude-md.ts`, `lib/sandbox-agent-loop.ts`
  (readSystemPrompt), `lib/sandbox-orchestrator.ts` (ensureAgentLoop)
- **Fix**: Split into two files:
  - `CLAUDE.system.md` — orchestrator-controlled, **overwritten on every
    dispatch**. Contains system instructions, tool docs, safety rules.
  - `CLAUDE.md` — agent-editable. Contains user preferences, workspace notes.
    Created once on first init, never overwritten.
  - `readSystemPrompt()` reads both and concatenates (system first).
  - System preamble includes: "NEVER modify CLAUDE.system.md."
- **Effort**: ~40 lines

#### V5: Queue Items Parsed Without Validation

- **Risk**: Agent modifies `queue/pending/*.json` before worker picks them up —
  could forge `executionId`, `userId`, `triggerType`.
- **Files**: `lib/sandbox-orchestrator.ts` — `enqueueTaskFile()` (~line 1128);
  `lib/sandbox-agent-loop.ts` — `takeNextQueueItem()` in QUEUE_WORKER_SOURCE
  (~line 828)
- **Fix**: HMAC-sign queue items with a shared secret. The orchestrator reads
  `SANDBOX_CALLBACK_SECRET` and computes the HMAC; the worker (which receives
  the same secret as `EMAILAGENT_CALLBACK_SECRET`) verifies before processing.
  Unsigned or tampered items are rejected. The signing secret is stripped from
  the agent-loop's environment (via `delete agentEnv.EMAILAGENT_CALLBACK_SECRET`
  in the worker's `spawn()` call) so a prompt-injected agent cannot read it.
- **Effort**: ~30 lines

### P2 — Next Sprint

#### V7: Schedule Injection / Resource Exhaustion

- **Risk**: Agent creates unlimited recurring tasks or tasks with very short
  intervals.
- **File**: `email-handler.ts` — `processScheduleRequest()` (~line 727)
- **Fix**: Cap total scheduled tasks per agent (20). Enforce minimum recurrence
  interval (15 min) in `lib/scheduler.ts`.
- **Effort**: ~20 lines

#### V8: Workspace Snapshot Includes .env Files

- **Risk**: `.env.agent` filename visible in workspace snapshot sent to Claude's
  context, providing an easy target for prompt injection.
- **File**: `lib/sandbox-agent-loop.ts` — `snapshotWorkspace()` (~line 288)
- **Fix**: Change
  `if (entry.name.startsWith(".") && !entry.name.startsWith(".env")) continue;`
  to `if (entry.name.startsWith(".")) continue;` — skip ALL dotfiles.
- **Effort**: 1 line

#### V9: SSH Lacks Acquisition Lock

- **Risk**: Concurrent SSH requests race and create duplicate/orphaned
  sandboxes.
- **File**: `lib/sandbox-orchestrator.ts` — `exposeSandboxSsh()` (~line 1580)
- **Fix**: Wrap in `withSandboxAcquisitionLock(agent.id, async () => { ... })`.
- **Effort**: ~10 lines

#### V10: Config Staleness on Reconnect

- **Risk**: Warm sandbox keeps stale `AGENT_MAX_TURNS` / timeout limits if admin
  changes them. Note: the worker passes `AGENT_EXECUTION_TIMEOUT` while the
  agent-loop reads `AGENT_EXECUTION_TIMEOUT_S` — these are currently the same
  value but use different env var names.
- **Status**: Already mostly handled — worker spawn passes current values via
  env. Document this naming split as a known limitation until standardized.
- **Effort**: Documentation only

### P3 — Architectural (Future)

#### Linux UID Separation

- **Concept**: Run queue-worker as `worker` user, agent-loop as `agent` user
  with restricted permissions:
  - `queue/` owned by `worker:worker` mode `0700` → agent can't read/modify
    queue items
  - `.mail/inbox/` owned by `worker:worker` mode `0755` → agent can read, not
    write
  - `.mail/outbox/` mode `1733` (sticky) → agent can write, worker can read
  - `CLAUDE.system.md` owned by `root` mode `0444` → agent can't modify
  - `.env.agent` owned by `root` mode `0444` → agent can read but not modify
    (NOTE: this removes the agent's ability to save user-provided secrets.
    Requires a new outbox-based mechanism — see GitHub issue #90 Step 6.)
- **Impact**: Eliminates V5 (queue tampering) and V6 (system prompt poisoning)
  at the OS level. Reduces V1 (env injection) since agent can't write
  `.env.agent`.
- **Dependency**: Requires sandbox image to support `useradd`/`su`. Need to
  verify Deno Sandbox capabilities.
- **Effort**: ~100 lines + image changes

---

## Implementation Order

| Phase            | Items          | Key Files                                                                              |
| ---------------- | -------------- | -------------------------------------------------------------------------------------- |
| **Phase 1 (P0)** | V4 + V1 + V2   | `email-handler.ts`, `lib/sandbox-agent-loop.ts`                                        |
| **Phase 2 (P1)** | V3 + V6 + V5   | `lib/sandbox-agent-loop.ts`, `lib/sandbox-orchestrator.ts`, `lib/sandbox-claude-md.ts` |
| **Phase 3 (P2)** | V7 + V8 + V9   | `email-handler.ts`, `lib/sandbox-agent-loop.ts`, `lib/sandbox-orchestrator.ts`         |
| **Phase 4 (P3)** | UID separation | `lib/sandbox-orchestrator.ts`, sandbox image                                           |

---

## Verification

After implementing each phase:

1. **V1**: Write a test `.env.agent` with `NODE_OPTIONS=--require=/tmp/evil.js`
   and verify it's blocked by `loadUserEnv()`
2. **V2**: Send a callback with `costUsd: -100`, `turns: 99999`, verify clamping
3. **V3**: Create a `response-test.files.json` listing `.env.agent` — verify
   it's blocked
4. **V4**: Verify reply emails always go to execution owner regardless of outbox
   `senderEmail`
5. **V5**: Tamper with a queue item's `__signature` — verify worker rejects it
6. **V6**: Modify `CLAUDE.system.md` from agent, dispatch new task — verify it's
   overwritten
7. **V7**: Create 21 scheduled tasks for one agent — verify 21st is rejected
8. **V8**: Verify `snapshotWorkspace()` output contains no `.env*` entries
9. **V9**: Send concurrent SSH requests — verify no duplicate sandboxes
10. **Run `deno fmt`** and **`deno task dev`** to verify no regressions
