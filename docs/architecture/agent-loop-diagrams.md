# Agent Loop — Visual Guide

Companion diagrams for [agent-loop.md](agent-loop.md). Three views of the same
system at different zoom levels.

---

## 1. The Big Picture

How an email becomes a reply — the full round trip.

```
┌─────────────────────────────────────────────────────────────────────┐
│                         USER SENDS EMAIL                            │
│                    "Research quantum computing"                      │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    DENO DEPLOY (Orchestrator)                        │
│                                                                     │
│  1. Receive webhook                                                 │
│  2. Filter spam, deduplicate, verify user                           │
│  3. Check rate limit + daily spend limit                            │
│  4. Route to agent (by recipient address)                           │
│  5. Write queue file to sandbox filesystem                          │
│  6. Return immediately (non-blocking)                               │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ writes JSON file to
                               │ queue/pending/
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    SANDBOX VM (per-agent)                            │
│                                                                     │
│  ┌───────────────────────────────────────────────────────────┐      │
│  │              QUEUE WORKER (long-lived)                     │      │
│  │                                                           │      │
│  │  Polls queue/pending/ every 2s                            │      │
│  │     │                                                     │      │
│  │     ▼                                                     │      │
│  │  Picks up task file                                       │      │
│  │     │                                                     │      │
│  │     ├── Clear .mail/inbox/ and .mail/outbox/              │      │
│  │     ├── Write task to .mail/inbox/                        │      │
│  │     ├── Spawn agent-loop.mjs ─────────────────────┐       │      │
│  │     │                                             │       │      │
│  │     │   ┌─────────────────────────────────────┐   │       │      │
│  │     │   │        AGENT LOOP (per-task)         │   │       │      │
│  │     │   │                                     │   │       │      │
│  │     │   │  Load .env.agent                    │   │       │      │
│  │     │   │  Read CLAUDE.md (system prompt)     │   │       │      │
│  │     │   │  Read inbox + TODO.md + workspace   │   │       │      │
│  │     │   │  Call Claude API (Agent SDK)        │   │       │      │
│  │     │   │  Claude uses tools to do work:      │   │       │      │
│  │     │   │    Bash, Read, Write, Edit,         │   │       │      │
│  │     │   │    Glob, Grep, WebFetch, WebSearch  │   │       │      │
│  │     │   │  Write response to .mail/outbox/    │   │       │      │
│  │     │   │  Save metrics to .agent-results/    │   │       │      │
│  │     │   │  Exit                               │   │       │      │
│  │     │   └─────────────────────────────────────┘   │       │      │
│  │     │                                             │       │      │
│  │     ◄─────────────────────────────────────────────┘       │      │
│  │     │                                                     │      │
│  │     ├── Read .mail/outbox/ (response + schedules)         │      │
│  │     └── POST callback to orchestrator                     │      │
│  │                                                           │      │
│  │  (waits 60s for next task, then exits)                    │      │
│  └───────────────────────────────────────────────────────────┘      │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ HTTP callback
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    DENO DEPLOY (Callback Handler)                    │
│                                                                     │
│  1. Update execution status in DB                                   │
│  2. Process schedule.json (create scheduled tasks)                  │
│  3. Send reply email to user (with threading headers)               │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                      USER RECEIVES REPLY                            │
│              (threaded under original email)                         │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 2. Agent Loop Phases

What happens inside `agent-loop.mjs` — the 5 phases in detail.

```
START
  │
  ▼
╔═══════════════════════════════════════════════════════╗
║  PHASE 1: INIT                                        ║
║                                                       ║
║  • Create directories (inbox, outbox, memories, etc.) ║
║  • Load .env.agent → process.env                      ║
║  • Write heartbeat: status = "starting"               ║
║  • Register signal handlers (SIGTERM, SIGINT)         ║
╚═══════════════════════════════════════════════════════╝
  │
  ▼
╔═══════════════════════════════════════════════════════╗
║  PHASE 2: LOAD CONTEXT                                ║
║                                                       ║
║  • Read CLAUDE.md ──────────── system prompt           ║
║  • Read .mail/inbox/* ──────── task(s) to process      ║
║  • Read TODO.md ────────────── persistent task list    ║
║  • Snapshot workspace ──────── directory listing       ║
╚═══════════════════════════════════════════════════════╝
  │
  ▼
╔═══════════════════════════════════════════════════════╗
║  PHASE 3: BUILD PROMPT                                ║
║                                                       ║
║  Combine into a single user message:                  ║
║  ┌─────────────────────────────────────────────┐      ║
║  │  [inbox tasks]                               │      ║
║  │  [TODO.md contents]                          │      ║
║  │  [workspace snapshot]                        │      ║
║  │  [post-work instructions: journal, adapt]    │      ║
║  └─────────────────────────────────────────────┘      ║
║                                                       ║
║  No inbox AND no TODO.md? → exit early (idle)         ║
╚═══════════════════════════════════════════════════════╝
  │
  ▼
╔═══════════════════════════════════════════════════════╗
║  PHASE 4: EXECUTE                                     ║
║                                                       ║
║  Claude Agent SDK query() with retry loop             ║
║                                                       ║
║  ┌────────────────────────────┐                       ║
║  │  Attempt 1: fresh start    │                       ║
║  │     │                      │                       ║
║  │     ├── Claude thinks      │                       ║
║  │     ├── Claude calls tool  │◄─── up to 100 turns   ║
║  │     ├── Tool returns       │     (configurable)    ║
║  │     ├── Claude thinks      │                       ║
║  │     ├── Claude calls tool  │                       ║
║  │     └── ... until done     │                       ║
║  │         │                  │                       ║
║  │    ┌────┴────┐             │                       ║
║  │    │ Success │ ──► done    │                       ║
║  │    └─────────┘             │                       ║
║  │    ┌─────────┐             │                       ║
║  │    │  Error  │ ─┐          │                       ║
║  │    └─────────┘  │          │                       ║
║  └─────────────────┼──────────┘                       ║
║                    │ wait 5s                           ║
║                    ▼                                   ║
║  ┌────────────────────────────┐                       ║
║  │  Attempt 2: resume session │                       ║
║  │  (continues conversation)  │                       ║
║  │     │                      │                       ║
║  │     └── same as above      │                       ║
║  └─────────────────┬──────────┘                       ║
║                    │ wait 15s (if failed)              ║
║                    ▼                                   ║
║  ┌────────────────────────────┐                       ║
║  │  Attempt 3: last try       │                       ║
║  │     └── if fails → error   │                       ║
║  └────────────────────────────┘                       ║
╚═══════════════════════════════════════════════════════╝
  │
  ▼
╔═══════════════════════════════════════════════════════╗
║  PHASE 5: CLEANUP                                     ║
║                                                       ║
║  • Delete processed inbox files                       ║
║  • Write heartbeat: status = "completed" or "failed"  ║
║  • Save cycle result to .agent-results/               ║
║    (turns, cost, elapsed time, stop reason)            ║
║  • Exit process                                       ║
╚═══════════════════════════════════════════════════════╝
  │
  ▼
END → queue-worker reads outbox, sends callback
```

---

## 3. What Claude Does During Execution (Phase 4)

A typical execution — Claude reading, thinking, and using tools.

```
    Claude receives:
    ┌────────────────────────────────────────────┐
    │ System: CLAUDE.md (identity, instructions) │
    │ User: "Research quantum computing"         │
    │       + TODO.md + workspace snapshot        │
    └──────────────────────┬─────────────────────┘
                           │
                           ▼
    ┌──── TURN 1 ──────────────────────────────────────────┐
    │ Claude thinks: "Let me search for recent papers"      │
    │ Tool call: WebSearch("quantum computing 2026")        │
    │ Result: [list of search results]                      │
    └──────────────────────┬───────────────────────────────┘
                           │
    ┌──── TURN 2 ──────────▼───────────────────────────────┐
    │ Claude thinks: "Let me read these top results"        │
    │ Tool call: WebFetch("https://arxiv.org/...")           │
    │ Result: [article content as markdown]                  │
    └──────────────────────┬───────────────────────────────┘
                           │
    ┌──── TURN 3 ──────────▼───────────────────────────────┐
    │ Claude thinks: "Save key findings to memories"        │
    │ Tool call: Write("memories/quantum-computing.md")     │
    │ Result: ok                                            │
    └──────────────────────┬───────────────────────────────┘
                           │
    ┌──── TURN 4 ──────────▼───────────────────────────────┐
    │ Claude thinks: "Update TODO with follow-ups"          │
    │ Tool call: Edit("TODO.md")                            │
    │ Result: ok                                            │
    └──────────────────────┬───────────────────────────────┘
                           │
    ┌──── TURN 5 ──────────▼───────────────────────────────┐
    │ Claude thinks: "Write the reply email"                │
    │ Tool call: Write(".mail/outbox/response-42.md")       │
    │ Result: ok                                            │
    └──────────────────────┬───────────────────────────────┘
                           │
    ┌──── TURN 6 ──────────▼───────────────────────────────┐
    │ Claude thinks: "Log this session in journal"          │
    │ Tool call: Bash("echo '{...}' >> .agent-journal/      │
    │                      activity-log.jsonl")             │
    │ Result: ok                                            │
    └──────────────────────┬───────────────────────────────┘
                           │
                           ▼
                     ✓ EXECUTION COMPLETE
                     (6 turns, ~$0.04)
```

---

## 4. The Filesystem — What Lives Where

Everything the agent reads and writes lives on a persistent volume.

```
/home/app/                          ◄── persistent volume, survives reboots
│
├── CLAUDE.md                       ◄── system prompt (agent edits this!)
├── TODO.md                         ◄── persistent task list
│
├── .mail/
│   ├── inbox/                      ◄── orchestrator writes tasks here
│   │   └── task-42-research.md          (cleared before each execution)
│   └── outbox/                     ◄── agent writes responses here
│       ├── response-42.md               (cleared before each execution)
│       ├── response-42.files.json       (optional: file attachments)
│       ├── schedule.json                (optional: create scheduled tasks)
│       └── schedule-manage.json         (optional: cancel/reschedule)
│
├── queue/
│   ├── pending/                    ◄── queue files (FIFO, picked up by worker)
│   │   └── 1712345678-42.json
│   └── processing/                 ◄── currently active item (at most 1)
│
├── memories/                       ◄── knowledge base (one file per topic)
│   ├── quantum-computing.md
│   ├── project-notes.md
│   └── weekly-reports.md
│
├── ideas/                          ◄── captured ideas
│   └── ml-pipeline-optimization.md
│
├── people/                         ◄── people directory
│   └── alice-smith.md
│
├── repos/                          ◄── git repositories (persistent)
│   └── my-project/
│
├── workspace/                      ◄── scratch area
├── scripts/                        ◄── agent-created automation
│
├── .env.agent                      ◄── user secrets (loaded at boot)
├── .ssh/                           ◄── SSH keys
├── .agent-heartbeat                ◄── current execution status
├── .agent-results/                 ◄── cycle metrics (one JSON per execution)
│   └── cycle-2026-04-07T10-30.json
└── .agent-journal/                 ◄── cross-session tracking
    ├── activity-log.jsonl
    └── suggestions-log.jsonl
```

---

## 5. Retry & Resume Flow

What happens when the Claude API call fails mid-execution.

```
                    ┌──────────────┐
                    │  Start query │
                    │  (attempt 1) │
                    └──────┬───────┘
                           │
              ┌────────────┼────────────┐
              │            │            │
              ▼            ▼            ▼
         ┌────────┐  ┌──────────┐  ┌────────────┐
         │Success │  │Premature │  │Idle timeout│
         │        │  │  exit    │  │(no message │
         │  Done! │  │(no result│  │ for 5 min) │
         └────────┘  │ message) │  └─────┬──────┘
                     └────┬─────┘        │
                          │              │ abort HTTP
                          │              │ connection
                          ▼              ▼
                    ┌──────────────────────┐
                    │  Wait 5s             │
                    │  Captured session?   │
                    │  ├── Yes: resume it  │
                    │  └── No: fresh start │
                    └──────────┬───────────┘
                               │
                    ┌──────────┴───────────┐
                    │  Attempt 2 (resume)   │
                    │  "Continue where you  │
                    │   left off..."        │
                    └──────────┬───────────┘
                               │
              ┌────────────────┼────────────┐
              │                │            │
              ▼                ▼            ▼
         ┌────────┐      ┌─────────┐  ┌─────────┐
         │Success │      │  Error  │  │ Timeout │
         │  Done! │      └────┬────┘  └────┬────┘
         └────────┘           │            │
                              ▼            ▼
                    ┌──────────────────────┐
                    │  Wait 15s            │
                    │  Attempt 3 (resume)  │
                    └──────────┬───────────┘
                               │
                    ┌──────────┴───────────┐
                    │                      │
                    ▼                      ▼
               ┌────────┐           ┌──────────┐
               │Success │           │  Failed  │
               │  Done! │           │  Report  │
               └────────┘           │  error   │
                                    └──────────┘
```
