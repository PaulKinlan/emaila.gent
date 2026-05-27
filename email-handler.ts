/**
 * Email Handler — Processes inbound emails from Resend webhooks.
 *
 * When an email arrives via webhook:
 * 1. Parse the Resend webhook payload
 * 2. Identify/create the user from the sender's email
 * 3. If unverified: store in pending_emails, send verification email
 * 4. If verified: write to sandbox inbox, run agent, email response back
 */

import { marked } from "marked";
import {
  addScheduledTask,
  AgentLimitError,
  type AgentV2,
  appendExecutionLog,
  cancelScheduledTaskByTitle,
  checkDailySpendLimit,
  checkUserRateLimit,
  claimEmailProcessing,
  clearAgentWorkerState,
  completeSandboxExecution,
  countPendingEmails,
  deletePendingEmails,
  extractEmail,
  getOrCreateAgent,
  getOrCreateUserV2,
  getPendingEmails,
  getSandboxExecutionById,
  getScheduledTaskById,
  getUserAgents,
  rescheduleTask,
  storePendingEmail,
  tryCreateVerificationToken,
  updateAgentWorkerState,
  updateExecutionLiveState,
  updateExecutionSandboxId,
  updateScheduledTaskByTitle,
  updateScheduledTaskStatus,
  type UserV2,
} from "./db/schema.ts";
import { buildErrorEmail, type InboundEmail, sendEmail } from "./lib/email.ts";
import { isAutomatedEmail, isBlockedSender } from "./lib/email-filter.ts";
import {
  closeAgentWorkerSandbox,
  dispatchSandboxTask,
  extendSandboxTimeoutById,
  type FileAttachment,
  type ScheduleManageRequest,
  type ScheduleRequest,
} from "./lib/sandbox-orchestrator.ts";
import { getNextRecurrence, parseSchedule } from "./lib/scheduler.ts";

// ============ CALLBACK TYPES ============

export interface SandboxCallbackPayload {
  event: string;
  agentId: number;
  sandboxId: string;
  workerSessionId?: string;
  pid?: number;
  executionId?: number;
  triggerType?: string;
  triggerId?: string;
  scheduledTaskId?: number;
  status?: string;
  stopReason?: string;
  turns?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  elapsedMs?: number;
  error?: string;
  logChunk?: string;
  outboxResponses?: Array<{
    taskId: string;
    response: string;
    senderEmail?: string;
    subject?: string;
  }>;
  scheduleRequests?: ScheduleRequest[];
  scheduleManages?: ScheduleManageRequest[];
  fileAttachments?: FileAttachment[];
  reason?: string;
  // Diagnostic fields from execution_started (optional for backward compat)
  callbackConfigured?: boolean;
  executionTimeoutS?: number;
  maxTurns?: number;
  totalToolCalls?: number;
}

const INBOUND_DOMAIN = Deno.env.get("INBOUND_DOMAIN") || "emaila.gent";
const AGENT_EMAIL = `agent@${INBOUND_DOMAIN}`;
const BASE_URL = Deno.env.get("BASE_URL") || "https://emaila.gent";

/**
 * Check if any of the To: addresses target our configured inbound domain.
 * Returns false if the email is not addressed to us at all.
 */
function isEmailForOurDomain(toAddresses: string[]): boolean {
  if (!toAddresses || toAddresses.length === 0) return false;
  const domainSuffix = `@${INBOUND_DOMAIN}`;
  return toAddresses.some((addr) => extractEmail(addr).endsWith(domainSuffix));
}

/**
 * Resolve which agent address was targeted.
 * Picks the first address matching our inbound domain from the To: header.
 */
function resolveAgentAddress(toAddresses: string[]): string {
  if (!toAddresses || toAddresses.length === 0) return AGENT_EMAIL;
  const domainSuffix = `@${INBOUND_DOMAIN}`;
  for (const addr of toAddresses) {
    const bare = extractEmail(addr);
    if (bare.endsWith(domainSuffix)) return bare;
  }
  return AGENT_EMAIL;
}

/**
 * Build a display "From" header for an agent.
 * e.g. agentName="Bob", agentAddress="bob@emaila.gent" → "Bob <bob@emaila.gent>"
 */
function agentFromAddress(agentName: string, agentAddress: string): string {
  return `${agentName} <${agentAddress}>`;
}

/**
 * Generate a fingerprint for deduplication.
 * Prefers emailId when available (stable, unique). Falls back to a hash
 * of from/subject/body for legacy payloads without an email ID.
 */
function emailFingerprint(email: InboundEmail): string {
  if (email.emailId) {
    return `email-${email.emailId}`;
  }
  const bodySnippet = (email.text || email.html || "").slice(0, 200);
  const raw = `${email.from}|${email.subject || ""}|${bodySnippet}`;
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return `email-${Math.abs(hash).toString(36)}`;
}

/**
 * Build the task description from the email.
 */
function buildTaskDescription(email: InboundEmail): string {
  const body = email.text || email.html || "(empty email)";
  const subject = email.subject || "Your message";

  let taskDescription = `## Email from: ${email.from}\n`;
  taskDescription += `**Subject**: ${subject}\n\n`;
  taskDescription += body;

  if (email.attachments && email.attachments.length > 0) {
    console.log(`📎 Processing ${email.attachments.length} attachment(s)...`);
    taskDescription += "\n\n## Attachments\n";

    for (const file of email.attachments) {
      if (!file.content) {
        // No content available (download failed or skipped due to size limit)
        taskDescription +=
          `\n### ${file.name} (${file.type}, ${file.size} bytes) — content unavailable\n`;
        continue;
      }
      // Resend inbound attachments come as base64, try to decode text
      try {
        const textContent = atob(file.content);
        if (textContent && textContent.length > 0 && isPrintable(textContent)) {
          const truncated = textContent.length > 10000
            ? textContent.slice(0, 10000) + "\n\n[...truncated...]"
            : textContent;
          taskDescription +=
            `\n### ${file.name} (${file.type})\n\`\`\`\n${truncated}\n\`\`\`\n`;
        } else {
          taskDescription +=
            `\n### ${file.name} (${file.type}, ${file.size} bytes) — binary file, saved to sandbox\n`;
        }
      } catch {
        taskDescription +=
          `\n### ${file.name} (${file.type}, ${file.size} bytes) — could not read content\n`;
      }
    }
  }

  return taskDescription;
}

function isPrintable(str: string): boolean {
  // Check if a string is mostly printable (text, not binary garbage)
  let printable = 0;
  for (let i = 0; i < Math.min(str.length, 200); i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 32 && code < 127) || code === 9 || code === 10 || code === 13
    ) printable++;
  }
  return printable / Math.min(str.length, 200) > 0.8;
}

/**
 * Serialize attachments to JSON for storage in pending_emails.
 */
function serializeAttachments(email: InboundEmail): string | undefined {
  if (!email.attachments || email.attachments.length === 0) return undefined;

  const attachments = email.attachments.map((file) => {
    try {
      const textContent = atob(file.content);
      return {
        name: file.name,
        type: file.type,
        size: file.size,
        textContent: isPrintable(textContent)
          ? textContent.slice(0, 10000)
          : null,
      };
    } catch {
      return {
        name: file.name,
        type: file.type,
        size: file.size,
        textContent: null,
      };
    }
  });
  return JSON.stringify(attachments);
}

// ============ VERIFICATION EMAIL ============

async function sendVerificationEmail(
  user: UserV2,
  token: string,
  isFirstEmail: boolean,
) {
  const verifyUrl = `${BASE_URL}/verify-email?token=${token}`;

  if (isFirstEmail) {
    await sendEmail({
      to: user.email,
      subject: "Welcome to emaila.gent — please verify your email",
      replyTo: AGENT_EMAIL,
      text: `Welcome to emaila.gent!

Before I can process your emails, I need to verify that this is really you.

Click here to verify your email address:
${verifyUrl}

This link expires in 24 hours.

Once verified, you'll have your own personal AI agent — just email ${AGENT_EMAIL}. Here's what you can do:

REMEMBER ANYTHING
  "I work at Acme Corp" / "My dentist is Dr. Lee at 555-1234"
  Your agent remembers important things you tell it, organized into personal notes that persist across sessions.

TASKS & REMINDERS
  "Remind me Thursday to call the dentist"
  "Every Monday morning, summarize my TODO list"
  One-time or recurring — your agent wakes up and emails you on schedule.

WEB RESEARCH
  "What's the latest news on WebAssembly?"
  "Find me a good recipe for sourdough bread"
  Your agent can search the web and summarize what it finds.

CODE & DATA
  Send code snippets, CSVs, or data files as attachments.
  Your agent can run Python, Node.js, and shell scripts, analyze data, and send results back.

GIT & DEVELOPMENT
  "Clone my repo and summarize the open issues"
  Your agent has a persistent workspace with git, supports SSH keys you add, and dev tools.

PEOPLE & IDEAS
  "Save this idea: an app that tracks houseplants"
  "Remember that Sarah Chen works at Figma"
  Your agent keeps an organized directory of people and ideas.

PERSONALIZE
  "Always reply with bullet points" / "Call me Paul"
  Your agent saves your preferences and follows them in every future reply.

Your first email has been saved and will be processed as soon as you verify.

---

A few things to know:

- emaila.gent is a personal project run by an individual, not a company. The service is provided as-is, with no warranty or guarantee of uptime.
- Your agent workspace (files, notes, code) is private to you on an isolated sandbox volume.
- Email content in execution records (subjects, bodies, logs) is automatically purged after 30 days. Execution metadata (cost, timing, status) is retained for service operation.
- Full data practices: ${BASE_URL}/privacy
- By verifying your email, you acknowledge these terms.

— Email Agent`,
      html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 560px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">Welcome to emaila.gent!</h2>
  <p>Before I can process your emails, I need to verify that this is really you.</p>
  <div style="text-align: center; margin: 24px 0;">
    <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 600;">Verify My Email Address</a>
  </div>
  <p style="color: #666; font-size: 0.9em;">This link expires in 24 hours.</p>
  <hr style="border: none; border-top: 1px solid #e5e5e5; margin: 24px 0;">
  <p>Once verified, you'll have your own personal AI agent. Just email <strong>${AGENT_EMAIL}</strong> — here's what you can do:</p>
  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
    <tr>
      <td style="padding: 10px 0; vertical-align: top; width: 30px;">🧠</td>
      <td style="padding: 10px 0;">
        <strong>Remember anything</strong><br>
        <span style="color: #666;">"I work at Acme Corp" &bull; "My dentist is Dr. Lee at 555-1234"</span><br>
        <span style="color: #888; font-size: 0.85em;">Your agent keeps persistent personal notes, organized by topic.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">⏰</td>
      <td style="padding: 10px 0;">
        <strong>Tasks &amp; reminders</strong><br>
        <span style="color: #666;">"Remind me Thursday to call the dentist" &bull; "Every Monday, summarize my TODOs"</span><br>
        <span style="color: #888; font-size: 0.85em;">One-time or recurring — your agent wakes up and emails you on schedule.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">🔍</td>
      <td style="padding: 10px 0;">
        <strong>Web research</strong><br>
        <span style="color: #666;">"What's the latest on WebAssembly?" &bull; "Find me a sourdough recipe"</span><br>
        <span style="color: #888; font-size: 0.85em;">Searches the web, reads pages, and summarizes what it finds.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">💻</td>
      <td style="padding: 10px 0;">
        <strong>Code &amp; data</strong><br>
        <span style="color: #666;">Send code snippets, CSVs, or data files as attachments.</span><br>
        <span style="color: #888; font-size: 0.85em;">Runs Python, Node.js, and shell scripts. Analyzes data and sends results back.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">🔧</td>
      <td style="padding: 10px 0;">
        <strong>Git &amp; development</strong><br>
        <span style="color: #666;">"Clone my repo and summarize the open issues"</span><br>
        <span style="color: #888; font-size: 0.85em;">Persistent workspace with git, SSH key support, and dev tools across sessions.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">💡</td>
      <td style="padding: 10px 0;">
        <strong>People &amp; ideas</strong><br>
        <span style="color: #666;">"Save this idea: an app that tracks houseplants"</span><br>
        <span style="color: #888; font-size: 0.85em;">Keeps an organized directory of people you mention and ideas you capture.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">⚙️</td>
      <td style="padding: 10px 0;">
        <strong>Personalize</strong><br>
        <span style="color: #666;">"Always reply with bullet points" &bull; "Call me Paul"</span><br>
        <span style="color: #888; font-size: 0.85em;">Saves your preferences and follows them in every future reply.</span>
      </td>
    </tr>
  </table>
  <p style="background: #f0f9ff; padding: 12px 16px; border-radius: 8px; border-left: 3px solid #2563eb;">
    <strong>Your first email has been saved</strong> and will be processed as soon as you verify.
  </p>
  <hr style="border: none; border-top: 1px solid #e5e5e5; margin: 24px 0;">
  <div style="color: #888; font-size: 0.82em; line-height: 1.7;">
    <strong style="color: #666;">A few things to know:</strong>
    <ul style="margin: 8px 0 0 16px; padding: 0;">
      <li>emaila.gent is a personal project run by an individual, not a company. The service is provided as-is, with no warranty or guarantee of uptime.</li>
      <li>Your agent workspace (files, notes, code) is private to you on an isolated sandbox volume.</li>
      <li>Email content in execution records is automatically purged after 30 days. Execution metadata (cost, timing, status) is retained for service operation.</li>
      <li>Full data practices: <a href="${BASE_URL}/privacy" style="color: #2563eb;">${BASE_URL}/privacy</a></li>
    </ul>
    <p style="margin-top: 10px;">By verifying your email, you acknowledge these terms.</p>
  </div>
</body></html>`,
    });
  } else {
    await sendEmail({
      to: user.email,
      subject: "emaila.gent — please verify to process your emails",
      replyTo: AGENT_EMAIL,
      text:
        `Hi! I've saved your email, but I still need you to verify your email address before I can process anything.

Click here to verify: ${verifyUrl}

This link expires in 24 hours. Once you verify, all your saved emails will be processed.

— Email Agent`,
      html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">emaila.gent</h2>
  <p>I've saved your email, but I still need you to verify your email address.</p>
  <div style="text-align: center; margin: 24px 0;">
    <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600;">Verify My Email</a>
  </div>
  <p style="color: #666; font-size: 0.9em;">This link expires in 24 hours. Once you verify, all your saved emails will be processed.</p>
</body></html>`,
    });
  }
}

// ============ WELCOME / ONBOARDING EMAIL ============

export async function sendWelcomeEmail(user: UserV2) {
  const dashboardUrl = `${BASE_URL}/dashboard`;

  await sendEmail({
    to: user.email,
    subject: "Your agent is ready — here's how to get started",
    replyTo: AGENT_EMAIL,
    text: `You're verified — your personal AI agent is live!

Here's the key idea: emaila.gent is your own AI agent that works entirely through email. No app to open, no chat window — just send an email and your agent handles the rest.

HOW IT WORKS

Your agent has a persistent workspace — a full Linux environment with files, memory, and tools that carry over between sessions. When you email it, it reads your message, thinks through the problem, takes action (research, writing, coding, file management), and emails you back with results.

It remembers everything. Things you tell it, preferences you set, files you send — they all persist. Over time, your agent learns how you work and adapts.

IDEAS TO TRY RIGHT NOW

Just reply to this email, or send a new one to ${AGENT_EMAIL}:

1. "Remember that I work at [your company] as a [your role]"
   Start building your agent's knowledge about you.

2. "Research [topic you're curious about] and give me a summary"
   Your agent searches the web, reads pages, and synthesizes what it finds.

3. "Remind me every Monday at 9am to review my weekly goals"
   Set up recurring tasks — your agent wakes up on schedule and emails you.

4. "Write a Python script that [something useful]"
   It can write, run, and debug code in its persistent workspace.

5. "Here's a file — analyze it and tell me what you find"
   Attach a CSV, PDF, or document. Your agent processes it and reports back.

6. "Save this idea: [something you've been thinking about]"
   Capture ideas, and your agent keeps them organized for later.

YOUR AGENT ADAPTS TO YOU

Tell your agent how you like things: "Always reply with bullet points," "Keep responses short," "Call me by my first name." It saves your preferences and follows them going forward. It can even create its own scripts and workflows as it learns your patterns.

MULTIPLE AGENTS

You can create specialized agents by emailing different addresses — try research@${INBOUND_DOMAIN}, writing@${INBOUND_DOMAIN}, or any name you like. Each gets its own memory and workspace.

DASHBOARD

View your execution history, manage agents, and check scheduled tasks at:
${dashboardUrl}

The more you use it, the more useful it gets. Start with something simple and go from there.

— emaila.gent`,
    html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 560px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">Your agent is ready!</h2>
  <p>You're verified — your personal AI agent is live and waiting for its first task.</p>

  <div style="background: #f0f9ff; padding: 16px 20px; border-radius: 8px; border-left: 3px solid #2563eb; margin: 20px 0;">
    <strong>The key idea:</strong> emaila.gent is your own AI agent that works entirely through email. No app to open, no chat window — just send an email and your agent handles the rest.
  </div>

  <h3 style="margin-bottom: 8px;">How it works</h3>
  <p style="margin-top: 0;">Your agent has a <strong>persistent workspace</strong> — a full Linux environment with files, memory, and tools that carry over between sessions. Email it, and it reads your message, thinks through the problem, takes action, and emails you back.</p>
  <p>It <strong>remembers everything</strong>. Things you tell it, preferences you set, files you send — they all persist. Over time, your agent adapts to how you work.</p>

  <h3 style="margin-bottom: 12px;">Ideas to try right now</h3>
  <p style="margin-top: 0; color: #666; font-size: 0.9em;">Reply to this email, or send a new message to <strong>${AGENT_EMAIL}</strong>:</p>

  <table style="width: 100%; border-collapse: collapse; margin: 12px 0;">
    <tr>
      <td style="padding: 10px 0; vertical-align: top; width: 30px;">🧠</td>
      <td style="padding: 10px 0;">
        <strong>"Remember that I work at [company] as a [role]"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Start building your agent's knowledge about you.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">🔍</td>
      <td style="padding: 10px 0;">
        <strong>"Research [topic] and give me a summary"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Searches the web, reads pages, and synthesizes findings.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">⏰</td>
      <td style="padding: 10px 0;">
        <strong>"Remind me every Monday at 9am to review my goals"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Recurring tasks — your agent wakes up on schedule and emails you.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">💻</td>
      <td style="padding: 10px 0;">
        <strong>"Write a Python script that [something useful]"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Writes, runs, and debugs code in its persistent workspace.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">📎</td>
      <td style="padding: 10px 0;">
        <strong>"Here's a file — analyze it and tell me what you find"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Attach a CSV, PDF, or document. Your agent processes and reports back.</span>
      </td>
    </tr>
    <tr>
      <td style="padding: 10px 0; vertical-align: top;">💡</td>
      <td style="padding: 10px 0;">
        <strong>"Save this idea: [something you've been thinking about]"</strong><br>
        <span style="color: #888; font-size: 0.85em;">Captures ideas and keeps them organized for later.</span>
      </td>
    </tr>
  </table>

  <h3 style="margin-bottom: 8px;">Your agent adapts to you</h3>
  <p style="margin-top: 0;">Tell it how you like things: <em>"Always reply with bullet points,"</em> <em>"Keep responses short,"</em> <em>"Call me by my first name."</em> It saves your preferences and follows them. It can even create its own scripts and workflows as it learns your patterns.</p>

  <h3 style="margin-bottom: 8px;">Multiple agents</h3>
  <p style="margin-top: 0;">Create specialized agents by emailing different addresses — try <strong>research@${INBOUND_DOMAIN}</strong>, <strong>writing@${INBOUND_DOMAIN}</strong>, or any name you like. Each gets its own memory and workspace.</p>

  <div style="text-align: center; margin: 24px 0;">
    <a href="${dashboardUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 600;">View Your Dashboard</a>
  </div>

  <p style="color: #888; font-size: 0.85em; text-align: center;">The more you use it, the more useful it gets. Start with something simple and go from there.</p>
</body></html>`,
  });
}

// ============ MAIN HANDLER ============

export async function handleInboundEmail(email: InboundEmail) {
  console.log(
    `📧 Email received from: ${email.from}, to: ${
      email.to?.join(", ")
    }, subject: ${email.subject}`,
  );

  // Guard against self-send loops
  const domainSuffix = `@${INBOUND_DOMAIN}`;
  if (email.from.includes(domainSuffix)) {
    console.log(
      `🚫 Ignoring email from ${INBOUND_DOMAIN} (self-send loop prevention)`,
    );
    return;
  }

  // Reject emails not addressed to our domain (shared webhook may receive emails for other domains)
  if (!isEmailForOurDomain(email.to)) {
    console.log(
      `🚫 Ignoring email not addressed to ${INBOUND_DOMAIN} (to: ${
        email.to?.join(", ") || "none"
      })`,
    );
    return;
  }

  // Layer 1: Block known automated/no-reply senders
  const senderCheck = isBlockedSender(email.from);
  if (senderCheck.blocked) {
    console.log(`🚫 Blocked sender: ${email.from} (${senderCheck.reason})`);
    return;
  }

  // Layer 2: Detect automated emails via header heuristics
  const headerCheck = isAutomatedEmail(email.headers);
  if (headerCheck.automated) {
    console.log(
      `🚫 Automated email blocked from ${email.from} (${headerCheck.reason})`,
    );
    return;
  }

  // Deduplication
  const fingerprint = emailFingerprint(email);
  const shouldProcess = await claimEmailProcessing(fingerprint);
  if (!shouldProcess) {
    console.log(
      `🔁 Duplicate email detected (fingerprint: ${fingerprint}), skipping`,
    );
    return;
  }
  console.log(`🆔 Email fingerprint: ${fingerprint} (first seen, processing)`);

  // Resolve which agent was targeted from the To: address
  const agentAddress = resolveAgentAddress(email.to);
  console.log(`🤖 Target agent address: ${agentAddress}`);

  // 1. Get or create user
  const { user, isNew } = await getOrCreateUserV2(email.from);
  console.log(
    `👤 User: ${user.email} (id: ${user.id}, status: ${user.status}, isNew: ${isNew})`,
  );

  // 2. Check if user needs verification
  if (user.status === "pending_verification") {
    console.log(
      `🔒 User is unverified — storing email and sending ${
        isNew ? "welcome" : "reminder"
      } verification email`,
    );

    // Cap pending emails at 5 per unverified user to prevent DB bloat
    const pendingCount = await countPendingEmails(user.id);
    if (pendingCount < 5) {
      const body = email.text || email.html || "(empty email)";
      const attachmentsJson = serializeAttachments(email);

      await storePendingEmail({
        userId: user.id,
        subject: email.subject,
        body,
        attachmentsJson,
        agentAddress,
      });
    } else {
      console.log(
        `🚫 Pending email cap reached for ${user.email} (${pendingCount} stored), not storing`,
      );
    }

    // Atomically create verification token with 10-min cooldown — always attempt
    // even when pending cap is reached, so users can still get verification links
    const token = await tryCreateVerificationToken(user.id);
    if (!token) {
      console.log(
        `🚦 Verification email rate limited for ${user.email} (sent one recently)`,
      );
      return;
    }

    try {
      await sendVerificationEmail(user, token, isNew);
      console.log(`📤 Verification email sent to ${user.email}`);
    } catch (err) {
      console.error("Failed to send verification email:", err);
    }

    return;
  }

  // 3. User is verified — resolve/create agent and process
  let agent: AgentV2;
  try {
    ({ agent } = await getOrCreateAgent(user.id, agentAddress));
  } catch (err) {
    if (err instanceof AgentLimitError) {
      console.log(
        `🚫 Agent limit reached for user ${user.email}, sending rejection email`,
      );
      try {
        const existingAgents = await getUserAgents(user.id);
        const agentListText = existingAgents.map((a) =>
          `${a.agent_name} (${a.agent_address})`
        ).join(", ");
        const errorEmail = buildErrorEmail({
          headline: "Agent limit reached",
          taskTitle: email.subject || "Your message",
          errorType: "agent_limit",
          details:
            `You've reached the maximum of ${err.limit} email agents, so I couldn't create a new agent at ${agentAddress}.\n\nYour current agents: ${agentListText}`,
          nextSteps: [
            "Email one of your existing agents instead — each has its own memory and personality",
            "Delete an agent from your dashboard to free up a slot",
          ],
          dashboardUrl: `${BASE_URL}/dashboard`,
        });
        await sendEmail({
          to: user.email,
          subject: `Re: ${email.subject || "Your message"}`,
          text: errorEmail.text,
          html: errorEmail.html,
          replyTo: AGENT_EMAIL,
        });
      } catch (notifyErr) {
        console.error("Failed to send agent limit rejection email:", notifyErr);
      }
      return;
    }
    throw err;
  }
  console.log(
    `🤖 Agent: ${agent.agent_name} (id: ${agent.id}, address: ${agent.agent_address})`,
  );
  await processVerifiedEmail(user, agent, email);
}

async function processVerifiedEmail(
  user: UserV2,
  agent: AgentV2,
  email: InboundEmail,
) {
  const subject = email.subject || "Your message";

  // Rate limit: per-user limit (default 50/hour)
  const rateLimit = await checkUserRateLimit(
    user.id,
    user.rate_limit_per_hour,
  );
  if (!rateLimit.allowed) {
    console.log(
      `🚦 Rate limit exceeded for ${user.email} (${rateLimit.count} emails in last hour)`,
    );
    try {
      const errorEmail = buildErrorEmail({
        headline: "Rate limit reached",
        taskTitle: subject,
        errorType: "rate_limit",
        details:
          `I've received your message "${subject}" but I've processed ${rateLimit.count} requests in the last hour (limit: ${rateLimit.limit}/hour). Your message was not processed.`,
        nextSteps: [
          "Wait a few minutes and try again — the limit resets on a rolling basis",
          "Combine multiple requests into a single email to use fewer executions",
        ],
        dashboardUrl: `${BASE_URL}/dashboard`,
      });
      await sendEmail({
        from: agentFromAddress(agent.agent_name, agent.agent_address),
        to: user.email,
        subject: `Re: ${subject}`,
        replyTo: agent.agent_address,
        text: errorEmail.text,
        html: errorEmail.html,
      });
    } catch (err) {
      console.error("Failed to send rate limit notification:", err);
    }
    return;
  }

  // Daily spend limit check
  const spendCheck = await checkDailySpendLimit(
    user.id,
    user.daily_spend_limit_usd,
  );
  if (!spendCheck.allowed) {
    console.log(
      `💰 Daily spend limit exceeded for ${user.email} ($${
        spendCheck.spent.toFixed(4)
      } spent, limit: $${spendCheck.limit})`,
    );
    try {
      const errorEmail = buildErrorEmail({
        headline: "Daily spend limit reached",
        taskTitle: subject,
        errorType: "spend_limit",
        details:
          `I couldn't process "${subject}" because the daily spend limit has been reached. You've spent $${
            spendCheck.spent.toFixed(2)
          } of your $${
            spendCheck.limit.toFixed(2)
          } daily limit (rolling 24-hour window).`,
        nextSteps: [
          "Try again later — the limit resets on a rolling 24-hour basis",
          "Check your dashboard to see recent execution costs",
        ],
        dashboardUrl: `${BASE_URL}/dashboard`,
      });
      await sendEmail({
        from: agentFromAddress(agent.agent_name, agent.agent_address),
        to: user.email,
        subject: `Re: ${subject}`,
        replyTo: agent.agent_address,
        text: errorEmail.text,
        html: errorEmail.html,
      });
    } catch (err) {
      console.error("Failed to send daily spend limit notification:", err);
    }
    return;
  }

  const taskDescription = buildTaskDescription(email);

  // Pass raw attachment data so the sandbox orchestrator can write them as files
  const inboundAttachments = email.attachments?.filter((att) => att.content) ??
    [];

  console.log(
    `🚀 Dispatching to worker for agent ${agent.agent_name} (${agent.agent_address})...`,
  );
  const result = await dispatchSandboxTask(
    user,
    agent,
    {
      title: subject,
      description: taskDescription,
      context: user.email,
      inboundAttachments,
    },
    { type: "email", triggerId: email.messageId || null },
    BASE_URL,
  );

  console.log(
    `📋 Email queued: execution=${result.executionId} sandbox=${result.sandboxId}`,
  );
}

/**
 * Process pending emails for a user who just verified.
 */
export async function processPendingEmailsForUser(user: UserV2) {
  const pendingEmails = await getPendingEmails(user.id);

  if (pendingEmails.length === 0) {
    console.log(`📭 No pending emails for user ${user.email}`);
    return;
  }

  console.log(
    `📬 Processing ${pendingEmails.length} pending email(s) for ${user.email}`,
  );

  for (const pending of pendingEmails) {
    const subject = pending.subject || "Your message";
    const agentAddress = pending.agent_address || AGENT_EMAIL;

    // Resolve/create the agent for this pending email
    let agent: AgentV2;
    try {
      ({ agent } = await getOrCreateAgent(user.id, agentAddress));
    } catch (err) {
      if (err instanceof AgentLimitError) {
        console.log(
          `🚫 Agent limit reached while replaying pending email to ${agentAddress} for user ${user.email}, skipping`,
        );
        try {
          const existingAgents = await getUserAgents(user.id);
          const agentList = existingAgents.map((a) =>
            `  • ${a.agent_name} (${a.agent_address})`
          ).join("\n");
          await sendEmail({
            to: user.email,
            subject: `Re: ${subject}`,
            text:
              `Hi! You've reached the maximum of ${err.limit} email agents, so I couldn't create an agent at ${agentAddress}.\n\nYour current agents:\n${agentList}\n\nPlease email one of your existing agents instead.`,
            replyTo: AGENT_EMAIL,
          });
        } catch (notifyErr) {
          console.error(
            "Failed to send agent limit notification email:",
            notifyErr,
          );
        }
        continue;
      }
      throw err;
    }

    let taskDescription = `## Email from: ${user.email}\n`;
    taskDescription += `**Subject**: ${subject}\n\n`;
    taskDescription += pending.body;

    if (pending.attachments_json) {
      try {
        const attachments = JSON.parse(pending.attachments_json);
        if (attachments.length > 0) {
          taskDescription += "\n\n## Attachments\n";
          for (const att of attachments) {
            if (att.textContent) {
              taskDescription +=
                `\n### ${att.name} (${att.type})\n\`\`\`\n${att.textContent}\n\`\`\`\n`;
            } else {
              taskDescription +=
                `\n### ${att.name} (${att.type}, ${att.size} bytes) — binary file\n`;
            }
          }
        }
      } catch { /* ignore malformed JSON */ }
    }

    console.log(
      `🚀 Dispatching pending email for agent ${agent.agent_name}: "${subject}"...`,
    );
    const result = await dispatchSandboxTask(
      user,
      agent,
      { title: subject, description: taskDescription, context: user.email },
      { type: "email" },
      BASE_URL,
    );
    console.log(
      `📋 Pending email queued: execution=${result.executionId} sandbox=${result.sandboxId}`,
    );
  }

  await deletePendingEmails(user.id);
  console.log(
    `🧹 Cleared ${pendingEmails.length} pending email(s) for ${user.email}`,
  );
}

async function processScheduleRequest(
  userId: number,
  agentId: number,
  schedule: ScheduleRequest,
) {
  const parsed = await parseSchedule(schedule.schedule);
  await addScheduledTask({
    userId,
    title: schedule.title,
    description: schedule.description,
    nextRunAt: parsed.nextRunAt,
    scheduleDescription: schedule.schedule,
    isRecurring: schedule.is_recurring,
    agentId,
  });
}

async function processScheduleManageRequest(
  userId: number,
  agentId: number,
  manage: ScheduleManageRequest,
) {
  if (manage.action === "cancel") {
    const count = await cancelScheduledTaskByTitle(
      userId,
      agentId,
      manage.title,
    );
    console.log(
      `🗑️ Cancelled ${count} scheduled task(s) matching "${manage.title}"`,
    );
  } else if (manage.action === "reschedule") {
    if (!manage.new_schedule) {
      console.warn(
        `⚠️ Schedule manage "reschedule" for "${manage.title}" is missing new_schedule, skipping`,
      );
      return;
    }
    const parsed = await parseSchedule(manage.new_schedule);
    const updated = await updateScheduledTaskByTitle(
      userId,
      agentId,
      manage.title,
      parsed.nextRunAt,
      manage.new_schedule,
      manage.new_is_recurring,
    );
    console.log(
      `🔄 Rescheduled "${manage.title}" → ${manage.new_schedule}: ${
        updated ? "success" : "not found"
      }`,
    );
  } else {
    console.warn(
      `⚠️ Unknown schedule manage action: "${manage.action}" for "${manage.title}"`,
    );
  }
}

// ============ SANDBOX CALLBACK HANDLER ============

/**
 * Directive returned to the worker via the callback HTTP response.
 * `proceed: false` tells the worker to abort the in-flight execution and
 * discard the queue file (used to prevent duplicate runs of an execution
 * that has already been finalized in the DB). Most callbacks return undefined,
 * which the HTTP layer treats as `{ proceed: true }`.
 */
export interface SandboxCallbackDirective {
  proceed: boolean;
  reason?: string;
}

/**
 * Handle callbacks from the queue-worker running inside a sandbox.
 * Called by POST /internal/sandbox-callback in main.ts. Most paths return
 * `void` (the HTTP layer treats this as `{ proceed: true }`); the
 * `execution_started` path may return `{ proceed: false }` to refuse a
 * recovered queue item whose execution row is already terminal.
 */
export async function handleSandboxCallback(
  payload: SandboxCallbackPayload,
): Promise<SandboxCallbackDirective | void> {
  const nowIso = new Date().toISOString();

  // --- Worker lifecycle events ---

  if (payload.event === "worker_started") {
    console.log(
      `🔔 Worker started: agent=${payload.agentId} sandbox=${payload.sandboxId} pid=${payload.pid}`,
    );
    await updateAgentWorkerState(payload.agentId, {
      sandboxId: payload.sandboxId,
      workerPid: payload.pid ?? null,
      workerStatus: "running",
      workerSessionId: payload.workerSessionId ?? null,
      workerStartedAt: nowIso,
      workerLastHeartbeatAt: nowIso,
    });
    return;
  }

  if (payload.event === "worker_heartbeat") {
    await updateAgentWorkerState(payload.agentId, {
      sandboxId: payload.sandboxId,
      workerPid: payload.pid ?? null,
      workerStatus: "running",
      workerSessionId: payload.workerSessionId ?? null,
      workerLastHeartbeatAt: nowIso,
    });
    // Extend sandbox timeout on each heartbeat to keep it alive while worker is active
    await extendSandboxTimeoutById(payload.sandboxId);
    return;
  }

  if (payload.event === "worker_stopped") {
    console.log(
      `🔔 Worker stopped: agent=${payload.agentId} sandbox=${payload.sandboxId} reason=${payload.reason}`,
    );
    await clearAgentWorkerState(payload.agentId);
    try {
      await closeAgentWorkerSandbox(payload.agentId, payload.sandboxId);
    } catch (err) {
      console.error(
        `⚠️ Failed to close worker sandbox on stop: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return;
  }

  // --- Execution events (require executionId) ---

  if (!payload.executionId) {
    console.warn(
      `⚠️ Callback event "${payload.event}" missing executionId, ignoring`,
    );
    return;
  }

  const executionId = payload.executionId;

  // Update worker heartbeat on any execution event
  await updateAgentWorkerState(payload.agentId, {
    sandboxId: payload.sandboxId,
    workerStatus: "running",
    workerSessionId: payload.workerSessionId ?? null,
    workerLastHeartbeatAt: nowIso,
  });

  if (payload.event === "execution_started") {
    // Belt-and-braces guard: the worker is about to run an agent cycle for
    // this execution. If the DB row is already terminal (recovered queue
    // file slipped past Step-1 cleanup, or the worker is replaying an old
    // file after a crash), tell it to abort. The recovery path also drops
    // such files, but a stale on-disk file could exist before that runs.
    const existing = await getSandboxExecutionById(executionId);
    if (existing) {
      const status = existing.status as string;
      if (
        status === "success" || status === "failure" || status === "timeout"
      ) {
        console.log(
          `🛑 Refusing execution_started for ${executionId} — already terminal (status=${status}). Worker will discard queue file.`,
        );
        return { proceed: false, reason: `already_${status}` };
      }
    } else {
      console.warn(
        `🛑 Refusing execution_started for ${executionId} — execution row not found. Worker will discard queue file.`,
      );
      return { proceed: false, reason: "execution_not_found" };
    }
    const diagParts = [
      `🔔 Execution started: id=${executionId} agent=${payload.agentId}`,
    ];
    if (payload.callbackConfigured != null) {
      diagParts.push(
        `callbackConfigured=${payload.callbackConfigured} timeoutS=${payload.executionTimeoutS} maxTurns=${payload.maxTurns}`,
      );
    }
    console.log(diagParts.join(" "));
    await updateExecutionLiveState(executionId, {
      status: "running",
      logOutput: payload.logChunk ?? "",
    });
    await updateExecutionSandboxId(executionId, payload.sandboxId);
    // Extend sandbox timeout to 10m from now; re-extended on each heartbeat
    await extendSandboxTimeoutById(payload.sandboxId);
    return;
  }

  if (payload.event === "execution_log") {
    await appendExecutionLog(
      executionId,
      payload.logChunk ?? "",
      "running",
    );
    return;
  }

  // --- Terminal execution events ---

  if (
    payload.event !== "execution_completed" &&
    payload.event !== "execution_failed"
  ) {
    console.warn(`⚠️ Unknown callback event: "${payload.event}"`);
    return;
  }

  // Lookup execution details (includes agent_name, agent_address, user_email via joins)
  const execution = await getSandboxExecutionById(executionId);
  if (!execution) {
    console.error(`❌ Execution ${executionId} not found for callback`);
    return;
  }

  // Guard: skip if execution is already terminal
  const currentStatus = execution.status as string;
  if (
    currentStatus === "success" ||
    currentStatus === "failure" ||
    currentStatus === "timeout"
  ) {
    console.log(
      `⏭️ Ignoring terminal callback for execution ${executionId} (status=${currentStatus})`,
    );
    return;
  }

  const stopReason = payload.stopReason ??
    (payload.event === "execution_completed" ? "completed" : "error");
  const finalStatus: "success" | "failure" | "timeout" =
    payload.status === "success"
      ? "success"
      : stopReason === "timeout"
      ? "timeout"
      : "failure";

  // Build final log output
  const existingLog = (execution.log_output as string) ?? "";
  const finalLog = `${existingLog}${payload.logChunk ?? ""}`;

  await completeSandboxExecution(executionId, {
    status: finalStatus,
    turns: payload.turns,
    costUsd: payload.costUsd,
    inputTokens: payload.inputTokens,
    outputTokens: payload.outputTokens,
    cacheReadInputTokens: payload.cacheReadInputTokens,
    cacheCreationInputTokens: payload.cacheCreationInputTokens,
    elapsedMs: payload.elapsedMs,
    errorMessage: payload.error,
    logOutput: finalLog,
    stopReason,
  });

  const cacheRead = payload.cacheReadInputTokens ?? 0;
  const cacheCreate = payload.cacheCreationInputTokens ?? 0;
  const freshInput = payload.inputTokens ?? 0;
  const totalInputish = freshInput + cacheRead + cacheCreate;
  const hitPct = totalInputish > 0
    ? Math.round((cacheRead / totalInputish) * 100)
    : 0;
  console.log(
    `📊 Execution ${executionId} completed: status=${finalStatus} turns=${
      payload.turns ?? 0
    } cost=$${
      payload.costUsd?.toFixed(4) ?? "unknown"
    } elapsed=${payload.elapsedMs}ms tokens=(in=${freshInput} out=${
      payload.outputTokens ?? 0
    } cache_read=${cacheRead} cache_write=${cacheCreate} hit=${hitPct}%)`,
  );

  // --- Handle scheduled task finalization ---

  const triggerType = (execution.trigger_type as string) ?? payload.triggerType;
  const triggerId = (execution.trigger_id as string) ?? payload.triggerId;
  let isScheduledRecurring = false;

  if (triggerType === "scheduled_task" && triggerId) {
    const scheduledTaskId = /^\d+$/.test(triggerId)
      ? Number(triggerId)
      : payload.scheduledTaskId;
    if (scheduledTaskId) {
      try {
        const task = await getScheduledTaskById(scheduledTaskId);
        if (task) {
          isScheduledRecurring = !!task.is_recurring;
          if (finalStatus === "success") {
            await updateScheduledTaskStatus(scheduledTaskId, "completed");
          } else {
            await updateScheduledTaskStatus(scheduledTaskId, "failed");
          }
          // Reschedule recurring tasks (even on failure)
          if (task.is_recurring && task.schedule_description) {
            const ts = new Date().toISOString();
            try {
              const nextRunAt = await getNextRecurrence(
                task.schedule_description,
              );
              await rescheduleTask(scheduledTaskId, nextRunAt);
              const line = `[${ts}] [reschedule] task=${scheduledTaskId} ` +
                `schedule="${task.schedule_description}" ` +
                `prev_next_run_at=${task.next_run_at} ` +
                `new_next_run_at=${nextRunAt}\n`;
              console.log(
                `🔄 Recurring task ${scheduledTaskId} rescheduled for ${nextRunAt} ` +
                  `(schedule="${task.schedule_description}", prev=${task.next_run_at})`,
              );
              await appendExecutionLog(executionId, line);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(
                `Failed to reschedule task ${scheduledTaskId}: ${msg}`,
              );
              await appendExecutionLog(
                executionId,
                `[${ts}] [reschedule_error] task=${scheduledTaskId} ` +
                  `schedule="${task.schedule_description}": ${msg}\n`,
              );
            }
          }
        }
      } catch (err) {
        console.error(
          `Failed to finalize scheduled task ${scheduledTaskId}:`,
          err,
        );
      }
    }
  }

  // --- Process schedule requests from agent ---

  const userId = execution.user_id as number;
  const agentId = payload.agentId;

  if (payload.scheduleRequests && payload.scheduleRequests.length > 0) {
    console.log(
      `⏰ Processing ${payload.scheduleRequests.length} schedule request(s) from execution ${executionId}`,
    );
    for (const schedule of payload.scheduleRequests) {
      try {
        await processScheduleRequest(userId, agentId, schedule);
        console.log(`⏰ Scheduled: "${schedule.title}" → ${schedule.schedule}`);
      } catch (err) {
        console.error(`Failed to schedule "${schedule.title}":`, err);
      }
    }
  }

  // --- Process schedule management requests ---

  if (payload.scheduleManages && payload.scheduleManages.length > 0) {
    console.log(
      `🔧 Processing ${payload.scheduleManages.length} schedule management action(s) from execution ${executionId}`,
    );
    for (const manage of payload.scheduleManages) {
      try {
        await processScheduleManageRequest(userId, agentId, manage);
      } catch (err) {
        console.error(
          `Failed to process schedule management "${manage.title}":`,
          err,
        );
      }
    }
  }

  // --- Send failure/timeout notification emails ---

  if (finalStatus !== "success") {
    // Send failure notification for email, voice, admin (retries), and scheduled_task triggers
    if (
      triggerType === "scheduled_task" || triggerType === "email" ||
      triggerType === "voice" || triggerType === "admin"
    ) {
      const userEmail = execution.user_email as string;
      const agentAddress = (execution.agent_address as string) ||
        AGENT_EMAIL;
      const agentName = (execution.agent_name as string) || "Agent";
      const taskTitle = (execution.task_title as string) || "Your task";
      const statusLabel = finalStatus === "timeout" ? "timed out" : "failed";

      const nextSteps: string[] = [];
      if (triggerType === "email" || triggerType === "voice") {
        nextSteps.push(
          "Reply to this email to try again",
        );
      }
      nextSteps.push("Check the execution log on your dashboard for details");

      const errorEmail = buildErrorEmail({
        headline: finalStatus === "timeout"
          ? `Task timed out: ${taskTitle}`
          : `Task failed: ${taskTitle}`,
        taskTitle,
        errorType: finalStatus === "timeout" ? "timeout" : "failure",
        details: finalStatus === "timeout"
          ? `Your task "${taskTitle}" timed out before it could finish.${
            payload.error ? ` ${payload.error}` : ""
          }`
          : `An error occurred while working on "${taskTitle}":\n\n${
            payload.error || "Unknown error"
          }`,
        executionId,
        metrics: {
          turns: payload.turns,
          costUsd: payload.costUsd,
          elapsedMs: payload.elapsedMs,
        },
        nextSteps,
        isRecurring: isScheduledRecurring,
        dashboardUrl: `${BASE_URL}/execution/${executionId}`,
      });

      try {
        await sendEmail({
          from: `${agentName} <${agentAddress}>`,
          to: userEmail,
          subject: `Task ${statusLabel}: ${taskTitle}`,
          replyTo: agentAddress,
          text: errorEmail.text,
          html: errorEmail.html,
        });
      } catch (notifyErr) {
        console.error(
          `📧 Failed to send ${finalStatus} notification for execution ${executionId} to ${userEmail}:`,
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        );
      }
    }
    return;
  }

  const outboxResponses = payload.outboxResponses ?? [];
  if (outboxResponses.length === 0) return;

  const userEmail = execution.user_email as string;
  const agentAddress = (execution.agent_address as string) || AGENT_EMAIL;
  const agentName = (execution.agent_name as string) || "Agent";
  const fromAddr = `${agentName} <${agentAddress}>`;
  const currentSubject = (execution.task_title as string) || "Your message";

  console.log(
    `📤 Sending ${outboxResponses.length} reply(ies) for execution ${executionId}`,
  );

  for (const outboxResp of outboxResponses) {
    const recipientEmail = outboxResp.senderEmail || userEmail;
    const replySubject = outboxResp.subject
      ? `Re: ${outboxResp.subject}`
      : `Re: ${currentSubject}`;

    try {
      const htmlBody = await marked.parse(outboxResp.response);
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
</body></html>`;

      const emailOpts: Parameters<typeof sendEmail>[0] = {
        from: fromAddr,
        to: recipientEmail,
        subject: replySubject,
        text: outboxResp.response,
        html: htmlWrapped,
        replyTo: agentAddress,
      };

      // Add threading headers if this is a reply to the triggering email
      const isOriginalSender = recipientEmail === userEmail;
      if (isOriginalSender && triggerId) {
        const sanitizedMessageId = triggerId.replace(/[\r\n]+/g, "");
        if (sanitizedMessageId) {
          emailOpts.headers = {
            "In-Reply-To": sanitizedMessageId,
            References: sanitizedMessageId,
          };
        }
      }

      // Attach files if any
      if (
        payload.fileAttachments && payload.fileAttachments.length > 0 &&
        isOriginalSender
      ) {
        emailOpts.attachments = payload.fileAttachments.map(
          (file: FileAttachment) => ({
            content: file.content,
            filename: file.filename,
            type: file.mimeType,
          }),
        );
        console.log(
          `📎 Attaching ${emailOpts.attachments.length} file(s): ${
            emailOpts.attachments.map((a) => a.filename).join(", ")
          }`,
        );
      }

      await sendEmail(emailOpts);
      console.log(
        `📤 Reply sent from ${agentAddress} to ${recipientEmail} for execution ${executionId}`,
      );
    } catch (error) {
      console.error(
        `Failed to send reply for execution ${executionId}:`,
        error,
      );
    }
  }
}
