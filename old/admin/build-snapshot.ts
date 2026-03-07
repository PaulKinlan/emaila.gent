/**
 * Admin: Build Toolchain Snapshot
 *
 * Sets up a sandbox with the agent-loop and verifies all tools.
 *
 * Base image already provides: git, ssh, curl, node, npm, npx, deno, python3, sudo
 * We just need to: install a few extras, set up agent-loop, configure ssh/git.
 *
 * Key facts about the Deno Sandbox base image:
 * - OS: Debian 13 (trixie), x86_64
 * - User: app (home: /home/app)
 * - sudo works for apt-get
 * - Pre-installed: git, ssh, curl, node, npm, npx, deno, python3
 */

import { Sandbox } from "jsr:@deno/sandbox";
import { AGENT_LOOP_SOURCE, AGENT_LOOP_PACKAGE_JSON } from "../lib/sandbox-agent-loop.ts";

const AGENT_DIR = "/home/app/agent";

export async function buildToolchainSnapshot() {
  console.log("🔧 Building toolchain snapshot...");

  console.log("📦 Creating sandbox...");
  await using sandbox = await Sandbox.create();

  // 1. Install a few extra system packages
  console.log("\n📦 Installing extra packages...");
  await sandbox.sh`sudo apt-get update -y`;
  await sandbox.sh`sudo apt-get install -y jq tree wget unzip`;
  console.log("  ✅ Extra packages installed");

  // 2. Verify pre-installed tools
  console.log("\n🔍 Verifying tools:");
  const checks = [
    { name: "git", cmd: "git --version" },
    { name: "node", cmd: "node --version" },
    { name: "npm", cmd: "npm --version" },
    { name: "deno", cmd: "deno --version" },
    { name: "python3", cmd: "python3 --version" },
    { name: "ssh", cmd: "ssh -V" },
    { name: "curl", cmd: "curl --version" },
    { name: "jq", cmd: "jq --version" },
    { name: "tree", cmd: "tree --version" },
  ];
  for (const { name, cmd } of checks) {
    try {
      const output = await sandbox.sh`bash -c ${cmd}`.text();
      console.log(`  ✅ ${name}: ${output.trim().split("\n")[0]}`);
    } catch {
      console.log(`  ❌ ${name}: not available`);
    }
  }

  // 3. Set up agent-loop in user's home (no sudo needed)
  console.log(`\n📦 Setting up agent-loop in ${AGENT_DIR}...`);
  await sandbox.sh`mkdir -p ${AGENT_DIR}`;
  await sandbox.fs.writeTextFile(`${AGENT_DIR}/agent-loop.mjs`, AGENT_LOOP_SOURCE);
  await sandbox.fs.writeTextFile(`${AGENT_DIR}/package.json`, AGENT_LOOP_PACKAGE_JSON);

  console.log("  Installing npm dependencies...");
  const installOutput = await sandbox.sh`cd ${AGENT_DIR} && npm install 2>&1`.text();
  // Show last few lines of install output
  const lines = installOutput.trim().split("\n");
  for (const line of lines.slice(-5)) {
    console.log(`  ${line}`);
  }
  console.log("  ✅ npm install complete");

  // 4. Set up SSH config
  console.log("\n🔧 Setting up SSH config...");
  await sandbox.sh`mkdir -p /home/app/.ssh`;
  await sandbox.sh`chmod 700 /home/app/.ssh`;
  await sandbox.fs.writeTextFile(
    "/home/app/.ssh/config",
    "Host github.com\n  StrictHostKeyChecking accept-new\n  IdentityFile ~/.ssh/id_ed25519\n",
  );
  await sandbox.sh`chmod 600 /home/app/.ssh/config`;
  console.log("  ✅ SSH config written");

  // 5. Set up git config
  console.log("🔧 Setting up git config...");
  await sandbox.fs.writeTextFile(
    "/home/app/.gitconfig",
    "[init]\n  defaultBranch = main\n[safe]\n  directory = *\n",
  );
  console.log("  ✅ Git config written");

  // 6. Final verification
  console.log("\n🧪 Final verification:");

  const agentFiles = await sandbox.sh`ls -la ${AGENT_DIR}/`.text();
  console.log(agentFiles);

  const nodeModules = await sandbox.sh`bash -c "ls ${AGENT_DIR}/node_modules/ 2>/dev/null | head -20"`.text();
  console.log(`node_modules: ${nodeModules}`);

  // Quick test: can node parse the agent-loop?
  try {
    const parseCheck = await sandbox.sh`node --check ${AGENT_DIR}/agent-loop.mjs 2>&1 || echo "parse failed"`.text();
    console.log(`  ✅ agent-loop.mjs syntax check: ${parseCheck.trim() || "OK"}`);
  } catch (e) {
    console.log(`  ⚠️ agent-loop.mjs parse check: ${e}`);
  }

  // Show home directory structure
  const homeTree = await sandbox.sh`tree -L 2 /home/app/ -a`.text();
  console.log(`\n📂 Home directory:\n${homeTree}`);

  console.log(`\n✅ Toolchain setup complete!`);
  console.log(`\nKey info for orchestrator:`);
  console.log(`  User: app`);
  console.log(`  Home: /home/app`);
  console.log(`  Agent dir: ${AGENT_DIR}`);
  console.log(`  Agent loop: ${AGENT_DIR}/agent-loop.mjs`);
}

// Run when Val Town executes this script
await buildToolchainSnapshot();
