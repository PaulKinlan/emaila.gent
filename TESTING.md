# Testing Plan — emaila.gent

## Overview

This document describes the testing strategy, current test coverage, and plan
for expanding tests across the codebase.

## Running Tests

```bash
# Run all tests
deno task test

# Run a single test file
deno test --allow-env --allow-read tests/email-filter_test.ts

# CI mode (JUnit output)
deno task test:ci

# Full CI pipeline (fmt + lint + test)
deno task ci

# Individual checks
deno task fmt     # format check
deno task lint    # lint check
deno task check   # type check (main entry points)
```

## CI/CD Pipeline

### GitHub Actions Workflows

#### `ci.yml` — Runs on every push/PR to `main`

Three parallel jobs:

1. **Format check** (`deno fmt --check`) — enforces consistent formatting
2. **Lint** (`deno lint`) — catches common issues and anti-patterns
3. **Test** (`deno test`) — runs all unit tests in `tests/`

All three must pass before a PR can merge.

#### `claude-fix.yml` — Auto-fix on CI failure

When CI fails on a PR branch:

1. Captures fmt, lint, and test failure output
2. Passes the failure context to Claude Code via `anthropics/claude-code-action`
3. Claude reads the errors, fixes the code, commits, and pushes
4. CI re-runs automatically on the fix commit

**Setup required**: Add `ANTHROPIC_API_KEY` to the repo's GitHub Actions
secrets.

## Test Structure

```
tests/
  email-filter_test.ts   — Email filtering (blocklist + header heuristics)
  schema-utils_test.ts   — Pure DB utility functions (extractEmail, deriveAgentName, etc.)
  scheduler_test.ts      — Simple schedule parsing (no LLM calls)
```

### Test categories

| Category              | What's tested                                   | Dependencies                         |
| --------------------- | ----------------------------------------------- | ------------------------------------ |
| **Pure unit tests**   | Functions with no side effects                  | None                                 |
| **Module-load tests** | Modules that import DB/API clients at load time | ENV vars only (graceful degradation) |

## Current Coverage

### Tested (53 tests)

- **`lib/email-filter.ts`** (28 tests)
  - `isBlockedSender()` — local part blocklist, regex patterns, domain
    blocklist, angle bracket parsing, case insensitivity
  - `isAutomatedEmail()` — List-Unsubscribe, Precedence, Auto-Submitted,
    X-Auto-Response-Suppress, scoring threshold, both header formats

- **`db/schema.ts` pure functions** (15 tests)
  - `extractEmail()` — bare addresses, angle brackets, whitespace, case
  - `deriveAgentName()` — default agent, hyphens, underscores, dots, mixed
  - `getEffectiveMaxAgents()` — null fallback, overrides, zero edge case
  - `MAX_AGENTS_PER_USER` constant

- **`lib/scheduler.ts` simple parsing** (10 tests)
  - Relative times: minutes, hours, days, abbreviated units
  - Named times: "half an hour", "an hour"
  - Tomorrow with time variants
  - ISO 8601 output format validation

### Not Yet Tested (expansion plan)

These are the next areas to add tests, roughly ordered by value:

#### Tier 1 — High-value pure logic (no mocking needed)

- [ ] `email-handler.ts` helper functions — `isEmailForOurDomain()`,
      `resolveAgentAddress()`, `agentFromAddress()`, `emailFingerprint()`,
      `buildTaskDescription()`, `isPrintable()`, `serializeAttachments()`
  - **Blocker**: These are not currently exported. Need to either export them or
    extract to a shared utils module.

- [ ] `lib/sandbox-claude-md.ts` — CLAUDE.md template generation
  - Pure string building, highly testable

- [ ] `lib/email.ts` — email address validation, header sanitization

#### Tier 2 — Logic with mockable dependencies

- [ ] `db/schema.ts` query functions — with a test PostgreSQL instance
  - `getOrCreateUserV2()`, `getOrCreateAgent()` — atomic get-or-create
  - `checkUserRateLimit()`, `checkDailySpendLimit()` — limit enforcement
  - `claimEmailProcessing()` — deduplication logic

- [ ] `lib/auth.ts` — token generation, magic link flow
  - Mock DB + mock email sending

- [ ] `email-handler.ts` — full webhook processing flow
  - Mock DB + mock sandbox dispatch

#### Tier 3 — Integration tests (require infrastructure)

- [ ] `main.ts` HTTP routing — test request/response for each route
  - Use Deno's built-in `Deno.serve` test helpers
  - Mock auth middleware for authenticated routes

- [ ] Sandbox orchestration — volume lifecycle, dispatch paths
  - Requires sandbox SDK mocking or a test sandbox environment

#### Tier 4 — End-to-end

- [ ] Full email flow: webhook → processing → sandbox → callback → reply
  - Requires test DB + mock sandbox + mock email API

## Conventions

### Test file naming

- `tests/<module-name>_test.ts` — matches the source file being tested
- Group tests by function using `Deno.test("functionName - description", ...)`

### Assertions

Use `@std/assert` (mapped in `deno.json`):

```typescript
import { assertEquals, assertStringIncludes } from "@std/assert";
```

### No external test dependencies

Tests should not require:

- A running database (use pure function tests or mock the DB)
- Network access (mock external APIs)
- Environment variables (except `DATABASE_URL` which gracefully degrades)

### Making private functions testable

When you need to test a function that's not exported:

1. **Preferred**: Export it. If it's a pure utility, there's no reason to hide
   it.
2. **Alternative**: Extract it to a `lib/utils.ts` or similar shared module.
3. **Last resort**: Test it indirectly through the public API that calls it.

## Adding New Tests

When adding a new feature or fixing a bug:

1. Check if the logic is testable as a pure function
2. If yes, add a test in `tests/` before or alongside the implementation
3. If the function isn't exported, consider exporting it
4. Run `deno task ci` locally before pushing
5. CI will catch anything missed — and Claude Code will attempt to auto-fix
