/**
 * Proactive Suggestions — Seeds default recurring review tasks for every user.
 *
 * Two review cycles:
 * 1. Daily Review — Quick check-in on immediate action items (daily at 9 AM UTC)
 * 2. Weekly Deep Review — Broader pattern analysis and strategic suggestions (Monday 9 AM UTC)
 *
 * The agent reviews the user's full context (memories, TODOs, ideas, people,
 * recent activity, intents) and emails actionable suggestions.
 *
 * Seeded automatically at verification time.
 */

import sql from "../db/client.ts";

export const PROACTIVE_TASK_TITLE = "Daily Review & Suggestions";
export const PROACTIVE_TASK_SCHEDULE = "Every day at 09:00 UTC";

export const WEEKLY_REVIEW_TASK_TITLE = "Weekly Deep Review";
export const WEEKLY_REVIEW_TASK_SCHEDULE = "Every Monday at 09:00 UTC";

export const PROACTIVE_TASK_DESCRIPTION =
  `## System Task: Daily Review & Proactive Suggestions

You are running a scheduled daily review. This is NOT a response to a user email — it is a proactive check-in. Review the user's full context and provide helpful, actionable suggestions.

### Step 1: Read your activity journal

Before scanning files, read your cross-session data for pattern detection:

1. **Activity log** — If \`.agent-journal/activity-log.jsonl\` exists, read the last 30 entries (use \`tail -30\`). If the file doesn't exist yet (new user), skip to Step 2. When analyzing, **filter out entries where trigger is "scheduled_task"** — only count user-initiated (email) entries for pattern detection. Look for:
   - **Repeated topics**: Topics appearing 3+ times in email-triggered entries without a dedicated workspace or completed action
   - **Forgotten pending items**: Items listed as \`pending_items\` 3+ days ago with no follow-up
   - **Momentum**: Topics the user has been actively working on in the last few sessions
   - **Temporal patterns**: Topics that cluster on specific days or times
   - **Unfulfilled intents**: Check \`intents\` fields — if the user expressed wanting to do something 2+ times across sessions but never has a corresponding \`resolved_intents\` entry, flag it. Example: "You've mentioned wanting to 'start learning Rust' in 3 sessions over the past 2 weeks but haven't started yet — would you like me to set up a learning plan?"
   - **Stalled projects**: Topics with recent activity that suddenly stopped (active in 3+ sessions, then silent for 5+ days)

2. **Previous suggestions** — If \`.agent-journal/suggestions-log.jsonl\` exists, read the last 5 entries (use \`tail -5\`). If the file doesn't exist yet, skip to Step 2. For each previous suggestion:
   - Was it acted upon? (check if the relevant file/TODO changed) → Don't re-suggest
   - Ignored 2+ times? → Either escalate with more context or drop it entirely
   - Still relevant? → Re-suggest with updated framing

### Step 2: Scan the workspace

3. **TODO.md** — Are there stale or overdue items? Flag anything older than 1 week. Check for items with passed due dates. Look for TODO items that keep getting deferred without progress.
4. **memories/** — Scan memory files for implied follow-ups: upcoming events, appointments, deadlines that need preparation. Check modification dates — memories not updated in 30+ days may be stale.
5. **ideas/** — Any ideas sitting untouched? Suggest concrete next steps to move them forward. Prioritize ideas that connect to recent activity topics.
6. **people/** — Any contacts the user should follow up with? Birthdays, check-ins, or pending conversations?
7. **Recent activity** — Check \`.agent-results/\` for recent execution logs. Any natural follow-ups or loose ends?

### Step 3: Write your suggestions

Log what you suggest to \`.agent-journal/suggestions-log.jsonl\` (append a single JSON line):
\`{"timestamp":"...","review_type":"daily","suggestions":[{"topic":"stale-todo","item":"Description of suggestion","priority":"high"},...]}\`

Suggestion topics include: \`stale-todo\`, \`repeated-theme\`, \`unfulfilled-intent\`, \`stalled-project\`, \`forgotten-followup\`, \`momentum\`, \`idea-nudge\`, \`people-followup\`, \`optimization\`, \`connection\`.

Priority levels: \`high\` (overdue, time-sensitive, or repeated 3+ times), \`medium\` (actionable but not urgent), \`low\` (nice-to-have, informational).

### Output guidelines:

- Be concise. Aim for 5–10 bullet points max.
- Only suggest things that are genuinely useful based on what you actually find. Do NOT invent suggestions.
- If the user's volume is mostly empty (new user with little context), keep it very short — a brief welcome and a tip or two on how to get started.
- Group suggestions by priority, then by category (e.g., **Urgent**, **Tasks**, **Follow-ups**, **Ideas**, **Patterns**).
- For unfulfilled intents, be specific: "You've mentioned wanting to 'reorganize project files' in 3 sessions over the past 2 weeks — should I help you get started?"
- For stale items, include age: "Your TODO item 'Research competitor Y' has been pending for 12 days."
- For stalled projects, include context: "You were actively working on 'project-x' (5 sessions in March) but haven't touched it in 8 days — still on track?"
- If there is truly nothing actionable, say so briefly — do NOT pad with generic advice.
- End with a short note: "Reply to this email to adjust the frequency of these reviews or to turn them off."
`;

export const WEEKLY_REVIEW_TASK_DESCRIPTION =
  `## System Task: Weekly Deep Review

You are running a scheduled **weekly** review. This is a deeper analysis than the daily check-in — you're looking at broader patterns, trends, and strategic suggestions across the past week.

### Step 1: Read your full activity journal

1. **Activity log** — If \`.agent-journal/activity-log.jsonl\` exists, read the **last 60 entries** (use \`tail -60\`) to cover the full week and some prior context. Filter to **email-triggered entries only** for pattern detection.

2. **Previous suggestions** — Read \`.agent-journal/suggestions-log.jsonl\` (last 10 entries with \`tail -10\`) to see what you've been suggesting and what the user has acted on.

3. **Engagement metrics** — If \`.agent-journal/engagement-log.jsonl\` exists, read the last 10 entries (use \`tail -10\`). This tracks which suggestions led to user action, helping you learn what kinds of suggestions are useful for this specific user.

### Step 2: Deep pattern analysis

Analyze the activity log for patterns that only emerge over a longer time horizon:

4. **Intent tracking** — Scan all \`intents\` fields from the past week's entries. Build a picture of what the user wants to accomplish. Cross-reference with \`resolved_intents\` and actual actions to identify:
   - Intents mentioned 3+ times without action → "You've been thinking about X for a while — want me to break it into actionable steps?"
   - Intents that keep getting deferred → "You mentioned wanting to do X on Monday and again on Wednesday but it hasn't happened yet — is something blocking you?"
   - Successfully resolved intents → Celebrate briefly: "Nice — you followed through on X this week."

5. **Topic velocity** — Which topics are gaining momentum (appearing more frequently) vs. fading (appeared earlier but dropped off)?
   - Rising topics: Offer to deepen support (create workspace, draft plan, gather resources)
   - Fading topics: Check if intentional or if the user needs a nudge

6. **Time-of-day patterns** — Does the user tend to email about certain topics at certain times? (e.g., work topics in the morning, personal projects in the evening). Use this to time future suggestions better.

7. **Workload assessment** — Count the number of email-triggered sessions this week vs. the previous period. Is the user more or less active? Are they spreading across many topics or focused on a few?
   - High activity + many topics: "Busy week! Consider prioritizing — you touched 8 different projects."
   - Low activity: Don't comment unless there are stale items piling up.
   - Deep focus on one topic: "You spent most of this week on X — great focus. Here's where you left off."

8. **Abandoned projects** — Scan workspace directories (especially \`repos/\`, \`workspace/\`, custom dirs) for directories with no recent file modifications (>2 weeks). Cross-reference with activity log — if the user hasn't mentioned the topic either, it may be abandoned.

9. **Optimization opportunities** — Review the week's requests for repeated patterns:
   - Same type of request made 3+ times → Offer to create a script or template
   - Manual processes that could be automated → Suggest automation
   - Information the user keeps looking up → Offer to create a memory or reference doc

### Step 3: Workspace health check

10. **Volume usage** — Run \`du -sh /home/app/\` and check if the workspace is growing quickly. Flag if approaching capacity.
11. **Stale files** — Check for temp files, old downloads, or scratch data in \`workspace/\` that should be cleaned up.
12. **CLAUDE.md review** — Read your own CLAUDE.md and check if it still accurately reflects how you work with this user. Flag if sections seem outdated.

### Step 4: Write your weekly summary

Log to \`.agent-journal/suggestions-log.jsonl\` (append a single JSON line) with \`"review_type":"weekly"\`:
\`{"timestamp":"...","review_type":"weekly","suggestions":[{"topic":"...","item":"...","priority":"..."}],"week_summary":{"sessions":5,"top_topics":["project-x","writing"],"resolved_intents":2,"open_intents":3}}\`

Also update \`.agent-journal/engagement-log.jsonl\` (append a JSON line) tracking suggestion effectiveness:
\`{"timestamp":"...","period":"weekly","suggestions_made":8,"acted_upon":3,"ignored":4,"dropped":1,"effective_topics":["stale-todo","momentum"],"ineffective_topics":["optimization"]}\`

### Output guidelines:

- **Structure**: Use clear sections: **Week in Review**, **Patterns & Insights**, **Action Items**, **Workspace Health**.
- **Week in Review**: Brief summary of what the user worked on this week (2-3 sentences).
- **Patterns & Insights**: The deep analysis — intents, velocity, time patterns. Only include genuinely interesting findings.
- **Action Items**: Specific, prioritized suggestions (high/medium/low). Limit to 5-8 items.
- **Workspace Health**: Only mention if there's something to flag (stale files, capacity, outdated docs).
- Do NOT pad with generic advice. If the week was quiet, keep the review short.
- End with: "Reply to adjust the frequency of these reviews or turn them off."
`;

/**
 * Compute the next 09:00 UTC. If it's already past 09:00 today, use tomorrow.
 */
function nextNineAmUtc(): string {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(9, 0, 0, 0);

  if (target <= now) {
    target.setUTCDate(target.getUTCDate() + 1);
  }

  return target.toISOString();
}

/**
 * Compute the next Monday at 09:00 UTC. If today is Monday and it's before 09:00,
 * use today. Otherwise, use next Monday.
 */
function nextMondayNineAmUtc(): string {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(9, 0, 0, 0);

  // Day 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  const currentDay = target.getUTCDay();
  const daysUntilMonday = currentDay === 1 ? 0 : (8 - currentDay) % 7;

  target.setUTCDate(target.getUTCDate() + daysUntilMonday);

  // If we landed on today but it's already past 09:00, push to next Monday
  if (target <= now) {
    target.setUTCDate(target.getUTCDate() + 7);
  }

  return target.toISOString();
}

/**
 * Seed or update a single recurring task. Returns true if a new task was created.
 */
async function seedOrUpdateTask(
  // deno-lint-ignore no-explicit-any
  tx: any,
  userId: number,
  agentId: number,
  title: string,
  description: string,
  schedule: string,
  nextRunAt: string,
): Promise<boolean> {
  const existing = await tx`
    SELECT id, description, status FROM scheduled_tasks
    WHERE user_id = ${userId}
      AND agent_id = ${agentId}
      AND title = ${title}
      AND status IN ('pending', 'running', 'completed', 'failed')
    LIMIT 1
  `;

  if (existing.length > 0) {
    const needsDescUpdate = existing[0].description !== description;
    const needsRevive = existing[0].status === "failed";

    if (needsDescUpdate || needsRevive) {
      await tx`
        UPDATE scheduled_tasks
        SET description = ${needsDescUpdate ? description : existing[0].description},
            status = ${needsRevive ? "pending" : existing[0].status},
            next_run_at = ${needsRevive ? nextRunAt : tx`next_run_at`},
            updated_at = NOW()
        WHERE id = ${existing[0].id}
      `;
      if (needsDescUpdate) {
        console.log(`🔄 Updated "${title}" prompt for user ${userId}`);
      }
      if (needsRevive) {
        console.log(
          `🔄 Revived failed "${title}" task for user ${userId}, next run: ${nextRunAt}`,
        );
      }
    }
    return false;
  }

  await tx`
    INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring, agent_id)
    VALUES (${userId}, ${title}, ${description}, ${nextRunAt},
            ${schedule}, true, ${agentId})
  `;

  return true;
}

/**
 * Seed the default proactive suggestions recurring tasks for a user.
 * Seeds both the daily review and the weekly deep review.
 * No-ops if the tasks already exist (idempotent).
 *
 * Uses pg_advisory_xact_lock to prevent TOCTOU races when concurrent
 * requests seed for the same user.
 */
export async function seedProactiveSuggestionsTask(
  userId: number,
  agentId: number,
): Promise<boolean> {
  const dailyNextRunAt = nextNineAmUtc();
  const weeklyNextRunAt = nextMondayNineAmUtc();

  const result = await sql.begin(async (tx) => {
    // Serialize per-user to prevent duplicate inserts from concurrent calls
    await tx`SELECT pg_advisory_xact_lock(${userId + 1_000_000})`;

    const dailyCreated = await seedOrUpdateTask(
      tx,
      userId,
      agentId,
      PROACTIVE_TASK_TITLE,
      PROACTIVE_TASK_DESCRIPTION,
      PROACTIVE_TASK_SCHEDULE,
      dailyNextRunAt,
    );

    const weeklyCreated = await seedOrUpdateTask(
      tx,
      userId,
      agentId,
      WEEKLY_REVIEW_TASK_TITLE,
      WEEKLY_REVIEW_TASK_DESCRIPTION,
      WEEKLY_REVIEW_TASK_SCHEDULE,
      weeklyNextRunAt,
    );

    return dailyCreated || weeklyCreated;
  });

  if (result) {
    console.log(
      `🌅 Seeded proactive tasks for user ${userId} (daily: ${dailyNextRunAt}, weekly: ${weeklyNextRunAt})`,
    );
  } else {
    console.log(
      `📋 Proactive tasks already exist for user ${userId}, skipping`,
    );
  }

  return result;
}
