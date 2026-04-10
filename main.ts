/**
 * emaila.gent — Main HTTP server for Deno Deploy.
 *
 * Routes:
 *   GET  /                    — Public home page
 *   GET  /privacy             — Privacy & data practices
 *   GET  /login               — Login form
 *   POST /auth/send-link      — Send magic link email
 *   GET  /auth/verify         — Verify magic link token
 *   GET  /auth/logout         — Clear session
 *   GET  /verify-email        — Verify email address (first-email flow)
 *   GET  /dashboard           — Authenticated user dashboard
 *   GET  /spending            — Spending analytics page
 *   GET  /admin               — Admin dashboard
 *   GET  /admin/user/:email   — Admin user detail
 *   POST /admin/update-max-agents — Update user agent limit
 *   POST /admin/agent/:id/kill-sandbox — Kill an agent's sandbox
 *   POST /admin/agent/:id/stop-executions — Stop running executions (keep sandbox)
 *   POST /admin/execution/:id/stop — Stop a single execution
 *   DELETE /admin/scheduled-tasks/:id — Admin delete any scheduled task
 *   GET  /admin/sandboxes      — List all sandboxes (API + DB reconciliation)
 *   POST /admin/sync-sandboxes — Audit/sync all sandbox state
 *   GET  /admin/snapshots      — Snapshot management page
 *   POST /admin/snapshots/create-staging — Create staging sandbox for snapshot
 *   POST /admin/snapshots/save-install-script — Update install script template
 *   POST /admin/snapshots/:id/ssh — Get SSH for staging snapshot
 *   POST /admin/snapshots/:id/run-script — Run install script in staging
 *   POST /admin/snapshots/:id/finalize — Finalize snapshot from staging
 *   POST /admin/snapshots/:id/set-default — Set snapshot as default
 *   POST /admin/snapshots/:id/delete — Delete a snapshot
 *   GET  /execution/:id       — Execution detail page (user)
 *   GET  /admin/execution/:id — Execution detail page (admin)
 *   GET  /api/execution/:id/stream — SSE live log stream
 *   GET  /api/stats           — JSON stats
 *   DELETE /api/scheduled-tasks/:id — Delete a scheduled task
 *   POST   /api/scheduled-tasks/:id/retry — Retry a failed/completed task
 *   POST   /api/execution/:id/retry — Retry a failed/timed-out execution
 *   GET    /api/templates      — List available agent templates
 *   POST   /api/agents         — Create a new agent (with optional template)
 *   PATCH  /api/agents/:id    — Rename an agent
 *   DELETE /api/agents/:id    — Delete an agent
 *   POST /api/ssh/:agentId    — Expose SSH for agent sandbox
 *   POST /api/browse/:agentId — Expose file browser for agent sandbox
 *   GET  /knowledge            — Knowledge base agent picker
 *   GET  /knowledge/:agentId   — Redirect to agent's wiki server
 *   POST /api/knowledge/:agentId — Expose wiki server for agent sandbox
 *   POST /api/download/:agentId — Download agent volume as tar.gz
 *   GET  /voice               — Voice task interface
 *   POST /api/voice/task      — Submit voice task (conversational + dispatch)
 *   GET  /design-system        — Design system showcase page
 *   GET  /design-system/tokens.css — Design tokens CSS
 *   GET  /audio/:file          — Static audio assets (beep.wav, boop.wav)
 *   POST   /api/agents/:agentId/webhooks — Create a webhook for an agent
 *   GET    /api/agents/:agentId/webhooks — List webhooks for an agent
 *   DELETE /api/webhooks/:id    — Delete a webhook
 *   PATCH  /api/webhooks/:id    — Toggle webhook active state
 *   POST /internal/sandbox-callback — Sandbox worker callback
 *   POST /webhook/email       — Resend inbound email webhook
 *   POST /webhook/agent/:token — External webhook trigger for agent
 *   GET  /healthz             — Health check
 *
 * Cron:
 *   Every 15 minutes — run scheduled tasks
 *   Every 5 minutes  — monitor sandboxes
 *   Every hour       — cleanup expired auth
 *   Daily at 3 AM    — purge old execution content
 */

import sql from "./db/client.ts";
import {
  AgentLimitError,
  checkDailySpendLimit,
  checkUserRateLimit,
  checkVoiceIntakeRateLimit,
  createAgentWebhook,
  deleteAgent,
  deleteAgentWebhook,
  deleteScheduledTask,
  deleteScheduledTaskAdmin,
  forceStopExecution,
  getAgentById,
  getAgentWebhooks,
  getEffectiveMaxAgents,
  getOrCreateAgent,
  getSandboxExecution,
  getSandboxExecutionAdmin,
  getSpendingAnalytics,
  getSystemConfig,
  getUserAgents,
  getUserV2,
  getWebhookByToken,
  initDatabase,
  listSnapshots,
  logVoiceIntakeTurn,
  purgeOldExecutionContent,
  recordWebhookTrigger,
  retryScheduledTask,
  setSystemConfig,
  toggleAgentWebhook,
  updateAgentName,
  updateUserCustomApiKey,
  updateUserDailySpendLimit,
  updateUserExecutionTimeout,
  updateUserMaxAgents,
  updateUserMaxTurns,
  updateUserRateLimit,
  verifyEmailToken,
  verifyUser,
} from "./db/schema.ts";
import {
  cleanupExpiredAuth,
  clearSessionCookie,
  createSession,
  getSessionUser,
  sendMagicLink,
  sessionCookie,
  verifyMagicToken,
} from "./lib/auth.ts";
import {
  adminDashboardContent,
  adminUserDetailContent,
  authErrorPage,
  dashboardContent,
  escapeHtml,
  executionDetailPage,
  homePage,
  htmlResponse,
  jsonResponse,
  knowledgeAgentPicker,
  loginPage,
  magicLinkConfirmPage,
  magicLinkSentPage,
  privacyPage,
  redirect,
  snapshotManagementPage,
  spendingContent,
  streamingHtmlResponse,
  voicePage,
} from "./lib/pages.ts";
import {
  createStagingSnapshot,
  deleteSnapshotFull,
  dispatchSandboxTask,
  downloadAgentVolume,
  exposeSandboxFileBrowser,
  exposeSandboxSsh,
  exposeStagingSnapshotSsh,
  finalizeSnapshot,
  forceStopWorker,
  isExecutionRunning,
  readRunningExecutionLog,
  runSnapshotInstallScript,
  setSnapshotDefault,
} from "./lib/sandbox-orchestrator.ts";
import {
  parseInboundWebhook,
  retrieveReceivedEmail,
  verifyWebhookSignature,
} from "./lib/email.ts";
import {
  renderKnowledgeArticle,
  renderKnowledgeIndex,
  renderKnowledgeRaw,
  renderKnowledgeSearch,
  renderKnowledgeSources,
} from "./lib/knowledge-viewer.ts";
import { getTemplate, listTemplates } from "./lib/agent-templates.ts";

import {
  handleInboundEmail,
  handleSandboxCallback,
  processPendingEmailsForUser,
  sendWelcomeEmail,
} from "./email-handler.ts";
import Anthropic from "@anthropic-ai/sdk";
import { runScheduledTasks } from "./task-runner.ts";
import { seedProactiveSuggestionsTask } from "./lib/proactive-suggestions.ts";
import { listAllSandboxes, monitorSandboxes } from "./sandbox-monitor.ts";

const AGENT_EMAIL = "agent@emaila.gent";
const BASE_URL_ENV = Deno.env.get("BASE_URL");

// ============ DATABASE INITIALIZATION ============
// Run once at isolate startup (top-level await) so that all request
// handlers and cron callbacks can assume the schema is ready.
console.log("🚀 Isolate starting — initializing database...");
const dbInitStart = Date.now();
try {
  await initDatabase();
  console.log(`✅ Database initialized in ${Date.now() - dbInitStart}ms`);
} catch (err) {
  console.error(
    `💥 Database initialization FAILED after ${Date.now() - dbInitStart}ms:`,
    err,
  );
  throw err; // Re-throw so Deno Deploy sees the boot failure
}

// ============ CRON: Scheduled task runner ============
console.log("⏰ Registering cron: run-scheduled-tasks (*/15 * * * *)");

Deno.cron("run-scheduled-tasks", "*/15 * * * *", async () => {
  try {
    await runScheduledTasks();
  } catch (err) {
    console.error("❌ Cron task runner error:", err);
  }
});

// ============ CRON: Sandbox health monitor ============
console.log("⏰ Registering cron: monitor-sandboxes (*/5 * * * *)");

Deno.cron("monitor-sandboxes", "*/5 * * * *", async () => {
  try {
    await monitorSandboxes();
  } catch (err) {
    console.error("❌ Sandbox monitor error:", err);
  }
});

// ============ CRON: Cleanup expired auth tokens ============
console.log("⏰ Registering cron: cleanup-expired-auth (0 * * * *)");

Deno.cron("cleanup-expired-auth", "0 * * * *", async () => {
  try {
    await cleanupExpiredAuth();
  } catch (err) {
    console.error("❌ Auth cleanup error:", err);
  }
});

// ============ CRON: Purge old execution content (30-day retention) ============
console.log(
  "⏰ Registering cron: purge-old-execution-content (0 3 * * *)",
);

Deno.cron("purge-old-execution-content", "0 3 * * *", async () => {
  try {
    const result = await purgeOldExecutionContent();
    if (result.purgedCount > 0) {
      console.log(
        `🧹 Purged content from ${result.purgedCount} old executions`,
      );
    }
  } catch (err) {
    console.error("❌ Execution content purge error:", err);
  }
});

// ============ HTTP SERVER ============

console.log("🌐 HTTP server starting on port 8000");

Deno.serve({ port: 8000 }, async (req: Request): Promise<Response> => {
  const requestStart = Date.now();
  const url = new URL(req.url);
  const baseUrl = `${url.protocol}//${url.host}`;
  const method = req.method;
  const path = url.pathname;
  let responseStatus = 200; // default; overridden on error paths

  // Skip logging for health checks to avoid noise
  if (path !== "/healthz") {
    console.log(`📥 ${method} ${path}`);
  }

  try {
    // Auth cleanup moved to hourly cron — see cleanup-expired-auth cron registration above.

    // ============ HEALTH CHECK ============

    if (path === "/healthz") {
      return new Response("ok", { status: 200 });
    }

    // ============ WEBHOOK: External agent trigger ============

    const webhookAgentMatch = path.match(
      /^\/webhook\/agent\/([0-9a-f-]{36})$/i,
    );
    if (webhookAgentMatch && method === "POST") {
      const token = webhookAgentMatch[1].toLowerCase();
      try {
        const result = await getWebhookByToken(token);
        if (!result || !result.webhook.is_active) {
          responseStatus = 404;
          return jsonResponse({ error: "Not found" }, 404);
        }

        const { webhook, agent, user } = result;

        if (user.status !== "verified") {
          responseStatus = 403;
          return jsonResponse({ error: "User not verified" }, 403);
        }

        // Rate limit and spend limit checks
        const rateCheck = await checkUserRateLimit(
          user.id,
          user.rate_limit_per_hour,
        );
        if (!rateCheck.allowed) {
          responseStatus = 429;
          return jsonResponse({
            error: "Rate limit exceeded",
            limit: rateCheck.limit,
            count: rateCheck.count,
          }, 429);
        }

        const spendCheck = await checkDailySpendLimit(
          user.id,
          user.daily_spend_limit_usd,
        );
        if (!spendCheck.allowed) {
          responseStatus = 403;
          return jsonResponse({
            error: "Daily spend limit exceeded",
            spent: spendCheck.spent,
            limit: spendCheck.limit,
          }, 403);
        }

        // Read request body with a hard 50KB byte limit (streaming)
        const MAX_WEBHOOK_BODY = 50 * 1024;
        let body = "";
        try {
          const stream = req.body;
          if (stream) {
            const reader = stream.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            let exceeded = false;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                  total += value.byteLength;
                  if (total > MAX_WEBHOOK_BODY) {
                    exceeded = true;
                    break;
                  }
                  chunks.push(value);
                }
              }
            } finally {
              reader.releaseLock();
            }
            if (exceeded) {
              responseStatus = 413;
              return jsonResponse({ error: "Request body too large" }, 413);
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            body = new TextDecoder().decode(merged);
          }
        } catch {
          // Empty body is fine
        }

        const contentType = req.headers.get("content-type") || "unknown";
        const taskDescription =
          `[Webhook "${webhook.name}" triggered]\nContent-Type: ${contentType}\n\n${body}`;

        const baseUrl = BASE_URL_ENV ||
          `${url.protocol}//${url.host}`;

        const dispatchResult = await dispatchSandboxTask(
          user,
          agent,
          {
            title: `Webhook: ${webhook.name}`,
            description: taskDescription.slice(0, 50000),
          },
          { type: "webhook", triggerId: String(webhook.id) },
          baseUrl,
        );

        await recordWebhookTrigger(webhook.id);

        console.log(
          `🔔 Webhook "${webhook.name}" (id=${webhook.id}) triggered for agent ${agent.agent_name} (user=${user.email}), execution=${dispatchResult.executionId}`,
        );

        responseStatus = 200;
        return jsonResponse({
          ok: true,
          executionId: dispatchResult.executionId,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`❌ Webhook agent trigger error: ${errMsg}`);
        responseStatus = 500;
        return jsonResponse({ error: "Internal server error" }, 500);
      }
    }

    // ============ INTERNAL: Sandbox callback ============

    if (
      url.pathname === "/internal/sandbox-callback" && req.method === "POST"
    ) {
      try {
        const expectedSecret = Deno.env.get("SANDBOX_CALLBACK_SECRET");
        const providedSecret = req.headers.get("x-sandbox-secret");
        if (!expectedSecret || providedSecret !== expectedSecret) {
          console.error("🚫 Sandbox callback: secret mismatch");
          responseStatus = 401;
          return new Response("Unauthorized", { status: 401 });
        }

        const payload = await req.json();
        console.log(
          `🔔 Callback received: event=${payload.event} agent=${payload.agentId} execution=${
            payload.executionId ?? "n/a"
          } sandbox=${payload.sandboxId}`,
        );
        await handleSandboxCallback(payload);
        responseStatus = 200;
        return new Response("OK", { status: 200 });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`❌ Sandbox callback error: ${errMsg}`);
        responseStatus = 500;
        return new Response("Internal Server Error", { status: 500 });
      }
    }

    // ============ WEBHOOK: Resend inbound email ============

    if (url.pathname === "/webhook/email" && req.method === "POST") {
      try {
        const body = await req.text();
        console.log(
          `📨 Webhook /webhook/email hit: content-length=${body.length} svix-id=${
            req.headers.get("svix-id") ?? "n/a"
          }`,
        );

        // Verify webhook signature (if secret is configured)
        const isValid = await verifyWebhookSignature(body, req.headers);
        if (!isValid) {
          console.warn("⚠️ Webhook signature verification failed");
          responseStatus = 401;
          return new Response("Unauthorized", { status: 401 });
        }

        const payload = JSON.parse(body);
        const email = parseInboundWebhook(payload);

        if (!email) {
          console.warn("⚠️ Could not parse inbound email webhook payload");
          responseStatus = 400;
          return new Response("Bad Request", { status: 400 });
        }

        console.log(
          `📨 Webhook email: from=${email.from} to=${email.to} subject="${
            (email.subject ?? "").slice(0, 80)
          }" emailId=${email.emailId ?? "n/a"}`,
        );

        // Retrieve full email content and process synchronously.
        // We must await the full processing (including sending the reply email)
        // before returning a response, because on Deno Deploy the isolate can be
        // shut down once the response is sent — any pending background work
        // (like sendEmail) would be killed. Deduplication via email_dedup table
        // protects against Resend retrying on slow responses.
        //
        // The webhook payload does NOT include the email body (html/text) or
        // attachment content — we must call the Retrieve Received Email API.
        try {
          let emailToProcess = email;
          if (email.emailId) {
            try {
              const fullEmail = await retrieveReceivedEmail(
                email.emailId,
                email.attachments?.length,
              );
              emailToProcess = {
                ...email,
                html: fullEmail.html ?? email.html,
                text: fullEmail.text ?? email.text,
                messageId: fullEmail.messageId,
                headers: fullEmail.headers,
                attachments:
                  fullEmail.attachments && fullEmail.attachments.length > 0
                    ? fullEmail.attachments
                    : email.attachments,
              };
              console.log(
                `📨 Retrieved full email content for ${email.emailId}`,
              );
            } catch (err) {
              console.error(
                `⚠️ Failed to retrieve email content (id: ${email.emailId}), proceeding with webhook data:`,
                err,
              );
            }
          } else {
            console.warn(
              "⚠️ No email_id in webhook payload, using webhook data directly",
            );
          }
          await handleInboundEmail(emailToProcess);
        } catch (err) {
          console.error("❌ Email handler error:", err);
        }

        responseStatus = 200;
        return new Response("OK", { status: 200 });
      } catch (err) {
        console.error("❌ Webhook error:", err);
        responseStatus = 500;
        return new Response("Internal Server Error", { status: 500 });
      }
    }

    // ============ STATIC ASSETS ============

    const audioMatch = url.pathname.match(/^\/audio\/(beep|boop)\.wav$/);
    if (audioMatch) {
      try {
        const fileName = audioMatch[1] + ".wav";
        const filePath = new URL(
          `./static/audio/${fileName}`,
          import.meta.url,
        );
        const data = await Deno.readFile(filePath);
        return new Response(data, {
          headers: {
            "Content-Type": "audio/wav",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }

    // ============ DESIGN SYSTEM ============

    if (path === "/design-system") {
      try {
        const filePath = new URL(
          "./design-system/design-system.html",
          import.meta.url,
        );
        const data = await Deno.readFile(filePath);
        return new Response(data, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }

    if (path === "/design-system/tokens.css") {
      try {
        const filePath = new URL(
          "./design-system/tokens.css",
          import.meta.url,
        );
        const data = await Deno.readFile(filePath);
        return new Response(data, {
          headers: {
            "Content-Type": "text/css; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    }

    // ============ PUBLIC ROUTES ============

    if (url.pathname === "/") {
      const user = await getSessionUser(req);
      const cacheHeaders = user
        ? { "Cache-Control": "private, no-store" }
        : { "Cache-Control": "public, max-age=300", "Vary": "Cookie" };
      return htmlResponse(homePage(user), 200, cacheHeaders);
    }

    if (url.pathname === "/privacy") {
      const user = await getSessionUser(req);
      const cacheHeaders = user
        ? { "Cache-Control": "private, no-store" }
        : { "Cache-Control": "public, max-age=3600", "Vary": "Cookie" };
      return htmlResponse(privacyPage(user), 200, cacheHeaders);
    }

    if (url.pathname === "/login") {
      return htmlResponse(loginPage(), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }

    if (url.pathname === "/auth/send-link" && req.method === "POST") {
      const formData = await req.formData();
      const email = (formData.get("email") as string || "").trim()
        .toLowerCase();

      if (!email || !email.includes("@")) {
        return htmlResponse(
          loginPage(undefined, "Please enter a valid email address."),
        );
      }

      const result = await sendMagicLink(email, baseUrl);
      if (!result.success) {
        return htmlResponse(
          loginPage(undefined, result.error || "Something went wrong."),
        );
      }

      return htmlResponse(magicLinkSentPage(email));
    }

    if (url.pathname === "/auth/verify" && req.method === "GET") {
      const token = url.searchParams.get("token") || "";
      if (!token) {
        return htmlResponse(authErrorPage("No token provided."), 400);
      }
      // Show confirmation page — don't consume the token on GET.
      // Email security scanners (Mimecast, etc.) prefetch links via GET,
      // which would invalidate the token before the user clicks it.
      return htmlResponse(magicLinkConfirmPage(token, "login"), 200, {
        "Cache-Control": "private, no-store",
      });
    }

    if (url.pathname === "/auth/verify" && req.method === "POST") {
      let formData: FormData;
      try {
        formData = await req.formData();
      } catch {
        return htmlResponse(authErrorPage("Invalid request."), 400);
      }
      const tokenValue = formData.get("token");
      const token = typeof tokenValue === "string" ? tokenValue.trim() : "";
      if (!token) {
        return htmlResponse(authErrorPage("No token provided."), 400);
      }

      const result = await verifyMagicToken(token);
      if (!result) {
        return htmlResponse(
          authErrorPage(
            "This link has expired or has already been used. Please request a new one.",
          ),
          401,
        );
      }

      return redirect("/dashboard", {
        "Set-Cookie": sessionCookie(result.sessionToken),
      });
    }

    if (url.pathname === "/auth/logout") {
      return redirect("/", {
        "Set-Cookie": clearSessionCookie(),
      });
    }

    // ============ EMAIL VERIFICATION ============

    if (url.pathname === "/verify-email" && req.method === "GET") {
      const token = url.searchParams.get("token") || "";
      if (!token) {
        return htmlResponse(
          authErrorPage("No verification token provided."),
          400,
        );
      }
      // Show confirmation page — don't consume the token on GET.
      // Email security scanners (Mimecast, etc.) prefetch links via GET,
      // which would invalidate the token before the user clicks it.
      return htmlResponse(magicLinkConfirmPage(token, "verify-email"), 200, {
        "Cache-Control": "private, no-store",
      });
    }

    if (url.pathname === "/verify-email" && req.method === "POST") {
      let formData: FormData;
      try {
        formData = await req.formData();
      } catch {
        return htmlResponse(
          authErrorPage("Invalid request."),
          400,
        );
      }
      const tokenValue = formData.get("token");
      const token = typeof tokenValue === "string" ? tokenValue.trim() : "";
      if (!token) {
        return htmlResponse(
          authErrorPage("No verification token provided."),
          400,
        );
      }

      const userId = await verifyEmailToken(token);
      if (userId === null) {
        return htmlResponse(
          authErrorPage(
            `This verification link has expired or has already been used. Send another email to ${AGENT_EMAIL} and you'll receive a new link.`,
          ),
          401,
        );
      }

      await verifyUser(userId);
      const user = await getUserV2(userId);
      console.log(`✅ User ${user?.email} verified their email address`);

      // Auto-login: create a session and redirect to dashboard
      const sessionToken = await createSession(userId);

      // Process pending emails AFTER creating the session but BEFORE returning
      // the redirect. Same as the webhook fix: on Deno Deploy the isolate can be
      // shut down once the response is sent, so we must await this work.
      if (user) {
        // Send onboarding email before queueing any pending agent replies
        try {
          await sendWelcomeEmail(user);
        } catch (err) {
          console.error(
            `Failed to send welcome email to ${user.email}:`,
            err,
          );
        }

        try {
          await processPendingEmailsForUser({ ...user, status: "verified" });
        } catch (err) {
          console.error(
            `Failed to process pending emails for ${user.email}:`,
            err,
          );
        }

        // Seed default daily proactive suggestions cron for the user's default agent
        try {
          const { agent } = await getOrCreateAgent(
            user.id,
            "agent@emaila.gent",
          );
          await seedProactiveSuggestionsTask(user.id, agent.id);
        } catch (err) {
          console.error(
            `Failed to seed proactive suggestions for ${user.email}:`,
            err,
          );
        }
      }

      return redirect("/dashboard", {
        "Set-Cookie": sessionCookie(sessionToken),
      });
    }

    // ============ AUTHENTICATED ROUTES ============

    if (url.pathname === "/dashboard") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      return streamingHtmlResponse("Dashboard", user, async () => {
        const [executions, scheduledTasks, statsResult, agents] = await Promise
          .all([
            sql`SELECT se.*, a.agent_name, a.agent_address FROM sandbox_executions se
              LEFT JOIN agents a ON se.agent_id = a.id
              WHERE se.user_id = ${user.id} ORDER BY se.created_at DESC LIMIT 50`,
            sql`SELECT st.*, a.agent_name, a.agent_address FROM scheduled_tasks st
              LEFT JOIN agents a ON st.agent_id = a.id
              WHERE st.user_id = ${user.id}
              ORDER BY CASE WHEN st.status = 'pending' THEN 0 ELSE 1 END, st.next_run_at DESC LIMIT 50`,
            sql`SELECT COUNT(*) as count, COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions WHERE user_id = ${user.id}`,
            getUserAgents(user.id),
          ]);

        return dashboardContent({
          user,
          agents,
          executions: executions as unknown as Record<string, unknown>[],
          scheduledTasks: scheduledTasks as unknown as Record<
            string,
            unknown
          >[],
          totalExecutions: Number(statsResult[0].count),
          totalCost: Number(statsResult[0].total),
        });
      });
    }

    // ============ SPENDING ANALYTICS ============

    if (url.pathname === "/spending") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      return streamingHtmlResponse("Spending", user, async () => {
        const analytics = await getSpendingAnalytics(
          user.id,
          user.daily_spend_limit_usd,
        );
        return spendingContent(analytics, user);
      });
    }

    // ============ KNOWLEDGE BASE ============

    // ============ KNOWLEDGE BASE ============

    if (url.pathname === "/knowledge" && req.method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      const agents = await getUserAgents(user.id);
      if (agents.length === 0) {
        return redirect("/dashboard");
      }

      // Single agent — go directly to their KB
      if (agents.length === 1) {
        return redirect(`/knowledge/${agents[0].id}`);
      }

      return htmlResponse(knowledgeAgentPicker(user, agents));
    }

    // Match all /knowledge/:agentId/* routes
    const knowledgeMatch = url.pathname.match(
      /^\/knowledge\/(\d+)(\/.*)?$/,
    );
    if (knowledgeMatch && req.method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      const agentId = parseInt(knowledgeMatch[1], 10);
      const subPath = knowledgeMatch[2] || "";

      const agent = await getAgentById(agentId);
      if (!agent) return htmlResponse("<h1>Agent not found</h1>", 404);
      if (agent.user_id !== user.id) {
        return htmlResponse("<h1>Forbidden</h1>", 403);
      }

      try {
        // /knowledge/:agentId — index
        if (!subPath || subPath === "/") {
          const html = await renderKnowledgeIndex(user, agent);
          return htmlResponse(html);
        }

        // /knowledge/:agentId/article/:slug
        const articleMatch = subPath.match(/^\/article\/(.+)$/);
        if (articleMatch) {
          const slug = decodeURIComponent(articleMatch[1]);
          const html = await renderKnowledgeArticle(user, agent, slug);
          if (!html) return htmlResponse("<h1>Article not found</h1>", 404);
          return htmlResponse(html);
        }

        // /knowledge/:agentId/sources
        if (subPath === "/sources") {
          const html = await renderKnowledgeSources(user, agent);
          return htmlResponse(html);
        }

        // /knowledge/:agentId/raw/:filename
        const rawMatch = subPath.match(/^\/raw\/(.+)$/);
        if (rawMatch) {
          const filename = decodeURIComponent(rawMatch[1]);
          const html = await renderKnowledgeRaw(user, agent, filename);
          if (!html) return htmlResponse("<h1>Source not found</h1>", 404);
          return htmlResponse(html);
        }

        // /knowledge/:agentId/search?q=
        if (subPath === "/search") {
          const query = url.searchParams.get("q") || "";
          if (!query) return redirect(`/knowledge/${agentId}`);
          const html = await renderKnowledgeSearch(user, agent, query);
          return htmlResponse(html);
        }

        return htmlResponse("<h1>Not found</h1>", 404);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `❌ Knowledge base error for agent ${agentId}:`,
          errMsg,
        );
        return htmlResponse(
          `<h1>Knowledge base error</h1><p>${escapeHtml(errMsg)}</p>`,
          500,
        );
      }
    }

    // ============ DELETE SCHEDULED TASK ============

    const deleteTaskMatch = url.pathname.match(
      /^\/api\/scheduled-tasks\/(\d+)$/,
    );
    if (deleteTaskMatch && req.method === "DELETE") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const taskId = Number(deleteTaskMatch[1]);
      const deleted = await deleteScheduledTask(taskId, user.id);
      if (!deleted) return jsonResponse({ error: "Task not found" }, 404);

      console.log(`🗑️ User ${user.email} deleted scheduled task ${taskId}`);
      return jsonResponse({ ok: true });
    }

    // ============ RETRY SCHEDULED TASK ============

    const retryTaskMatch = url.pathname.match(
      /^\/api\/scheduled-tasks\/(\d+)\/retry$/,
    );
    if (retryTaskMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const taskId = Number(retryTaskMatch[1]);
      const result = await retryScheduledTask(taskId, user.id);
      if (result === "not_found") {
        return jsonResponse({ error: "Task not found" }, 404);
      }
      if (result === "not_retryable") {
        return jsonResponse({
          error:
            "Task is not in a retryable state (must be failed or completed)",
        }, 409);
      }

      console.log(`🔄 User ${user.email} retried scheduled task ${taskId}`);
      return jsonResponse({ ok: true });
    }

    // ============ RETRY EXECUTION ============

    const retryExecMatch = url.pathname.match(
      /^\/api\/execution\/(\d+)\/retry$/,
    );
    if (retryExecMatch && req.method === "POST") {
      const sessionUser = await getSessionUser(req);
      if (!sessionUser) return jsonResponse({ error: "Unauthorized" }, 401);

      const executionId = Number(retryExecMatch[1]);

      // Load execution — admins can retry any, users only their own
      let execution: Record<string, unknown> | null;
      if (sessionUser.is_admin) {
        execution = await getSandboxExecutionAdmin(executionId);
      } else {
        execution = await getSandboxExecution(executionId, sessionUser.id);
      }
      if (!execution) {
        return jsonResponse({ error: "Execution not found" }, 404);
      }

      const execStatus = execution.status as string;
      if (execStatus !== "failure" && execStatus !== "timeout") {
        return jsonResponse({
          error: "Only failed or timed-out executions can be retried",
        }, 409);
      }

      const taskTitle = (execution.task_title as string) || null;
      const taskDescription = (execution.task_description as string) || null;
      if (!taskTitle && !taskDescription) {
        return jsonResponse({
          error: "Cannot retry: no task input recorded for this execution",
        }, 409);
      }

      const agentId = execution.agent_id as number | null;
      if (!agentId) {
        return jsonResponse({
          error: "Cannot retry: no agent associated with this execution",
        }, 409);
      }

      // Look up the owning user (for admin retries, the execution owner may differ from admin)
      const execUserId = execution.user_id as number;
      const execUser = await getUserV2(execUserId);
      if (!execUser) {
        return jsonResponse({ error: "Execution owner not found" }, 404);
      }

      const agent = await getAgentById(agentId);
      if (!agent) return jsonResponse({ error: "Agent not found" }, 404);

      console.log(
        `🔄 ${sessionUser.email} retrying execution #${executionId} for agent ${agent.agent_name}`,
      );

      // Dispatch via queue-worker (non-blocking, results come back via callback)
      const retryTask = {
        title: taskTitle || "(retry)",
        description: taskDescription || "",
        context: execUser.email,
      };
      const retryTrigger = {
        type: "admin" as const,
        triggerId: null,
      };

      const result = await dispatchSandboxTask(
        execUser,
        agent,
        retryTask,
        retryTrigger,
        BASE_URL_ENV || baseUrl,
      );

      return jsonResponse({
        ok: true,
        message: "Retry started",
        executionId: result.executionId,
      });
    }

    // ============ AGENT MANAGEMENT API ============

    // List available agent templates
    if (url.pathname === "/api/templates" && req.method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      return jsonResponse({ templates: listTemplates() });
    }

    // Create a new agent (with optional template)
    if (url.pathname === "/api/agents" && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      if (user.status !== "verified") {
        return jsonResponse({ error: "Please verify your email first" }, 403);
      }

      let body: { address?: string; template?: string };
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      if (typeof body.address !== "string") {
        return jsonResponse({ error: "Address must be a string" }, 400);
      }
      const localPart = body.address.trim().toLowerCase();
      if (!localPart || localPart.length === 0) {
        return jsonResponse({ error: "Address cannot be empty" }, 400);
      }
      if (localPart.length > 64) {
        return jsonResponse(
          { error: "Address too long (max 64 characters)" },
          400,
        );
      }
      if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(localPart)) {
        return jsonResponse(
          {
            error:
              "Address must start and end with a letter or number, and can only contain lowercase letters, numbers, dots, hyphens, and underscores",
          },
          400,
        );
      }

      // Validate template if provided
      const templateSlug = typeof body.template === "string"
        ? body.template.trim()
        : undefined;
      if (templateSlug && !getTemplate(templateSlug)) {
        return jsonResponse({ error: "Unknown template" }, 400);
      }

      const agentAddress = `${localPart}@emaila.gent`;
      try {
        const { agent, isNew } = await getOrCreateAgent(
          user.id,
          agentAddress,
          { template: templateSlug },
        );
        if (!isNew) {
          return jsonResponse(
            { error: "An agent with this address already exists" },
            409,
          );
        }
        console.log(
          `🤖 User ${user.email} created agent "${agent.agent_name}" (${agent.agent_address})${
            templateSlug ? ` [template: ${templateSlug}]` : ""
          } from dashboard`,
        );
        return jsonResponse({
          ok: true,
          agent: {
            id: agent.id,
            agent_name: agent.agent_name,
            agent_address: agent.agent_address,
            template: agent.template,
          },
        }, 201);
      } catch (e) {
        if (e instanceof AgentLimitError) {
          return jsonResponse(
            {
              error: `You've reached the maximum of ${
                getEffectiveMaxAgents(user)
              } agents. Delete an existing agent first.`,
            },
            400,
          );
        }
        throw e;
      }
    }

    const agentApiMatch = url.pathname.match(/^\/api\/agents\/(\d+)$/);

    if (agentApiMatch && req.method === "PATCH") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(agentApiMatch[1], 10);
      let body: { name?: string };
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      if (typeof body.name !== "string") {
        return jsonResponse({ error: "Name must be a string" }, 400);
      }
      const newName = body.name.trim();
      if (!newName || newName.length === 0) {
        return jsonResponse({ error: "Name cannot be empty" }, 400);
      }
      if (newName.length > 50) {
        return jsonResponse(
          { error: "Name too long (max 50 characters)" },
          400,
        );
      }

      const updated = await updateAgentName(agentId, user.id, newName);
      if (!updated) return jsonResponse({ error: "Agent not found" }, 404);

      console.log(
        `✏️ User ${user.email} renamed agent ${agentId} to "${newName}"`,
      );
      return jsonResponse({ ok: true, name: newName });
    }

    if (agentApiMatch && req.method === "DELETE") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(agentApiMatch[1], 10);
      const result = await deleteAgent(agentId, user.id);

      if (!result.deleted) {
        const status = result.error === "Cannot delete the default agent"
          ? 400
          : 404;
        return jsonResponse({ error: result.error }, status);
      }

      return jsonResponse({ ok: true });
    }

    // ============ AGENT WEBHOOKS API ============

    const agentWebhooksMatch = path.match(
      /^\/api\/agents\/(\d+)\/webhooks$/,
    );

    if (agentWebhooksMatch && method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(agentWebhooksMatch[1], 10);
      let body: { name?: string };
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      if (typeof body.name !== "string" || !body.name.trim()) {
        return jsonResponse({ error: "Name is required" }, 400);
      }
      const name = body.name.trim();
      if (name.length > 100) {
        return jsonResponse(
          { error: "Name too long (max 100 characters)" },
          400,
        );
      }

      const result = await createAgentWebhook(agentId, user.id, name);
      if (result.error) {
        const status = result.error === "Agent not found" ? 404 : 400;
        return jsonResponse({ error: result.error }, status);
      }

      const baseUrl = BASE_URL_ENV || `${url.protocol}//${url.host}`;
      const webhookUrl = `${baseUrl}/webhook/agent/${result.webhook!.token}`;

      console.log(
        `🔗 User ${user.email} created webhook "${name}" for agent ${agentId}`,
      );
      return jsonResponse({
        ok: true,
        webhook: result.webhook,
        url: webhookUrl,
      });
    }

    if (agentWebhooksMatch && method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(agentWebhooksMatch[1], 10);
      const webhooks = await getAgentWebhooks(agentId, user.id);

      const baseUrl = BASE_URL_ENV || `${url.protocol}//${url.host}`;
      const withUrls = webhooks.map((w) => ({
        ...w,
        url: `${baseUrl}/webhook/agent/${w.token}`,
      }));

      return jsonResponse({ webhooks: withUrls });
    }

    const webhookApiMatch = path.match(/^\/api\/webhooks\/(\d+)$/);

    if (webhookApiMatch && method === "DELETE") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const webhookId = parseInt(webhookApiMatch[1], 10);
      const deleted = await deleteAgentWebhook(webhookId, user.id);
      if (!deleted) return jsonResponse({ error: "Webhook not found" }, 404);

      return jsonResponse({ ok: true });
    }

    if (webhookApiMatch && method === "PATCH") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const webhookId = parseInt(webhookApiMatch[1], 10);
      let body: { is_active?: boolean };
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      if (typeof body.is_active !== "boolean") {
        return jsonResponse({ error: "is_active must be a boolean" }, 400);
      }

      const toggled = await toggleAgentWebhook(
        webhookId,
        user.id,
        body.is_active,
      );
      if (!toggled) return jsonResponse({ error: "Webhook not found" }, 404);

      return jsonResponse({ ok: true, is_active: body.is_active });
    }

    // ============ VOICE TASK INTERFACE ============

    if (url.pathname === "/voice") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      const agents = await getUserAgents(user.id);
      return htmlResponse(voicePage(user, agents));
    }

    if (url.pathname === "/api/voice/task" && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      if (user.status !== "verified") {
        return jsonResponse({
          error:
            "Please verify your email before using voice tasks. Check your inbox for a verification link.",
        }, 403);
      }

      let body: {
        text?: string;
        agentId?: number;
        history?: Array<{ role: string; content: string }>;
      };
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        return jsonResponse({ error: "No text provided" }, 400);
      }

      const agentId = typeof body.agentId === "number" ? body.agentId : NaN;
      if (isNaN(agentId)) {
        return jsonResponse({ error: "Invalid agentId" }, 400);
      }

      // Verify agent belongs to user
      const agent = await getAgentById(agentId);
      if (!agent || agent.user_id !== user.id) {
        return jsonResponse({ error: "Agent not found" }, 404);
      }

      // Rate limit + spend limit checks (applies to ALL voice turns, not just dispatches)
      const rateCheck = await checkUserRateLimit(
        user.id,
        user.rate_limit_per_hour as number | null,
      );
      if (!rateCheck.allowed) {
        return jsonResponse({
          error:
            `Rate limit exceeded (${rateCheck.count}/${rateCheck.limit} per hour)`,
        }, 429);
      }

      const spendCheck = await checkDailySpendLimit(
        user.id,
        user.daily_spend_limit_usd as number | null,
      );
      if (!spendCheck.allowed) {
        return jsonResponse({
          error: `Daily spend limit reached ($${spendCheck.spent.toFixed(2)}/$${
            spendCheck.limit.toFixed(2)
          })`,
        }, 429);
      }

      // Rate-limit voice intake turns against the user's per-hour limit.
      // Combined sandbox_executions + voice_intake_log must not exceed the cap.
      const voiceIntakeCheck = await checkVoiceIntakeRateLimit(
        user.id,
        rateCheck.limit - rateCheck.count,
      );
      if (!voiceIntakeCheck.allowed) {
        return jsonResponse({
          error: `Rate limit exceeded (${
            rateCheck.count + voiceIntakeCheck.count
          }/${rateCheck.limit} per hour)`,
        }, 429);
      }

      // Validate + cap history to prevent abuse
      const MAX_HISTORY_TURNS = 10;
      const MAX_MESSAGE_LENGTH = 2000;
      const rawHistory = Array.isArray(body.history) ? body.history : [];
      const history = rawHistory.slice(-MAX_HISTORY_TURNS);

      const voiceModel = Deno.env.get("VOICE_INTAKE_MODEL") ||
        "claude-haiku-4-5-20251001";

      const systemPrompt =
        `You are a quick voice intake assistant for an email-based AI agent called "${agent.agent_name}".
The user is speaking to you to post tasks or log things for their agent to handle.

You have a tool called "dispatch_task" — call it when the user's request is clear enough to act on.
If the request is unclear or ambiguous, ask ONE short clarifying question instead.

Rules:
- Keep responses under 2 sentences
- Never do the task yourself — just extract what the agent should do
- Include any context the user mentioned in the description
- The agent is a capable AI with bash, web search, file editing, and email tools`;

      const messages: Array<{ role: "user" | "assistant"; content: string }> =
        [];
      for (const msg of history) {
        if (
          (msg.role === "user" || msg.role === "assistant") &&
          typeof msg.content === "string"
        ) {
          messages.push({
            role: msg.role as "user" | "assistant",
            content: msg.content.slice(0, MAX_MESSAGE_LENGTH),
          });
        }
      }
      messages.push({
        role: "user",
        content: text.slice(0, MAX_MESSAGE_LENGTH),
      });

      try {
        const anthropic = new Anthropic();

        // Use tool_use for structured task extraction (avoids brittle XML parsing)
        const dispatchTool = {
          name: "dispatch_task",
          description:
            "Dispatch a task to the user's agent. Call this when you have a clear understanding of what the user wants done.",
          input_schema: {
            type: "object" as const,
            properties: {
              title: {
                type: "string",
                description: "Short title for the task (under 80 chars)",
              },
              description: {
                type: "string",
                description:
                  "Full description of what the agent should do, including all context from the conversation",
              },
            },
            required: ["title", "description"],
          },
        };

        const response = await anthropic.messages.create({
          model: voiceModel,
          max_tokens: 300,
          system: systemPrompt,
          messages,
          tools: [dispatchTool],
        });

        // Estimate cost from usage and log this voice intake turn.
        // Haiku pricing: $0.80/M input, $4/M output tokens.
        const inputTokens = response.usage?.input_tokens ?? 0;
        const outputTokens = response.usage?.output_tokens ?? 0;
        const estimatedCost = (inputTokens * 0.80 + outputTokens * 4.0) /
          1_000_000;
        await logVoiceIntakeTurn(user.id, estimatedCost);

        // Extract text response and any tool use
        let responseText = "";
        let toolInput: { title?: string; description?: string } | null = null;

        for (const block of response.content) {
          if (block.type === "text") {
            responseText += block.text;
          } else if (
            block.type === "tool_use" && block.name === "dispatch_task"
          ) {
            toolInput = block.input as {
              title?: string;
              description?: string;
            };
          }
        }

        if (toolInput) {
          const title = typeof toolInput.title === "string"
            ? toolInput.title.trim()
            : "Voice task";
          const description = typeof toolInput.description === "string"
            ? toolInput.description.trim()
            : text;

          // Dispatch to sandbox
          const task = {
            title,
            description,
            context: user.email,
          };
          const trigger = {
            type: "voice" as const,
            triggerId: null,
          };

          const result = await dispatchSandboxTask(
            user,
            agent,
            task,
            trigger,
            BASE_URL_ENV || baseUrl,
          );

          const spokenResponse = responseText.trim() ||
            `Got it — I've sent that to ${agent.agent_name}.`;

          console.log(
            `🎤 Voice task dispatched: user=${user.email} agent=${agent.agent_name} execution=${result.executionId}`,
          );

          return jsonResponse({
            response: spokenResponse,
            dispatched: true,
            executionId: result.executionId,
            needsClarification: false,
          });
        }

        // No tool call — clarification needed
        return jsonResponse({
          response: responseText.trim() ||
            "Could you tell me more about what you'd like done?",
          dispatched: false,
          needsClarification: true,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`❌ Voice task error: ${errMsg}`);
        return jsonResponse({
          error: "Failed to process voice task",
        }, 500);
      }
    }

    // ============ ADMIN ROUTES ============

    if (url.pathname === "/admin") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      return streamingHtmlResponse("Admin", user, async () => {
        const [
          allUsers,
          totalUsersResult,
          execStatsResult,
          costPerUser,
          pendingVerifResult,
          pendingTasksResult,
          recentExecutions,
          activeSandboxesResult,
        ] = await Promise.all([
          sql`SELECT * FROM users ORDER BY created_at DESC`,
          sql`SELECT COUNT(*) as count FROM users`,
          sql`SELECT COUNT(*) as count, COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions`,
          sql`SELECT u.email, u.name, COUNT(se.id) as execution_count, COALESCE(SUM(se.cost_usd), 0) as total_cost
              FROM users u LEFT JOIN sandbox_executions se ON se.user_id = u.id
              WHERE u.status = 'verified'
              GROUP BY u.id, u.email, u.name ORDER BY total_cost DESC`,
          sql`SELECT COUNT(*) as count FROM users WHERE status = 'pending_verification'`,
          sql`SELECT COUNT(*) as count FROM scheduled_tasks WHERE status = 'pending'`,
          sql`SELECT se.*, u.email as user_email, a.agent_name, a.agent_address FROM sandbox_executions se
              JOIN users u ON se.user_id = u.id
              LEFT JOIN agents a ON se.agent_id = a.id
              ORDER BY se.created_at DESC LIMIT 100`,
          sql`SELECT COUNT(*) as count FROM agents WHERE sandbox_id IS NOT NULL`,
        ]);

        return adminDashboardContent({
          currentUser: user,
          allUsers: allUsers as unknown as Record<string, unknown>[],
          recentExecutions: recentExecutions as unknown as Record<
            string,
            unknown
          >[],
          totalUsers: Number(totalUsersResult[0].count),
          totalExecutions: Number(execStatsResult[0].count),
          totalCost: Number(execStatsResult[0].total),
          costPerUser: costPerUser as unknown as Record<string, unknown>[],
          pendingVerifications: Number(pendingVerifResult[0].count),
          pendingTasks: Number(pendingTasksResult[0].count),
          activeSandboxes: Number(activeSandboxesResult[0].count),
        });
      });
    }

    // ============ ADMIN: UPDATE USER MAX AGENTS ============

    if (url.pathname === "/admin/update-max-agents" && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const formData = await req.formData();
      const targetUserId = parseInt(formData.get("user_id") as string, 10);
      const maxAgentsRaw = (formData.get("max_agents") as string || "").trim();
      const targetEmail = formData.get("user_email") as string || "";

      if (isNaN(targetUserId)) {
        return htmlResponse("<h1>400 Bad Request</h1>", 400);
      }

      // Empty string = reset to system default (NULL)
      const maxAgents = maxAgentsRaw === "" ? null : parseInt(maxAgentsRaw, 10);
      if (
        maxAgents !== null &&
        (isNaN(maxAgents) || maxAgents < 1 || maxAgents > 100)
      ) {
        return htmlResponse(
          "<h1>400 — max_agents must be between 1 and 100 (or blank for default)</h1>",
          400,
        );
      }

      await updateUserMaxAgents(targetUserId, maxAgents);
      console.log(
        `🔧 Admin ${user.email} set max_agents=${
          maxAgents ?? "default"
        } for user ${targetUserId}`,
      );

      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Update user rate limit ============

    if (
      url.pathname.startsWith("/admin/user/") &&
      url.pathname.endsWith("/rate-limit") && req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", "").replace("/rate-limit", ""),
      );
      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUserId = targetUserResult[0].id as number;
      const formData = await req.formData();
      const rawValue = (formData.get("rate_limit_per_hour") as string || "")
        .trim();
      const rateLimitPerHour = rawValue === "" ? null : parseInt(rawValue, 10);

      if (
        rateLimitPerHour !== null &&
        (isNaN(rateLimitPerHour) || rateLimitPerHour < 0 ||
          rateLimitPerHour > 10000)
      ) {
        return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
      }

      await updateUserRateLimit(targetUserId, rateLimitPerHour);
      console.log(
        `⚙️ Admin ${user.email} set rate limit for ${targetEmail} to ${
          rateLimitPerHour ?? "default"
        }/hour`,
      );

      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Update user daily spend limit ============

    if (
      url.pathname.startsWith("/admin/user/") &&
      url.pathname.endsWith("/daily-spend-limit") && req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", "").replace(
          "/daily-spend-limit",
          "",
        ),
      );
      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUserId = targetUserResult[0].id as number;
      const formData = await req.formData();
      const rawValue = (formData.get("daily_spend_limit_usd") as string || "")
        .trim();
      const dailySpendLimit = rawValue === "" ? null : parseFloat(rawValue);

      if (
        dailySpendLimit !== null &&
        (isNaN(dailySpendLimit) || dailySpendLimit < 0 ||
          dailySpendLimit > 10000)
      ) {
        return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
      }

      await updateUserDailySpendLimit(targetUserId, dailySpendLimit);
      console.log(
        `💰 Admin ${user.email} set daily spend limit for ${targetEmail} to $${
          dailySpendLimit ?? "no limit"
        }/24h`,
      );

      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Update user execution timeout ============

    if (
      url.pathname.startsWith("/admin/user/") &&
      url.pathname.endsWith("/execution-timeout") && req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", "").replace(
          "/execution-timeout",
          "",
        ),
      );
      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUserId = targetUserResult[0].id as number;
      const formData = await req.formData();
      const rawValue =
        (formData.get("execution_timeout_seconds") as string || "").trim();
      const timeoutSeconds = rawValue === "" ? null : parseInt(rawValue, 10);

      if (
        timeoutSeconds !== null &&
        (isNaN(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 1800)
      ) {
        return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
      }

      await updateUserExecutionTimeout(targetUserId, timeoutSeconds);
      console.log(
        `⏱️ Admin ${user.email} set execution timeout for ${targetEmail} to ${
          timeoutSeconds ?? "default"
        }s`,
      );

      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Update user max turns per execution ============

    if (
      url.pathname.startsWith("/admin/user/") &&
      url.pathname.endsWith("/max-turns") && req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", "").replace("/max-turns", ""),
      );
      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUserId = targetUserResult[0].id as number;
      const formData = await req.formData();
      const rawValue = (formData.get("max_turns_per_execution") as string || "")
        .trim();
      const maxTurns = rawValue === "" ? null : parseInt(rawValue, 10);

      if (
        maxTurns !== null && (isNaN(maxTurns) || maxTurns < 5 || maxTurns > 500)
      ) {
        return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
      }

      await updateUserMaxTurns(targetUserId, maxTurns);
      console.log(
        `🔄 Admin ${user.email} set max turns for ${targetEmail} to ${
          maxTurns ?? "default"
        }`,
      );

      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Set or clear custom Anthropic API key ============

    if (
      url.pathname.startsWith("/admin/user/") &&
      url.pathname.endsWith("/api-key") &&
      (req.method === "POST" || req.method === "DELETE")
    ) {
      const user = await getSessionUser(req);
      if (!user) {
        return req.method === "DELETE"
          ? jsonResponse({ error: "Unauthorized" }, 401)
          : redirect("/login");
      }
      if (!user.is_admin) {
        return req.method === "DELETE"
          ? jsonResponse({ error: "Forbidden" }, 403)
          : htmlResponse("<h1>403 Forbidden</h1>", 403);
      }

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", "").replace("/api-key", ""),
      );
      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return req.method === "DELETE"
          ? jsonResponse({ error: "User not found" }, 404)
          : htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUserId = targetUserResult[0].id as number;

      if (req.method === "DELETE") {
        await updateUserCustomApiKey(targetUserId, null);
        console.log(
          `🔑 Admin ${user.email} cleared custom API key for ${targetEmail}`,
        );
        return jsonResponse({ ok: true });
      }

      // POST — set the key
      const formData = await req.formData();
      const apiKey = (formData.get("api_key") as string || "").trim();
      if (apiKey === "") {
        // Empty submission — no change
        return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
      }

      await updateUserCustomApiKey(targetUserId, apiKey);
      console.log(
        `🔑 Admin ${user.email} set custom API key for ${targetEmail}`,
      );
      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    // ============ ADMIN: Kill a specific agent's sandbox ============

    const killSandboxMatch = url.pathname.match(
      /^\/admin\/agent\/(\d+)\/kill-sandbox$/,
    );
    if (killSandboxMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const agentId = parseInt(killSandboxMatch[1], 10);
      const agent = await getAgentById(agentId);
      if (!agent) {
        return jsonResponse({ error: "Agent not found" }, 404);
      }

      const sandboxId = agent.sandbox_id;

      // Fail any running executions for this agent
      const runningExecs = await sql`
        SELECT id FROM sandbox_executions
        WHERE agent_id = ${agentId}
          AND status IN ('queued', 'started', 'running')
      `;
      for (const exec of runningExecs) {
        await forceStopWorker(agentId, exec.id as number);
      }

      // If no running executions, still kill the sandbox
      if (runningExecs.length === 0 && sandboxId) {
        await forceStopWorker(agentId);
      }

      console.log(
        `🔴 Admin ${user.email} killed sandbox for agent ${agentId} (${agent.agent_name}), was: ${sandboxId}`,
      );

      return jsonResponse({
        ok: true,
        sandbox_killed: sandboxId,
        executions_stopped: runningExecs.length,
      });
    }

    // ============ ADMIN: Stop running executions for an agent (without killing sandbox) ============

    const stopExecsMatch = url.pathname.match(
      /^\/admin\/agent\/(\d+)\/stop-executions$/,
    );
    if (stopExecsMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const agentId = parseInt(stopExecsMatch[1], 10);
      const agent = await getAgentById(agentId);
      if (!agent) {
        return jsonResponse({ error: "Agent not found" }, 404);
      }

      // Mark all running executions as force-stopped, but leave sandbox alive
      const runningExecs = await sql`
        SELECT id FROM sandbox_executions
        WHERE agent_id = ${agentId}
          AND status IN ('queued', 'started', 'running')
      `;
      let stopped = 0;
      for (const exec of runningExecs) {
        const did = await forceStopExecution(exec.id as number);
        if (did) stopped++;
      }

      console.log(
        `⏹️ Admin ${user.email} stopped ${stopped} execution(s) for agent ${agentId} (${agent.agent_name}), sandbox kept alive`,
      );

      return jsonResponse({
        ok: true,
        executions_stopped: stopped,
        sandbox_preserved: true,
      });
    }

    // ============ ADMIN: Stop a single execution ============

    const stopExecMatch = url.pathname.match(
      /^\/admin\/execution\/(\d+)\/stop$/,
    );
    if (stopExecMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const executionId = parseInt(stopExecMatch[1], 10);
      const stopped = await forceStopExecution(executionId);
      if (!stopped) {
        return jsonResponse(
          { error: "Execution not found or already completed" },
          409,
        );
      }

      console.log(
        `⏹️ Admin ${user.email} stopped execution ${executionId}`,
      );

      return jsonResponse({ ok: true, execution_stopped: executionId });
    }

    // ============ ADMIN: DELETE SCHEDULED TASK ============

    const adminDeleteTaskMatch = url.pathname.match(
      /^\/admin\/scheduled-tasks\/(\d+)$/,
    );
    if (adminDeleteTaskMatch && req.method === "DELETE") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const taskId = Number(adminDeleteTaskMatch[1]);
      const deleted = await deleteScheduledTaskAdmin(taskId);
      if (!deleted) return jsonResponse({ error: "Task not found" }, 404);

      console.log(
        `🗑️ Admin ${user.email} deleted scheduled task ${taskId}`,
      );
      return jsonResponse({ ok: true });
    }

    // ============ ADMIN: List all sandboxes (API ground truth + DB state) ============

    if (url.pathname === "/admin/sandboxes" && req.method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const liveSandboxes = await listAllSandboxes();
      if (!liveSandboxes) {
        return jsonResponse(
          { error: "Failed to list sandboxes from API" },
          502,
        );
      }

      // Get all agents with sandbox_id from DB
      const agentsWithSandbox = await sql`
        SELECT a.id as agent_id, a.agent_name, a.agent_address, a.sandbox_id,
               a.user_id, a.worker_status, a.worker_last_heartbeat_at,
               u.email as user_email
        FROM agents a
        JOIN users u ON a.user_id = u.id
        WHERE a.sandbox_id IS NOT NULL
      `;

      const dbSandboxIds = new Set(
        agentsWithSandbox.map((a) => a.sandbox_id as string),
      );
      const agentBySandboxId = new Map(
        agentsWithSandbox.map((a) => [a.sandbox_id as string, a]),
      );

      // deno-lint-ignore no-explicit-any
      const sandboxes: any[] = [];
      for (const [sandboxId, metadata] of liveSandboxes) {
        const labels = metadata.labels || {};
        const dbAgent = agentBySandboxId.get(sandboxId);
        sandboxes.push({
          sandboxId,
          status: metadata.status || "unknown",
          region: metadata.region,
          labels,
          agentId: dbAgent ? dbAgent.agent_id : labels["agent-id"] || null,
          userId: dbAgent ? dbAgent.user_id : labels["user-id"] || null,
          agentName: dbAgent ? dbAgent.agent_name : null,
          userEmail: dbAgent ? dbAgent.user_email : null,
          workerStatus: dbAgent ? dbAgent.worker_status : null,
          dbTracked: !!dbAgent,
          orphaned: !dbAgent && !!(labels["agent-id"] || labels["user-id"]),
        });
      }

      // Also include DB-tracked sandboxes not found in the API
      for (const agent of agentsWithSandbox) {
        const sandboxId = agent.sandbox_id as string;
        if (!liveSandboxes.has(sandboxId)) {
          sandboxes.push({
            sandboxId,
            status: "not_in_api",
            region: null,
            labels: {},
            agentId: agent.agent_id,
            userId: agent.user_id,
            agentName: agent.agent_name,
            userEmail: agent.user_email,
            workerStatus: agent.worker_status,
            dbTracked: true,
            orphaned: false,
            staleReference: true,
          });
        }
      }

      return jsonResponse({
        total: sandboxes.length,
        apiSandboxes: liveSandboxes.size,
        dbTracked: dbSandboxIds.size,
        sandboxes,
      });
    }

    // ============ ADMIN: Audit/sync all sandbox state ============

    if (url.pathname === "/admin/sync-sandboxes" && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      console.log(
        `🔍 Admin ${user.email} triggered manual sandbox sync`,
      );
      const result = await monitorSandboxes();

      return jsonResponse({ ok: true, ...result });
    }

    // ============ ADMIN: Snapshot Management ============

    if (url.pathname === "/admin/snapshots" && req.method === "GET") {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const [snapshots, installScriptTemplate] = await Promise.all([
        listSnapshots(),
        getSystemConfig("snapshot_install_script"),
      ]);

      return htmlResponse(
        snapshotManagementPage({
          currentUser: user,
          snapshots,
          installScriptTemplate: installScriptTemplate ??
            "#!/bin/bash\nset -euo pipefail\n\n# Install packages and tools here\n# This script runs inside the staging sandbox\n\napt-get update\napt-get install -y \\\n  build-essential \\\n  curl \\\n  git\n",
        }),
      );
    }

    if (
      url.pathname === "/admin/snapshots/create-staging" &&
      req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      try {
        const body = await req.json();
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) return jsonResponse({ error: "Name is required" }, 400);

        const description = typeof body.description === "string"
          ? body.description.trim()
          : undefined;
        const installScript = typeof body.install_script === "string"
          ? body.install_script
          : undefined;

        console.log(
          `📸 Admin ${user.email} creating staging snapshot "${name}"`,
        );
        const result = await createStagingSnapshot({
          name,
          description,
          installScript,
          adminEmail: user.email,
        });

        return jsonResponse({
          ok: true,
          snapshot: result.snapshot,
          sshInfo: result.sshInfo,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`📸 Staging snapshot creation failed: ${errMsg}`);
        return jsonResponse({ error: errMsg }, 500);
      }
    }

    if (
      url.pathname === "/admin/snapshots/save-install-script" &&
      req.method === "POST"
    ) {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      try {
        const body = await req.json();
        const installScript = typeof body.install_script === "string"
          ? body.install_script
          : "";

        await setSystemConfig("snapshot_install_script", installScript);
        console.log(
          `📸 Admin ${user.email} updated install script template`,
        );
        return jsonResponse({ ok: true });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: errMsg }, 500);
      }
    }

    // Snapshot action routes: /admin/snapshots/:id/:action
    const snapshotActionMatch = url.pathname.match(
      /^\/admin\/snapshots\/(\d+)\/(ssh|run-script|finalize|set-default|delete)$/,
    );
    if (snapshotActionMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const snapshotId = parseInt(snapshotActionMatch[1], 10);
      const action = snapshotActionMatch[2];

      try {
        switch (action) {
          case "ssh": {
            console.log(
              `📸 Admin ${user.email} requesting SSH for snapshot ${snapshotId}`,
            );
            const sshInfo = await exposeStagingSnapshotSsh(snapshotId);
            return jsonResponse({ ok: true, sshInfo });
          }
          case "run-script": {
            console.log(
              `📸 Admin ${user.email} running install script for snapshot ${snapshotId}`,
            );
            const result = await runSnapshotInstallScript(snapshotId);
            return jsonResponse({
              ok: true,
              output: result.output,
              exitCode: result.exitCode,
            });
          }
          case "finalize": {
            console.log(
              `📸 Admin ${user.email} finalizing snapshot ${snapshotId}`,
            );
            const snapshot = await finalizeSnapshot(snapshotId);
            return jsonResponse({ ok: true, snapshot });
          }
          case "set-default": {
            console.log(
              `📸 Admin ${user.email} setting snapshot ${snapshotId} as default`,
            );
            await setSnapshotDefault(snapshotId);
            return jsonResponse({ ok: true });
          }
          case "delete": {
            console.log(
              `📸 Admin ${user.email} deleting snapshot ${snapshotId}`,
            );
            await deleteSnapshotFull(snapshotId);
            return jsonResponse({ ok: true });
          }
          default:
            return jsonResponse({ error: "Unknown action" }, 400);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `📸 Snapshot action "${action}" failed for ${snapshotId}: ${errMsg}`,
        );
        return jsonResponse({ error: errMsg }, 500);
      }
    }

    // ============ ADMIN: User detail page (must come after specific /admin/user/ POST routes) ============

    if (url.pathname.startsWith("/admin/user/")) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const targetEmail = decodeURIComponent(
        url.pathname.replace("/admin/user/", ""),
      );

      const targetUserResult =
        await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
      if (targetUserResult.length === 0) {
        return htmlResponse("<h1>User not found</h1>", 404);
      }

      const targetUser = targetUserResult[0] as unknown as Record<
        string,
        unknown
      >;
      const targetUserId = targetUser.id as number;

      return streamingHtmlResponse(`User: ${targetEmail}`, user, async () => {
        const [
          executions,
          scheduledTasks,
          statsResult,
          pendingEmailResult,
          agents,
        ] = await Promise.all([
          sql`SELECT se.*, a.agent_name, a.agent_address FROM sandbox_executions se
              LEFT JOIN agents a ON se.agent_id = a.id
              WHERE se.user_id = ${targetUserId} ORDER BY se.created_at DESC LIMIT 50`,
          sql`SELECT st.*, a.agent_name, a.agent_address FROM scheduled_tasks st
              LEFT JOIN agents a ON st.agent_id = a.id
              WHERE st.user_id = ${targetUserId}
              ORDER BY CASE WHEN st.status = 'pending' THEN 0 ELSE 1 END, st.next_run_at DESC LIMIT 50`,
          sql`SELECT COUNT(*) as count, COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions WHERE user_id = ${targetUserId}`,
          sql`SELECT COUNT(*) as count FROM pending_emails WHERE user_id = ${targetUserId}`,
          getUserAgents(targetUserId),
        ]);

        return adminUserDetailContent({
          currentUser: user,
          targetUser,
          agents,
          executions: executions as unknown as Record<string, unknown>[],
          scheduledTasks: scheduledTasks as unknown as Record<
            string,
            unknown
          >[],
          totalExecutions: Number(statsResult[0].count),
          totalCost: Number(statsResult[0].total),
          pendingEmails: Number(pendingEmailResult[0].count),
        });
      });
    }

    // ============ EXECUTION DETAIL (user) ============

    if (url.pathname.match(/^\/execution\/\d+$/)) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");

      const executionId = parseInt(url.pathname.split("/")[2], 10);
      const execution = await getSandboxExecution(executionId, user.id);
      if (!execution) {
        return htmlResponse("<h1>404 — Execution not found</h1>", 404);
      }

      const isLive = execution.status === "queued" ||
        execution.status === "started" || execution.status === "running";
      return htmlResponse(
        executionDetailPage({
          execution,
          isLive,
          isAdmin: false,
          backUrl: "/dashboard",
        }, user),
      );
    }

    // ============ EXECUTION DETAIL (admin) ============

    if (url.pathname.match(/^\/admin\/execution\/\d+$/)) {
      const user = await getSessionUser(req);
      if (!user) return redirect("/login");
      if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

      const executionId = parseInt(url.pathname.split("/")[3], 10);
      const execution = await getSandboxExecutionAdmin(executionId);
      if (!execution) {
        return htmlResponse("<h1>404 — Execution not found</h1>", 404);
      }

      const isLive = execution.status === "queued" ||
        execution.status === "started" || execution.status === "running";
      return htmlResponse(
        executionDetailPage({
          execution,
          isLive,
          isAdmin: true,
          backUrl: "/admin",
        }, user),
      );
    }

    // ============ SSE: Execution log stream ============

    if (url.pathname.match(/^\/api\/execution\/\d+\/stream$/)) {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const executionId = parseInt(url.pathname.split("/")[3], 10);

      // Check access: user owns it, or is admin
      let execution: Record<string, unknown> | null;
      if (user.is_admin) {
        execution = await getSandboxExecutionAdmin(executionId);
      } else {
        execution = await getSandboxExecution(executionId, user.id);
      }
      if (!execution) return jsonResponse({ error: "Not found" }, 404);

      const status = execution.status as string;

      // Completed execution: send stored log and close
      if (
        status === "success" || status === "failure" || status === "timeout"
      ) {
        const logOutput = (execution.log_output as string) ||
          "No log output available.";
        const body = new ReadableStream({
          start(controller) {
            const data = JSON.stringify({
              text: logOutput,
              done: true,
              status,
            });
            controller.enqueue(
              new TextEncoder().encode(`event: log\ndata: ${data}\n\n`),
            );
            controller.close();
          },
        });
        return new Response(body, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          },
        });
      }

      // Running execution: stream live logs
      // Fast path: if execution is in this isolate's memory, read from sandbox filesystem
      // Fallback: poll the database for log_output updates (cross-isolate support)
      // Support client-provided offset for reconnection (avoids duplicate log content)
      const offsetParam = url.searchParams.get("offset");
      let bytesSent = offsetParam ? parseInt(offsetParam, 10) || 0 : 0;
      let pollCount = 0;
      const POLL_INTERVAL = 2000;

      // Dynamic max polls: cover the user's execution timeout + 20% buffer
      const execUserId = execution.user_id as number;
      const execOwner = await getUserV2(execUserId);
      const userTimeoutSec = execOwner?.execution_timeout_seconds ?? 1200;
      const MAX_POLLS = Math.ceil(
        (userTimeoutSec * 1.2) / (POLL_INTERVAL / 1000),
      );

      let intervalHandle: ReturnType<typeof setInterval>;
      const body = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          const send = (text: string, done: boolean, status?: string) => {
            const data = JSON.stringify({
              text,
              done,
              status: status ?? undefined,
            });
            controller.enqueue(encoder.encode(`event: log\ndata: ${data}\n\n`));
          };

          // Send a keepalive comment immediately so the connection is established
          controller.enqueue(encoder.encode(`:ok\n\n`));

          intervalHandle = setInterval(async () => {
            pollCount++;
            try {
              // Try in-memory fast path first (same isolate)
              const stillInMemory = isExecutionRunning(executionId);

              if (stillInMemory) {
                // Fast path: read directly from sandbox filesystem
                const log = await readRunningExecutionLog(executionId);
                if (log && log.length > bytesSent) {
                  send(log.slice(bytesSent), false);
                  bytesSent = log.length;
                }
                // Send keepalive on in-memory path too (proxies don't care which path we're on)
                if (pollCount % 10 === 0) {
                  controller.enqueue(encoder.encode(`:keepalive\n\n`));
                }
                return;
              }

              // DB fallback: poll database for log_output updates (cross-isolate)
              const current = user.is_admin
                ? await getSandboxExecutionAdmin(executionId)
                : await getSandboxExecution(executionId, user.id);
              if (!current) {
                clearInterval(intervalHandle);
                send("", true, "unknown");
                controller.close();
                return;
              }
              const currentStatus = current.status as string;
              const currentLog = (current.log_output as string) || "";

              // Send any new log content
              if (currentLog.length > bytesSent) {
                send(currentLog.slice(bytesSent), false);
                bytesSent = currentLog.length;
              }

              // Check if execution reached a terminal state
              if (
                currentStatus === "success" || currentStatus === "failure" ||
                currentStatus === "timeout"
              ) {
                clearInterval(intervalHandle);
                send("", true, currentStatus);
                controller.close();
                return;
              }

              // Still running — send a keepalive comment every 10 polls (~20s) to prevent proxy timeouts
              if (pollCount % 10 === 0) {
                controller.enqueue(encoder.encode(`:keepalive\n\n`));
              }

              // Give up if we've exceeded max polls
              if (pollCount >= MAX_POLLS) {
                clearInterval(intervalHandle);
                // One final DB check for terminal state
                const final = user.is_admin
                  ? await getSandboxExecutionAdmin(executionId)
                  : await getSandboxExecution(executionId, user.id);
                const finalLog = (final?.log_output as string) || "";
                const rawStatus = (final?.status as string) || "timeout";
                // Map non-terminal statuses to "timeout" — if we hit MAX_POLLS the execution
                // is either stuck or still running beyond our streaming budget
                const finalStatus =
                  (rawStatus === "success" || rawStatus === "failure" ||
                      rawStatus === "timeout")
                    ? rawStatus
                    : "timeout";
                if (finalLog.length > bytesSent) {
                  send(finalLog.slice(bytesSent), false);
                }
                send("", true, finalStatus);
                controller.close();
                return;
              }
            } catch {
              clearInterval(intervalHandle);
              try {
                send("", true, "error");
                controller.close();
              } catch { /* stream already closed */ }
            }
          }, POLL_INTERVAL);
        },
        cancel() {
          clearInterval(intervalHandle);
        },
      });

      return new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    // ============ SSH API ============

    const sshPathMatch = url.pathname.match(/^\/api\/ssh\/(\d+)$/);
    if (sshPathMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(sshPathMatch[1], 10);

      const agent = await getAgentById(agentId);
      if (!agent) return jsonResponse({ error: "Agent not found" }, 404);
      if (agent.user_id !== user.id) {
        return jsonResponse({ error: "Forbidden" }, 403);
      }

      try {
        const sshInfo = await exposeSandboxSsh(user, agent);
        return jsonResponse(sshInfo);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`❌ SSH expose error for agent ${agentId}:`, errMsg);
        return jsonResponse({
          error: "Failed to expose SSH",
          code: "SSH_EXPOSE_FAILED",
        }, 500);
      }
    }

    // ============ FILE BROWSER API ============

    const browsePathMatch = url.pathname.match(/^\/api\/browse\/(\d+)$/);
    if (browsePathMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(browsePathMatch[1], 10);

      const agent = await getAgentById(agentId);
      if (!agent) return jsonResponse({ error: "Agent not found" }, 404);
      if (agent.user_id !== user.id) {
        return jsonResponse({ error: "Forbidden" }, 403);
      }

      try {
        const result = await exposeSandboxFileBrowser(user, agent);
        return jsonResponse(result);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `❌ File browser expose error for agent ${agentId}:`,
          errMsg,
        );
        responseStatus = 500;
        return jsonResponse({
          error: "Failed to start file browser",
          code: "BROWSE_FAILED",
        }, 500);
      }
    }

    // ============ VOLUME DOWNLOAD API ============

    const downloadPathMatch = url.pathname.match(/^\/api\/download\/(\d+)$/);
    if (downloadPathMatch && req.method === "POST") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

      const agentId = parseInt(downloadPathMatch[1], 10);

      const agent = await getAgentById(agentId);
      if (!agent) return jsonResponse({ error: "Agent not found" }, 404);
      if (agent.user_id !== user.id) {
        return jsonResponse({ error: "Forbidden" }, 403);
      }

      try {
        const result = await downloadAgentVolume(user, agent);
        return new Response(result.data, {
          headers: {
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="${result.filename}"`,
            "Content-Length": String(result.data.byteLength),
            "Cache-Control": "no-store",
          },
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`❌ Volume download error for agent ${agentId}:`, errMsg);
        if (errMsg.includes("100MB limit")) {
          return jsonResponse({ error: errMsg }, 413);
        }
        return jsonResponse({
          error: "Failed to create volume archive",
          code: "DOWNLOAD_FAILED",
        }, 500);
      }
    }

    // ============ JSON API ============

    if (url.pathname === "/api/stats") {
      const user = await getSessionUser(req);
      if (!user) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!user.is_admin) return jsonResponse({ error: "Forbidden" }, 403);

      const [users, scheduledTasks, executions] = await Promise.all([
        sql`SELECT COUNT(*) as count FROM users`,
        sql`SELECT status, COUNT(*) as count FROM scheduled_tasks GROUP BY status ORDER BY count DESC`,
        sql`SELECT COUNT(*) as count FROM sandbox_executions`,
      ]);

      const tasksByStatus: Record<string, number> = {};
      for (const row of scheduledTasks) {
        tasksByStatus[row.status as string] = Number(row.count);
      }

      return jsonResponse({
        name: "emaila.gent",
        version: "v2 (Deno Deploy + PostgreSQL)",
        status: "running",
        stats: {
          users: Number(users[0].count),
          total_executions: Number(executions[0].count),
          scheduled_tasks_by_status: tasksByStatus,
        },
        email: AGENT_EMAIL,
      });
    }

    // 404
    responseStatus = 404;
    console.log(`🔍 404 — no route matched: ${method} ${path}`);
    return htmlResponse(
      `<div style="text-align:center; padding: 60px; font-family: sans-serif;">
      <h1>404</h1><p>Page not found.</p><a href="/">← Home</a>
    </div>`,
      404,
    );
  } catch (err) {
    const elapsed = Date.now() - requestStart;
    responseStatus = 500;
    console.error(
      `💥 Unhandled error in ${method} ${path} (${elapsed}ms):`,
      err,
    );
    return new Response("Internal Server Error", { status: 500 });
  } finally {
    if (path !== "/healthz") {
      const elapsed = Date.now() - requestStart;
      const slow = elapsed > 1000 ? " [SLOW]" : "";
      console.log(
        `📤 ${method} ${path} → ${responseStatus} (${elapsed}ms)${slow}`,
      );
    }
  }
});
