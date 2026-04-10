# Town

**Website**: https://town.ai **Category**: AI email agent / personal assistant

## Overview

Town is an AI-powered email assistant that manages your inbox. Users interact
with it through their existing email, and it handles tasks like scheduling,
research, and communication on their behalf.

## Key Features

- Email-native interaction (send tasks via email)
- Calendar management and scheduling
- Research and information lookup
- Draft and send emails on user's behalf
- Memory of past interactions and preferences

## How It Compares to emaila.gent

| Dimension           | Town               | emaila.gent                                         |
| ------------------- | ------------------ | --------------------------------------------------- |
| Interface           | Email              | Email                                               |
| Execution model     | Managed cloud      | Per-agent Deno Sandbox (full Linux env)             |
| Agent customization | Limited presets    | Self-modifying CLAUDE.md, user-evolving workspace   |
| Multi-agent         | Single assistant   | Up to 5 named agents per user                       |
| Developer tools     | None               | Bash, git, SSH, file system, web tools              |
| Scheduling          | Calendar-focused   | Natural language → recurring tasks                  |
| Persistence         | Opaque cloud state | Plain files on persistent volume (user-inspectable) |
| Self-hosting        | No                 | Deno Deploy (open source)                           |

## Differentiation Notes

- Town targets mainstream consumers who want inbox management. emaila.gent
  targets power users who want a programmable agent they can SSH into and
  customize.
- Town's value prop is "less email work." emaila.gent's is "an AI that lives in
  a real computer and grows with you."
- Town keeps state opaque. emaila.gent makes everything inspectable (files,
  memories, CLAUDE.md).

## Open Questions

- Pricing model?
- What LLM powers it?
- How does it handle multi-step tasks vs. single-shot responses?
- Any API or extensibility?
