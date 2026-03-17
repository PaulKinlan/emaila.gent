/**
 * Sandbox Monitor — Periodically checks health of running sandboxes.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 5 minutes and:
 * 1. Queries the database for agents with recorded sandbox IDs
 * 2. Connects to each sandbox, runs a health check, cleans up stale references
 * 3. Tiered recovery of stuck executions (dead worker, past timeout, safety net)
 */

import { Sandbox } from "jsr:@deno/sandbox";
import sql from "./db/client.ts";
import {
  cleanupStaleEmailData,
  clearAgentWorkerState,
  failRunningWithDeadWorker,
  getStaleWorkerAgents,
  timeoutAbsoluteMax,
  timeoutPastUserTimeout,
  timeoutQueuedWithDeadWorker,
  updateAgentSandboxId,
} from "./db/schema.ts";
import { sendEmail } from "./lib/email.ts";
import { recoverProcessingQueueFiles } from "./lib/sandbox-orchestrator.ts";

/** Error messages that indicate the sandbox is definitively gone (not a transient failure). */
const DEFINITIVE_GONE_PATTERNS = [
  "not found",
  "terminated",
  "does not exist",
  "no such sandbox",
  "404",
  "gone",
];

function isSandboxDefinitelyGone(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  return DEFINITIVE_GONE_PATTERNS.some((p) => lower.includes(p));
}

/** Run a health check command with a timeout, cleaning up the timer properly. */
async function healthCheckWithTimeout(
  sandbox: Sandbox,
  timeoutMs = 10_000,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<string>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("health check timed out")),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([
      sandbox.sh`echo "health-ok"`.text(),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

export interface MonitorResult {
  totalChecked: number;
  healthy: number;
  staleCleaned: number;
  staleWorkers: number;
  timedOutExecutions: number;
  queuedNoWorker: number;
  runningDeadWorker: number;
  runningPastTimeout: number;
  absoluteTimeouts: number;
}

export async function monitorSandboxes(): Promise<MonitorResult> {
  console.log(`🔍 Sandbox monitor started at ${new Date().toISOString()}`);

  // 1. Get all agents that have a sandbox_id recorded in the database
  const agentsWithSandbox = await sql`
    SELECT a.id as agent_id, a.agent_name, a.agent_address, a.sandbox_id, a.user_id,
           u.email as user_email
    FROM agents a
    JOIN users u ON a.user_id = u.id
    WHERE a.sandbox_id IS NOT NULL
  `;

  console.log(
    `🔍 Found ${agentsWithSandbox.length} agent(s) with recorded sandbox IDs`,
  );

  let staleCount = 0;
  let healthyCount = 0;

  // 2. Health-check each sandbox, clean up stale references
  for (const agent of agentsWithSandbox) {
    const sandboxId = agent.sandbox_id as string;
    const agentId = agent.agent_id as number;
    const agentName = agent.agent_name as string;

    let sandbox: Sandbox | undefined;
    try {
      sandbox = await Sandbox.connect({ id: sandboxId });
      const result = await healthCheckWithTimeout(sandbox);
      if (result.trim() === "health-ok") {
        healthyCount++;
        console.log(`✅ Sandbox ${sandboxId} (agent: ${agentName}) is healthy`);
      } else {
        console.warn(
          `⚠️ Sandbox ${sandboxId} (agent: ${agentName}) responded unexpectedly: ${result.trim()}`,
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!sandbox && isSandboxDefinitelyGone(errMsg)) {
        // Sandbox is definitively gone — clean up the stale reference
        staleCount++;
        console.log(
          `🧹 Clearing stale sandbox reference ${sandboxId} for agent ${agentId} (${agentName}): ${errMsg}`,
        );
        await updateAgentSandboxId(agentId, null);
      } else if (!sandbox) {
        // Connect failed but could be transient — leave reference intact
        console.warn(
          `⚠️ Sandbox ${sandboxId} (agent: ${agentName}) connect failed (transient?): ${errMsg}`,
        );
      } else {
        // Connected but health check failed — leave reference, may be busy
        console.warn(
          `⚠️ Sandbox ${sandboxId} (agent: ${agentName}) connected but failed health check: ${errMsg}`,
        );
      }
    } finally {
      if (sandbox) {
        try {
          await sandbox.close();
        } catch { /* ignore close errors */ }
      }
    }
  }

  // 2b. Check for stale workers (heartbeat >45s old)
  let staleWorkerCount = 0;
  try {
    const staleWorkerAgents = await getStaleWorkerAgents(45);
    staleWorkerCount = staleWorkerAgents.length;
    for (const agent of staleWorkerAgents) {
      console.log(
        `🧹 Stale worker for agent ${agent.id} (${agent.agent_name}), clearing`,
      );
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

  // 3. Tiered stuck execution recovery
  //    Each tier targets a specific stuck-state scenario with an appropriate threshold.

  // Tier 1: Queued executions with dead worker (>5 min, worker gone)
  let queuedNoWorkerCount = 0;
  try {
    const tier1 = await timeoutQueuedWithDeadWorker();
    queuedNoWorkerCount = tier1.length;
    if (tier1.length > 0) {
      console.log(
        `⚠️ Tier 1: Timed out ${tier1.length} queued execution(s) with dead worker`,
      );
      for (const exec of tier1) {
        console.log(
          `   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}, agent_id=${exec.agent_id}`,
        );
      }
      await notifyUsersOfRecoveredExecutions(
        tier1.map((e) => e.user_id),
        "queued but the worker process was not running",
      );
    }
  } catch (err) {
    console.error("⚠️ Tier 1 (queued/dead worker) error:", err);
  }

  // Tier 2: Running executions with dead worker (>2 min, no heartbeat >120s)
  let runningDeadWorkerCount = 0;
  try {
    const tier2 = await failRunningWithDeadWorker();
    runningDeadWorkerCount = tier2.length;
    if (tier2.length > 0) {
      console.log(
        `⚠️ Tier 2: Failed ${tier2.length} running execution(s) with dead worker`,
      );
      for (const exec of tier2) {
        console.log(
          `   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}, agent_id=${exec.agent_id}`,
        );
      }
      await notifyUsersOfRecoveredExecutions(
        tier2.map((e) => e.user_id),
        "running but the worker process died",
      );
    }
  } catch (err) {
    console.error("⚠️ Tier 2 (running/dead worker) error:", err);
  }

  // Tier 3: Running executions past user-specific timeout (+5 min buffer)
  let runningPastTimeoutCount = 0;
  try {
    const tier3 = await timeoutPastUserTimeout();
    runningPastTimeoutCount = tier3.length;
    if (tier3.length > 0) {
      console.log(
        `⚠️ Tier 3: Timed out ${tier3.length} execution(s) past user timeout`,
      );
      for (const exec of tier3) {
        console.log(
          `   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}`,
        );
      }
      await notifyUsersOfRecoveredExecutions(
        tier3.map((e) => e.user_id),
        "running longer than the configured execution timeout",
      );
    }
  } catch (err) {
    console.error("⚠️ Tier 3 (past user timeout) error:", err);
  }

  // Tier 4: Absolute safety net — any execution active >45 min
  let absoluteTimeoutCount = 0;
  try {
    const tier4 = await timeoutAbsoluteMax();
    absoluteTimeoutCount = tier4.length;
    if (tier4.length > 0) {
      console.log(
        `⚠️ Tier 4: Safety-net timed out ${tier4.length} execution(s) (>45 min)`,
      );
      for (const exec of tier4) {
        console.log(
          `   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}`,
        );
      }
    }
  } catch (err) {
    console.error("⚠️ Tier 4 (absolute timeout) error:", err);
  }

  const totalTimedOut = queuedNoWorkerCount + runningDeadWorkerCount +
    runningPastTimeoutCount + absoluteTimeoutCount;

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
      `${totalTimedOut} stuck executions resolved ` +
      `(queued/no-worker=${queuedNoWorkerCount}, running/dead-worker=${runningDeadWorkerCount}, ` +
      `past-timeout=${runningPastTimeoutCount}, safety-net=${absoluteTimeoutCount})`,
  );

  return {
    totalChecked: agentsWithSandbox.length,
    healthy: healthyCount,
    staleCleaned: staleCount,
    staleWorkers: staleWorkerCount,
    timedOutExecutions: totalTimedOut,
    queuedNoWorker: queuedNoWorkerCount,
    runningDeadWorker: runningDeadWorkerCount,
    runningPastTimeout: runningPastTimeoutCount,
    absoluteTimeouts: absoluteTimeoutCount,
  };
}

/**
 * Notify users that their stuck executions were recovered by the monitor.
 * Batches notifications per unique user to avoid spam.
 * Wrapped in try/catch to prevent notification failures from blocking the monitor.
 */
async function notifyUsersOfRecoveredExecutions(
  userIds: number[],
  reason: string,
): Promise<void> {
  const uniqueUserIds = [...new Set(userIds)];
  for (const userId of uniqueUserIds) {
    try {
      const [user] = await sql`SELECT email FROM users WHERE id = ${userId}`;
      if (!user?.email) continue;
      const count = userIds.filter((id) => id === userId).length;
      await sendEmail({
        to: user.email as string,
        subject: `[emaila.gent] ${count} execution(s) recovered`,
        html:
          `<p>The emaila.gent monitor detected ${count} execution(s) that were ${reason} and automatically recovered them.</p>` +
          `<p>This usually means a temporary infrastructure issue occurred. You can retry your request by sending another email to your agent.</p>`,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        `⚠️ Failed to notify user ${userId} of recovered executions: ${errMsg}`,
      );
    }
  }
}
