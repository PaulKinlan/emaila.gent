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

export const MAINTENANCE_TASK_TITLE = "Weekly Workspace Maintenance";
export const MAINTENANCE_TASK_SCHEDULE = "Every Sunday at 06:00 UTC";

export const MAINTENANCE_TASK_DESCRIPTION =
  `## System Task: Weekly Workspace Maintenance

You are running a scheduled maintenance task. This is NOT a response to a user email — it is
an automated cleanup to keep your workspace efficient and your context window focused.

### Step 1: Audit workspace sizes

Run these checks and note the results:
\`\`\`bash
wc -c ~/CLAUDE.md 2>/dev/null || echo "no CLAUDE.md"
wc -c ~/TODO.md 2>/dev/null || echo "no TODO.md"
ls memories/ 2>/dev/null | wc -l
ls people/ 2>/dev/null | wc -l
ls ideas/ 2>/dev/null | wc -l
wc -l .agent-journal/activity-log.jsonl 2>/dev/null || echo "no activity log"
du -sh . 2>/dev/null
\`\`\`

### Step 2: Archive completed TODOs

If TODO.md has completed items (\`[x]\`):
1. Read TODO.md
2. Move all completed items to TODO-archive.md (create if needed, append with date header)
3. Rewrite TODO.md with only active/pending/someday items
4. If TODO.md had items older than 2 weeks that aren't completed, flag them in your response

### Step 3: Consolidate memories

If memories/ has more than 30 files:
1. Identify files not referenced in recent activity (last 30 journal entries)
2. Merge rarely-used files into memories/archive.md with brief one-line summaries
3. Delete the merged individual files
4. Keep frequently-referenced files individual

If any single memory file exceeds 3KB:
1. Summarize the older/less-relevant content
2. Keep only current, actionable information in the main file

### Step 4: Trim activity journal

If .agent-journal/activity-log.jsonl has more than 500 lines:
1. Count total lines
2. Keep the most recent 200 lines in the active file
3. Move older entries to .agent-journal/archive/activity-YYYY.jsonl (use the year from the entries)

Do the same for suggestions-log.jsonl if it exceeds 100 entries.

### Step 5: Manage CLAUDE.md size

If CLAUDE.md exceeds 8KB:
1. Identify sections with detailed workflow documentation (>20 lines each)
2. Move each to docs/workflows/<workflow-name>.md (create the directory if needed)
3. Replace the section in CLAUDE.md with a one-line reference: "See docs/workflows/<name>.md"
4. Keep core instructions (environment, workflow, memory organization) in CLAUDE.md

### Step 6: Clean workspace

1. Remove any temp files in workspace/ older than 7 days
2. Remove empty directories (except the standard ones)
3. Check for large files (>10MB) that might be unnecessary — flag them in your response

### Output guidelines:

- Summarize what was cleaned, archived, or consolidated
- Report current workspace stats (file counts, key file sizes, total volume usage)
- If nothing needed maintenance, say so briefly
- End with: "Reply to adjust the frequency of maintenance or turn it off."
`;

/**
 * Compute the next 06:00 UTC on Sunday. If it's already past that this week, use next Sunday.
 */
function nextSundaySixAmUtc(): string {
  const now = new Date();
  const target = new Date(now);
  // Set to Sunday (day 0)
  const daysUntilSunday = (7 - target.getUTCDay()) % 7;
  if (daysUntilSunday === 0) {
    // It's already Sunday — check if we're past 06:00
    target.setUTCHours(6, 0, 0, 0);
    if (target <= now) {
      target.setUTCDate(target.getUTCDate() + 7);
    }
  } else {
    target.setUTCDate(target.getUTCDate() + daysUntilSunday);
    target.setUTCHours(6, 0, 0, 0);
  }

  return target.toISOString();
}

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

/**
 * Seed the weekly workspace maintenance recurring task for a user.
 * No-ops if the task already exists (idempotent).
 *
 * Uses pg_advisory_xact_lock to prevent TOCTOU races when concurrent
 * requests seed for the same user.
 */
export async function seedMaintenanceTask(
  userId: number,
  agentId: number,
): Promise<boolean> {
  const nextRunAt = nextSundaySixAmUtc();

  const result = await sql.begin(async (tx) => {
    // Serialize per-user (different lock key from proactive suggestions)
    await tx`SELECT pg_advisory_xact_lock(${userId + 2_000_000})`;

    const existing = await tx`
      SELECT id, description FROM scheduled_tasks
      WHERE user_id = ${userId}
        AND agent_id = ${agentId}
        AND title = ${MAINTENANCE_TASK_TITLE}
        AND status IN ('pending', 'running', 'completed')
      LIMIT 1
    `;

    if (existing.length > 0) {
      // Update the description if the prompt has changed (e.g. after a deploy)
      if (existing[0].description !== MAINTENANCE_TASK_DESCRIPTION) {
        await tx`
          UPDATE scheduled_tasks
          SET description = ${MAINTENANCE_TASK_DESCRIPTION}, updated_at = NOW()
          WHERE id = ${existing[0].id}
        `;
        console.log(
          `🔄 Updated maintenance task prompt for user ${userId}`,
        );
      }
      return false;
    }

    await tx`
      INSERT INTO scheduled_tasks (user_id, title, description, next_run_at, schedule_description, is_recurring, agent_id)
      VALUES (${userId}, ${MAINTENANCE_TASK_TITLE}, ${MAINTENANCE_TASK_DESCRIPTION}, ${nextRunAt},
              ${MAINTENANCE_TASK_SCHEDULE}, true, ${agentId})
    `;

    return true;
  });

  if (result) {
    console.log(
      `🧹 Seeded maintenance task for user ${userId}, next run: ${nextRunAt}`,
    );
  } else {
    console.log(
      `📋 Maintenance task already exists for user ${userId}, skipping`,
    );
  }

  return result;
}
