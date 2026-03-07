/**
 * Email Handler v2 — Sandbox-based architecture with email verification.
 *
 * When an email arrives:
 * 1. Identify/create the user from the sender's email
 * 2. If the user is NEW (pending_verification):
 *    a. Store their email in `pending_emails`
 *    b. Send a verification email with a magic link + welcome instructions
 *    c. Stop processing — their email will be forwarded after they verify
 * 3. If the user is UNVERIFIED (pending_verification, not first email):
 *    a. Store the email in `pending_emails`
 *    b. Send a gentle nudge to verify
 *    c. Stop processing
 * 4. If the user is VERIFIED:
 *    a. Write the email to the sandbox inbox
 *    b. Boot a sandbox and run agent-loop.mjs
 *    c. Read the agent's response from the outbox
 *    d. Process any schedule requests
 *    e. Email the response back
 */

import { email as sendEmail } from "https://esm.town/v/std/email";
import { sqlite } from "https://esm.town/v/std/sqlite/main.ts";
import { marked } from "npm:marked@15";
import {
  initDatabaseV2,
  getOrCreateUserV2,
  addScheduledTask,
  storePendingEmail,
  createEmailVerificationToken,
  type UserV2,
} from "./db/schema-v2.ts";
import {
  executeSandboxTask,
  type ScheduleRequest,
  type FileAttachment,
} from "./lib/sandbox-orchestrator.ts";
import { parseSchedule } from "./lib/scheduler.ts";

// Email type from Val Town (with attachments)
interface Email {
  from: string;
  to: string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  attachments: {
    name: string;
    type: string;
    size: number;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }[];
}

/**
 * Generate a fingerprint for deduplication.
 * Uses sender + subject + body prefix + timestamp (rounded to 60s window).
 */
function emailFingerprint(email: Email): string {
  const bodySnippet = (email.text || email.html || "").slice(0, 200);
  const raw = `${email.from}|${email.subject || ""}|${bodySnippet}`;
  // Simple hash — we don't need crypto-strength, just uniqueness
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return `email-${Math.abs(hash).toString(36)}`;
}

/**
 * Ensure the dedup table exists and check/claim a fingerprint.
 * Returns true if this email should be processed (first time seen),
 * false if it's a duplicate.
 */
async function claimEmailProcessing(fingerprint: string): Promise<boolean> {
  await sqlite.execute(`
    CREATE TABLE IF NOT EXISTS email_dedup (
      fingerprint TEXT PRIMARY KEY,
      created_at TEXT DEFAULT (datetime('now')),
      status TEXT DEFAULT 'processing'
    )
  `);

  // Clean up old entries (older than 1 hour)
  await sqlite.execute(
    `DELETE FROM email_dedup WHERE created_at < datetime('now', '-1 hour')`,
  );

  // Try to insert — if fingerprint already exists, this is a duplicate
  try {
    await sqlite.execute({
      sql: `INSERT INTO email_dedup (fingerprint) VALUES (?)`,
      args: [fingerprint],
    });
    return true; // We claimed it
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.includes("UNIQUE") || errMsg.includes("constraint")) {
      return false; // Duplicate
    }
    // Some other error — let it through to be safe
    console.warn(`⚠️ Dedup check error (allowing processing): ${errMsg}`);
    return true;
  }
}

/**
 * Build the task description from the email (shared between immediate processing
 * and stored pending emails).
 */
async function buildTaskDescription(email: Email): Promise<string> {
  const body = email.text || email.html || "(empty email)";
  const subject = email.subject || "Your message";

  let taskDescription = `## Email from: ${email.from}\n`;
  taskDescription += `**Subject**: ${subject}\n\n`;
  taskDescription += body;

  // Process text-readable attachments into the description
  if (email.attachments && email.attachments.length > 0) {
    console.log(`📎 Processing ${email.attachments.length} attachment(s)...`);
    taskDescription += "\n\n## Attachments\n";

    for (const file of email.attachments) {
      try {
        const textContent = await file.text();
        if (textContent && textContent.length > 0) {
          const truncated =
            textContent.length > 10000
              ? textContent.slice(0, 10000) + "\n\n[...truncated...]"
              : textContent;
          taskDescription += `\n### ${file.name} (${file.type})\n\`\`\`\n${truncated}\n\`\`\`\n`;
        } else {
          taskDescription += `\n### ${file.name} (${file.type}, ${file.size} bytes) — binary file, content not shown\n`;
        }
      } catch {
        taskDescription += `\n### ${file.name} (${file.type}, ${file.size} bytes) — could not read content\n`;
      }
    }
  }

  return taskDescription;
}

/**
 * Serialize attachments to JSON for storage in pending_emails.
 */
async function serializeAttachments(
  email: Email,
): Promise<string | undefined> {
  if (!email.attachments || email.attachments.length === 0) return undefined;

  const attachments = [];
  for (const file of email.attachments) {
    try {
      const textContent = await file.text();
      attachments.push({
        name: file.name,
        type: file.type,
        size: file.size,
        textContent: textContent?.slice(0, 10000) || null,
      });
    } catch {
      attachments.push({
        name: file.name,
        type: file.type,
        size: file.size,
        textContent: null,
      });
    }
  }
  return JSON.stringify(attachments);
}

// ============ VERIFICATION EMAIL ============

const VERIFY_BASE_URL = "https://memory-do.val.run";

async function sendVerificationEmail(
  user: UserV2,
  isFirstEmail: boolean,
) {
  const token = await createEmailVerificationToken(user.id);
  const verifyUrl = `${VERIFY_BASE_URL}/verify-email?token=${token}`;

  if (isFirstEmail) {
    // Welcome email with verification + instructions
    await sendEmail({
      to: user.email,
      subject: "Welcome to Email Agent — please verify your email",
      replyTo: "memory-do@valtown.email",
      text: `Welcome to Email Agent! 📧

Before I can process your emails, I need to verify that this is really you.

Click here to verify your email address:
${verifyUrl}

This link expires in 24 hours.

────────────────────────────

Once verified, here's what you can do — just send an email to memory-do@valtown.email:

📝 Remember things
   "I work at Acme Corp"
   "My friend Sarah is a designer"

✅ Manage tasks & reminders
   "Remind me Thursday to call the dentist"
   "Every Monday, summarize my active tasks"

🔍 Research & analysis
   "What's the latest news on WebAssembly?"
   "Summarize this article: [paste URL]"

💻 Run code & work with files
   Send code snippets, CSVs, or data — I can analyze them

🎨 Personalize me
   "Call me Paul"
   "Be more casual and use emojis"
   I'll remember your preferences across conversations.

Your first email has been saved and will be processed as soon as you verify.

— Email Agent`,
      html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 560px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">📧 Welcome to Email Agent!</h2>
  <p>Before I can process your emails, I need to verify that this is really you.</p>

  <div style="text-align: center; margin: 24px 0;">
    <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 1.05em;">Verify My Email Address</a>
  </div>

  <p style="color: #666; font-size: 0.9em;">This link expires in 24 hours.</p>

  <hr style="border: none; border-top: 1px solid #e5e5e5; margin: 24px 0;">

  <p>Once verified, here's what you can do — just send an email to <strong>memory-do@valtown.email</strong>:</p>

  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
    <tr><td style="padding: 8px 0; vertical-align: top; width: 30px;">📝</td><td style="padding: 8px 0;"><strong>Remember things</strong><br><span style="color: #666;">"I work at Acme Corp" · "My friend Sarah is a designer"</span></td></tr>
    <tr><td style="padding: 8px 0; vertical-align: top;">✅</td><td style="padding: 8px 0;"><strong>Manage tasks & reminders</strong><br><span style="color: #666;">"Remind me Thursday to call the dentist" · "Every Monday, summarize my tasks"</span></td></tr>
    <tr><td style="padding: 8px 0; vertical-align: top;">🔍</td><td style="padding: 8px 0;"><strong>Research & analysis</strong><br><span style="color: #666;">"What's the latest news on WebAssembly?"</span></td></tr>
    <tr><td style="padding: 8px 0; vertical-align: top;">💻</td><td style="padding: 8px 0;"><strong>Run code & work with files</strong><br><span style="color: #666;">Send code, CSVs, or data — I can analyze them</span></td></tr>
    <tr><td style="padding: 8px 0; vertical-align: top;">🎨</td><td style="padding: 8px 0;"><strong>Personalize me</strong><br><span style="color: #666;">"Call me Paul" · "Be more casual" — I remember your preferences</span></td></tr>
  </table>

  <p style="background: #f0f9ff; padding: 12px 16px; border-radius: 8px; border-left: 3px solid #2563eb;">
    <strong>Your first email has been saved</strong> and will be processed as soon as you verify. 🎉
  </p>
</body>
</html>`,
    });
  } else {
    // Gentle nudge — they've sent another email but haven't verified yet
    await sendEmail({
      to: user.email,
      subject: "Email Agent — please verify to process your emails",
      replyTo: "memory-do@valtown.email",
      text: `Hi! I've saved your email, but I still need you to verify your email address before I can process anything.

Click here to verify: ${verifyUrl}

This link expires in 24 hours. Once you verify, all your saved emails will be processed.

— Email Agent`,
      html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <h2 style="margin-top: 0;">📧 Email Agent</h2>
  <p>I've saved your email, but I still need you to verify your email address before I can process anything.</p>
  <div style="text-align: center; margin: 24px 0;">
    <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 600;">Verify My Email</a>
  </div>
  <p style="color: #666; font-size: 0.9em;">This link expires in 24 hours. Once you verify, all your saved emails will be processed. 🎉</p>
</body>
</html>`,
    });
  }
}

// ============ MAIN HANDLER ============

export default async function (email: Email) {
  console.log(
    `📧 Email received from: ${email.from}, subject: ${email.subject}`,
  );

  // Guard against self-send loops — ignore emails from Val Town addresses
  if (email.from.includes("@valtown.email")) {
    console.log(
      "🚫 Ignoring email from @valtown.email (self-send loop prevention)",
    );
    return;
  }

  // Deduplication — prevent the same email from being processed twice
  const fingerprint = emailFingerprint(email);
  const shouldProcess = await claimEmailProcessing(fingerprint);
  if (!shouldProcess) {
    console.log(
      `🔁 Duplicate email detected (fingerprint: ${fingerprint}), skipping`,
    );
    return;
  }
  console.log(
    `🆔 Email fingerprint: ${fingerprint} (first seen, processing)`,
  );

  await initDatabaseV2();

  // 1. Get or create user
  const senderEmail = email.from;
  const { user, isNew } = await getOrCreateUserV2(senderEmail);
  console.log(
    `👤 User: ${user.email} (id: ${user.id}, status: ${user.status}, isNew: ${isNew})`,
  );

  // 2. Check if user needs verification
  if (user.status === "pending_verification") {
    console.log(
      `🔒 User is unverified — storing email and sending ${isNew ? "welcome" : "reminder"} verification email`,
    );

    // Build and store the email body + attachments for later
    const body = email.text || email.html || "(empty email)";
    const attachmentsJson = await serializeAttachments(email);

    await storePendingEmail({
      userId: user.id,
      subject: email.subject,
      body,
      attachmentsJson,
    });

    // Send verification email
    try {
      await sendVerificationEmail(user, isNew);
      console.log(`📤 Verification email sent to ${user.email}`);
    } catch (err) {
      console.error("Failed to send verification email:", err);
    }

    return;
  }

  // 3. User is verified — process normally
  await processVerifiedEmail(user, email);
}

/**
 * Process an email for a verified user — the normal happy path.
 */
async function processVerifiedEmail(user: UserV2, email: Email) {
  const subject = email.subject || "Your message";
  const taskDescription = await buildTaskDescription(email);

  // Execute in the user's sandbox
  console.log("🚀 Launching sandbox for task execution...");
  const result = await executeSandboxTask(
    user,
    {
      title: subject,
      description: taskDescription,
    },
    { type: "email" },
  );

  console.log(
    `📊 Sandbox result: success=${result.success}, turns=${result.turns}, elapsed=${result.elapsedMs}ms, cost=$${result.costUsd?.toFixed(4) ?? "unknown"}`,
  );

  // Process schedule requests from the agent
  if (result.schedules.length > 0) {
    console.log(`⏰ Agent requested ${result.schedules.length} schedule(s)`);
    for (const schedule of result.schedules) {
      try {
        await processScheduleRequest(user.id, schedule);
        console.log(
          `⏰ Scheduled: "${schedule.title}" → ${schedule.schedule}`,
        );
      } catch (err) {
        console.error(`Failed to schedule "${schedule.title}":`, err);
      }
    }
  }

  // Send reply email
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
        subject: `Re: ${subject}`,
        text: result.response,
        html: htmlWrapped,
        replyTo: "memory-do@valtown.email",
      };

      // Attach files the agent created
      if (result.fileAttachments.length > 0) {
        const attachments = result.fileAttachments.map(
          (file: FileAttachment) => ({
            content: file.content,
            filename: file.filename,
            type: file.mimeType,
            disposition: "attachment" as const,
          }),
        );
        emailOpts.attachments = attachments;
        console.log(
          `📎 Attaching ${attachments.length} file(s): ${attachments.map((a: { filename: string }) => a.filename).join(", ")}`,
        );
      }

      await sendEmail(emailOpts as Parameters<typeof sendEmail>[0]);
      console.log(
        `📤 Reply sent to ${user.email} (text + html${result.fileAttachments.length > 0 ? ` + ${result.fileAttachments.length} attachment(s)` : ""})`,
      );
    } catch (error) {
      console.error("Failed to send reply:", error);
    }
  }

  console.log("✅ Email processing complete");
}

/**
 * Process pending emails for a user who just verified.
 * Called from main.ts after a successful email verification.
 * Replays all stored emails through the sandbox.
 */
export async function processPendingEmailsForUser(user: UserV2) {
  const { getPendingEmails, deletePendingEmails } = await import(
    "./db/schema-v2.ts"
  );
  const pendingEmails = await getPendingEmails(user.id);

  if (pendingEmails.length === 0) {
    console.log(`📭 No pending emails for user ${user.email}`);
    return;
  }

  console.log(
    `📬 Processing ${pendingEmails.length} pending email(s) for ${user.email}`,
  );

  // Process each pending email as a sandbox task
  for (const pending of pendingEmails) {
    const subject = pending.subject || "Your message";

    // Rebuild the task description from stored data
    let taskDescription = `## Email from: ${user.email}\n`;
    taskDescription += `**Subject**: ${subject}\n\n`;
    taskDescription += pending.body;

    // Re-attach attachment info if we stored it
    if (pending.attachments_json) {
      try {
        const attachments = JSON.parse(pending.attachments_json);
        if (attachments.length > 0) {
          taskDescription += "\n\n## Attachments\n";
          for (const att of attachments) {
            if (att.textContent) {
              taskDescription += `\n### ${att.name} (${att.type})\n\`\`\`\n${att.textContent}\n\`\`\`\n`;
            } else {
              taskDescription += `\n### ${att.name} (${att.type}, ${att.size} bytes) — binary file, content not shown\n`;
            }
          }
        }
      } catch {
        // Ignore malformed JSON
      }
    }

    console.log(`🚀 Processing pending email: "${subject}"...`);
    const result = await executeSandboxTask(
      user,
      { title: subject, description: taskDescription },
      { type: "email" },
    );

    console.log(
      `📊 Pending email result: success=${result.success}, turns=${result.turns}`,
    );

    // Process schedules
    if (result.schedules.length > 0) {
      for (const schedule of result.schedules) {
        try {
          await processScheduleRequest(user.id, schedule);
        } catch (err) {
          console.error(`Failed to schedule "${schedule.title}":`, err);
        }
      }
    }

    // Send reply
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
</style>
${htmlBody}
</body>
</html>`;

        await sendEmail({
          to: user.email,
          subject: `Re: ${subject}`,
          text: result.response,
          html: htmlWrapped,
          replyTo: "memory-do@valtown.email",
        });
        console.log(`📤 Pending email reply sent for "${subject}"`);
      } catch (error) {
        console.error("Failed to send pending email reply:", error);
      }
    }
  }

  // Clean up — all pending emails have been processed
  await deletePendingEmails(user.id);
  console.log(
    `🧹 Cleared ${pendingEmails.length} pending email(s) for ${user.email}`,
  );
}

/**
 * Process a schedule request from the sandbox agent.
 */
async function processScheduleRequest(
  userId: number,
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
  });
}
