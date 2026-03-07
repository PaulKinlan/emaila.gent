/**
 * Test: Sandbox with @anthropic-ai/claude-agent-sdk
 * Tests the corrected package and API.
 */
import { Sandbox } from "jsr:@deno/sandbox";
import { initDatabaseV2 } from "../db/schema-v2.ts";
import {
  AGENT_LOOP_PACKAGE_JSON,
  AGENT_LOOP_SOURCE,
} from "../lib/sandbox-agent-loop.ts";

const USER_HOME = "/home/app";
const AGENT_DIR = "/home/app/agent";

console.log("🧪 Testing with @anthropic-ai/claude-agent-sdk\n");

await initDatabaseV2();

console.log("📦 Creating sandbox...");
await using sandbox = await Sandbox.create({
  env: {
    HOME: USER_HOME,
    ANTHROPIC_API_KEY: Deno.env.get("ANTHROPIC_API_KEY") || "",
    AGENT_MODEL: "claude-sonnet-4-6",
    AGENT_MAX_TURNS: "5",
    AGENT_CYCLE_TIMEOUT_MS: "60000",
  },
});
console.log("  ✅ Sandbox created\n");

// Install
console.log("📦 Installing agent-loop...");
await sandbox.sh`mkdir -p ${AGENT_DIR}`;
await sandbox.fs.writeTextFile(
  `${AGENT_DIR}/agent-loop.mjs`,
  AGENT_LOOP_SOURCE,
);
await sandbox.fs.writeTextFile(
  `${AGENT_DIR}/package.json`,
  AGENT_LOOP_PACKAGE_JSON,
);
await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`;
console.log("  ✅ Installed\n");

// Check what got installed
console.log("=== 1. What's in node_modules/@anthropic-ai/ ===");
const aiPkgs = await sandbox
  .sh`ls ${AGENT_DIR}/node_modules/@anthropic-ai/ 2>/dev/null`.text();
console.log(aiPkgs);

console.log("\n=== 2. claude-agent-sdk package.json ===");
const rawPkg = await sandbox
  .sh`cat ${AGENT_DIR}/node_modules/@anthropic-ai/claude-agent-sdk/package.json`
  .text();
const pkgData = JSON.parse(rawPkg);
console.log("  name:", pkgData.name);
console.log("  type:", pkgData.type);
console.log("  main:", pkgData.main);
console.log("  exports:", JSON.stringify(pkgData.exports)?.substring(0, 500));
console.log("  bin:", JSON.stringify(pkgData.bin)?.substring(0, 200));

console.log("\n=== 3. Package files ===");
const pkgFiles = await sandbox
  .sh`ls ${AGENT_DIR}/node_modules/@anthropic-ai/claude-agent-sdk/`.text();
console.log(pkgFiles);

// Test the import
console.log("\n=== 4. Test ESM import ===");
await sandbox.fs.writeTextFile(
  `${AGENT_DIR}/test-import.mjs`,
  'try {\n  const pkg = await import("@anthropic-ai/claude-agent-sdk");\n  console.log("keys:", Object.keys(pkg).join(", "));\n  console.log("query:", typeof pkg.query);\n} catch(e) {\n  console.log("error:", e.message);\n  console.log("stack:", e.stack?.substring(0, 800));\n}\n',
);
await sandbox.fs.writeTextFile(
  "/tmp/test-import.sh",
  `cd ${AGENT_DIR} && node test-import.mjs > /tmp/import.log 2>&1; echo "EXIT=\$?" >> /tmp/import.log`,
);
await sandbox.sh`bash /tmp/test-import.sh`;
console.log(await sandbox.fs.readTextFile("/tmp/import.log"));

// Run the full agent-loop
console.log("\n=== 5. Run agent-loop ===");
await sandbox
  .sh`mkdir -p ${USER_HOME}/.mail/inbox ${USER_HOME}/.mail/outbox ${USER_HOME}/.agent-results ${USER_HOME}/memories`;
await sandbox.fs.writeTextFile(
  `${USER_HOME}/CLAUDE.md`,
  "You are a test agent. Say hello and list what tools you have.",
);
await sandbox.fs.writeTextFile(`${USER_HOME}/TODO.md`, "");

const taskId = Date.now();
await sandbox.fs.writeTextFile(
  `${USER_HOME}/.mail/inbox/task-${taskId}.md`,
  "# Test\nSay hello briefly.\n\n## Instructions\nWrite response to: `/home/app/.mail/outbox/response-" +
    taskId + ".md`\n",
);

await sandbox.fs.writeTextFile(
  "/tmp/run-agent.sh",
  `cd ${USER_HOME} && node ${AGENT_DIR}/agent-loop.mjs > /tmp/agent.log 2>&1; echo "EXIT=\$?" >> /tmp/agent.log`,
);

console.log("  Running... (may take 30s-2min)");
await sandbox.sh`bash /tmp/run-agent.sh`;
const agentLog = await sandbox.fs.readTextFile("/tmp/agent.log");
console.log(agentLog);

// Check results
console.log("\n=== 6. Post state ===");
console.log(
  "Heartbeat:",
  await sandbox
    .sh`cat ${USER_HOME}/.agent-heartbeat 2>/dev/null || echo "(none)"`.text(),
);
console.log(
  "Outbox:",
  await sandbox.sh`ls ${USER_HOME}/.mail/outbox/ 2>/dev/null || echo "(empty)"`
    .text(),
);
console.log(
  "Results:",
  await sandbox
    .sh`ls ${USER_HOME}/.agent-results/ 2>/dev/null || echo "(empty)"`.text(),
);

// Read response if it exists
try {
  const response = await sandbox.fs.readTextFile(
    `${USER_HOME}/.mail/outbox/response-${taskId}.md`,
  );
  console.log("\n📝 Response:\n" + response);
} catch {
  console.log("\n(No response file)");
}

// Read cycle result
try {
  const latestResult = await sandbox
    .sh`ls -t ${USER_HOME}/.agent-results/ | head -1`.text();
  if (latestResult.trim()) {
    const result = await sandbox.fs.readTextFile(
      `${USER_HOME}/.agent-results/${latestResult.trim()}`,
    );
    console.log("\n📊 Cycle result:\n" + result);
  }
} catch {
  console.log("(No cycle result)");
}

console.log("\n✅ Done");