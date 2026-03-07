/**
 * Email Agent — HTTP endpoint.
 *
 * Routes:
 *   GET  /                  — Public home page
 *   GET  /login             — Login form
 *   POST /auth/send-link    — Send magic link email
 *   GET  /auth/verify       — Verify magic link token, set session
 *   GET  /auth/logout       — Clear session
 *   GET  /verify-email      — Verify email address from first-email magic link
 *   GET  /dashboard         — Authenticated user dashboard
 *   GET  /api/stats         — JSON stats (public)
 */

import {
  initDatabaseV2,
  verifyEmailToken,
  verifyUser,
  getUserV2,
} from "./db/schema-v2.ts";
import { sqlite } from "https://esm.town/v/std/sqlite/main.ts";
import {
  sendMagicLink,
  verifyMagicToken,
  getSessionUser,
  sessionCookie,
  clearSessionCookie,
  cleanupExpiredAuth,
} from "./lib/auth.ts";
import {
  homePage,
  loginPage,
  magicLinkSentPage,
  authErrorPage,
  emailVerifiedPage,
  dashboardPage,
  adminDashboardPage,
  adminUserDetailPage,
  jsonResponse,
  htmlResponse,
  redirect,
} from "./lib/pages.ts";

export default async function (req: Request): Promise<Response> {
  await initDatabaseV2();

  const url = new URL(req.url);
  const baseUrl = `${url.protocol}//${url.host}`;

  // Opportunistic cleanup (non-blocking)
  cleanupExpiredAuth().catch(() => {});

  // ============ PUBLIC ROUTES ============

  // Home page
  if (url.pathname === "/") {
    const user = await getSessionUser(req);
    return htmlResponse(homePage(user));
  }

  // Login page
  if (url.pathname === "/login") {
    return htmlResponse(loginPage());
  }

  // Send magic link
  if (url.pathname === "/auth/send-link" && req.method === "POST") {
    const formData = await req.formData();
    const email = (formData.get("email") as string || "").trim().toLowerCase();

    if (!email || !email.includes("@")) {
      return htmlResponse(loginPage(undefined, "Please enter a valid email address."));
    }

    const result = await sendMagicLink(email, baseUrl);
    if (!result.success) {
      return htmlResponse(loginPage(undefined, result.error || "Something went wrong."));
    }

    // Always show success (don't reveal whether email exists)
    return htmlResponse(magicLinkSentPage(email));
  }

  // Verify magic link
  if (url.pathname === "/auth/verify") {
    const token = url.searchParams.get("token") || "";
    if (!token) {
      return htmlResponse(authErrorPage("No token provided."), 400);
    }

    const result = await verifyMagicToken(token);
    if (!result) {
      return htmlResponse(
        authErrorPage("This link has expired or has already been used. Please request a new one."),
        401,
      );
    }

    return redirect("/dashboard", {
      "Set-Cookie": sessionCookie(result.sessionToken),
    });
  }

  // Logout
  if (url.pathname === "/auth/logout") {
    return redirect("/", {
      "Set-Cookie": clearSessionCookie(),
    });
  }

  // ============ EMAIL VERIFICATION (from first-email flow) ============

  if (url.pathname === "/verify-email") {
    const token = url.searchParams.get("token") || "";
    if (!token) {
      return htmlResponse(authErrorPage("No verification token provided."), 400);
    }

    const userId = await verifyEmailToken(token);
    if (userId === null) {
      return htmlResponse(
        authErrorPage("This verification link has expired or has already been used. Send another email to memory-do@valtown.email and you'll receive a new link."),
        401,
      );
    }

    // Mark user as verified
    await verifyUser(userId);
    const user = await getUserV2(userId);
    console.log(`✅ User ${user?.email} verified their email address`);

    // Process their pending emails in the background (non-blocking)
    // We import dynamically to avoid circular dependency
    if (user) {
      import("./email-handler-v2.ts").then(({ processPendingEmailsForUser }) => {
        processPendingEmailsForUser({ ...user, status: "verified" }).catch((err) => {
          console.error(`Failed to process pending emails for ${user.email}:`, err);
        });
      });
    }

    return htmlResponse(emailVerifiedPage(user?.email || ""));
  }

  // ============ AUTHENTICATED ROUTES ============

  // Dashboard
  if (url.pathname === "/dashboard") {
    const user = await getSessionUser(req);
    if (!user) {
      return redirect("/login");
    }

    const [executions, scheduledTasks, totalExecResult, totalCostResult] =
      await Promise.all([
        sqlite.execute({
          sql: `SELECT * FROM sandbox_executions
                WHERE user_id = ?
                ORDER BY created_at DESC
                LIMIT 50`,
          args: [user.id],
        }),
        sqlite.execute({
          sql: `SELECT * FROM scheduled_tasks
                WHERE user_id = ?
                ORDER BY
                  CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
                  next_run_at DESC
                LIMIT 50`,
          args: [user.id],
        }),
        sqlite.execute({
          sql: `SELECT COUNT(*) as count FROM sandbox_executions WHERE user_id = ?`,
          args: [user.id],
        }),
        sqlite.execute({
          sql: `SELECT COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions WHERE user_id = ?`,
          args: [user.id],
        }),
      ]);

    return htmlResponse(
      dashboardPage({
        user,
        executions: executions.rows as Record<string, unknown>[],
        scheduledTasks: scheduledTasks.rows as Record<string, unknown>[],
        totalExecutions: (totalExecResult.rows[0] as Record<string, unknown>)
          .count as number,
        totalCost: (totalCostResult.rows[0] as Record<string, unknown>)
          .total as number,
      }),
    );
  }

  // ============ ADMIN ROUTES ============

  if (url.pathname === "/admin") {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const [
      allUsers,
      totalUsersResult,
      totalExecsResult,
      totalCostResult,
      costPerUser,
      pendingVerifResult,
      pendingTasksResult,
      recentExecutions,
    ] = await Promise.all([
      sqlite.execute(`SELECT * FROM users ORDER BY created_at DESC`),
      sqlite.execute(`SELECT COUNT(*) as count FROM users`),
      sqlite.execute(`SELECT COUNT(*) as count FROM sandbox_executions`),
      sqlite.execute(`SELECT COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions`),
      sqlite.execute(`
        SELECT u.email, u.name,
               COUNT(se.id) as execution_count,
               COALESCE(SUM(se.cost_usd), 0) as total_cost
        FROM users u
        LEFT JOIN sandbox_executions se ON se.user_id = u.id
        GROUP BY u.id
        ORDER BY total_cost DESC
      `),
      sqlite.execute(`SELECT COUNT(*) as count FROM users WHERE status = 'pending_verification'`),
      sqlite.execute(`SELECT COUNT(*) as count FROM scheduled_tasks WHERE status = 'pending'`),
      sqlite.execute(`
        SELECT se.*, u.email as user_email
        FROM sandbox_executions se
        JOIN users u ON se.user_id = u.id
        ORDER BY se.created_at DESC
        LIMIT 100
      `),
    ]);

    return htmlResponse(
      adminDashboardPage({
        currentUser: user,
        allUsers: allUsers.rows as Record<string, unknown>[],
        recentExecutions: recentExecutions.rows as Record<string, unknown>[],
        totalUsers: (totalUsersResult.rows[0] as Record<string, unknown>).count as number,
        totalExecutions: (totalExecsResult.rows[0] as Record<string, unknown>).count as number,
        totalCost: (totalCostResult.rows[0] as Record<string, unknown>).total as number,
        costPerUser: costPerUser.rows as Record<string, unknown>[],
        pendingVerifications: (pendingVerifResult.rows[0] as Record<string, unknown>).count as number,
        pendingTasks: (pendingTasksResult.rows[0] as Record<string, unknown>).count as number,
      }),
    );
  }

  if (url.pathname.startsWith("/admin/user/")) {
    const user = await getSessionUser(req);
    if (!user) return redirect("/login");
    if (!user.is_admin) return htmlResponse("<h1>403 Forbidden</h1>", 403);

    const targetEmail = decodeURIComponent(url.pathname.replace("/admin/user/", ""));

    const targetUserResult = await sqlite.execute({
      sql: `SELECT * FROM users WHERE email = ?`,
      args: [targetEmail],
    });

    if (targetUserResult.rows.length === 0) {
      return htmlResponse("<h1>User not found</h1>", 404);
    }

    const targetUser = targetUserResult.rows[0] as Record<string, unknown>;
    const targetUserId = targetUser.id as number;

    const [executions, scheduledTasks, totalExecResult, totalCostResult, pendingEmailResult] =
      await Promise.all([
        sqlite.execute({
          sql: `SELECT * FROM sandbox_executions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
          args: [targetUserId],
        }),
        sqlite.execute({
          sql: `SELECT * FROM scheduled_tasks WHERE user_id = ? ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, next_run_at DESC LIMIT 50`,
          args: [targetUserId],
        }),
        sqlite.execute({
          sql: `SELECT COUNT(*) as count FROM sandbox_executions WHERE user_id = ?`,
          args: [targetUserId],
        }),
        sqlite.execute({
          sql: `SELECT COALESCE(SUM(cost_usd), 0) as total FROM sandbox_executions WHERE user_id = ?`,
          args: [targetUserId],
        }),
        sqlite.execute({
          sql: `SELECT COUNT(*) as count FROM pending_emails WHERE user_id = ?`,
          args: [targetUserId],
        }),
      ]);

    return htmlResponse(
      adminUserDetailPage({
        currentUser: user,
        targetUser,
        executions: executions.rows as Record<string, unknown>[],
        scheduledTasks: scheduledTasks.rows as Record<string, unknown>[],
        totalExecutions: (totalExecResult.rows[0] as Record<string, unknown>).count as number,
        totalCost: (totalCostResult.rows[0] as Record<string, unknown>).total as number,
        pendingEmails: (pendingEmailResult.rows[0] as Record<string, unknown>).count as number,
      }),
    );
  }

  // ============ JSON API ============

  if (url.pathname === "/api/stats") {
    const [users, scheduledTasks, executions] = await Promise.all([
      sqlite.execute("SELECT COUNT(*) as count FROM users"),
      sqlite.execute(
        "SELECT status, COUNT(*) as count FROM scheduled_tasks GROUP BY status ORDER BY count DESC",
      ),
      sqlite.execute("SELECT COUNT(*) as count FROM sandbox_executions"),
    ]);

    const tasksByStatus: Record<string, number> = {};
    for (const row of scheduledTasks.rows) {
      const r = row as Record<string, unknown>;
      tasksByStatus[r.status as string] = r.count as number;
    }

    return jsonResponse({
      name: "Email Agent",
      version: "v2 (sandbox architecture)",
      status: "running",
      stats: {
        users: (users.rows[0] as Record<string, unknown>).count,
        total_executions: (executions.rows[0] as Record<string, unknown>).count,
        scheduled_tasks_by_status: tasksByStatus,
      },
      email: "memory-do@valtown.email",
    });
  }

  // 404
  return htmlResponse(
    `<div style="text-align:center; padding: 60px; font-family: sans-serif;">
      <h1>404</h1><p>Page not found.</p><a href="/">← Home</a>
    </div>`,
    404,
  );
}
