# Improved Error Emails — Design Spec

**Date**: 2026-04-04
**Status**: Approved (automated task — autonomous design)
**Priority**: Priority 2 (Quality of Life)

## Problem

When things fail in emaila.gent, users receive minimal error emails with generic
messages that don't help them understand what happened, why, or what to do about
it. Error emails currently contain only the error message (if available) and
sometimes a note about recurring task retries. Users have no way to see
execution details, cost incurred, or actionable next steps.

## Current State

There are 6 error email paths:

1. **Rate limit exceeded** (email-handler.ts) — "I'm at capacity right now"
   with no details about the limit or when to retry.
2. **Daily spend limit exceeded** (email-handler.ts) — Shows limit and amount
   spent, but no reset time or next steps.
3. **Agent limit reached** (email-handler.ts) — Lists existing agents, but no
   dashboard link.
4. **Scheduled task spend limit deferred** (task-runner.ts) — Shows limit, no
   next retry time.
5. **Task dispatch failure** (task-runner.ts) — Generic error message only.
6. **Execution failure/timeout** (email-handler.ts callback + sandbox-monitor.ts)
   — Error message and/or "timed out" message, no execution details (ID, cost,
   turns, elapsed time).

All error emails are plain text only (some limit emails have basic HTML). None
include execution IDs, timestamps, dashboard links, or structured next steps.

## Design

### Approach: Enhanced Error Email Templates with HTML

Create a shared error email builder function in `lib/email.ts` that generates
consistent, well-formatted error emails with:

- Consistent HTML styling matching the existing email design system
- Structured error information (what happened, why, what to do)
- Execution details when available (ID, cost, turns, elapsed time)
- Dashboard links where helpful
- Actionable next steps

### Changes by File

#### 1. `lib/email.ts` — New error email builder

Add a `buildErrorEmail` function that takes structured error information and
returns `{ text, html }` for use in `sendEmail`. This centralizes the error
email formatting.

```typescript
interface ErrorEmailOptions {
  headline: string;          // e.g. "Task timed out", "Daily limit reached"
  taskTitle: string;         // The task/email subject
  errorType: 'timeout' | 'failure' | 'rate_limit' | 'spend_limit' | 'agent_limit' | 'dispatch_error';
  details?: string;          // Error message or explanation
  executionId?: number;      // For linking to dashboard
  metrics?: {                // Execution metrics when available
    turns?: number;
    costUsd?: number;
    elapsedMs?: number;
  };
  nextSteps: string[];       // Actionable guidance
  isRecurring?: boolean;     // Whether this is a recurring task
  dashboardUrl?: string;     // Link to relevant dashboard page
}
```

#### 2. `email-handler.ts` — Enhanced callback failure emails

Update the failure/timeout notification section (lines ~1177-1213) to:
- Include execution ID, turns, cost, and elapsed time
- Add a dashboard link to the execution detail page
- Differentiate timeout vs. error messaging
- Add next steps (retry link, check dashboard)

#### 3. `email-handler.ts` — Enhanced limit emails

Update rate limit and spend limit emails to:
- Include when the limit resets (approximate)
- Add dashboard link
- Provide clear next steps

#### 4. `task-runner.ts` — Enhanced task failure/defer emails

Update spend limit deferral and dispatch failure emails to:
- Include task ID and next scheduled run time (if recurring)
- Add specific error type information
- Include dashboard link

#### 5. `sandbox-monitor.ts` — Enhanced timeout emails

Update bulk timeout notifications to:
- Include execution ID
- Add dashboard link
- Include clearer explanation of what happened

### Error Email Template Structure

All error emails will follow this consistent structure:

```
Subject: [Action] [failed/timed out/deferred]: [Task Title]

HTML Body:
┌─────────────────────────────────────────┐
│ [Status icon] [Headline]                │
│                                         │
│ [Explanation of what happened]          │
│                                         │
│ ┌─────────────────────────────────────┐ │
│ │ Details (when available)            │ │
│ │ • Execution #123                    │ │
│ │ • Completed 15 turns ($0.12)        │ │
│ │ • Ran for 5m 32s                    │ │
│ │ • Error: [message]                  │ │
│ └─────────────────────────────────────┘ │
│                                         │
│ What you can do:                        │
│ • [Actionable step 1]                   │
│ • [Actionable step 2]                   │
│                                         │
│ [View on Dashboard] (button, optional)  │
└─────────────────────────────────────────┘
```

### What We're NOT Doing

- No error codes/IDs for "support" — this is a personal tool
- No spending breakdown (that's a separate "spending analytics" feature)
- No automated retry buttons in email (email clients can't do this)
- No changes to success email formatting

## Testing

Manual testing by triggering each error path:
- Rate limit exceeded
- Spend limit exceeded
- Agent limit reached
- Execution timeout (via sandbox-monitor)
- Execution failure (via callback)
- Task dispatch failure
