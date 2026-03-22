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
  getAgentById,
  getOrCreateAgent,
  getScheduledTasksDue,
  getUserV2,
  rescheduleTask,
  resetStaleRunningTasks,
  updateScheduledTaskStatus,
} from "./db/schema.ts";
import { sendEmail } from "./lib/email.ts";
import { dispatchSandboxTask } from "./lib/sandbox-orchestrator.ts";
import { getNextRecurrence } from "./lib/scheduler.ts";

const AGENT_EMAIL = "agent@emaila.gent";
const BASE_URL = Deno.env.get("BASE_URL") || "https://emaila.gent";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapHtmlEmail(body: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 680px; margin: 0 auto; padding: 16px;">
${body}
</body></html>`;
}

export async function runScheduledTasks() {
  console.log(`⏰ Task runner started at ${new Date().toISOString()}`);

  // Reset any tasks stuck in 'running' for more than 45 minutes (crashed executions)
  const resetCount = await resetStaleRunningTasks();
  if (resetCount > 0) {
    console.log(
      `🔄 Reset ${resetCount} stale running task(s) back to pending`,
    );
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
          const limit = spendCheck.limit.toFixed(2);
          const spent = spendCheck.spent.toFixed(2);
          await sendEmail({
            from: fromAddr,
            to: user.email,
            subject: `Deferred: ${task.title}`,
            replyTo: agentAddress,
            text:
              `I couldn't run "${task.title}" because the daily spend limit of $${limit} has been reached (spent $${spent} in the last 24 hours). I'll try again at the next scheduled run.`,
            html: wrapHtmlEmail(
              `<p>I couldn&rsquo;t run &ldquo;${
                escapeHtml(task.title)
              }&rdquo; because the daily spend limit of <strong>$${
                escapeHtml(limit)
              }</strong> has been reached (spent $${
                escapeHtml(spent)
              } in the last 24 hours).</p>` +
                `<p>I&rsquo;ll try again at the next scheduled run.</p>`,
            ),
          });
        } catch (err) {
          console.error(
            `Failed to send spend limit deferral email for task ${task.id}:`,
            err,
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
        await sendEmail({
          from: failFrom,
          to: user.email,
          subject: `Task failed: ${task.title}`,
          replyTo: failAddress,
          text:
            `I'm sorry, I encountered an error while setting up "${task.title}":\n\n${errMsg}\n\nI'll try again if this is a recurring task.`,
          html: wrapHtmlEmail(
            `<p>I encountered an error while setting up &ldquo;${
              escapeHtml(task.title)
            }&rdquo;:</p>` +
              `<pre style="background: #fef2f2; padding: 12px; border-radius: 6px; border-left: 3px solid #ef4444; color: #991b1b; white-space: pre-wrap; font-size: 0.9em;">${
                escapeHtml(errMsg)
              }</pre>` +
              `<p>I&rsquo;ll try again if this is a recurring task.</p>`,
          ),
        });
      } catch (err) {
        console.error(
          `Failed to send dispatch failure email for task ${task.id}:`,
          err,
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
