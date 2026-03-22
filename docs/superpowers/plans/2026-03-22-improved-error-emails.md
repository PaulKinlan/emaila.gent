# Improved Error Emails Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send helpful, well-formatted error notification emails for ALL execution failure types (not just scheduled tasks), with rich context including execution details, dashboard links, and actionable suggestions.

**Architecture:** Extend the callback handler in `email-handler.ts` to send error emails for email-triggered and voice-triggered failures (currently only scheduled task failures get notifications). Extract a shared error email builder that produces both text and HTML with execution metadata, dashboard links, and contextual suggestions based on failure type. Also handle dispatch-time failures in `processVerifiedEmail()`.

**Tech Stack:** TypeScript, Resend API (via existing `sendEmail`), HTML email templates

---

## File Structure

- **Modify:** `email-handler.ts` — Add error emails for email/voice failures, improve scheduled task failure emails, add dispatch failure emails
- **Modify:** `task-runner.ts` — Improve scheduled task dispatch failure emails to use shared builder

No new files needed — changes are localized to the callback handler and dispatch error paths.

---

## Chunk 1: Error email for email/voice-triggered execution failures

### Task 1: Add failure notification for email-triggered executions in callback handler

**Files:**
- Modify: `email-handler.ts:1159-1182` (the `finalStatus !== "success"` block)

- [ ] **Step 1: Read the current failure handling block**

The current code at lines 1161-1182 only sends failure emails for `triggerType === "scheduled_task"`. We need to also send for `email` and `voice` trigger types.

- [ ] **Step 2: Extend the failure block to handle all trigger types**

Replace the block at lines 1161-1182 with code that sends error emails for all trigger types. The email should include:
- Original email subject (from `execution.task_title`)
- Error type (timeout vs failure)
- Error message (from `payload.error`)
- Execution stats (turns, cost, elapsed time)
- Link to execution detail page
- Contextual suggestion based on error type

```typescript
if (finalStatus !== "success") {
  const userEmail = execution.user_email as string;
  const agentAddress = (execution.agent_address as string) || AGENT_EMAIL;
  const agentName = (execution.agent_name as string) || "Agent";
  const taskTitle = (execution.task_title as string) || "Your message";
  const isTimeout = finalStatus === "timeout";
  const errorMessage = payload.error || "Unknown error";

  // Build execution stats line
  const stats: string[] = [];
  if (payload.turns != null) stats.push(`${payload.turns} turns`);
  if (payload.costUsd != null) stats.push(`$${payload.costUsd.toFixed(4)} cost`);
  if (payload.elapsedMs != null) {
    const seconds = Math.round(payload.elapsedMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    stats.push(minutes > 0 ? `${minutes}m ${remainingSeconds}s` : `${seconds}s`);
  }
  const statsLine = stats.length > 0 ? stats.join(" · ") : null;

  const executionUrl = `${BASE_URL}/execution/${executionId}`;

  // Contextual suggestion based on failure type
  let suggestion: string;
  if (isTimeout) {
    suggestion = "This task took too long to complete. Try breaking it into smaller, more focused requests.";
  } else if (triggerType === "scheduled_task") {
    suggestion = "I'll try again if this is a recurring task.";
  } else {
    suggestion = "You can reply to try again, or view the full execution log for details.";
  }

  // Text version
  const textParts = [
    isTimeout
      ? `I ran out of time while working on "${taskTitle}".`
      : `I encountered an error while working on "${taskTitle}":`,
  ];
  if (!isTimeout) textParts.push("", errorMessage);
  textParts.push("");
  if (statsLine) textParts.push(`Execution: ${statsLine}`, "");
  textParts.push(suggestion);
  textParts.push("", `View details: ${executionUrl}`);

  // HTML version
  const htmlParts = [
    `<p>${isTimeout
      ? `I ran out of time while working on &ldquo;${escapeHtml(taskTitle)}&rdquo;.`
      : `I encountered an error while working on &ldquo;${escapeHtml(taskTitle)}&rdquo;:`
    }</p>`,
  ];
  if (!isTimeout) {
    htmlParts.push(
      `<pre style="background: #fef2f2; padding: 12px; border-radius: 6px; border-left: 3px solid #ef4444; color: #991b1b; white-space: pre-wrap; font-size: 0.9em;">${escapeHtml(errorMessage)}</pre>`,
    );
  }
  if (statsLine) {
    htmlParts.push(
      `<p style="color: #666; font-size: 0.9em;">Execution: ${escapeHtml(statsLine)}</p>`,
    );
  }
  htmlParts.push(`<p>${escapeHtml(suggestion)}</p>`);
  htmlParts.push(
    `<p><a href="${executionUrl}" style="color: #0066cc;">View execution details</a></p>`,
  );

  // Determine subject
  const emailSubject = isTimeout
    ? `Timed out: ${taskTitle}`
    : triggerType === "scheduled_task"
      ? `Task failed: ${taskTitle}`
      : `Re: ${taskTitle}`;

  try {
    const emailOpts: Parameters<typeof sendEmail>[0] = {
      from: `${agentName} <${agentAddress}>`,
      to: userEmail,
      subject: emailSubject,
      replyTo: agentAddress,
      text: textParts.join("\n"),
      html: wrapHtmlEmail(htmlParts.join("\n")),
    };

    // Add threading headers for email-triggered failures
    if (triggerType === "email" && triggerId) {
      const sanitizedMessageId = triggerId.replace(/[\r\n]+/g, "");
      if (sanitizedMessageId) {
        emailOpts.headers = {
          "In-Reply-To": sanitizedMessageId,
          References: sanitizedMessageId,
        };
      }
    }

    await sendEmail(emailOpts);
    console.log(
      `📤 ${isTimeout ? "Timeout" : "Failure"} notification sent to ${userEmail} for execution ${executionId}`,
    );
  } catch (err) {
    console.error(
      `Failed to send ${finalStatus} notification for execution ${executionId}:`,
      err,
    );
  }
  return;
}
```

- [ ] **Step 3: Add helper functions**

Add an `escapeHtml` helper and a `wrapHtmlEmail` helper near the top of `email-handler.ts` (or near the other email formatting code):

```typescript
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapHtmlEmail(body: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 680px; margin: 0 auto; padding: 16px;">
${body}
</body></html>`;
}
```

- [ ] **Step 4: Run deno fmt and verify no syntax errors**

Run: `deno fmt email-handler.ts`
Run: `deno check email-handler.ts`
Expected: No errors

- [ ] **Step 5: Commit**

```bash
git add email-handler.ts
git commit -m "feat: send error notification emails for all execution failure types

Previously only scheduled task failures sent notification emails. Now
email-triggered and voice-triggered execution failures also notify the
user with rich context: error details, execution stats, timeout vs error
differentiation, dashboard link, and threading headers for email replies."
```

---

### Task 2: Add dispatch failure notification in processVerifiedEmail

**Files:**
- Modify: `email-handler.ts:749-764` (the `dispatchSandboxTask` call in `processVerifiedEmail`)

Currently, if `dispatchSandboxTask()` throws in `processVerifiedEmail()`, the error propagates to the webhook handler which returns 200 but sends no notification to the user — they just get silence.

- [ ] **Step 1: Wrap the dispatch call in a try/catch that sends an error email**

Replace the dispatch call and following log statement (lines 749-764) with:

```typescript
try {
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
} catch (error) {
  const errMsg = error instanceof Error ? error.message : String(error);
  console.error(
    `❌ Dispatch failed for ${user.email} → ${agent.agent_address}: ${errMsg}`,
  );
  try {
    await sendEmail({
      from: agentFromAddress(agent.agent_name, agent.agent_address),
      to: user.email,
      subject: `Re: ${subject}`,
      replyTo: agent.agent_address,
      text: `I'm sorry, I wasn't able to process your message "${subject}" due to a temporary issue:\n\n${errMsg}\n\nPlease try again in a few minutes.`,
      html: wrapHtmlEmail(
        `<p>I&rsquo;m sorry, I wasn&rsquo;t able to process your message &ldquo;${escapeHtml(subject)}&rdquo; due to a temporary issue:</p>` +
        `<pre style="background: #fef2f2; padding: 12px; border-radius: 6px; border-left: 3px solid #ef4444; color: #991b1b; white-space: pre-wrap; font-size: 0.9em;">${escapeHtml(errMsg)}</pre>` +
        `<p>Please try again in a few minutes.</p>`,
      ),
      headers: email.messageId
        ? {
            "In-Reply-To": email.messageId.replace(/[\r\n]+/g, ""),
            References: email.messageId.replace(/[\r\n]+/g, ""),
          }
        : undefined,
    });
  } catch (emailErr) {
    console.error(
      `Failed to send dispatch error notification to ${user.email}:`,
      emailErr,
    );
  }
}
```

- [ ] **Step 2: Run deno fmt and verify**

Run: `deno fmt email-handler.ts`
Run: `deno check email-handler.ts`
Expected: No errors

- [ ] **Step 3: Commit**

```bash
git add email-handler.ts
git commit -m "feat: send error email when sandbox dispatch fails for email tasks

Users now get a notification when their email couldn't be dispatched to
the agent sandbox, instead of receiving silence."
```

---

## Chunk 2: Improve task-runner failure emails

### Task 3: Improve task-runner dispatch failure emails with HTML and execution details

**Files:**
- Modify: `task-runner.ts:145-179` (the catch block for dispatchSandboxTask)

- [ ] **Step 1: Read the current task-runner error handling**

Read `task-runner.ts` lines 130-180 to see the current dispatch failure handling.

- [ ] **Step 2: Update the failure email to use HTML formatting and include dashboard context**

The task-runner already sends failure emails for dispatch errors, but they're text-only with minimal context. Update to use HTML formatting consistent with the callback handler improvements.

Import `wrapHtmlEmail` and `escapeHtml` — since these are in `email-handler.ts`, we need to either export them or duplicate them. Since they're small utility functions and task-runner.ts already has its own email sending logic, define them locally in task-runner.ts:

Add at the top of task-runner.ts (after imports):

```typescript
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapHtmlEmail(body: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 680px; margin: 0 auto; padding: 16px;">
${body}
</body></html>`;
}
```

Then update the sendEmail call in the catch block to include HTML:

```typescript
await sendEmail({
  from: failFrom,
  to: user.email,
  subject: `Task failed: ${task.title}`,
  replyTo: failAddress,
  text: `I'm sorry, I encountered an error while setting up "${task.title}":\n\n${errMsg}\n\nI'll try again if this is a recurring task.`,
  html: wrapHtmlEmail(
    `<p>I encountered an error while setting up &ldquo;${escapeHtml(task.title)}&rdquo;:</p>` +
    `<pre style="background: #fef2f2; padding: 12px; border-radius: 6px; border-left: 3px solid #ef4444; color: #991b1b; white-space: pre-wrap; font-size: 0.9em;">${escapeHtml(errMsg)}</pre>` +
    `<p>I&rsquo;ll try again if this is a recurring task.</p>`,
  ),
});
```

- [ ] **Step 3: Also update the spend-limit deferral email to include HTML**

The spend-limit deferral email (around line 103-114) is also text-only. Add HTML:

```typescript
await sendEmail({
  from: fromAddr,
  to: user.email,
  subject: `Deferred: ${task.title}`,
  replyTo: agentAddress,
  text: `I couldn't run "${task.title}" because the daily spend limit of $${limit} has been reached (spent $${spent} today). I'll try again when the limit resets.`,
  html: wrapHtmlEmail(
    `<p>I couldn&rsquo;t run &ldquo;${escapeHtml(task.title)}&rdquo; because the daily spend limit of <strong>$${escapeHtml(limit)}</strong> has been reached (spent $${escapeHtml(spent)} today).</p>` +
    `<p>I&rsquo;ll try again when the limit resets.</p>`,
  ),
});
```

- [ ] **Step 4: Run deno fmt and verify**

Run: `deno fmt task-runner.ts`
Run: `deno check task-runner.ts`
Expected: No errors

- [ ] **Step 5: Commit**

```bash
git add task-runner.ts
git commit -m "feat: add HTML formatting to task-runner error and deferral emails

Scheduled task failure and spend-limit deferral emails now include
HTML formatting consistent with other notification emails."
```

---

## Chunk 3: Fix silent catch blocks and final verification

### Task 4: Replace silent catch blocks with logging

**Files:**
- Modify: `email-handler.ts:1179` (the `catch { /* silently fail */ }` — now replaced by Task 1, verify it logs)

- [ ] **Step 1: Verify the silent catch is gone**

The old `catch { /* silently fail */ }` at line 1179 should have been replaced in Task 1 with proper error logging. Verify this is the case by reading the updated code.

- [ ] **Step 2: Search for any other silent catch blocks in error email paths**

Run: `grep -n "silently fail\|catch {}" email-handler.ts task-runner.ts`

Fix any remaining silent catches in email-sending paths to at least log the error.

- [ ] **Step 3: Run deno fmt on all modified files**

Run: `deno fmt email-handler.ts task-runner.ts`
Expected: Files formatted

- [ ] **Step 4: Run deno check on the project**

Run: `deno check main.ts`
Expected: No type errors

- [ ] **Step 5: Commit if any changes**

```bash
git add email-handler.ts task-runner.ts
git commit -m "fix: replace silent catch blocks with error logging in email paths"
```

---

## Chunk 4: Update PLAN.md and CLAUDE.md

### Task 5: Mark feature as complete in PLAN.md

**Files:**
- Modify: `PLAN.md`

- [ ] **Step 1: Check off "Improved error emails" in PLAN.md**

Change the line:
```
- [ ] **Improved error emails** — When things fail, send more helpful context
```
to:
```
- [x] **Improved error emails** — When things fail, send more helpful context
```

- [ ] **Step 2: Commit**

```bash
git add PLAN.md
git commit -m "docs: mark improved error emails as complete in PLAN.md"
```
