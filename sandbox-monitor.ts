/**
 * Sandbox Monitor — Periodically checks health of running sandboxes.
 *
 * Registered as a Deno.cron job in main.ts.
 * Runs every 5 minutes and:
 * 1. Lists all running sandboxes via the Deno Sandbox API
 * 2. Cross-references with agent records in the database
 * 3. Cleans up stale sandbox references (sandbox died but DB still points to it)
 * 4. Logs health status for observability
 */

import { Client, Sandbox } from "jsr:@deno/sandbox";
import sql from "./db/client.ts";
import { initDatabase, updateAgentSandboxId } from "./db/schema.ts";

export async function monitorSandboxes() {
  console.log(`🔍 Sandbox monitor started at ${new Date().toISOString()}`);

  await initDatabase();

  // 1. List all running sandboxes from the Deno Sandbox API
  const client = new Client();
  let liveSandboxes: Awaited<ReturnType<typeof client.sandboxes().list>> = [];
  try {
    liveSandboxes = await client.sandboxes().list();
    console.log(`🔍 Found ${liveSandboxes.length} live sandbox(es) in the API`);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`❌ Failed to list sandboxes: ${errMsg}`);
    return;
  }

  // Build a set of live sandbox IDs for fast lookup
  const liveSandboxIds = new Set(liveSandboxes.map((s) => s.id));

  // 2. Get all agents that have a sandbox_id recorded in the database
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

    if (liveSandboxIds.has(sandboxId)) {
      // Sandbox is still alive — probe it
      let sandbox;
      try {
        sandbox = await Sandbox.connect({ id: sandboxId });
        // Quick health check: can we run a simple command?
        const result = await sandbox.sh`echo "health-ok"`.text();
        if (result.trim() === "health-ok") {
          healthyCount++;
          console.log(`✅ Sandbox ${sandboxId} (agent: ${agentName}) is healthy`);
        } else {
          console.warn(`⚠️ Sandbox ${sandboxId} (agent: ${agentName}) responded unexpectedly: ${result.trim()}`);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(`⚠️ Sandbox ${sandboxId} (agent: ${agentName}) exists but failed health check: ${errMsg}`);
        // Don't clear the reference yet — it might just be temporarily busy
      } finally {
        if (sandbox) {
          try { await sandbox.close(); } catch { /* ignore close errors */ }
        }
      }
    } else {
      // Sandbox is gone — clean up the stale reference
      staleCount++;
      console.log(`🧹 Clearing stale sandbox reference ${sandboxId} for agent ${agentId} (${agentName})`);
      await updateAgentSandboxId(agentId, null);
    }
  }

  // 3. Check for orphaned sandboxes (live but not referenced by any agent)
  const knownSandboxIds = new Set(
    agentsWithSandbox.map((a) => a.sandbox_id as string),
  );
  const orphanedSandboxes = liveSandboxes.filter(
    (s) => !knownSandboxIds.has(s.id),
  );

  if (orphanedSandboxes.length > 0) {
    console.log(`⚠️ Found ${orphanedSandboxes.length} orphaned sandbox(es) not linked to any agent:`);
    for (const orphan of orphanedSandboxes) {
      const labels = (orphan as Record<string, unknown>).labels as Record<string, string> | undefined;
      console.log(`   - ${orphan.id} (labels: ${JSON.stringify(labels || {})})`);
    }
  }

  // 4. Bulk-timeout sandbox executions stuck in 'started' or 'running' for >30 min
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

  // 5. Summary
  console.log(
    `🔍 Sandbox monitor complete: ${healthyCount} healthy, ${staleCount} stale cleaned, ` +
    `${orphanedSandboxes.length} orphaned, ${timedOutExecutions.length} stuck executions resolved`
  );
}
