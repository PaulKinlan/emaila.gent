# Cost Alerting — Design Spec

## Problem

Users currently get no warning when they're approaching their daily spend limit. They only discover the limit when their next email/task is rejected with a "daily spend limit reached" message. This is a poor UX — users should be proactively warned so they can prioritize remaining budget.

## Solution

After each sandbox execution completes and cost is recorded, check if the user has crossed spending thresholds. If so, send a proactive warning email (unless one was already sent at or above this threshold today).

## Thresholds

- **80%** — Warning: "You've used 80% of your daily spend limit"
- **95%** — Critical: "You're about to hit your daily spend limit"

## Data Model Changes

Add two columns to the `users` table (schema v7):

```sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_cost_alert_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_cost_alert_pct INTEGER;
```

- `last_cost_alert_at` — When the last cost alert was sent
- `last_cost_alert_pct` — The threshold percentage of the last alert sent (80 or 95)

Deduplication logic: Only send an alert if:
1. No alert was sent in the last 24 hours, OR
2. The current threshold is higher than the last alert's threshold (e.g., escalate from 80% to 95%)

## New Functions

### `checkAndSendCostAlert(userId, userEmail, userName, dailySpendLimit)` in `db/schema.ts`

1. Call existing `checkDailySpendLimit()` to get current spend and limit
2. Calculate percentage: `spent / limit * 100`
3. If percentage >= 95 and (no recent alert OR last alert was 80%): send critical alert, update user
4. Else if percentage >= 80 and no recent alert: send warning alert, update user
5. Otherwise: do nothing

### `sendCostAlertEmail(to, name, spent, limit, pct)` in `lib/email.ts`

Sends a formatted warning email with:
- Current spend amount
- Daily limit
- Remaining budget
- Threshold crossed (80% or 95%)

## Integration Points

### email-handler.ts — `processVerifiedEmail()`
After successful execution and email reply, call `checkAndSendCostAlert()`.

### task-runner.ts — scheduled task processing
After successful execution and email reply, call `checkAndSendCostAlert()`.

## Email Format

Subject: "[emaila.gent] Spending alert: {pct}% of daily limit used"

Body includes:
- Friendly greeting
- Current spend vs limit
- Remaining budget
- Note about when the limit resets (rolling 24-hour window)
- No action required — just awareness

## Non-Goals

- No dashboard UI changes (alerts are email-only, consistent with email-first principle)
- No admin notifications (admins can see costs in admin dashboard)
- No configurable thresholds per user (keep it simple — 80/95 for everyone)
- No alerts for users with unlimited spend (daily_spend_limit_usd = null)
