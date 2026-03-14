/**
 * Task Runner — Scheduled task execution via Deno.cron.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 15 minutes and:
 * 1. Queries scheduled_tasks for tasks where next_run_at <= now
 * 2. For each: boots sandbox, runs agent, emails results
 * 3. Reschedules recurring tasks
 */

import { marked } from "marked";
import {
  initDatabase,
  getScheduledTasksDue,
  getUserV2,
  getAgentById,
  getOrCreateAgent,
  checkDailySpendLimit,
  updateScheduledTaskStatus,
  rescheduleTask,
  resetStaleRunningTasks,
  addScheduledTask,
  cancelScheduledTaskByTitle,
  updateScheduledTaskByTitle,
  type AgentV2,
} from "./db/schema.ts";
import { sendEmail } from "./lib/email.ts";
import { executeSandboxTask, type ScheduleRequest, type ScheduleManageRequest, type FileAttachment } from "./lib/sandbox-orchestrator.ts";
import { getNextRecurrence, parseSchedule } from "./lib/scheduler.ts";

const AGENT_EMAIL = "agent@emaila.gent";

/** Threshold (0-1) at which to warn user about approaching spend limit. */
const SPEND_WARNING_THRESHOLD = 0.8;

/**
 * Build a spend warning notice if the user is approaching their daily limit.
 * Returns null if no warning is needed.
 */
function buildSpendWarning(spent: number, limit: number): { text: string; html: string } | null {
  if (limit <= 0) return null;
  const ratio = spent / limit;
  if (ratio < SPEND_WARNING_THRESHOLD) return null;

  const pct = Math.round(ratio * 100);
  const remaining = Math.max(0, limit - spent).toFixed(2);

  if (ratio >= 1) {
    return {
      text: `\n\n---\n⚠️ Daily spend limit reached ($${spent.toFixed(2)}/$${limit.toFixed(2)}). Further requests will be deferred until the 24-hour window resets.`,
      html: `<div style="margin-top: 24px; padding: 12px 16px; background: #fef2f2; border-left: 3px solid #dc2626; border-radius: 4px; font-size: 0.9em; color: #991b1b;">⚠️ <strong>Daily spend limit reached</strong> ($${spent.toFixed(2)}/$${limit.toFixed(2)}). Further requests will be deferred until the 24-hour window resets.</div>`,
    };
  }

  return {
    text: `\n\n---\n⚠️ Approaching daily spend limit: $${spent.toFixed(2)} of $${limit.toFixed(2)} used (${pct}%). $${remaining} remaining.`,
    html: `<div style="margin-top: 24px; padding: 12px 16px; background: #fffbeb; border-left: 3px solid #d97706; border-radius: 4px; font-size: 0.9em; color: #92400e;">⚠️ <strong>Approaching daily spend limit:</strong> $${spent.toFixed(2)} of $${limit.toFixed(2)} used (${pct}%). $${remaining} remaining.</div>`,
  };
}

export async function runScheduledTasks() {
  console.log(`⏰ Task runner started at ${new Date().toISOString()}`);

  await initDatabase();

  // Reset any tasks stuck in 'running' for more than 30 minutes (crashed executions)
  const resetCount = await resetStaleRunningTasks();
  if (resetCount > 0) {
    console.log(`🔄 Reset ${resetCount} stale running task(s) back to pending`);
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

    // Resolve the agent for this task (outside try so it's available in catch for failure emails)
    let agent: AgentV2 | null = null;

    try {
      // Status is already 'running' from the atomic claim in getScheduledTasksDue
      if (task.agent_id) {
        const a = await getAgentById(task.agent_id);
        if (!a) {
          console.error(`❌ Agent ${task.agent_id} not found for task ${task.id}, falling back to default`);
          const { agent: defaultAgent } = await getOrCreateAgent(user.id, "agent@emaila.gent");
          agent = defaultAgent;
        } else {
          agent = a;
        }
      } else {
        // Legacy task without agent_id — use default agent
        const { agent: defaultAgent } = await getOrCreateAgent(user.id, "agent@emaila.gent");
        agent = defaultAgent;
      }

      const agentAddress = agent!.agent_address;
      const fromAddr = `${agent!.agent_name} <${agentAddress}>`;

      // Check daily spend limit before execution
      const spendCheck = await checkDailySpendLimit(user.id, user.daily_spend_limit_usd);
      if (!spendCheck.allowed) {
        console.log(`💰 Daily spend limit exceeded for user ${user.id} ($${spendCheck.spent.toFixed(4)} spent, limit: $${spendCheck.limit}), skipping task ${task.id}`);
        await updateScheduledTaskStatus(task.id, "pending");
        try {
          await sendEmail({
            from: fromAddr,
            to: user.email,
            subject: `Deferred: ${task.title}`,
            replyTo: agentAddress,
            text: `I couldn't run "${task.title}" because the daily spend limit of $${spendCheck.limit.toFixed(2)} has been reached (spent $${spendCheck.spent.toFixed(2)} in the last 24 hours). I'll try again at the next scheduled run.`,
          });
        } catch { /* silently fail */ }
        // Still reschedule recurring tasks
        if (task.is_recurring && task.schedule_description) {
          try {
            const nextRunAt = await getNextRecurrence(task.schedule_description);
            await rescheduleTask(task.id, nextRunAt);
            console.log(`🔄 Spend-limited recurring task ${task.id} rescheduled for ${nextRunAt}`);
          } catch { console.error(`Failed to reschedule task ${task.id}`); }
        }
        continue;
      }

      const result = await executeSandboxTask(
        user,
        agent!,
        { title: task.title, description: task.description },
        { type: "scheduled_task", id: String(task.id) },
      );

      console.log(`📊 Task ${task.id} result: success=${result.success}, turns=${result.turns}, elapsed=${result.elapsedMs}ms`);

      await updateScheduledTaskStatus(task.id, "completed");

      // Process new schedule requests from the agent
      if (result.schedules.length > 0) {
        for (const schedule of result.schedules) {
          try {
            const parsed = await parseSchedule(schedule.schedule);
            await addScheduledTask({
              userId: user.id,
              title: schedule.title,
              description: schedule.description,
              nextRunAt: parsed.nextRunAt,
              scheduleDescription: schedule.schedule,
              isRecurring: schedule.is_recurring,
              agentId: agent!.id,
            });
            console.log(`⏰ New schedule from agent: "${schedule.title}" → ${schedule.schedule}`);
          } catch (err) {
            console.error(`Failed to schedule "${schedule.title}":`, err);
          }
        }
      }

      // Process schedule management requests (cancel/reschedule)
      // Track whether the current task was cancelled or rescheduled by the agent
      // to avoid clobbering with the default recurring reschedule below.
      let currentTaskManaged = false;
      if (result.scheduleManages.length > 0) {
        console.log(`🔧 Agent requested ${result.scheduleManages.length} schedule management action(s)`);
        for (const manage of result.scheduleManages) {
          try {
            if (manage.action === "cancel") {
              const count = await cancelScheduledTaskByTitle(user.id, agent!.id, manage.title);
              console.log(`🗑️ Cancelled ${count} scheduled task(s) matching "${manage.title}"`);
              if (manage.title === task.title) currentTaskManaged = true;
            } else if (manage.action === "reschedule") {
              if (!manage.new_schedule) {
                console.warn(`⚠️ Schedule manage "reschedule" for "${manage.title}" is missing new_schedule, skipping`);
                continue;
              }
              const parsed = await parseSchedule(manage.new_schedule);
              const updated = await updateScheduledTaskByTitle(
                user.id, agent!.id, manage.title,
                parsed.nextRunAt, manage.new_schedule, manage.new_is_recurring,
              );
              console.log(`🔄 Rescheduled "${manage.title}" → ${manage.new_schedule}: ${updated ? "success" : "not found"}`);
              if (manage.title === task.title) currentTaskManaged = true;
            } else {
              console.warn(`⚠️ Unknown schedule manage action: "${manage.action}" for "${manage.title}"`);
            }
          } catch (err) {
            console.error(`Failed to process schedule management "${manage.title}":`, err);
          }
        }
      }

      // Check spend level after execution for cost alerting
      let spendWarning: { text: string; html: string } | null = null;
      try {
        const postExecSpend = await checkDailySpendLimit(user.id, user.daily_spend_limit_usd);
        spendWarning = buildSpendWarning(postExecSpend.spent, postExecSpend.limit);
        if (spendWarning) {
          console.log(`💰 Spend warning for ${user.email}: $${postExecSpend.spent.toFixed(2)}/$${postExecSpend.limit.toFixed(2)}`);
        }
      } catch (err) {
        console.error("Failed to check post-execution spend level:", err);
      }

      // Email the user with results — FROM the specific agent
      if (result.response) {
        try {
          const htmlBody = await marked.parse(result.response);
          const htmlWrapped = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 680px; margin: 0 auto; padding: 16px;">
<style>
  pre { background: #f4f4f4; padding: 12px; border-radius: 6px; overflow-x: auto; }
  code { background: #f4f4f4; padding: 2px 5px; border-radius: 3px; font-size: 0.9em; }
  pre code { background: none; padding: 0; }
  blockquote { border-left: 3px solid #ccc; margin-left: 0; padding-left: 12px; color: #666; }
  a { color: #0066cc; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
  th { background: #f4f4f4; }
  img { max-width: 100%; height: auto; }
  h1, h2, h3 { margin-top: 1.2em; margin-bottom: 0.4em; }
</style>
${htmlBody}
${spendWarning ? spendWarning.html : ""}
</body></html>`;

          const emailOpts: Parameters<typeof sendEmail>[0] = {
            from: fromAddr,
            to: user.email,
            subject: task.title,
            text: result.response + (spendWarning ? spendWarning.text : ""),
            html: htmlWrapped,
            replyTo: agentAddress,
          };

          if (result.fileAttachments.length > 0) {
            emailOpts.attachments = result.fileAttachments.map((file: FileAttachment) => ({
              content: file.content,
              filename: file.filename,
              type: file.mimeType,
            }));
            console.log(`📎 Attaching ${emailOpts.attachments.length} file(s)`);
          }

          await sendEmail(emailOpts);
          console.log(`📤 Result emailed from ${agentAddress} to ${user.email}: "${task.title}"`);
        } catch (emailError) {
          console.error(`Failed to email result for task ${task.id}:`, emailError);
        }
      }

      // Reschedule recurring tasks — skip if the agent already cancelled or rescheduled this task
      if (task.is_recurring && task.schedule_description && !currentTaskManaged) {
        const nextRunAt = await getNextRecurrence(task.schedule_description);
        await rescheduleTask(task.id, nextRunAt);
        console.log(`🔄 Recurring task ${task.id} rescheduled for ${nextRunAt}`);
      } else if (currentTaskManaged) {
        console.log(`⏭️ Skipping default recurring reschedule for task ${task.id} — agent already managed it`);
      }

      console.log(`✅ Task ${task.id} completed`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await updateScheduledTaskStatus(task.id, "failed");
      console.error(`❌ Task ${task.id} failed:`, errMsg);

      // Notify user of failure — use resolved agent for consistent from/replyTo
      const failAddress = agent?.agent_address || AGENT_EMAIL;
      const failFrom = agent ? `${agent.agent_name} <${failAddress}>` : undefined;
      try {
        await sendEmail({
          from: failFrom,
          to: user.email,
          subject: `Task failed: ${task.title}`,
          replyTo: failAddress,
          text: `I'm sorry, I encountered an error while working on "${task.title}":\n\n${errMsg}\n\nI'll try again if this is a recurring task.`,
        });
      } catch { /* silently fail */ }

      // Still reschedule recurring tasks even on failure
      if (task.is_recurring && task.schedule_description) {
        try {
          const nextRunAt = await getNextRecurrence(task.schedule_description);
          await rescheduleTask(task.id, nextRunAt);
          console.log(`🔄 Failed recurring task ${task.id} rescheduled for ${nextRunAt}`);
        } catch { console.error(`Failed to reschedule recurring task ${task.id}`); }
      }
    }
  }

  console.log(`✅ Task runner completed. Processed ${dueTasks.length} tasks.`);
}
