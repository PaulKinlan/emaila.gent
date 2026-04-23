/**
 * Sandbox Monitor — Periodically checks health of running sandboxes.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 5 minutes and:
 * 1. Uses Client.sandboxes.list() to get ground-truth sandbox state from the API
 * 2. Reconciles DB state against actual sandbox state (cleans stale refs, kills orphans)
 * 3. Times out stuck sandbox executions (>45 min)
 */

import { Client, Sandbox } from "@deno/sandbox";
import sql from "./db/client.ts";
import {
  cleanupStaleEmailData,
  clearAgentWorkerState,
  getAgentById,
  getStaleWorkerAgents,
  rescheduleTask,
  updateAgentSandboxId,
  updateScheduledTaskStatus,
} from "./db/schema.ts";
import { buildErrorEmail, sendEmail } from "./lib/email.ts";
import { getNextRecurrence } from "./lib/scheduler.ts";

const INBOUND_DOMAIN = Deno.env.get("INBOUND_DOMAIN") || "emaila.gent";
const DEFAULT_AGENT_EMAIL = `agent@${INBOUND_DOMAIN}`;
import { recoverProcessingQueueFiles } from "./lib/sandbox-orchestrator.ts";

/** Minimum age (ms) before we clean up a sandbox reference — avoids races with just-created sandboxes. */
const RECENTLY_CREATED_THRESHOLD_MS = 30_000;

export interface MonitorResult {
  totalChecked: number;
  healthy: number;
  staleCleaned: number;
  orphansCleaned: number;
  staleWorkers: number;
  timedOutExecutions: number;
}

/**
 * List all sandboxes from the Deno Sandbox API.
 * Returns a map of sandbox ID → metadata for fast lookup.
 * Returns null if the API call fails (caller should fall back to legacy behavior).
 */
// deno-lint-ignore no-explicit-any
export async function listAllSandboxes(): Promise<Map<string, any> | null> {
  try {
    const client = new Client();
    const sandboxes = await client.sandboxes.list();
    // deno-lint-ignore no-explicit-any
    const map = new Map<string, any>();
    if (Array.isArray(sandboxes)) {
      // deno-lint-ignore no-explicit-any
      for (const sbx of sandboxes as any[]) {
        if (sbx.id) {
          map.set(sbx.id, sbx);
        }
      }
    }
    return map;
  } catch (err) {
    console.error(
      `⚠️ Failed to list sandboxes from API: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

export async function monitorSandboxes(): Promise<MonitorResult> {
  console.log(`🔍 Sandbox monitor started at ${new Date().toISOString()}`);

  // 1. Get ground truth from the Deno Sandbox API
  const liveSandboxes = await listAllSandboxes();

  // 2. Get all agents that have a sandbox_id recorded in the database
  const agentsWithSandbox = await sql`
    SELECT a.id as agent_id, a.agent_name, a.agent_address, a.sandbox_id, a.user_id,
           a.worker_started_at,
           u.email as user_email
    FROM agents a
    JOIN users u ON a.user_id = u.id
    WHERE a.sandbox_id IS NOT NULL
  `;

  console.log(
    `🔍 Found ${agentsWithSandbox.length} agent(s) with recorded sandbox IDs` +
      (liveSandboxes
        ? `, ${liveSandboxes.size} sandbox(es) from API`
        : " (API list unavailable, using fallback)"),
  );

  let staleCount = 0;
  let healthyCount = 0;
  let orphanCount = 0;

  // Track which sandbox IDs are accounted for (matched to a DB agent)
  const accountedSandboxIds = new Set<string>();

  if (liveSandboxes) {
    // ── Bulk reconciliation path (preferred) ──
    // Compare DB state against API ground truth without individual connects.
    for (const agent of agentsWithSandbox) {
      const sandboxId = agent.sandbox_id as string;
      const agentId = agent.agent_id as number;
      const agentName = agent.agent_name as string;

      accountedSandboxIds.add(sandboxId);
      const metadata = liveSandboxes.get(sandboxId);

      if (!metadata) {
        // Sandbox not in API at all — check if it was just created (eventual consistency)
        const workerStartedAt = agent.worker_started_at
          ? Date.parse(agent.worker_started_at as string)
          : 0;
        if (
          workerStartedAt &&
          Date.now() - workerStartedAt < RECENTLY_CREATED_THRESHOLD_MS
        ) {
          console.log(
            `⏳ [monitor] Sandbox ${sandboxId} (agent: ${agentName}, id=${agentId}) not in API list but recently started (${
              Math.round((Date.now() - workerStartedAt) / 1000)
            }s ago), skipping cleanup`,
          );
          continue;
        }

        staleCount++;
        console.log(
          `🧹 [monitor] Sandbox ${sandboxId} (agent: ${agentName}, id=${agentId}) not found in API — sandbox gone. Clearing worker state AND sandbox_id so next dispatch creates fresh.`,
        );
        // Clear both worker state and sandbox_id — the sandbox is definitively
        // gone from the API, so keeping a stale reference just causes repeated
        // connect failures on future dispatches.
        await clearAgentWorkerState(agentId);
        await updateAgentSandboxId(agentId, null);
      } else if (
        metadata.status === "stopped" || metadata.status === "terminated"
      ) {
        staleCount++;
        console.log(
          `🧹 [monitor] Sandbox ${sandboxId} (agent: ${agentName}, id=${agentId}) is ${metadata.status} — clearing worker state AND sandbox_id`,
        );
        // Clear both — stopped/terminated sandboxes cannot be reconnected to.
        await clearAgentWorkerState(agentId);
        await updateAgentSandboxId(agentId, null);
      } else {
        // Sandbox is running in the API
        healthyCount++;
        console.log(
          `✅ Sandbox ${sandboxId} (agent: ${agentName}) is ${
            metadata.status || "running"
          }`,
        );
      }
    }

    // ── Orphan detection: sandboxes in the API that no agent in DB references ──
    // Instead of killing orphans, try to restore the agent's sandbox_id reference.
    // A sandbox may appear "orphaned" if sandbox_id was stale or the DB reference
    // pointed to a different (now-dead) sandbox. Restoring avoids destroying
    // valid running sandboxes.
    for (const [sandboxId, metadata] of liveSandboxes) {
      if (accountedSandboxIds.has(sandboxId)) continue;

      // Only handle sandboxes that have our labels (belong to this app)
      const labels = metadata.labels || {};
      if (!labels["agent-id"] && !labels["user-id"]) continue;

      // Only care about running orphans — stopped ones will be cleaned up by the API
      if (metadata.status !== "running") continue;

      // Try to restore the sandbox_id reference on the agent instead of killing.
      // Only restore if the agent's current sandbox_id is missing or not in the
      // healthy set — avoid overwriting a healthy reference with a stale orphan.
      const labelAgentId = labels["agent-id"]
        ? Number(labels["agent-id"])
        : null;
      if (labelAgentId) {
        try {
          const agent = await getAgentById(labelAgentId);
          if (agent && !accountedSandboxIds.has(agent.sandbox_id ?? "")) {
            console.log(
              `♻️ Restoring sandbox reference: agent ${labelAgentId} (${agent.agent_name}) → sandbox ${sandboxId}`,
            );
            await updateAgentSandboxId(labelAgentId, sandboxId);
            orphanCount++;
            continue;
          } else if (agent) {
            // Agent already has a healthy sandbox — this is a true duplicate.
            // Kill the orphan to free the volume for the healthy sandbox.
            console.log(
              `🧹 Agent ${labelAgentId} (${agent.agent_name}) already has healthy sandbox ${agent.sandbox_id}, killing duplicate ${sandboxId}`,
            );
          }
        } catch (restoreErr) {
          console.error(
            `⚠️ Failed to restore sandbox reference for agent ${labelAgentId}: ${
              restoreErr instanceof Error
                ? restoreErr.message
                : String(restoreErr)
            }`,
          );
        }
      }

      // Truly orphaned (agent deleted or no label) — kill it
      console.log(
        `🧹 Truly orphaned sandbox ${sandboxId} (labels: agent-id=${
          labels["agent-id"] || "?"
        }, user-id=${labels["user-id"] || "?"}) — killing`,
      );
      try {
        const sandbox = await Sandbox.connect({ id: sandboxId });
        try {
          await sandbox.kill();
        } finally {
          try {
            await sandbox.close();
          } catch { /* ignore close errors after kill */ }
        }
      } catch (killErr) {
        console.error(
          `⚠️ Failed to kill orphaned sandbox ${sandboxId}: ${
            killErr instanceof Error ? killErr.message : String(killErr)
          }`,
        );
      }
    }

    if (orphanCount > 0) {
      console.log(
        `🧹 Handled ${orphanCount} orphaned sandbox(es) (restored references)`,
      );
    }
  } else {
    // ── Fallback: API list unavailable, use legacy per-sandbox connect ──
    // This is the same approach as before, kept as a safety net.
    for (const agent of agentsWithSandbox) {
      const sandboxId = agent.sandbox_id as string;
      const agentId = agent.agent_id as number;
      const agentName = agent.agent_name as string;

      let sandbox: Sandbox | undefined;
      try {
        sandbox = await Sandbox.connect({ id: sandboxId });
        healthyCount++;
        console.log(
          `✅ Sandbox ${sandboxId} (agent: ${agentName}) is reachable (fallback)`,
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errLower = errMsg.toLowerCase();
        const isGone = ["not found", "terminated", "does not exist", "404"]
          .some((p) => errLower.includes(p));
        if (isGone) {
          staleCount++;
          console.log(
            `🧹 [monitor-fallback] Sandbox ${sandboxId} (agent: ${agentName}, id=${agentId}) is gone — clearing worker state + sandbox_id: ${errMsg}`,
          );
          // Clear both so next dispatch creates a fresh sandbox immediately
          await clearAgentWorkerState(agentId);
          await updateAgentSandboxId(agentId, null);
        } else {
          console.warn(
            `⚠️ [monitor-fallback] Sandbox ${sandboxId} (agent: ${agentName}, id=${agentId}) connect failed (transient?), not clearing state: ${errMsg}`,
          );
        }
      } finally {
        if (sandbox) {
          try {
            await sandbox.close();
          } catch (closeErr) {
            console.error(
              `⚠️ Failed to close sandbox ${sandboxId} (agent: ${agentName}) in monitor: ${
                closeErr instanceof Error ? closeErr.message : String(closeErr)
              }`,
            );
          }
        }
      }
    }
  }

  // 2b. Check for stale workers (heartbeat >45s old)
  let staleWorkerCount = 0;
  try {
    const staleWorkerAgents = await getStaleWorkerAgents(45);
    staleWorkerCount = staleWorkerAgents.length;
    for (const staleAgent of staleWorkerAgents) {
      // Re-read agent state to check if dispatch has already replaced the worker.
      // The staleWorkerAgents snapshot may be stale by the time we get here.
      // Check both 'running' and 'starting' — a worker in 'starting' state was
      // just spawned by dispatch and hasn't sent its first heartbeat yet.
      const agent = (await getAgentById(staleAgent.id)) ?? staleAgent;
      if (
        (agent.worker_status === "running" ||
          agent.worker_status === "starting") &&
        agent.worker_last_heartbeat_at &&
        (Date.now() - Date.parse(agent.worker_last_heartbeat_at)) <=
          45_000
      ) {
        // Worker was replaced with a fresh one since we queried — skip
        console.log(
          `🧹 Agent ${agent.id} worker was refreshed since stale check, skipping`,
        );
        continue;
      }

      const heartbeatAge = agent.worker_last_heartbeat_at
        ? `${
          Math.round(
            (Date.now() - Date.parse(agent.worker_last_heartbeat_at)) / 1000,
          )
        }s ago`
        : "never";
      console.log(
        `🧹 [monitor] Stale worker for agent ${agent.id} (${agent.agent_name}): ` +
          `sandbox=${agent.sandbox_id ?? "none"} pid=${
            agent.worker_pid ?? "none"
          } ` +
          `status=${agent.worker_status} heartbeat=${heartbeatAge} — killing process + clearing state`,
      );
      // Kill only the specific stale worker PID — NOT a blanket pkill.
      // A blanket `pkill -f "queue-worker.mjs"` would race with dispatch:
      // if dispatch spawned a fresh replacement between our DB query and now,
      // pkill would kill the brand-new worker.
      if (agent.sandbox_id && agent.worker_pid) {
        try {
          const sbx = await Sandbox.connect({ id: agent.sandbox_id });
          try {
            await sbx
              .sh`kill ${String(agent.worker_pid)} 2>/dev/null || true`;
            console.log(
              `🧹 [monitor] Killed stale worker pid=${agent.worker_pid} in sandbox ${agent.sandbox_id} (agent ${agent.id})`,
            );
          } finally {
            try {
              await sbx.close();
            } catch (closeErr) {
              console.error(
                `⚠️ [monitor] Failed to close sandbox ${agent.sandbox_id} (agent ${agent.id}) after stale worker kill: ${
                  closeErr instanceof Error
                    ? closeErr.message
                    : String(closeErr)
                }`,
              );
            }
          }
        } catch (killErr) {
          const killErrMsg = killErr instanceof Error
            ? killErr.message
            : String(killErr);
          console.warn(
            `⚠️ [monitor] Could not connect to sandbox ${agent.sandbox_id} to kill stale worker for agent ${agent.id}: ${killErrMsg}`,
          );
        }
      }
      await clearAgentWorkerState(agent.id);
      // Try to recover processing queue items
      try {
        const recovered = await recoverProcessingQueueFiles(agent);
        if (recovered.length > 0) {
          console.log(
            `🔄 Recovered ${recovered.length} queue item(s) for agent ${agent.id}`,
          );
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `⚠️ Failed to recover queue items for agent ${agent.id}: ${errMsg}`,
        );
      }
    }
    if (staleWorkerAgents.length > 0) {
      console.log(
        `🧹 Cleared ${staleWorkerAgents.length} stale worker(s)`,
      );
    }
  } catch (err) {
    console.error("⚠️ Stale worker check error:", err);
  }

  // 3. Bulk-timeout sandbox executions stuck in 'queued', 'started', or 'running' for >45 min
  //    (must exceed max configurable execution timeout of 30 min + buffer for sandbox boot/teardown)
  const timedOutExecutions = await sql`
    UPDATE sandbox_executions
    SET status = 'timeout',
        error_message = 'Timed out — marked by sandbox monitor',
        completed_at = NOW()
    WHERE status IN ('queued', 'started', 'running')
      AND created_at < NOW() - INTERVAL '45 minutes'
    RETURNING id, user_id, trigger_type, created_at
  `;

  if (timedOutExecutions.length > 0) {
    console.log(
      `⚠️ Timed out ${timedOutExecutions.length} stuck execution(s):`,
    );
    for (const exec of timedOutExecutions) {
      console.log(
        `   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}, trigger=${exec.trigger_type}, started=${exec.created_at}`,
      );
    }

    // Send timeout notification emails so users know their task didn't complete.
    // Batch-fetch execution details to avoid N+1 queries.
    const execIds = timedOutExecutions.map((e) => e.id as number);
    const execDetails = await sql`
      SELECT se.id, se.trigger_type, se.task_title, se.trigger_id,
             a.agent_name, a.agent_address, u.email as user_email,
             st.is_recurring as task_is_recurring,
             st.schedule_description as task_schedule_description
      FROM sandbox_executions se
      LEFT JOIN agents a ON se.agent_id = a.id
      JOIN users u ON se.user_id = u.id
      LEFT JOIN scheduled_tasks st ON se.trigger_type = 'scheduled_task'
        AND se.trigger_id IS NOT NULL
        AND se.trigger_id ~ '^\d+$'
        AND st.id = CAST(se.trigger_id AS INTEGER)
      WHERE se.id = ANY(${execIds})
    `;
    const execMap = new Map(
      execDetails.map((r) => [r.id as number, r]),
    );

    const BASE_URL = Deno.env.get("BASE_URL") || "https://emaila.gent";

    for (const exec of timedOutExecutions) {
      try {
        const execution = execMap.get(exec.id as number);
        if (!execution) continue;

        const triggerType = execution.trigger_type as string;
        if (
          !["email", "voice", "scheduled_task", "admin"].includes(triggerType)
        ) {
          continue;
        }

        const userEmail = execution.user_email as string;
        const agentAddress = (execution.agent_address as string) ||
          DEFAULT_AGENT_EMAIL;
        const agentName = (execution.agent_name as string) || "Agent";
        const taskTitle = (execution.task_title as string) || "Your task";
        const execId = exec.id as number;

        const nextSteps: string[] = [];
        if (triggerType === "email" || triggerType === "voice") {
          nextSteps.push("Reply to try again — the task may succeed on retry");
        }
        nextSteps.push(
          "Check the execution log on your dashboard for details",
        );

        const errorEmail = buildErrorEmail({
          headline: `Task timed out: ${taskTitle}`,
          taskTitle,
          errorType: "timeout",
          details:
            `Your task "${taskTitle}" was queued but the sandbox may have stopped before it could complete. This can happen during periods of high load or if the task required more time than expected.`,
          executionId: execId,
          nextSteps,
          isRecurring: !!execution.task_is_recurring,
          dashboardUrl: `${BASE_URL}/execution/${execId}`,
        });

        await sendEmail({
          from: `${agentName} <${agentAddress}>`,
          to: userEmail,
          subject: `Task timed out: ${taskTitle}`,
          replyTo: agentAddress,
          text: errorEmail.text,
          html: errorEmail.html,
        });

        console.log(
          `📧 Sent timeout notification for execution ${exec.id} to ${userEmail}`,
        );
      } catch (notifyErr) {
        console.error(
          `📧 Failed to send timeout notification for execution ${exec.id}:`,
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        );
      }

      // Finalize the scheduled_task row so it doesn't sit in 'running' and
      // get pulled forward by task-runner's stale check. Non-recurring tasks
      // are marked 'failed'; recurring tasks are rescheduled to the next
      // natural occurrence (rescheduleTask sets status back to 'pending').
      // Without this, timed-out scheduled tasks would loop at the 15-min
      // cron cadence rather than respecting their declared schedule.
      try {
        const execution = execMap.get(exec.id as number);
        if (!execution) continue;
        const triggerType = execution.trigger_type as string;
        const triggerId = execution.trigger_id as string | null;
        if (
          triggerType !== "scheduled_task" || !triggerId ||
          !/^\d+$/.test(triggerId)
        ) continue;
        const scheduledTaskId = Number(triggerId);
        const isRecurring = !!execution.task_is_recurring;
        const scheduleDescription =
          (execution.task_schedule_description as string | null) || null;

        if (isRecurring && scheduleDescription) {
          try {
            const nextRunAt = await getNextRecurrence(scheduleDescription);
            await rescheduleTask(scheduledTaskId, nextRunAt);
            console.log(
              `🔄 Monitor timed out execution ${exec.id}: recurring task ${scheduledTaskId} rescheduled for ${nextRunAt}`,
            );
          } catch (err) {
            console.error(
              `Failed to reschedule recurring task ${scheduledTaskId} after timeout:`,
              err instanceof Error ? err.message : String(err),
            );
            await updateScheduledTaskStatus(scheduledTaskId, "failed");
          }
        } else {
          await updateScheduledTaskStatus(scheduledTaskId, "failed");
          console.log(
            `🔄 Monitor timed out execution ${exec.id}: task ${scheduledTaskId} marked failed`,
          );
        }
      } catch (finalizeErr) {
        console.error(
          `⚠️ Failed to finalize scheduled_task for timed-out execution ${exec.id}:`,
          finalizeErr instanceof Error
            ? finalizeErr.message
            : String(finalizeErr),
        );
      }
    }
  }

  // 4. Clean up stale email data (pending emails, unverified users, expired tokens)
  try {
    const cleanup = await cleanupStaleEmailData();
    if (
      cleanup.pendingEmailsDeleted > 0 || cleanup.staleUsersDeleted > 0 ||
      cleanup.expiredTokensDeleted > 0
    ) {
      console.log(
        `🧹 Email cleanup: ${cleanup.pendingEmailsDeleted} stale pending emails, ` +
          `${cleanup.staleUsersDeleted} stale unverified users, ` +
          `${cleanup.expiredTokensDeleted} expired verification tokens`,
      );
    }
  } catch (err) {
    console.error("⚠️ Email cleanup error:", err);
  }

  console.log(
    `🔍 Sandbox monitor complete: ${healthyCount} healthy, ${staleCount} stale cleaned, ` +
      `${orphanCount} orphans killed, ${timedOutExecutions.length} stuck executions resolved`,
  );

  return {
    totalChecked: agentsWithSandbox.length,
    healthy: healthyCount,
    staleCleaned: staleCount,
    orphansCleaned: orphanCount,
    staleWorkers: staleWorkerCount,
    timedOutExecutions: timedOutExecutions.length,
  };
}
