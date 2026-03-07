/**
 * Task Runner v2 — Sandbox-based scheduled task execution.
 *
 * Runs every 15 minutes and:
 * 1. Queries scheduled_tasks for tasks where next_run_at <= now
 * 2. For each due task: writes it to the user's sandbox inbox
 * 3. Boots a sandbox and runs agent-loop.mjs
 * 4. Reads the agent's response from the outbox
 * 5. Emails the user with results
 * 6. For recurring tasks: calculates and sets next run time
 *
 * The task runner is now a thin scheduling layer — the actual work
 * happens inside the sandbox where Claude has full Linux tools.
 */

import { email as sendEmail } from "https://esm.town/v/std/email";
import { marked } from "npm:marked@15";
import {
  initDatabaseV2,
  getScheduledTasksDue,
  getUserV2,
  updateScheduledTaskStatus,
  rescheduleTask,
  addScheduledTask,
} from "./db/schema-v2.ts";
import { executeSandboxTask, type ScheduleRequest, type FileAttachment } from "./lib/sandbox-orchestrator.ts";
import { getNextRecurrence, parseSchedule } from "./lib/scheduler.ts";

export default async function() {
  console.log(`⏰ Task runner v2 started at ${new Date().toISOString()}`);

  await initDatabaseV2();

  // Get all tasks that are due
  const dueTasks = await getScheduledTasksDue();
  console.log(`📋 Found ${dueTasks.length} tasks due for execution`);

  if (dueTasks.length === 0) {
    console.log("No tasks to process. Done.");
    return;
  }

  for (const task of dueTasks) {
    console.log(`🔧 Processing task ${task.id}: "${task.title}"`);

    // Get user details (for volume info)
    const user = await getUserV2(task.user_id);
    if (!user) {
      console.error(`❌ User ${task.user_id} not found for task ${task.id}`);
      await updateScheduledTaskStatus(task.id, "failed");
      continue;
    }

    try {
      // Mark as running
      await updateScheduledTaskStatus(task.id, "running");

      // Execute in the user's sandbox
      const result = await executeSandboxTask(
        user,
        {
          title: task.title,
          description: task.description,
        },
        { type: "scheduled_task", id: String(task.id) },
      );

      console.log(
        `📊 Task ${task.id} result: success=${result.success}, turns=${result.turns}, elapsed=${result.elapsedMs}ms`,
      );

      // Mark completed
      await updateScheduledTaskStatus(task.id, "completed");

      // Process any new schedule requests from the agent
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
            });
            console.log(`⏰ New schedule from agent: "${schedule.title}" → ${schedule.schedule}`);
          } catch (err) {
            console.error(`Failed to schedule "${schedule.title}":`, err);
          }
        }
      }

      // Email the user with results
      if (result.response) {
        try {
          const htmlBody = await marked.parse(result.response);
          const htmlWrapped = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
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
</body>
</html>`;

          const emailOpts: Record<string, unknown> = {
            to: user.email,
            subject: `${task.title}`,
            text: result.response,
            html: htmlWrapped,
            replyTo: "memory-do@valtown.email",
          };

          // Attach files the agent created
          if (result.fileAttachments.length > 0) {
            const attachments = result.fileAttachments.map((file: FileAttachment) => ({
              content: file.content,
              filename: file.filename,
              type: file.mimeType,
              disposition: "attachment" as const,
            }));
            emailOpts.attachments = attachments;
            console.log(
              `📎 Attaching ${attachments.length} file(s): ${attachments.map((a: { filename: string; }) => a.filename).join(", ")}`,
            );
          }

          await sendEmail(emailOpts as Parameters<typeof sendEmail>[0]);
          console.log(`📤 Result emailed to ${user.email}: "${task.title}"${result.fileAttachments.length > 0 ? ` + ${result.fileAttachments.length} attachment(s)` : ""}`);
        } catch (emailError) {
          console.error(
            `Failed to email result for task ${task.id}:`,
            emailError,
          );
        }
      }

      // If recurring, schedule the next run
      if (task.is_recurring && task.schedule_description) {
        const nextRunAt = await getNextRecurrence(task.schedule_description);
        await rescheduleTask(task.id, nextRunAt);
        console.log(`🔄 Recurring task ${task.id} rescheduled for ${nextRunAt}`);
      }

      console.log(`✅ Task ${task.id} completed`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await updateScheduledTaskStatus(task.id, "failed");
      console.error(`❌ Task ${task.id} failed:`, errMsg);

      // Notify user of failure
      try {
        await sendEmail({
          to: user.email,
          subject: `Task failed: ${task.title}`,
          replyTo: "memory-do@valtown.email",
          text: `I'm sorry, I encountered an error while working on "${task.title}":\n\n${errMsg}\n\nI'll try again if this is a recurring task.`,
        });
      } catch {
        // Silently fail on notification errors
      }

      // Still reschedule recurring tasks even on failure
      if (task.is_recurring && task.schedule_description) {
        try {
          const nextRunAt = await getNextRecurrence(task.schedule_description);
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
