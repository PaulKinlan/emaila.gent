/**
 * Task Runner — Scheduled task execution via Deno.cron.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 15 minutes and:
 * 1. Queries scheduled_tasks for tasks where next_run_at <= now
 * 2. For each: dispatches to agent worker queue (non-blocking)
 * 3. Callback handler handles email, rescheduling, etc.
 */

import {
  type AgentV2,
  checkDailySpendLimit,
  failStaleRunningTasks,
  getAgentById,
  getOrCreateAgent,
  getScheduledTasksDue,
  getUserV2,
  rescheduleTask,
  updateScheduledTaskStatus,
} from "./db/schema.ts";
import { buildErrorEmail, sendEmail } from "./lib/email.ts";
import { dispatchSandboxTask } from "./lib/sandbox-orchestrator.ts";
import { getNextRecurrence } from "./lib/scheduler.ts";

const AGENT_EMAIL = "agent@emaila.gent";
const BASE_URL = Deno.env.get("BASE_URL") || "https://emaila.gent";

// Per-isolate re-entry guard. Deno Deploy can fire the cron handler more than
// once on a single isolate (we've observed a "catch-up" fire ~40s after a
// fresh isolate boots, in addition to the scheduled tick). The DB-level
// FOR UPDATE SKIP LOCKED claim prevents true duplicate task pickup, but two
// overlapping runs in the same isolate still waste a DB connection and can
// race with failStaleRunningTasks. If a previous invocation is still running,
// just skip this tick.
let runScheduledTasksInFlight = false;

export async function runScheduledTasks() {
  if (runScheduledTasksInFlight) {
    console.log(
      `⏰ Task runner skipped (previous run still in flight) at ${
        new Date().toISOString()
      }`,
    );
    return;
  }
  runScheduledTasksInFlight = true;
  try {
    return await _runScheduledTasksInner();
  } finally {
    runScheduledTasksInFlight = false;
  }
}

async function _runScheduledTasksInner() {
  console.log(`⏰ Task runner started at ${new Date().toISOString()}`);

  // Mark tasks stuck in 'running' for more than 45 minutes as failed (crashed executions).
  // Recurring tasks are rescheduled to their natural next occurrence — never pulled
  // forward to NOW + 15min, which would cause a money-burning retry loop.
  // Additional defence: stale-recovered recurring tasks get a minimum 1-hour
  // floor on their next run time. This prevents hourly retry loops on schedules
  // whose cadenceFallback defaults to +1h, and protects against scheduler
  // mis-parses that would otherwise re-fire within 15 minutes.
  const STALE_RECOVERY_MIN_FUTURE_MS = 60 * 60 * 1000; // 1 hour
  const staleFailed = await failStaleRunningTasks();
  if (staleFailed.length > 0) {
    console.log(
      `🔄 Marked ${staleFailed.length} stale running task(s) as failed`,
    );
    for (const stale of staleFailed) {
      if (stale.is_recurring && stale.schedule_description) {
        try {
          const nextRunAt = await getNextRecurrence(stale.schedule_description);
          const floor = new Date(Date.now() + STALE_RECOVERY_MIN_FUTURE_MS);
          const safeNext = new Date(nextRunAt) > floor
            ? nextRunAt
            : floor.toISOString();
          if (safeNext !== nextRunAt) {
            console.log(
              `⏳ Stale recurring task ${stale.id}: floored next_run_at ${nextRunAt} → ${safeNext} ` +
                `(stale-recovery min 1h to avoid retry loop)`,
            );
          }
          await rescheduleTask(stale.id, safeNext);
          console.log(
            `🔄 Stale recurring task ${stale.id} rescheduled for ${safeNext}`,
          );
        } catch (err) {
          console.error(
            `Failed to reschedule stale recurring task ${stale.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
  }

  // getScheduledTasksDue atomically claims tasks by setting status to 'running'
  const dueTasks = await getScheduledTasksDue();
  console.log(`📋 Found ${dueTasks.length} tasks due for execution`);

  if (dueTasks.length === 0) {
    console.log("No tasks to process. Done.");
    return;
  }

  for (const task of dueTasks) {
    console.log(`🔧 Processing task ${task.id}: "${task.title}"`);

    const user = await getUserV2(task.user_id);
    if (!user) {
      console.error(`❌ User ${task.user_id} not found for task ${task.id}`);
      await updateScheduledTaskStatus(task.id, "failed");
      continue;
    }

    // Resolve the agent for this task
    let agent: AgentV2 | null = null;

    try {
      // Status is already 'running' from the atomic claim in getScheduledTasksDue
      if (task.agent_id) {
        const a = await getAgentById(task.agent_id);
        if (!a) {
          console.error(
            `❌ Agent ${task.agent_id} not found for task ${task.id}, falling back to default`,
          );
          const { agent: defaultAgent } = await getOrCreateAgent(
            user.id,
            "agent@emaila.gent",
          );
          agent = defaultAgent;
        } else {
          agent = a;
        }
      } else {
        // Legacy task without agent_id — use default agent
        const { agent: defaultAgent } = await getOrCreateAgent(
          user.id,
          "agent@emaila.gent",
        );
        agent = defaultAgent;
      }

      const agentAddress = agent!.agent_address;
      const fromAddr = `${agent!.agent_name} <${agentAddress}>`;

      // Check daily spend limit before execution
      const spendCheck = await checkDailySpendLimit(
        user.id,
        user.daily_spend_limit_usd,
      );
      if (!spendCheck.allowed) {
        console.log(
          `💰 Daily spend limit exceeded for user ${user.id} ($${
            spendCheck.spent.toFixed(4)
          } spent, limit: $${spendCheck.limit}), skipping task ${task.id}`,
        );
        await updateScheduledTaskStatus(task.id, "pending");
        try {
          const errorEmail = buildErrorEmail({
            headline: `Task deferred: ${task.title}`,
            taskTitle: task.title,
            errorType: "spend_limit",
            details:
              `I couldn't run "${task.title}" because the daily spend limit of $${
                spendCheck.limit.toFixed(2)
              } has been reached (spent $${
                spendCheck.spent.toFixed(2)
              } in the last 24 hours).`,
            nextSteps: [
              "This task will be retried at the next scheduled run",
              "The spend limit resets on a rolling 24-hour basis",
            ],
            isRecurring: task.is_recurring,
            dashboardUrl: `${BASE_URL}/dashboard`,
          });
          await sendEmail({
            from: fromAddr,
            to: user.email,
            subject: `Deferred: ${task.title}`,
            replyTo: agentAddress,
            text: errorEmail.text,
            html: errorEmail.html,
          });
        } catch (notifyErr) {
          console.error(
            `⚠️ Failed to send spend-limit notification for task ${task.id} (user ${user.id}): ${
              notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
            }`,
          );
        }
        // Still reschedule recurring tasks
        if (task.is_recurring && task.schedule_description) {
          try {
            const nextRunAt = await getNextRecurrence(
              task.schedule_description,
            );
            await rescheduleTask(task.id, nextRunAt);
            console.log(
              `🔄 Spend-limited recurring task ${task.id} rescheduled for ${nextRunAt}`,
            );
          } catch {
            console.error(`Failed to reschedule task ${task.id}`);
          }
        }
        continue;
      }

      // Dispatch to worker queue — callback handler handles email + reschedule
      const result = await dispatchSandboxTask(
        user,
        agent!,
        { title: task.title, description: task.description },
        { type: "scheduled_task", triggerId: String(task.id) },
        BASE_URL,
      );

      console.log(
        `📋 Task ${task.id} queued: execution=${result.executionId} sandbox=${result.sandboxId}`,
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await updateScheduledTaskStatus(task.id, "failed");
      console.error(`❌ Task ${task.id} failed to dispatch:`, errMsg);

      // Notify user of failure
      const failAddress = agent?.agent_address || AGENT_EMAIL;
      const failFrom = agent
        ? `${agent.agent_name} <${failAddress}>`
        : undefined;
      try {
        const errorEmail = buildErrorEmail({
          headline: `Task failed: ${task.title}`,
          taskTitle: task.title,
          errorType: "dispatch_error",
          details:
            `I encountered an error while setting up "${task.title}":\n\n${errMsg}`,
          nextSteps: [
            "This may be a temporary issue — check your dashboard for status",
            ...(task.is_recurring
              ? [
                "This is a recurring task and will be retried at the next scheduled run",
              ]
              : []),
          ],
          isRecurring: task.is_recurring,
          dashboardUrl: `${BASE_URL}/dashboard`,
        });
        await sendEmail({
          from: failFrom,
          to: user.email,
          subject: `Task failed: ${task.title}`,
          replyTo: failAddress,
          text: errorEmail.text,
          html: errorEmail.html,
        });
      } catch (notifyErr) {
        console.error(
          `⚠️ Failed to send failure notification for task ${task.id} (user ${user.id}): ${
            notifyErr instanceof Error ? notifyErr.message : String(notifyErr)
          }`,
        );
      }

      // Still reschedule recurring tasks even on dispatch failure
      if (task.is_recurring && task.schedule_description) {
        try {
          const nextRunAt = await getNextRecurrence(
            task.schedule_description,
          );
          await rescheduleTask(task.id, nextRunAt);
          console.log(
            `🔄 Failed recurring task ${task.id} rescheduled for ${nextRunAt}`,
          );
        } catch {
          console.error(`Failed to reschedule recurring task ${task.id}`);
        }
      }
    }
  }

  console.log(
    `✅ Task runner completed. Processed ${dueTasks.length} tasks.`,
  );
}
