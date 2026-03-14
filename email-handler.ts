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
  initDatabase,
  getOrCreateUserV2,
  getOrCreateAgent,
  AgentLimitError,
  getUserAgents,
  addScheduledTask,
  cancelScheduledTaskByTitle,
  updateScheduledTaskByTitle,
  storePendingEmail,
  tryCreateVerificationToken,
  getPendingEmails,
  deletePendingEmails,
  claimEmailProcessing,
  checkEmailRateLimit,
  checkDailySpendLimit,
  countPendingEmails,
  extractEmail,
  type UserV2,
  type AgentV2,
} from "./db/schema.ts";
import { sendEmail, type InboundEmail } from "./lib/email.ts";
import { isBlockedSender, isAutomatedEmail } from "./lib/email-filter.ts";
import {
  executeSandboxTask,
  type ScheduleRequest,
  type ScheduleManageRequest,
  type FileAttachment,
} from "./lib/sandbox-orchestrator.ts";
import { type InboundAttachment } from "./lib/email.ts";
import { parseSchedule } from "./lib/scheduler.ts";

const AGENT_EMAIL = "agent@emaila.gent";
const BASE_URL = Deno.env.get("BASE_URL") || "https://emaila.gent";

/** Threshold (0-1) at which to warn user about approaching spend limit. */
const SPEND_WARNING_THRESHOLD = 0.8;

/**
 * Build a spend warning notice if the user is approaching their daily limit.
 * Returns null if no warning is needed.
 */
function buildSpendWarning(spent: number, limit: number): { text: string; html: string } | null {
  if (limit <= 0) return null; // no limit set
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

/**
 * Resolve which @emaila.gent agent address was targeted.
 * Picks the first @emaila.gent address from the To: header.
 */
function resolveAgentAddress(toAddresses: string[]): string {
  if (!toAddresses || toAddresses.length === 0) return AGENT_EMAIL;
  for (const addr of toAddresses) {
    const bare = extractEmail(addr);
    if (bare.endsWith("@emaila.gent")) return bare;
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
        taskDescription += `\n### ${file.name} (${file.type}, ${file.size} bytes) — content unavailable\n`;
        continue;
      }
      // Resend inbound attachments come as base64, try to decode text
      try {
        const textContent = atob(file.content);
        if (textContent && textContent.length > 0 && isPrintable(textContent)) {
          const truncated = textContent.length > 10000
            ? textContent.slice(0, 10000) + "\n\n[...truncated...]"
            : textContent;
          taskDescription += `\n### ${file.name} (${file.type})\n\`\`\`\n${truncated}\n\`\`\`\n`;
        } else {
          taskDescription += `\n### ${file.name} (${file.type}, ${file.size} bytes) — binary file, saved to sandbox\n`;
        }
      } catch {
        taskDescription += `\n### ${file.name} (${file.type}, ${file.size} bytes) — could not read content\n`;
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
    if ((code >= 32 && code < 127) || code === 9 || code === 10 || code === 13) printable++;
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
        textContent: isPrintable(textContent) ? textContent.slice(0, 10000) : null,
      };
    } catch {
      return { name: file.name, type: file.type, size: file.size, textContent: null };
    }
  });
  return JSON.stringify(attachments);
}

// ============ VERIFICATION EMAIL ============

async function sendVerificationEmail(user: UserV2, token: string, isFirstEmail: boolean) {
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
</body></html>`,
    });
  } else {
    await sendEmail({
      to: user.email,
      subject: "emaila.gent — please verify to process your emails",
      replyTo: AGENT_EMAIL,
      text: `Hi! I've saved your email, but I still need you to verify your email address before I can process anything.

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

// ============ MAIN HANDLER ============

export async function handleInboundEmail(email: InboundEmail) {
  console.log(`📧 Email received from: ${email.from}, to: ${email.to?.join(", ")}, subject: ${email.subject}`);

  // Guard against self-send loops
  if (email.from.includes("@emaila.gent")) {
    console.log("🚫 Ignoring email from @emaila.gent (self-send loop prevention)");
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
    console.log(`🚫 Automated email blocked from ${email.from} (${headerCheck.reason})`);
    return;
  }

  // Deduplication
  const fingerprint = emailFingerprint(email);
  const shouldProcess = await claimEmailProcessing(fingerprint);
  if (!shouldProcess) {
    console.log(`🔁 Duplicate email detected (fingerprint: ${fingerprint}), skipping`);
    return;
  }
  console.log(`🆔 Email fingerprint: ${fingerprint} (first seen, processing)`);

  await initDatabase();

  // Resolve which agent was targeted from the To: address
  const agentAddress = resolveAgentAddress(email.to);
  console.log(`🤖 Target agent address: ${agentAddress}`);

  // 1. Get or create user
  const { user, isNew } = await getOrCreateUserV2(email.from);
  console.log(`👤 User: ${user.email} (id: ${user.id}, status: ${user.status}, isNew: ${isNew})`);

  // 2. Check if user needs verification
  if (user.status === "pending_verification") {
    console.log(`🔒 User is unverified — storing email and sending ${isNew ? "welcome" : "reminder"} verification email`);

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
      console.log(`🚫 Pending email cap reached for ${user.email} (${pendingCount} stored), not storing`);
    }

    // Atomically create verification token with 10-min cooldown — always attempt
    // even when pending cap is reached, so users can still get verification links
    const token = await tryCreateVerificationToken(user.id);
    if (!token) {
      console.log(`🚦 Verification email rate limited for ${user.email} (sent one recently)`);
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
      console.log(`🚫 Agent limit reached for user ${user.email}, sending rejection email`);
      try {
        const existingAgents = await getUserAgents(user.id);
        const agentList = existingAgents.map((a) => `  • ${a.agent_name} (${a.agent_address})`).join("\n");
        await sendEmail({
          to: user.email,
          subject: `Re: ${email.subject || "Your message"}`,
          text: `Hi! You've reached the maximum of ${err.limit} email agents.\n\nYour current agents:\n${agentList}\n\nPlease email one of your existing agents instead. Each agent has its own memory, tasks, and personality — so they're ready to help!\n\nIf you need to free up a slot, visit your dashboard to manage your agents.`,
          replyTo: AGENT_EMAIL,
        });
      } catch (notifyErr) {
        console.error("Failed to send agent limit rejection email:", notifyErr);
      }
      return;
    }
    throw err;
  }
  console.log(`🤖 Agent: ${agent.agent_name} (id: ${agent.id}, address: ${agent.agent_address})`);
  await processVerifiedEmail(user, agent, email);
}

async function processVerifiedEmail(user: UserV2, agent: AgentV2, email: InboundEmail) {
  const subject = email.subject || "Your message";

  // Rate limit: per-user limit (default 50/hour)
  const rateLimit = await checkEmailRateLimit(user.id, user.rate_limit_per_hour);
  if (!rateLimit.allowed) {
    console.log(`🚦 Rate limit exceeded for ${user.email} (${rateLimit.count} emails in last hour)`);
    try {
      await sendEmail({
        from: agentFromAddress(agent.agent_name, agent.agent_address),
        to: user.email,
        subject: `Re: ${subject}`,
        replyTo: agent.agent_address,
        text: "I've received your message but I'm at capacity right now. Please try again in a bit.",
        html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <p>I've received your message but I'm at capacity right now. Please try again in a bit.</p>
</body></html>`,
      });
    } catch (err) {
      console.error("Failed to send rate limit notification:", err);
    }
    return;
  }

  // Daily spend limit check
  const spendCheck = await checkDailySpendLimit(user.id, user.daily_spend_limit_usd);
  if (!spendCheck.allowed) {
    console.log(`💰 Daily spend limit exceeded for ${user.email} ($${spendCheck.spent.toFixed(4)} spent, limit: $${spendCheck.limit})`);
    try {
      await sendEmail({
        from: agentFromAddress(agent.agent_name, agent.agent_address),
        to: user.email,
        subject: `Re: ${subject}`,
        replyTo: agent.agent_address,
        text: `I've reached the daily spend limit of $${spendCheck.limit.toFixed(2)} (spent $${spendCheck.spent.toFixed(2)} in the last 24 hours). Please try again later.`,
        html: `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <p>I've reached the daily spend limit of <strong>$${spendCheck.limit.toFixed(2)}</strong> (spent $${spendCheck.spent.toFixed(2)} in the last 24 hours). Please try again later.</p>
</body></html>`,
      });
    } catch (err) {
      console.error("Failed to send daily spend limit notification:", err);
    }
    return;
  }

  const taskDescription = buildTaskDescription(email);

  // Pass raw attachment data so the sandbox orchestrator can write them as files
  const inboundAttachments = email.attachments?.filter((att) => att.content) ?? [];

  console.log(`🚀 Launching sandbox for agent ${agent.agent_name} (${agent.agent_address})...`);
  const result = await executeSandboxTask(
    user,
    agent,
    { title: subject, description: taskDescription, inboundAttachments },
    { type: "email" },
  );

  console.log(`📊 Sandbox result: success=${result.success}, turns=${result.turns}, elapsed=${result.elapsedMs}ms, cost=$${result.costUsd?.toFixed(4) ?? "unknown"}`);

  // Process schedule requests
  if (result.schedules.length > 0) {
    console.log(`⏰ Agent requested ${result.schedules.length} schedule(s)`);
    for (const schedule of result.schedules) {
      try {
        await processScheduleRequest(user.id, agent.id, schedule);
        console.log(`⏰ Scheduled: "${schedule.title}" → ${schedule.schedule}`);
      } catch (err) {
        console.error(`Failed to schedule "${schedule.title}":`, err);
      }
    }
  }

  // Process schedule management requests (cancel/reschedule)
  if (result.scheduleManages.length > 0) {
    console.log(`🔧 Agent requested ${result.scheduleManages.length} schedule management action(s)`);
    for (const manage of result.scheduleManages) {
      try {
        await processScheduleManageRequest(user.id, agent.id, manage);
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

  // Send reply email — FROM the specific agent address
  const fromAddr = agentFromAddress(agent.agent_name, agent.agent_address);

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
        subject: `Re: ${subject}`,
        text: result.response + (spendWarning ? spendWarning.text : ""),
        html: htmlWrapped,
        replyTo: agent.agent_address,
      };

      // Add threading headers so email clients group the conversation
      if (email.messageId) {
        // Sanitize to prevent header injection (strip CR/LF)
        const sanitizedMessageId = email.messageId.replace(/[\r\n]+/g, "");
        if (sanitizedMessageId) {
          emailOpts.headers = {
            "In-Reply-To": sanitizedMessageId,
            "References": sanitizedMessageId,
          };
        }
      }

      if (result.fileAttachments.length > 0) {
        emailOpts.attachments = result.fileAttachments.map((file: FileAttachment) => ({
          content: file.content,
          filename: file.filename,
          type: file.mimeType,
        }));
        console.log(`📎 Attaching ${emailOpts.attachments.length} file(s): ${emailOpts.attachments.map((a) => a.filename).join(", ")}`);
      }

      await sendEmail(emailOpts);
      console.log(`📤 Reply sent from ${agent.agent_address} to ${user.email} (text + html${result.fileAttachments.length > 0 ? ` + ${result.fileAttachments.length} attachment(s)` : ""})`);
    } catch (error) {
      console.error("Failed to send reply:", error);
    }
  }

  console.log("✅ Email processing complete");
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

  console.log(`📬 Processing ${pendingEmails.length} pending email(s) for ${user.email}`);

  for (const pending of pendingEmails) {
    const subject = pending.subject || "Your message";
    const agentAddress = pending.agent_address || AGENT_EMAIL;

    // Resolve/create the agent for this pending email
    let agent: AgentV2;
    try {
      ({ agent } = await getOrCreateAgent(user.id, agentAddress));
    } catch (err) {
      if (err instanceof AgentLimitError) {
        console.log(`🚫 Agent limit reached while replaying pending email to ${agentAddress} for user ${user.email}, skipping`);
        try {
          const existingAgents = await getUserAgents(user.id);
          const agentList = existingAgents.map((a) => `  • ${a.agent_name} (${a.agent_address})`).join("\n");
          await sendEmail({
            to: user.email,
            subject: `Re: ${subject}`,
            text: `Hi! You've reached the maximum of ${err.limit} email agents, so I couldn't create an agent at ${agentAddress}.\n\nYour current agents:\n${agentList}\n\nPlease email one of your existing agents instead.`,
            replyTo: AGENT_EMAIL,
          });
        } catch (notifyErr) {
          console.error("Failed to send agent limit notification email:", notifyErr);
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
              taskDescription += `\n### ${att.name} (${att.type})\n\`\`\`\n${att.textContent}\n\`\`\`\n`;
            } else {
              taskDescription += `\n### ${att.name} (${att.type}, ${att.size} bytes) — binary file\n`;
            }
          }
        }
      } catch { /* ignore malformed JSON */ }
    }

    console.log(`🚀 Processing pending email for agent ${agent.agent_name}: "${subject}"...`);
    const result = await executeSandboxTask(
      user,
      agent,
      { title: subject, description: taskDescription },
      { type: "email" },
    );

    console.log(`📊 Pending email result: success=${result.success}, turns=${result.turns}`);

    if (result.schedules.length > 0) {
      for (const schedule of result.schedules) {
        try { await processScheduleRequest(user.id, agent.id, schedule); } catch (err) { console.error(`Failed to schedule "${schedule.title}":`, err); }
      }
    }

    if (result.scheduleManages.length > 0) {
      for (const manage of result.scheduleManages) {
        try { await processScheduleManageRequest(user.id, agent.id, manage); } catch (err) { console.error(`Failed to process schedule management "${manage.title}":`, err); }
      }
    }

    const fromAddr = agentFromAddress(agent.agent_name, agent.agent_address);

    if (result.response) {
      try {
        const htmlBody = await marked.parse(result.response);
        const htmlWrapped = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 680px; margin: 0 auto; padding: 16px;">
<style>pre { background: #f4f4f4; padding: 12px; border-radius: 6px; overflow-x: auto; } code { background: #f4f4f4; padding: 2px 5px; border-radius: 3px; } pre code { background: none; padding: 0; } blockquote { border-left: 3px solid #ccc; margin-left: 0; padding-left: 12px; color: #666; } a { color: #0066cc; }</style>
${htmlBody}
</body></html>`;

        await sendEmail({
          from: fromAddr,
          to: user.email,
          subject: `Re: ${subject}`,
          text: result.response,
          html: htmlWrapped,
          replyTo: agent.agent_address,
        });
        console.log(`📤 Pending email reply sent from ${agent.agent_address} for "${subject}"`);
      } catch (error) {
        console.error("Failed to send pending email reply:", error);
      }
    }
  }

  await deletePendingEmails(user.id);
  console.log(`🧹 Cleared ${pendingEmails.length} pending email(s) for ${user.email}`);
}

async function processScheduleRequest(userId: number, agentId: number, schedule: ScheduleRequest) {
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

async function processScheduleManageRequest(userId: number, agentId: number, manage: ScheduleManageRequest) {
  if (manage.action === "cancel") {
    const count = await cancelScheduledTaskByTitle(userId, agentId, manage.title);
    console.log(`🗑️ Cancelled ${count} scheduled task(s) matching "${manage.title}"`);
  } else if (manage.action === "reschedule") {
    if (!manage.new_schedule) {
      console.warn(`⚠️ Schedule manage "reschedule" for "${manage.title}" is missing new_schedule, skipping`);
      return;
    }
    const parsed = await parseSchedule(manage.new_schedule);
    const updated = await updateScheduledTaskByTitle(
      userId, agentId, manage.title,
      parsed.nextRunAt, manage.new_schedule, manage.new_is_recurring,
    );
    console.log(`🔄 Rescheduled "${manage.title}" → ${manage.new_schedule}: ${updated ? "success" : "not found"}`);
  } else {
    console.warn(`⚠️ Unknown schedule manage action: "${manage.action}" for "${manage.title}"`);
  }
}
