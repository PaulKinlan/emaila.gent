# Cost Alerting — Design Spec

## Problem

When users approach their daily spend limit, there is no warning. Executions
simply start failing with a "limit reached" message. Users have no opportunity
to manage their usage proactively.

## Solution

Send proactive email warnings when a user's 24-hour spend crosses configurable
thresholds (75% and 90% of their daily limit). Alerts are deduplicated so the
same threshold isn't warned about twice in 24 hours.

## Architecture

### New Table: `cost_alerts`

```sql
cost_alerts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  threshold_pct INTEGER NOT NULL,  -- 75 or 90
  spent_usd REAL NOT NULL,
  limit_usd REAL NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
)
```

Index: `(user_id, threshold_pct, created_at)` for efficient dedup lookups.

### Constants

```typescript
const COST_ALERT_THRESHOLDS = [75, 90]; // percent of daily limit
```

### Flow

1. Execution completes → `completeSandboxExecution()` records `cost_usd`
2. In callback handler, after recording cost, call `checkAndSendCostAlerts()`
3. Function: a. Look up user's `daily_spend_limit_usd` (skip if NULL = no limit)
   b. Sum 24h spend via `checkDailySpendLimit()` c. For each threshold (75%,
   90%):
   - If `spent >= limit * threshold/100`
   - AND no `cost_alerts` row exists for this user+threshold in last 24h
   - → Insert alert row, send warning email
4. Cleanup: sandbox-monitor deletes `cost_alerts` rows older than 48 hours

### Email Content

Subject: `⚠️ Spend alert: {threshold}% of daily limit reached`

Body includes:

- Current spend amount
- Daily limit amount
- Percentage used
- Suggestion to manage usage or contact admin

### Edge Cases

- **No limit set** (`daily_spend_limit_usd IS NULL`): Skip alerting entirely
- **Multiple executions complete simultaneously**: The `cost_alerts` insert
  naturally deduplicates — if two callbacks race, both check, but only one
  inserts first. The second sees the existing row and skips.
- **Zero-cost executions**: No alert check needed (spend unchanged)
- **Cross-isolate safety**: Uses database for dedup, not in-memory state

### Files Modified

- `db/schema.ts` — New table, migration to v9, helper functions
- `email-handler.ts` — Call `checkAndSendCostAlerts()` after execution
  completion
- `sandbox-monitor.ts` — Cleanup old cost_alerts rows
- `CLAUDE.md` — Document new table and schema version

### Not In Scope

- Configurable thresholds per user (use fixed 75%/90% for now)
- Dashboard UI for alert history
- Weekly/monthly spend summaries
