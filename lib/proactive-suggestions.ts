/**
 * Proactive Suggestions — Seeds a default daily recurring task for every user.
 *
 * The agent reviews the user's full context (memories, TODOs, ideas, people,
 * recent activity) and emails actionable suggestions.
 *
 * Seeded at verification time and can be backfilled for existing users via
 * the admin endpoint POST /admin/backfill-proactive.
 */

import sql from "../db/client.ts";

export const PROACTIVE_TASK_TITLE = "Daily Review & Suggestions";
export const PROACTIVE_TASK_SCHEDULE = "Every day at 09:00 UTC";

export const PROACTIVE_TASK_DESCRIPTION =
  `## System Task: Daily Review & Proactive Suggestions

You are running a scheduled daily review. This is NOT a response to a user email — it is a proactive check-in. Review the user's full context and provide helpful, actionable suggestions.

### What to review:

1. **TODO.md** — Are there stale or overdue items? Anything that should be prioritized, followed up on, or removed?
2. **memories/** — Scan all memory files for implied follow-ups. For example, if a memory mentions an upcoming event, appointment, or deadline, suggest a reminder or preparation step.
3. **ideas/** — Any ideas that have been sitting untouched? Suggest concrete next steps to move them forward.
4. **people/** — Any contacts the user should follow up with? Birthdays, check-ins, or pending conversations?
5. **Recent activity** — Check \`.agent-results/\` for recent execution logs. What has the user been working on? Are there natural follow-ups, things to verify, or loose ends?
6. **Journal / inbox history** — Scan recent task files in \`.mail/inbox/\` for patterns, recurring themes, or things that might need a second look.

### Output guidelines:

- Be concise. Aim for 5–10 bullet points max.
- Only suggest things that are genuinely useful based on what you actually find. Do NOT invent suggestions.
- If the user's volume is mostly empty (new user with little context), keep it very short — a brief welcome and a tip or two on how to get started.
- Group suggestions by category when there are enough to group (e.g., **Tasks**, **Follow-ups**, **Ideas**, **Research**).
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
 * requests (e.g., verification + admin backfill) seed for the same user.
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
      SELECT 1 FROM scheduled_tasks
      WHERE user_id = ${userId}
        AND agent_id = ${agentId}
        AND title = ${PROACTIVE_TASK_TITLE}
        AND status IN ('pending', 'running', 'completed')
      LIMIT 1
    `;

    if (existing.length > 0) {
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
