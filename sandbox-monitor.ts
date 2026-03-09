/**
 * Sandbox Monitor — Periodically checks health of running sandboxes.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 5 minutes and:
 * 1. Queries the database for agents with recorded sandbox IDs
 * 2. Tries to connect to each sandbox and run a health check
 * 3. Cleans up stale sandbox references (sandbox died but DB still points to it)
 * 4. Times out stuck sandbox executions
 */

import { Sandbox } from "jsr:@deno/sandbox";
import sql from "./db/client.ts";
import { initDatabase, updateAgentSandboxId } from "./db/schema.ts";

export async function monitorSandboxes() {
  console.log(`🔍 Sandbox monitor started at ${new Date().toISOString()}`);

  await initDatabase();

  // 1. Get all agents that have a sandbox_id recorded in the database
  const agentsWithSandbox = await sql`
    SELECT a.id as agent_id, a.agent_name, a.agent_address, a.sandbox_id, a.user_id,
           u.email as user_email
    FROM agents a
    JOIN users u ON a.user_id = u.id
    WHERE a.sandbox_id IS NOT NULL
  `;

  console.log(`🔍 Found ${agentsWithSandbox.length} agent(s) with recorded sandbox IDs`);

  let staleCount = 0;
  let healthyCount = 0;

  for (const agent of agentsWithSandbox) {
    const sandboxId = agent.sandbox_id as string;
    const agentId = agent.agent_id as number;
    const agentName = agent.agent_name as string;

    let sandbox;
    try {
      sandbox = await Sandbox.connect({ id: sandboxId });
      // Quick health check: can we run a simple command?
      const result = await Promise.race([
        sandbox.sh`echo "health-ok"`.text(),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error("health check timed out")), 10_000),
        ),
      ]);
      if (result.trim() === "health-ok") {
        healthyCount++;
        console.log(`✅ Sandbox ${sandboxId} (agent: ${agentName}) is healthy`);
      } else {
        console.warn(`⚠️ Sandbox ${sandboxId} (agent: ${agentName}) responded unexpectedly: ${result.trim()}`);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // If we can't connect at all, the sandbox is gone — clean up
      if (!sandbox) {
        staleCount++;
        console.log(`🧹 Clearing stale sandbox reference ${sandboxId} for agent ${agentId} (${agentName}): ${errMsg}`);
        await updateAgentSandboxId(agentId, null);
      } else {
        console.warn(`⚠️ Sandbox ${sandboxId} (agent: ${agentName}) connected but failed health check: ${errMsg}`);
        // Don't clear the reference yet — it might just be temporarily busy
      }
    } finally {
      if (sandbox) {
        try { await sandbox.close(); } catch { /* ignore close errors */ }
      }
    }
  }

  // 2. Bulk-timeout sandbox executions stuck in 'started' or 'running' for >30 min
  const timedOutExecutions = await sql`
    UPDATE sandbox_executions
    SET status = 'timeout',
        error_message = 'Timed out — marked by sandbox monitor',
        completed_at = NOW()
    WHERE status IN ('started', 'running')
      AND created_at < NOW() - INTERVAL '30 minutes'
    RETURNING id, user_id, trigger_type, created_at
  `;

  if (timedOutExecutions.length > 0) {
    console.log(`⚠️ Timed out ${timedOutExecutions.length} stuck execution(s):`);
    for (const exec of timedOutExecutions) {
      console.log(`   ⏱️ Execution ${exec.id}: user_id=${exec.user_id}, trigger=${exec.trigger_type}, started=${exec.created_at}`);
    }
  }

  // 3. Summary
  console.log(
    `🔍 Sandbox monitor complete: ${healthyCount} healthy, ${staleCount} stale cleaned, ` +
    `${timedOutExecutions.length} stuck executions resolved`
  );
}
