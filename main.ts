/**
 * emaila.gent — Main HTTP server for Deno Deploy.
 *
 * Routes:
 *   GET  /                    — Public home page
 *   GET  /login               — Login form
 *   POST /auth/send-link      — Send magic link email
 *   GET  /auth/verify         — Verify magic link token
 *   GET  /auth/logout         — Clear session
 *   GET  /verify-email        — Verify email address (first-email flow)
 *   GET  /dashboard           — Authenticated user dashboard
 *   GET  /admin               — Admin dashboard
 *   GET  /admin/user/:email   — Admin user detail
 *   POST /admin/update-max-agents — Update user agent limit
 *   POST /admin/backfill-proactive — Seed proactive suggestions for all verified users
 *   GET  /execution/:id       — Execution detail page (user)
 *   GET  /admin/execution/:id — Execution detail page (admin)
 *   GET  /api/execution/:id/stream — SSE live log stream
 *   GET  /api/stats           — JSON stats
 *   DELETE /api/scheduled-tasks/:id — Delete a scheduled task
 *   POST /webhook/email       — Resend inbound email webhook
 *   GET  /healthz             — Health check
 *
 * Cron:
 *   Every 15 minutes — run scheduled tasks
 */

import sql from "./db/client.ts";
import {
  initDatabase,
  verifyEmailToken,
  verifyUser,
  getUserV2,
  getUserAgents,
  getAgentById,
  getSandboxExecution,
  getSandboxExecutionAdmin,
  deleteScheduledTask,
  getOrCreateAgent,
  updateUserMaxAgents,
  MAX_AGENTS_PER_USER,
  updateUserRateLimit,
  updateUserDailySpendLimit,
  getTenantByDomain,
  getDefaultTenant,
  getTenantById,
  getAllTenants,
  createTenant,
  updateTenant,
  tenantDefaultAgentAddress,
  type Tenant,
} from "./db/schema.ts";
import {
  sendMagicLink,
  verifyMagicToken,
  getSessionUser,
  createSession,
  sessionCookie,
  clearSessionCookie,
  cleanupExpiredAuth,
} from "./lib/auth.ts";
import {
  homePage,
  loginPage,
  magicLinkSentPage,
  authErrorPage,
  dashboardContent,
  adminDashboardContent,
  adminUserDetailContent,
  executionDetailPage,
  adminTenantsPage,
  adminTenantFormPage,
  jsonResponse,
  htmlResponse,
  redirect,
  streamingHtmlResponse,
} from "./lib/pages.ts";
import {
  isExecutionRunning,
  readRunningExecutionLog,
  exposeSandboxSsh,
} from "./lib/sandbox-orchestrator.ts";
import { parseInboundWebhook, verifyWebhookSignature, retrieveReceivedEmail } from "./lib/email.ts";
import { handleInboundEmail, processPendingEmailsForUser } from "./email-handler.ts";
import { runScheduledTasks } from "./task-runner.ts";
import { seedProactiveSuggestionsTask } from "./lib/proactive-suggestions.ts";
import { monitorSandboxes } from "./sandbox-monitor.ts";

/** Resolve the tenant from the request's Host header, falling back to default. */
async function resolveTenantFromRequest(req: Request): Promise<Tenant> {
  try {
    const host = new URL(req.url).hostname;
    const tenant = await getTenantByDomain(host);
    if (tenant) return tenant;
  } catch { /* fallback */ }
  return await getDefaultTenant();
}

// ============ CRON: Scheduled task runner ============

Deno.cron("run-scheduled-tasks", "*/15 * * * *", async () => {
  try {
    await runScheduledTasks();
  } catch (err) {
    console.error("❌ Cron task runner error:", err);
  }
});

// ============ CRON: Sandbox health monitor ============

Deno.cron("monitor-sandboxes", "*/5 * * * *", async () => {
  try {
    await monitorSandboxes();
  } catch (err) {
    console.error("❌ Sandbox monitor error:", err);
  }
});

// ============ CRON: Cleanup expired auth tokens ============

Deno.cron("cleanup-expired-auth", "0 * * * *", async () => {
  try {
    await cleanupExpiredAuth();
  } catch (err) {
    console.error("❌ Auth cleanup error:", err);
  }
});

// ============ HTTP SERVER ============

Deno.serve({ port: 8000 }, async (req: Request): Promise<Response> => {
  await initDatabase();

  const url = new URL(req.url);
  const baseUrl = `${url.protocol}//${url.host}`;

  // Auth cleanup moved to hourly cron — see cleanup-expired-auth cron registration above.

  // ============ HEALTH CHECK ============

  if (url.pathname === "/healthz") {
    return new Response("ok", { status: 200 });
  }

  // ============ WEBHOOK: Resend inbound email ============

  if (url.pathname === "/webhook/email" && req.method === "POST") {
    try {
      const body = await req.text();

      // Verify webhook signature (if secret is configured)
      const isValid = await verifyWebhookSignature(body, req.headers);
      if (!isValid) {
        console.warn("⚠️ Webhook signature verification failed");
        return new Response("Unauthorized", { status: 401 });
      }

      const payload = JSON.parse(body);
      const email = parseInboundWebhook(payload);

      if (!email) {
        console.warn("⚠️ Could not parse inbound email webhook payload");
        return new Response("Bad Request", { status: 400 });
      }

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
            const fullEmail = await retrieveReceivedEmail(email.emailId, email.attachments?.length);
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
            console.log(`📨 Retrieved full email content for ${email.emailId}`);
          } catch (err) {
            console.error(
              `⚠️ Failed to retrieve email content (id: ${email.emailId}), proceeding with webhook data:`,
              err,
            );
          }
        } else {
          console.warn("⚠️ No email_id in webhook payload, using webhook data directly");
        }
        await handleInboundEmail(emailToProcess);
      } catch (err) {
        console.error("❌ Email handler error:", err);
      }

      return new Response("OK", { status: 200 });
    } catch (err) {
      console.error("❌ Webhook error:", err);
      return new Response("Internal Server Error", { status: 500 });
    }
  }

  // ============ PUBLIC ROUTES ============

  // Resolve tenant from Host header (cached, fast)
  const tenant = await resolveTenantFromRequest(req);

  if (url.pathname === "/") {
    const user = await getSessionUser(req);
    const cacheHeaders = user
      ? { "Cache-Control": "private, no-store" }
      : { "Cache-Control": "public, max-age=300", "Vary": "Cookie" };
    return htmlResponse(homePage(user, tenant), 200, cacheHeaders);
  }

  if (url.pathname === "/login") {
    return htmlResponse(loginPage(undefined, undefined, tenant), 200, { "Cache-Control": "public, max-age=300" });
  }

  if (url.pathname === "/auth/send-link" && req.method === "POST") {
    const formData = await req.formData();
    const email = (formData.get("email") as string || "").trim().toLowerCase();

    if (!email || !email.includes("@")) {
      return htmlResponse(loginPage(undefined, "Please enter a valid email address.", tenant));
    }

    const result = await sendMagicLink(email, baseUrl, tenant);
    if (!result.success) {
      return htmlResponse(loginPage(undefined, result.error || "Something went wrong.", tenant));
    }

    return htmlResponse(magicLinkSentPage(email, tenant));
  }

  if (url.pathname === "/auth/verify") {
    const token = url.searchParams.get("token") || "";
    if (!token) {
      return htmlResponse(authErrorPage("No token provided.", tenant), 400);
    }

    const result = await verifyMagicToken(token);
    if (!result) {
      return htmlResponse(
        authErrorPage("This link has expired or has already been used. Please request a new one.", tenant),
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

  if (url.pathname === "/verify-email") {
    const token = url.searchParams.get("token") || "";
    if (!token) {
      return htmlResponse(authErrorPage("No verification token provided.", tenant), 400);
    }

    const userId = await verifyEmailToken(token);
    if (userId === null) {
      const agentEmail = tenantDefaultAgentAddress(tenant);
      return htmlResponse(
        authErrorPage(`This verification link has expired or has already been used. Send another email to ${agentEmail} and you'll receive a new link.`, tenant),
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
      try {
        await processPendingEmailsForUser({ ...user, status: "verified" });
      } catch (err) {
        console.error(`Failed to process pending emails for ${user.email}:`, err);
      }

      // Seed default daily proactive suggestions cron for the user's default agent
      try {
        const userTenant = user.tenant_id ? (await getTenantById(user.tenant_id)) ?? tenant : tenant;
        const defaultAgentAddr = tenantDefaultAgentAddress(userTenant);
        const { agent } = await getOrCreateAgent(user.id, defaultAgentAddr, userTenant.id, userTenant.default_agent_local);
        await seedProactiveSuggestionsTask(user.id, agent.id);
      } catch (err) {
        console.error(`Failed to seed proactive suggestions for ${user.email}:`, err);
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
      const [executions, scheduledTasks, statsResult, agents] =
        await Promise.all([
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
        scheduledTasks: scheduledTasks as unknown as Record<string, unknown>[],
        totalExecutions: Number(statsResult[0].count),
        totalCost: Number(statsResult[0].total),
        tenant,
      });
    }, tenant);
  }

  // ============ DELETE SCHEDULED TASK ============

  const deleteTaskMatch = url.pathname.match(/^\/api\/scheduled-tasks\/(\d+)$/);
  if (deleteTaskMatch && req.method === "DELETE") {
    const user = await getSessionUser(req);
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

    const taskId = Number(deleteTaskMatch[1]);
    const deleted = await deleteScheduledTask(taskId, user.id);
    if (!deleted) return jsonResponse({ error: "Task not found" }, 404);

    console.log(`🗑️ User ${user.email} deleted scheduled task ${taskId}`);
    return jsonResponse({ ok: true });
  }

  // ============ ADMIN ROUTES ============

  if (url.pathname === "/admin") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    return streamingHtmlResponse("Admin", user, async () => {
      const [allUsers, totalUsersResult, execStatsResult, costPerUser, pendingVerifResult, pendingTasksResult, recentExecutions] =
        await Promise.all([
          sql`SELECT * FROM users ORDER BY created_at DESC`,
          sql`SELECT COUNT(*) as count FROM users`,
          sql`SELECT COUNT(*) as count, COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions`,
          sql`SELECT u.email, u.name, COUNT(se.id) as execution_count, COALESCE(SUM(se.cost_usd), 0) as total_cost
              FROM users u LEFT JOIN sandbox_executions se ON se.user_id = u.id
              GROUP BY u.id, u.email, u.name ORDER BY total_cost DESC`,
          sql`SELECT COUNT(*) as count FROM users WHERE status = 'pending_verification'`,
          sql`SELECT COUNT(*) as count FROM scheduled_tasks WHERE status = 'pending'`,
          sql`SELECT se.*, u.email as user_email, a.agent_name, a.agent_address FROM sandbox_executions se
              JOIN users u ON se.user_id = u.id
              LEFT JOIN agents a ON se.agent_id = a.id
              ORDER BY se.created_at DESC LIMIT 100`,
        ]);

      return adminDashboardContent({
        currentUser: user,
        allUsers: allUsers as unknown as Record<string, unknown>[],
        recentExecutions: recentExecutions as unknown as Record<string, unknown>[],
        totalUsers: Number(totalUsersResult[0].count),
        totalExecutions: Number(execStatsResult[0].count),
        totalCost: Number(execStatsResult[0].total),
        costPerUser: costPerUser as unknown as Record<string, unknown>[],
        pendingVerifications: Number(pendingVerifResult[0].count),
        pendingTasks: Number(pendingTasksResult[0].count),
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
    if (maxAgents !== null && (isNaN(maxAgents) || maxAgents < 1 || maxAgents > 100)) {
      return htmlResponse("<h1>400 — max_agents must be between 1 and 100 (or blank for default)</h1>", 400);
    }

    await updateUserMaxAgents(targetUserId, maxAgents);
    console.log(`🔧 Admin ${user.email} set max_agents=${maxAgents ?? "default"} for user ${targetUserId}`);

    return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
  }

  // ============ ADMIN: Update user rate limit ============

  if (url.pathname.startsWith("/admin/user/") && url.pathname.endsWith("/rate-limit") && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const targetEmail = decodeURIComponent(url.pathname.replace("/admin/user/", "").replace("/rate-limit", ""));
    const targetUserResult = await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
    if (targetUserResult.length === 0) return htmlResponse("<h1>User not found</h1>", 404);

    const targetUserId = targetUserResult[0].id as number;
    const formData = await req.formData();
    const rawValue = (formData.get("rate_limit_per_hour") as string || "").trim();
    const rateLimitPerHour = rawValue === "" ? null : parseInt(rawValue, 10);

    if (rateLimitPerHour !== null && (isNaN(rateLimitPerHour) || rateLimitPerHour < 0 || rateLimitPerHour > 10000)) {
      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    await updateUserRateLimit(targetUserId, rateLimitPerHour);
    console.log(`⚙️ Admin ${user.email} set rate limit for ${targetEmail} to ${rateLimitPerHour ?? "default"}/hour`);

    return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
  }

  // ============ ADMIN: Update user daily spend limit ============

  if (url.pathname.startsWith("/admin/user/") && url.pathname.endsWith("/daily-spend-limit") && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const targetEmail = decodeURIComponent(url.pathname.replace("/admin/user/", "").replace("/daily-spend-limit", ""));
    const targetUserResult = await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
    if (targetUserResult.length === 0) return htmlResponse("<h1>User not found</h1>", 404);

    const targetUserId = targetUserResult[0].id as number;
    const formData = await req.formData();
    const rawValue = (formData.get("daily_spend_limit_usd") as string || "").trim();
    const dailySpendLimit = rawValue === "" ? null : parseFloat(rawValue);

    if (dailySpendLimit !== null && (isNaN(dailySpendLimit) || dailySpendLimit < 0 || dailySpendLimit > 10000)) {
      return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
    }

    await updateUserDailySpendLimit(targetUserId, dailySpendLimit);
    console.log(`💰 Admin ${user.email} set daily spend limit for ${targetEmail} to $${dailySpendLimit ?? "no limit"}/24h`);

    return redirect(`/admin/user/${encodeURIComponent(targetEmail)}`);
  }

  // ============ ADMIN: Backfill proactive suggestions for all verified users ============

  if (url.pathname === "/admin/backfill-proactive" && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const rows = await sql`
      SELECT id AS user_id, tenant_id FROM users WHERE status = 'verified'
    `;

    let seeded = 0;
    for (const row of rows) {
      try {
        const userTenantId = row.tenant_id as number | null;
        const userTenant = userTenantId ? (await getTenantById(userTenantId)) ?? tenant : tenant;
        const defaultAgentAddr = tenantDefaultAgentAddress(userTenant);
        const { agent } = await getOrCreateAgent(row.user_id as number, defaultAgentAddr, userTenant.id, userTenant.default_agent_local);
        const created = await seedProactiveSuggestionsTask(
          row.user_id as number,
          agent.id,
        );
        if (created) seeded++;
      } catch (err) {
        console.error(`Failed to seed proactive task for user ${row.user_id}:`, err);
      }
    }

    console.log(`🌅 Admin ${user.email} backfilled proactive suggestions: ${seeded} new task(s) for ${rows.length} verified user(s)`);
    return jsonResponse({ ok: true, verified_users: rows.length, tasks_seeded: seeded });
  }

  // ============ ADMIN: Tenant management ============

  if (url.pathname === "/admin/tenants" && req.method === "GET") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const tenants = await getAllTenants();
    return htmlResponse(adminTenantsPage(tenants, user));
  }

  if (url.pathname === "/admin/tenants/new" && req.method === "GET") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    return htmlResponse(adminTenantFormPage(user));
  }

  if (url.pathname === "/admin/tenants" && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const formData = await req.formData();
    const domain = (formData.get("domain") as string || "").trim().toLowerCase();
    const displayName = (formData.get("display_name") as string || "").trim();
    const baseUrlVal = (formData.get("base_url") as string || "").trim();
    const fromName = (formData.get("from_name") as string || "").trim();
    const defaultAgentLocal = (formData.get("default_agent_local") as string || "agent").trim();
    const brandColor = (formData.get("brand_color") as string || "#2563eb").trim();

    if (!domain || !displayName || !baseUrlVal || !fromName) {
      return htmlResponse("<h1>400 — All fields are required</h1>", 400);
    }

    try {
      await createTenant({ domain, displayName, baseUrl: baseUrlVal, fromName, defaultAgentLocal, brandColor });
      console.log(`🏢 Admin ${user.email} created tenant: ${domain}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("duplicate") || errMsg.includes("23505")) {
        return htmlResponse(`<h1>400 — Tenant with domain "${domain}" already exists</h1>`, 400);
      }
      throw err;
    }

    return redirect("/admin/tenants");
  }

  const tenantEditMatch = url.pathname.match(/^\/admin\/tenants\/(\d+)$/);
  if (tenantEditMatch && req.method === "GET") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const tenantId = parseInt(tenantEditMatch[1], 10);
    const editTenant = await getTenantById(tenantId);
    if (!editTenant) return htmlResponse("<h1>404 — Tenant not found</h1>", 404);

    return htmlResponse(adminTenantFormPage(user, editTenant));
  }

  if (tenantEditMatch && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const tenantId = parseInt(tenantEditMatch[1], 10);
    const formData = await req.formData();
    const displayName = (formData.get("display_name") as string || "").trim();
    const baseUrlVal = (formData.get("base_url") as string || "").trim();
    const fromName = (formData.get("from_name") as string || "").trim();
    const defaultAgentLocal = (formData.get("default_agent_local") as string || "").trim();
    const brandColor = (formData.get("brand_color") as string || "").trim();
    const isActive = formData.has("is_active");

    await updateTenant(tenantId, {
      displayName: displayName || undefined,
      baseUrl: baseUrlVal || undefined,
      fromName: fromName || undefined,
      defaultAgentLocal: defaultAgentLocal || undefined,
      brandColor: brandColor || undefined,
      isActive,
    });
    console.log(`🏢 Admin ${user.email} updated tenant ${tenantId}`);

    return redirect("/admin/tenants");
  }

  // ============ ADMIN: User detail page (must come after specific /admin/user/ POST routes) ============

  if (url.pathname.startsWith("/admin/user/")) {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const targetEmail = decodeURIComponent(url.pathname.replace("/admin/user/", ""));

    const targetUserResult = await sql`SELECT * FROM users WHERE email = ${targetEmail}`;
    if (targetUserResult.length === 0) {
      return htmlResponse("<h1>User not found</h1>", 404);
    }

    const targetUser = targetUserResult[0] as unknown as Record<string, unknown>;
    const targetUserId = targetUser.id as number;

    return streamingHtmlResponse(`User: ${targetEmail}`, user, async () => {
      const [executions, scheduledTasks, statsResult, pendingEmailResult, agents] =
        await Promise.all([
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
        scheduledTasks: scheduledTasks as unknown as Record<string, unknown>[],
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
    if (!execution) return htmlResponse("<h1>404 — Execution not found</h1>", 404);

    const isLive = execution.status === "started" || execution.status === "running";
    return htmlResponse(executionDetailPage({ execution, isLive, isAdmin: false, backUrl: "/dashboard" }, user));
  }

  // ============ EXECUTION DETAIL (admin) ============

  if (url.pathname.match(/^\/admin\/execution\/\d+$/)) {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const executionId = parseInt(url.pathname.split("/")[3], 10);
    const execution = await getSandboxExecutionAdmin(executionId);
    if (!execution) return htmlResponse("<h1>404 — Execution not found</h1>", 404);

    const isLive = execution.status === "started" || execution.status === "running";
    return htmlResponse(executionDetailPage({ execution, isLive, isAdmin: true, backUrl: "/admin" }, user));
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
    if (status === "success" || status === "failure" || status === "timeout") {
      const logOutput = (execution.log_output as string) || "No log output available.";
      const body = new ReadableStream({
        start(controller) {
          const data = JSON.stringify({ text: logOutput, done: true, status });
          controller.enqueue(new TextEncoder().encode(`event: log\ndata: ${data}\n\n`));
          controller.close();
        },
      });
      return new Response(body, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
      });
    }

    // Running execution: stream live logs
    // Fast path: if execution is in this isolate's memory, read from sandbox filesystem
    // Fallback: poll the database for log_output updates (cross-isolate support)
    const inMemory = isExecutionRunning(executionId);
    let bytesSent = 0;
    let pollCount = 0;
    const POLL_INTERVAL = inMemory ? 2000 : 3000;
    const MAX_POLLS = inMemory ? 150 : 100; // ~5 min either way

    let intervalHandle: ReturnType<typeof setInterval>;
    const body = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        intervalHandle = setInterval(async () => {
          pollCount++;
          try {
            // Check if execution is done (either left memory or hit poll limit)
            const stillInMemory = isExecutionRunning(executionId);

            if ((inMemory && !stillInMemory) || pollCount >= MAX_POLLS) {
              // Execution finished or timed out — send final log from DB and close
              clearInterval(intervalHandle);
              const final = user.is_admin
                ? await getSandboxExecutionAdmin(executionId)
                : await getSandboxExecution(executionId, user.id);
              const finalLog = (final?.log_output as string) || "";
              const finalStatus = (final?.status as string) || "unknown";
              const remaining = finalLog.slice(bytesSent);
              if (remaining) {
                const data = JSON.stringify({ text: remaining, done: false });
                controller.enqueue(encoder.encode(`event: log\ndata: ${data}\n\n`));
              }
              const doneData = JSON.stringify({ text: "", done: true, status: finalStatus });
              controller.enqueue(encoder.encode(`event: log\ndata: ${doneData}\n\n`));
              controller.close();
              return;
            }

            if (stillInMemory) {
              // Fast path: read directly from sandbox filesystem
              const log = await readRunningExecutionLog(executionId);
              if (log && log.length > bytesSent) {
                const newContent = log.slice(bytesSent);
                bytesSent = log.length;
                const data = JSON.stringify({ text: newContent, done: false });
                controller.enqueue(encoder.encode(`event: log\ndata: ${data}\n\n`));
              }
            } else {
              // DB fallback: poll database for log_output updates (cross-isolate)
              const current = user.is_admin
                ? await getSandboxExecutionAdmin(executionId)
                : await getSandboxExecution(executionId, user.id);
              if (!current) {
                clearInterval(intervalHandle);
                const doneData = JSON.stringify({ text: "", done: true, status: "unknown" });
                controller.enqueue(encoder.encode(`event: log\ndata: ${doneData}\n\n`));
                controller.close();
                return;
              }
              const currentStatus = current.status as string;
              const currentLog = (current.log_output as string) || "";

              // Send any new log content
              if (currentLog.length > bytesSent) {
                const newContent = currentLog.slice(bytesSent);
                bytesSent = currentLog.length;
                const data = JSON.stringify({ text: newContent, done: false });
                controller.enqueue(encoder.encode(`event: log\ndata: ${data}\n\n`));
              }

              // Check if execution reached a terminal state
              if (currentStatus === "success" || currentStatus === "failure" || currentStatus === "timeout") {
                clearInterval(intervalHandle);
                const doneData = JSON.stringify({ text: "", done: true, status: currentStatus });
                controller.enqueue(encoder.encode(`event: log\ndata: ${doneData}\n\n`));
                controller.close();
                return;
              }
            }
          } catch {
            clearInterval(intervalHandle);
            try {
              const doneData = JSON.stringify({ text: "", done: true, status: "error" });
              controller.enqueue(encoder.encode(`event: log\ndata: ${doneData}\n\n`));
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
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
    });
  }

  // ============ SSH API ============

  const sshPathMatch = url.pathname.match(/^\/api\/ssh\/(\d+)$/) ;
  if (sshPathMatch && req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

    const agentId = parseInt(sshPathMatch[1], 10);

    const agent = await getAgentById(agentId);
    if (!agent) return jsonResponse({ error: "Agent not found" }, 404);
    if (agent.user_id !== user.id) return jsonResponse({ error: "Forbidden" }, 403);

    try {
      const sshInfo = await exposeSandboxSsh(user, agent);
      return jsonResponse(sshInfo);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`❌ SSH expose error for agent ${agentId}:`, errMsg);
      return jsonResponse({ error: "Failed to expose SSH", code: "SSH_EXPOSE_FAILED" }, 500);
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
      name: tenant.display_name,
      domain: tenant.domain,
      version: "v2 (Deno Deploy + PostgreSQL)",
      status: "running",
      stats: {
        users: Number(users[0].count),
        total_executions: Number(executions[0].count),
        scheduled_tasks_by_status: tasksByStatus,
      },
      email: tenantDefaultAgentAddress(tenant),
    });
  }

  // 404
  return htmlResponse(
    `<div style="text-align:center; padding: 60px; font-family: sans-serif;">
      <h1>404</h1><p>Page not found.</p><a href="/">← Home</a>
    </div>`,
    404,
  );
});
