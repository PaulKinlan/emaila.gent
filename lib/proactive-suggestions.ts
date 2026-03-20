/**
 * Proactive Suggestions — Seeds a default daily recurring task for every user.
 *
 * The agent reviews the user's full context (memories, TODOs, ideas, people,
 * recent activity) and emails actionable suggestions.
 *
 * Seeded automatically at verification time.
 */

import sql from "../db/client.ts";

export const PROACTIVE_TASK_TITLE = "Daily Review & Suggestions";
export const PROACTIVE_TASK_SCHEDULE = "Every day at 09:00 UTC";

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

2. **Previous suggestions** — If \`.agent-journal/suggestions-log.jsonl\` exists, read the last 5 entries (use \`tail -5\`). If the file doesn't exist yet, skip to Step 2. For each previous suggestion:
   - Was it acted upon? (check if the relevant file/TODO changed) → Don't re-suggest
   - Ignored 2+ times? → Either escalate with more context or drop it entirely
   - Still relevant? → Re-suggest with updated framing

### Step 2: Scan the workspace

3. **TODO.md** — Are there stale or overdue items? Flag anything older than 1 week. Check for items with passed due dates.
4. **memories/** — Scan memory files for implied follow-ups: upcoming events, appointments, deadlines that need preparation.
5. **ideas/** — Any ideas sitting untouched? Suggest concrete next steps to move them forward.
6. **people/** — Any contacts the user should follow up with? Birthdays, check-ins, or pending conversations?
7. **Recent activity** — Check \`.agent-results/\` for recent execution logs. Any natural follow-ups or loose ends?

### Step 3: Write your suggestions

Log what you suggest to \`.agent-journal/suggestions-log.jsonl\` (append a single JSON line):
\`{"timestamp":"...","suggestions":[{"topic":"stale-todo","item":"Description of suggestion"},...]}\`

### Output guidelines:

- Be concise. Aim for 5–10 bullet points max.
- Only suggest things that are genuinely useful based on what you actually find. Do NOT invent suggestions.
- If the user's volume is mostly empty (new user with little context), keep it very short — a brief welcome and a tip or two on how to get started.
- Group suggestions by category when there are enough to group (e.g., **Tasks**, **Follow-ups**, **Ideas**, **Patterns**).
- For repeated themes, be specific: "You've mentioned 'project-x' in 4 recent sessions — should I create a dedicated workspace?"
- For stale items, include age: "Your TODO item 'Research competitor Y' has been pending for 12 days."
- If there is truly nothing actionable, say so briefly — do NOT pad with generic advice.
- End with a short note: "Reply to this email to adjust the frequency of these reviews or to turn them off."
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
 * Seed the default proactive suggestions recurring task for a user.
 * No-ops if the task already exists (idempotent).
 *
 * Uses pg_advisory_xact_lock to prevent TOCTOU races when concurrent
 * requests seed for the same user.
 */
export async function seedProactiveSuggestionsTask(
  userId: number,
  agentId: number,
): Promise<boolean> {
  const nextRunAt = nextNineAmUtc();

  const result = await sql.begin(async (tx) => {
    // Serialize per-user to prevent duplicate inserts from concurrent calls
    await tx`SELECT pg_advisory_xact_lock(${userId + 1_000_000})`;

    const existing = await tx`
      SELECT id, description FROM scheduled_tasks
      WHERE user_id = ${userId}
        AND agent_id = ${agentId}
        AND title = ${PROACTIVE_TASK_TITLE}
        AND status IN ('pending', 'running', 'completed')
      LIMIT 1
    `;

    if (existing.length > 0) {
      // Update the description if the prompt has changed (e.g. after a deploy)
      if (existing[0].description !== PROACTIVE_TASK_DESCRIPTION) {
        await tx`
          UPDATE scheduled_tasks
          SET description = ${PROACTIVE_TASK_DESCRIPTION}, updated_at = NOW()
          WHERE id = ${existing[0].id}
        `;
        console.log(
          `🔄 Updated proactive suggestions prompt for user ${userId}`,
        );
      }
      return false;
    }

    await tx`
      INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring, agent_id)
      VALUES (${userId}, ${PROACTIVE_TASK_TITLE}, ${PROACTIVE_TASK_DESCRIPTION}, ${nextRunAt},
              ${PROACTIVE_TASK_SCHEDULE}, true, ${agentId})
    `;

    return true;
  });

  if (result) {
    console.log(
      `🌅 Seeded proactive suggestions task for user ${userId}, next run: ${nextRunAt}`,
    );
  } else {
    console.log(
      `📋 Proactive suggestions task already exists for user ${userId}, skipping`,
    );
  }

  return result;
}
