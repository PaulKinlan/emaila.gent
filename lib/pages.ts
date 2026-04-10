/**
 * HTML page templates for the web interface.
 *
 * Domain: emaila.gent
 * Email: agent@emaila.gent
 */

import {
  type AgentV2,
  getEffectiveMaxAgents,
  MAX_AGENTS_PER_USER,
  type SandboxSnapshot,
  type SpendingAnalytics,
  type UserV2,
} from "../db/schema.ts";
import { listTemplates } from "./agent-templates.ts";

const AGENT_EMAIL = "agent@emaila.gent";
const DENO_CONSOLE_SANDBOX_URL = Deno.env.get("DENO_CONSOLE_SANDBOX_URL") ??
  "https://console.deno.com/paulkinlan-ea/~/sandboxes/";

// Shared CSS — extracted to avoid duplication between baseLayout and streaming.
const SHARED_CSS = `
    :root {
      --bg: #fafafa; --fg: #1a1a1a; --muted: #666; --border: #e5e5e5;
      --primary: #2563eb; --primary-hover: #1d4ed8;
      --card-bg: #fff; --card-shadow: 0 1px 3px rgba(0,0,0,0.08);
      --green: #16a34a; --red: #dc2626; --amber: #d97706; --blue: #2563eb;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      line-height: 1.6; color: var(--fg); background: var(--bg);
    }
    nav {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 24px; background: var(--card-bg); border-bottom: 1px solid var(--border);
      max-width: 1000px; margin: 0 auto;
    }
    .logo { font-weight: 700; font-size: 1.1em; text-decoration: none; color: var(--fg); }
    .nav-right { display: flex; align-items: center; gap: 16px; }
    .nav-right a { color: var(--primary); text-decoration: none; font-size: 0.9em; }
    .nav-right a:hover { text-decoration: underline; }
    .nav-user { color: var(--muted); font-size: 0.85em; }
    main { max-width: 1000px; margin: 0 auto; padding: 24px; }
    h1 { font-size: 1.8em; margin-bottom: 8px; }
    h2 { font-size: 1.3em; margin-bottom: 12px; }
    h3 { font-size: 1.1em; margin-bottom: 8px; }
    p { margin-bottom: 12px; }
    .subtitle { color: var(--muted); margin-bottom: 24px; }
    .card {
      background: var(--card-bg); border: 1px solid var(--border);
      border-radius: 10px; padding: 20px; margin-bottom: 16px;
      box-shadow: var(--card-shadow);
    }
    .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
    .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .stat { text-align: center; padding: 16px; }
    .stat-value { font-size: 2em; font-weight: 700; color: var(--primary); }
    .stat-label { font-size: 0.85em; color: var(--muted); }
    .badge {
      display: inline-block; padding: 2px 10px; border-radius: 99px;
      font-size: 0.78em; font-weight: 600; text-transform: uppercase;
    }
    .badge-success { background: #dcfce7; color: var(--green); }
    .badge-error { background: #fef2f2; color: var(--red); }
    .badge-pending { background: #fefce8; color: var(--amber); }
    .badge-running { background: #eff6ff; color: var(--blue); }
    .badge-live { background: #dcfce7; color: var(--green); animation: pulse 1.5s infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    .log-output {
      background: #1e1e1e; color: #d4d4d4; padding: 16px; border-radius: 8px;
      font-family: 'SF Mono', 'Fira Code', monospace; font-size: 0.82em;
      white-space: pre-wrap; word-break: break-all; max-height: 600px; overflow-y: auto;
      line-height: 1.5;
    }
    .task-input-body {
      background: #f9fafb; color: var(--fg); padding: 16px; border-radius: 8px;
      font-size: 0.88em; white-space: pre-wrap; word-break: break-word;
      max-height: 400px; overflow-y: auto; line-height: 1.6; margin: 12px 16px 16px;
      border: 1px solid var(--border);
    }
    .live-indicator {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 2px 10px; border-radius: 99px; font-size: 0.78em; font-weight: 600;
      background: #dcfce7; color: var(--green);
    }
    .live-dot {
      display: inline-block; width: 8px; height: 8px; border-radius: 50%;
      background: var(--green); animation: pulse 1.5s infinite;
    }
    .exec-link { color: var(--primary); text-decoration: none; }
    .exec-link:hover { text-decoration: underline; }
    .badge-email { background: #f3e8ff; color: #7c3aed; }
    .badge-scheduled { background: #ecfdf5; color: #059669; }
    .badge-voice { background: #fef3c7; color: #b45309; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9em; }
    th { text-align: left; padding: 8px 12px; border-bottom: 2px solid var(--border); color: var(--muted); font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.03em; }
    td { padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
    tr:last-child td { border-bottom: none; }
    .truncate { display: block; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .truncate-inline { display: inline-block; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: middle; }
    .mono { font-family: 'SF Mono', 'Fira Code', monospace; font-size: 0.85em; }
    .text-muted { color: var(--muted); }
    .text-sm { font-size: 0.85em; }
    .empty-state { text-align: center; padding: 40px 20px; color: var(--muted); }
    .btn {
      display: inline-block; padding: 10px 20px; border-radius: 8px;
      font-weight: 600; text-decoration: none; cursor: pointer; border: none;
      font-size: 0.95em; transition: background 0.15s;
    }
    .btn-primary { background: var(--primary); color: white; }
    .btn-primary:hover { background: var(--primary-hover); }
    input[type="email"] {
      width: 100%; padding: 10px 14px; border: 1px solid var(--border);
      border-radius: 8px; font-size: 1em; margin-bottom: 12px;
    }
    input[type="email"]:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37,99,235,0.1); }
    .form-card { max-width: 420px; margin: 60px auto; }
    .alert { padding: 12px 16px; border-radius: 8px; margin-bottom: 16px; font-size: 0.9em; }
    .alert-success { background: #dcfce7; color: #166534; }
    .alert-error { background: #fef2f2; color: #991b1b; }
    .hero { text-align: center; padding: 60px 20px 40px; }
    .hero h1 { font-size: 2.4em; margin-bottom: 12px; }
    .hero .subtitle { font-size: 1.15em; max-width: 540px; margin: 0 auto 32px; }
    .features { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin-bottom: 40px; }
    .feature { padding: 24px; }
    .feature-icon { font-size: 1.6em; margin-bottom: 8px; }
    .email-box {
      display: inline-block; background: var(--card-bg); border: 2px solid var(--border);
      padding: 12px 24px; border-radius: 10px; font-family: monospace;
      font-size: 1.15em; font-weight: 600; color: var(--primary); margin: 8px 0 24px;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .email-box:hover {
      border-color: var(--primary); box-shadow: 0 0 0 3px rgba(37,99,235,0.12);
    }
    .how-it-works { margin-bottom: 40px; }
    .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; }
    .step { text-align: center; padding: 20px; }
    .step-num { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 50%; background: var(--primary); color: white; font-weight: 700; font-size: 0.9em; margin-bottom: 8px; }
    .btn-action {
      padding: 4px 12px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--card-bg); cursor: pointer; font-size: 0.82em; font-weight: 600;
      color: var(--primary); transition: background 0.15s, border-color 0.15s;
      margin-right: 4px;
    }
    .btn-action:hover { background: #eff6ff; border-color: var(--primary); }
    .btn-action:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-danger { color: var(--red); }
    .btn-danger:hover { background: #fef2f2; border-color: var(--red); }
    .input-inline {
      padding: 4px 8px; border: 1px solid var(--border); border-radius: 4px;
      font-size: 0.9rem; background: var(--bg); color: var(--text);
    }
    .btn-delete-task {
      padding: 4px 12px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--card-bg); cursor: pointer; font-size: 0.82em; font-weight: 600;
      color: #dc2626; transition: background 0.15s, border-color 0.15s;
    }
    .btn-delete-task:hover { background: #fef2f2; border-color: #dc2626; }
    .btn-delete-task:disabled { opacity: 0.5; cursor: not-allowed; }
    .ssh-command {
      display: inline-block; background: #1a1a1a; color: #4ade80; padding: 4px 10px;
      border: none; border-radius: 6px; font-size: 0.82em;
      margin-left: 8px; cursor: pointer; user-select: all;
    }
    .ssh-command code { font-family: 'SF Mono', 'Fira Code', monospace; color: inherit; }
    .ssh-command:hover { background: #2a2a2a; }
    .ssh-command:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
    .ssh-error { color: var(--red); font-size: 0.82em; margin-left: 8px; }
    @media (max-width: 600px) {
      main { padding: 16px; }
      nav { padding: 12px 16px; }
      .hero { padding: 32px 12px 24px; }
      .hero h1 { font-size: 1.8em; }
      table { font-size: 0.82em; }
      td, th { padding: 6px 8px; }
    }`;

function buildNav(user?: UserV2 | null): string {
  const adminLink = user?.is_admin ? `<a href="/admin">Admin</a>` : "";
  return user
    ? `<nav>
        <a href="/" class="logo">Email Agent</a>
        <div class="nav-right">
          <span class="nav-user">${escapeHtml(user.email)}</span>
          <a href="/dashboard">Dashboard</a>
          <a href="/spending">Spending</a>
          <a href="/voice">Voice</a>
          ${adminLink}
          <a href="/auth/logout">Sign out</a>
        </div>
      </nav>`
    : `<nav>
        <a href="/" class="logo">Email Agent</a>
        <div class="nav-right">
          <a href="/login">Sign in</a>
        </div>
      </nav>`;
}

/** Returns everything from <!DOCTYPE> through opening <main> — flushed immediately for streaming. */
export function baseLayoutHead(title: string, user?: UserV2 | null): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — emaila.gent</title>
  <style>${SHARED_CSS}
  </style>
</head>
<body>
  ${buildNav(user)}
  <main>`;
}

/** Closing tags for streamed pages. */
export function baseLayoutFoot(): string {
  return `
  <footer style="margin-top: 48px; padding: 24px 0; border-top: 1px solid var(--border); text-align: center; color: var(--muted); font-size: 0.85em;">
    <a href="/privacy" style="color: var(--muted);">Privacy &amp; Data Practices</a>
    <span style="margin: 0 8px;">&middot;</span>
    <span>emaila.gent is a personal project, provided as-is.</span>
  </footer>
</main>
</body>
</html>`;
}

/** Original buffered layout — used for simple/static pages that don't benefit from streaming. */
function baseLayout(
  title: string,
  content: string,
  user?: UserV2 | null,
): string {
  return `${baseLayoutHead(title, user)}${content}${baseLayoutFoot()}`;
}

/**
 * Streaming HTML response — sends the page shell (head, CSS, nav) immediately,
 * then streams the data-dependent content once it's ready.
 * This lets the browser start rendering the layout while DB queries are still running.
 */
export function streamingHtmlResponse(
  title: string,
  user: UserV2 | null,
  contentFn: () => Promise<string>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // Phase 1: flush the shell immediately (head, CSS, nav, <main>)
      controller.enqueue(encoder.encode(baseLayoutHead(title, user)));
      try {
        // Phase 2: await data and flush content
        const content = await contentFn();
        controller.enqueue(encoder.encode(content));
      } catch (err) {
        const requestId = crypto.randomUUID();
        console.error(`❌ Streaming HTML error (requestId=${requestId}):`, err);
        controller.enqueue(encoder.encode(
          `<div class="card"><p>Something went wrong loading this page. Please try again later. If the problem persists, mention this code: <code>${
            escapeHtml(requestId)
          }</code></p></div>`,
        ));
      }
      // Phase 3: close the page
      controller.enqueue(encoder.encode(baseLayoutFoot()));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-cache",
    },
  });
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusBadge(status: string): string {
  const cls = status === "success" || status === "completed"
    ? "badge-success"
    : status === "failure" || status === "failed" || status === "timeout"
    ? "badge-error"
    : status === "pending" || status === "queued"
    ? "badge-pending"
    : status === "running" || status === "started"
    ? "badge-running"
    : "badge-pending";
  return `<span class="badge ${cls}">${escapeHtml(status)}</span>`;
}

function triggerBadge(type: string): string {
  const cls = type === "voice"
    ? "badge-voice"
    : type === "email"
    ? "badge-email"
    : "badge-scheduled";
  return `<span class="badge ${cls}">${escapeHtml(type)}</span>`;
}

// deno-lint-ignore no-explicit-any
function workerStatusBadge(agent: any): string {
  const ws = agent.worker_status as string;
  if (ws === "running") {
    return `<span class="badge badge-success">worker active</span>`;
  }
  if (ws === "starting") {
    return `<span class="badge badge-running">worker starting</span>`;
  }
  return `<span class="badge" style="background: #f3f4f6; color: #9ca3af;">idle</span>`;
}

function agentBadge(agentName: string | null): string {
  if (!agentName) return "";
  return ` <span class="badge" style="background: #e0f2fe; color: #0369a1;">${
    escapeHtml(agentName)
  }</span>`;
}

function timeAgo(dateStr: string): string {
  const date = new Date(dateStr);
  const now = Date.now();
  const diffMs = now - date.getTime();
  if (diffMs < 0) return "in the future";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toLocaleDateString();
}

// ============ PUBLIC PAGES ============

export function homePage(user: UserV2 | null): string {
  const mailtoSubject = encodeURIComponent("Hello!");
  const mailtoBody = encodeURIComponent(
    "Hi Email Agent! I'd like to get started.",
  );
  const mailtoLink =
    `mailto:${AGENT_EMAIL}?subject=${mailtoSubject}&body=${mailtoBody}`;

  const ctaButton = user
    ? `<a href="/dashboard" class="btn btn-primary">Go to Dashboard</a>`
    : `<a href="${mailtoLink}" class="btn btn-primary">Send Your First Email</a>`;

  const secondaryAction = user
    ? ""
    : `<p class="text-sm text-muted" style="margin-top: 12px;">Already have an account? <a href="/login" style="color: var(--primary);">Sign in</a></p>`;

  return baseLayout(
    "Home",
    `
    <div class="hero">
      <h1>emaila.gent</h1>
      <p class="subtitle">Your personal AI assistant that lives in your inbox. Send an email, get things done.</p>
      <a href="${mailtoLink}" class="email-box" style="text-decoration: none;">${AGENT_EMAIL}</a>
      <br>
      ${ctaButton}
      ${secondaryAction}
    </div>

    <div class="how-it-works">
      <h2 style="text-align:center; margin-bottom: 16px;">How It Works</h2>
      <div class="steps">
        <div class="card step">
          <div class="step-num">1</div>
          <h3>Send an email</h3>
          <p class="text-sm text-muted">Write anything — a task, a memory, a question, an idea.</p>
        </div>
        <div class="card step">
          <div class="step-num">2</div>
          <h3>Agent processes it</h3>
          <p class="text-sm text-muted">Claude boots your personal sandbox with full Linux tools and persistent memory.</p>
        </div>
        <div class="card step">
          <div class="step-num">3</div>
          <h3>Get a reply</h3>
          <p class="text-sm text-muted">Results, follow-ups, and file attachments — all delivered back to your inbox.</p>
        </div>
      </div>
    </div>

    <h2 style="text-align:center; margin-bottom: 16px;">What It Can Do</h2>
    <div class="features">
      <div class="card feature">
        <div class="feature-icon">🧠</div>
        <h3>Remember things</h3>
        <p class="text-sm text-muted">"I work at Acme Corp" · "My friend Sarah is a designer"</p>
      </div>
      <div class="card feature">
        <div class="feature-icon">✅</div>
        <h3>Manage tasks</h3>
        <p class="text-sm text-muted">"Remind me Thursday to call the dentist" · "Every Monday, summarize my tasks"</p>
      </div>
      <div class="card feature">
        <div class="feature-icon">🔍</div>
        <h3>Research & fetch</h3>
        <p class="text-sm text-muted">"What's the latest on WebAssembly?" · Fetches live data with curl, reads docs.</p>
      </div>
      <div class="card feature">
        <div class="feature-icon">💻</div>
        <h3>Run code</h3>
        <p class="text-sm text-muted">Full Bash, Node.js, Python, git, npm — your agent has a real dev environment.</p>
      </div>
      <div class="card feature">
        <div class="feature-icon">📎</div>
        <h3>Handle files</h3>
        <p class="text-sm text-muted">Send attachments in, get generated files back. CSV, JSON, code, reports.</p>
      </div>
      <div class="card feature">
        <div class="feature-icon">🎨</div>
        <h3>Personalize</h3>
        <p class="text-sm text-muted">"Call me Paul" · "Be more casual" · Your agent learns and remembers your preferences.</p>
      </div>
    </div>
  `,
    user,
  );
}

// ============ PRIVACY PAGE ============

export function privacyPage(user: UserV2 | null): string {
  return baseLayout(
    "Privacy & Data Practices",
    `
    <h1>Privacy &amp; Data Practices</h1>
    <p class="subtitle">Last updated: April 2026</p>

    <div class="card">
      <h3>Who runs this</h3>
      <p>emaila.gent is a personal project built and operated by an individual. It is not a company or legal entity.</p>
    </div>

    <div class="card">
      <h3>Service provided as-is</h3>
      <p>This service is provided as-is, with no warranty, guarantee of availability, or service-level agreement. It may be modified, suspended, or shut down at any time without notice.</p>
    </div>

    <div class="card">
      <h3>What data is stored</h3>
      <ul style="margin: 8px 0 0 20px; line-height: 1.8;">
        <li><strong>Account info</strong> — your email address and account metadata, kept while your account is active.</li>
        <li><strong>Agent workspace</strong> — files, notes, code, and memories on your agent volumes. These are private to you on isolated sandbox volumes.</li>
        <li><strong>Execution metadata</strong> — cost, timing, status, and turn counts for each execution. Retained indefinitely for service operation and your execution history.</li>
        <li><strong>Execution content</strong> — email subjects, bodies, and agent logs stored in execution records. <strong>Automatically purged after 30 days.</strong> This powers the retry feature and execution detail view while data exists.</li>
        <li><strong>Pending emails</strong> — emails from unverified users, automatically deleted after 2 days.</li>
        <li><strong>Unverified accounts</strong> — automatically deleted after 2 days of inactivity.</li>
      </ul>
    </div>

    <div class="card">
      <h3>What is not stored</h3>
      <p>Raw inbound email content is not persisted in the database after processing. It flows through to your agent sandbox, which processes it and writes results to your private volume. The execution record stores a summary (subject and body) which is auto-purged after 30 days.</p>
    </div>

    <div class="card">
      <h3>Third-party services</h3>
      <p>Your data flows through the following services during normal operation:</p>
      <ul style="margin: 8px 0 0 20px; line-height: 1.8;">
        <li><strong>Anthropic</strong> — Claude AI processes your requests (subject to <a href="https://www.anthropic.com/privacy" style="color: var(--primary);">Anthropic's privacy policy</a>)</li>
        <li><strong>Deno Deploy</strong> — hosts the application and sandbox execution environments</li>
        <li><strong>Resend</strong> — handles inbound and outbound email delivery</li>
      </ul>
    </div>

    <div class="card">
      <h3>Aggregated data</h3>
      <p>Anonymized, aggregated usage metrics (total executions, average cost, error rates) may be used for product development. Individual user content is never accessed for this purpose.</p>
    </div>

    <div class="card">
      <h3>No warranty or liability</h3>
      <p>This service is provided without warranty of any kind, express or implied. The operator is not liable for any damages, data loss, or issues arising from use of the service. You use emaila.gent at your own risk.</p>
    </div>

    <div class="card">
      <h3>Contact</h3>
      <p>Questions about data practices? Email <a href="mailto:agent@emaila.gent" style="color: var(--primary);">agent@emaila.gent</a> and your agent will forward it, or open an issue on the <a href="https://github.com/PaulKinlan/emaila.gent" style="color: var(--primary);">GitHub repository</a>.</p>
    </div>
  `,
    user,
  );
}

// ============ AUTH PAGES ============

export function loginPage(message?: string, error?: string): string {
  const alert = message
    ? `<div class="alert alert-success">${escapeHtml(message)}</div>`
    : error
    ? `<div class="alert alert-error">${escapeHtml(error)}</div>`
    : "";

  return baseLayout(
    "Sign In",
    `
    <div class="form-card card">
      <h2>Sign in to emaila.gent</h2>
      <p class="text-muted text-sm">Enter the email address you use with <strong>${AGENT_EMAIL}</strong> and we'll send you a magic link.</p>
      ${alert}
      <form method="POST" action="/auth/send-link">
        <input type="email" name="email" placeholder="you@example.com" required autofocus>
        <button type="submit" class="btn btn-primary" style="width:100%">Send Magic Link</button>
      </form>
    </div>
  `,
  );
}

export function magicLinkSentPage(email: string): string {
  return baseLayout(
    "Check Your Email",
    `
    <div class="form-card card" style="text-align:center;">
      <div style="font-size: 3em; margin-bottom: 12px;">📬</div>
      <h2>Check your email</h2>
      <p>We sent a sign-in link to <strong>${escapeHtml(email)}</strong></p>
      <p class="text-muted text-sm">Click the link in the email to sign in. It expires in 1 hour.</p>
      <br>
      <a href="/login" class="text-sm" style="color: var(--primary);">Try a different email</a>
    </div>
  `,
  );
}

export function emailVerifiedPage(email: string): string {
  return baseLayout(
    "Email Verified",
    `
    <div class="form-card card" style="text-align:center;">
      <div style="font-size: 3em; margin-bottom: 12px;">🎉</div>
      <h2>Email verified!</h2>
      <p>Your email address <strong>${
      escapeHtml(email)
    }</strong> has been verified.</p>
      <p class="text-muted text-sm">Your saved emails are now being processed. You'll receive replies in your inbox shortly.</p>
      <br>
      <p class="text-sm">You can now <a href="/login" style="color: var(--primary);">sign in to your dashboard</a> to see your executions and scheduled tasks.</p>
    </div>
  `,
  );
}

export function magicLinkConfirmPage(
  token: string,
  type: "login" | "verify-email",
): string {
  const isLogin = type === "login";
  const title = isLogin ? "Sign In" : "Verify Your Email";
  const heading = isLogin ? "Confirm sign-in" : "Confirm email verification";
  const description = isLogin
    ? "Click the button below to sign in to your dashboard."
    : "Click the button below to verify your email address and activate your account.";
  const buttonText = isLogin ? "Sign In to Dashboard" : "Verify My Email";
  const action = isLogin ? "/auth/verify" : "/verify-email";

  return baseLayout(
    title,
    `
    <div class="form-card card" style="text-align:center;">
      <div style="font-size: 3em; margin-bottom: 12px;">${
      isLogin ? "🔐" : "✉️"
    }</div>
      <h2>${heading}</h2>
      <p class="text-muted">${description}</p>
      <br>
      <form method="POST" action="${action}">
        <input type="hidden" name="token" value="${escapeHtml(token)}">
        <button type="submit" class="btn btn-primary" style="width:100%">${buttonText}</button>
      </form>
    </div>
  `,
  );
}

export function authErrorPage(message: string): string {
  return baseLayout(
    "Auth Error",
    `
    <div class="form-card card" style="text-align:center;">
      <div style="font-size: 3em; margin-bottom: 12px;">⚠️</div>
      <h2>Link expired or invalid</h2>
      <p class="text-muted">${escapeHtml(message)}</p>
      <br>
      <a href="/login" class="btn btn-primary">Try Again</a>
    </div>
  `,
  );
}

// ============ DASHBOARD ============

interface DashboardData {
  user: UserV2;
  agents: AgentV2[];
  executions: Record<string, unknown>[];
  scheduledTasks: Record<string, unknown>[];
  totalExecutions: number;
  totalCost: number;
}

/** Dashboard content only — for use with streamingHtmlResponse. */
export function dashboardContent(data: DashboardData): string {
  const {
    user,
    agents,
    executions,
    scheduledTasks,
    totalExecutions,
    totalCost,
  } = data;

  const pendingTasks =
    scheduledTasks.filter((t) => t.status === "pending").length;
  const successRate = totalExecutions > 0
    ? Math.round(
      (executions.filter((e) => e.status === "success").length /
        Math.min(executions.length, totalExecutions)) * 100,
    )
    : 0;

  const stats = `
    <div class="stat-grid">
      <div class="card stat">
        <div class="stat-value">${totalExecutions}</div>
        <div class="stat-label">Total Executions</div>
      </div>
      <div class="card stat">
        <div class="stat-value">${pendingTasks}</div>
        <div class="stat-label">Pending Tasks</div>
      </div>
      <a href="/spending" class="card stat" style="text-decoration:none;color:inherit;">
        <div class="stat-value">$${totalCost.toFixed(2)}</div>
        <div class="stat-label">Total Cost &rarr;</div>
      </a>
      <div class="card stat">
        <div class="stat-value">${successRate}%</div>
        <div class="stat-label">Success Rate (recent)</div>
      </div>
    </div>
  `;

  let executionsHtml: string;
  if (executions.length === 0) {
    executionsHtml = `<div class="empty-state">
      <p>No executions yet.</p>
      <p class="text-sm">Send an email to <strong>${AGENT_EMAIL}</strong> to get started!</p>
    </div>`;
  } else {
    const rows = executions
      .map((e) => {
        const createdAt = String(e.created_at || "");
        const elapsed = e.elapsed_ms
          ? `${((e.elapsed_ms as number) / 1000).toFixed(1)}s`
          : "—";
        const cost = e.cost_usd ? `$${(e.cost_usd as number).toFixed(4)}` : "—";
        const turns = e.turns ?? "—";
        const isRunning = e.status === "queued" || e.status === "started" ||
          e.status === "running";
        const liveIcon = isRunning
          ? ` <span class="live-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--green);animation:pulse 1.5s infinite;"></span>`
          : "";
        const errorMsg = e.error_message
          ? `<div class="text-sm text-muted truncate" title="${
            escapeHtml(e.error_message as string)
          }">${escapeHtml((e.error_message as string).slice(0, 80))}</div>`
          : "";
        const titleHint = e.task_title
          ? `<div class="text-sm text-muted truncate" title="${
            escapeHtml(e.task_title as string)
          }">${escapeHtml((e.task_title as string).slice(0, 60))}</div>`
          : "";
        return `<tr>
          <td>${triggerBadge(e.trigger_type as string)}${
          agentBadge(e.agent_name as string | null)
        }${titleHint}</td>
          <td>${statusBadge(e.status as string)}${liveIcon}${errorMsg}</td>
          <td class="mono">${turns}</td>
          <td class="mono">${elapsed}</td>
          <td class="mono">${cost}</td>
          <td class="text-muted text-sm" title="${
          escapeHtml(createdAt)
        }"><a href="/execution/${e.id}" class="exec-link">${
          timeAgo(createdAt)
        }</a></td>
        </tr>`;
      })
      .join("");

    executionsHtml = `
      <div style="overflow-x: auto;">
        <table>
          <thead><tr><th>Trigger</th><th>Status</th><th>Turns</th><th>Duration</th><th>Cost</th><th>When</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  let tasksHtml: string;
  if (scheduledTasks.length === 0) {
    tasksHtml = `<div class="empty-state"><p>No scheduled tasks.</p></div>`;
  } else {
    const taskRows = scheduledTasks
      .map((t) => {
        const nextRun = String(t.next_run_at || "");
        const recurring = t.is_recurring === true ? "🔄 Yes" : "—";
        return `<tr>
          <td><span class="truncate-inline" title="${escapeHtml(t.title as string)}">${
          escapeHtml(t.title as string)
        }</span>${agentBadge(t.agent_name as string | null)}</td>
          <td>${statusBadge(t.status as string)}</td>
          <td>${recurring}</td>
          <td class="text-sm text-muted"><span class="truncate">${
          escapeHtml(String(t.schedule_description || "—"))
        }</span></td>
          <td class="text-muted text-sm" title="${escapeHtml(nextRun)}">${
          timeAgo(nextRun)
        }</td>
          <td>
            ${
          (t.status === "failed" || t.status === "completed")
            ? `<button class="btn-action" data-task-id="${t.id}" onclick="retryTask(this)">Retry</button>`
            : ""
        }
            <button class="btn-delete-task" data-task-id="${t.id}" onclick="deleteTask(this)">Delete</button>
          </td>
        </tr>`;
      })
      .join("");

    tasksHtml = `
      <div style="overflow-x: auto;">
        <table>
          <thead><tr><th>Title</th><th>Status</th><th>Recurring</th><th>Schedule</th><th>Next Run</th><th></th></tr></thead>
          <tbody>${taskRows}</tbody>
        </table>
      </div>`;
  }

  const templates = listTemplates();
  const templateOptions = templates
    .map(
      (t) =>
        `<option value="${escapeHtml(t.slug)}" data-address="${
          escapeHtml(t.suggestedAddress)
        }">${escapeHtml(t.name)} — ${escapeHtml(t.description)}</option>`,
    )
    .join("");

  const effectiveMaxAgents = getEffectiveMaxAgents(user);
  const createAgentForm = agents.length < effectiveMaxAgents
    ? `<div style="margin-top: 1rem; padding: 1rem; border: 1px solid var(--border); border-radius: 8px;">
        <h3 style="margin: 0 0 0.75rem 0; font-size: 0.95rem;">Create New Agent</h3>
        <div style="display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: flex-end;">
          <div style="flex: 1; min-width: 150px;">
            <label for="new-agent-address" class="text-sm text-muted" style="display:block; margin-bottom:0.25rem;">Address</label>
            <div style="display: flex; align-items: center;">
              <input type="text" id="new-agent-address" placeholder="my-agent" maxlength="64"
                pattern="[a-z0-9]([a-z0-9._-]*[a-z0-9])?"
                style="width: 140px; padding: 0.4rem 0.5rem; border: 1px solid var(--border); border-radius: 4px 0 0 4px; font-family: monospace; font-size: 0.85rem;">
              <span style="padding: 0.4rem 0.5rem; background: var(--bg-secondary); border: 1px solid var(--border); border-left: none; border-radius: 0 4px 4px 0; font-family: monospace; font-size: 0.85rem; color: var(--text-muted);">@emaila.gent</span>
            </div>
          </div>
          <div style="flex: 2; min-width: 200px;">
            <label for="new-agent-template" class="text-sm text-muted" style="display:block; margin-bottom:0.25rem;">Template (optional)</label>
            <select id="new-agent-template" style="width: 100%; padding: 0.4rem 0.5rem; border: 1px solid var(--border); border-radius: 4px; font-size: 0.85rem;">
              <option value="">No template — general purpose</option>
              ${templateOptions}
            </select>
          </div>
          <button class="btn-action" onclick="createAgent()" style="padding: 0.4rem 1rem;">Create</button>
        </div>
        <div id="create-agent-error" style="color: var(--error); font-size: 0.85rem; margin-top: 0.5rem; display: none;"></div>
      </div>`
    : "";

  let agentsHtml: string;
  if (agents.length === 0) {
    agentsHtml = `<div class="empty-state">
      <p>No agents yet.</p>
      <p class="text-sm">Send an email to <strong>${AGENT_EMAIL}</strong> to create your first agent, or use the form below.</p>
    </div>${createAgentForm}`;
  } else {
    const agentRows = agents.map((a) => {
      const volumeInfo = a.volume_slug
        ? `<span class="badge badge-success">Active</span>`
        : `<span class="badge badge-pending">Not provisioned</span>`;
      const defaultBadge = a.is_default
        ? ` <span class="badge badge-running">default</span>`
        : "";
      const templateBadge = a.template
        ? ` <span class="badge badge-pending">${escapeHtml(a.template)}</span>`
        : "";
      const sshBtn = a.volume_slug
        ? `<button class="btn-action" data-agent-id="${a.id}" onclick="connectSsh(this)">SSH</button>`
        : "";
      const browseBtn = a.volume_slug
        ? `<button class="btn-action" data-agent-id="${a.id}" onclick="browseFiles(this)">Browse</button>`
        : "";
      const downloadBtn = a.volume_slug
        ? `<button class="btn-action" data-agent-id="${a.id}" onclick="downloadVolume(this)">Download</button>`
        : "";
      const webhooksBtn =
        `<button class="btn-action" data-agent-id="${a.id}" onclick="toggleWebhooks(${a.id})">Webhooks</button>`;
      const renameBtn =
        `<button class="btn-action" onclick="startRename(${a.id})">Rename</button>`;
      const deleteBtn = !a.is_default
        ? `<button class="btn-action btn-danger" data-agent-id="${a.id}" onclick="deleteAgent(this)">Delete</button>`
        : "";
      return `<tr>
        <td>
          <span class="agent-name" id="agent-name-${a.id}"><strong>${
        escapeHtml(a.agent_name)
      }</strong>${defaultBadge}${templateBadge}</span>
          <span class="agent-name-edit" id="agent-name-edit-${a.id}" style="display:none">
            <input type="text" value="${
        escapeHtml(a.agent_name)
      }" maxlength="50" id="agent-name-input-${a.id}" class="input-inline">
            <button class="btn-action" onclick="saveAgentName(${a.id})">Save</button>
            <button class="btn-action" onclick="cancelRename(${a.id})">Cancel</button>
          </span>
        </td>
        <td class="mono text-sm">${escapeHtml(a.agent_address)}</td>
        <td>${volumeInfo}</td>
        <td>${workerStatusBadge(a)}</td>
        <td class="text-muted text-sm">${timeAgo(a.created_at)}</td>
        <td>${browseBtn} ${sshBtn} ${downloadBtn} ${webhooksBtn} ${renameBtn} ${deleteBtn}<span class="ssh-result" id="ssh-result-${a.id}"></span></td>
      </tr>
      <tr id="webhooks-row-${a.id}" style="display:none">
        <td colspan="6">
          <div class="webhooks-panel" style="padding: 12px; background: var(--bg-secondary, #f8f9fa); border-radius: 6px;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
              <strong>Webhooks</strong>
              <div style="display: flex; gap: 6px; align-items: center;">
                <input type="text" id="webhook-name-input-${a.id}" placeholder="Webhook name" maxlength="100" class="input-inline" style="width: 200px;">
                <button class="btn-action" onclick="createWebhook(${a.id})">Add</button>
              </div>
            </div>
            <div id="webhooks-list-${a.id}"><span class="text-muted text-sm">Loading...</span></div>
          </div>
        </td>
      </tr>`;
    }).join("");
    agentsHtml = `<div style="overflow-x: auto;">
      <table>
        <thead><tr><th>Name</th><th>Address</th><th>Volume</th><th>Worker</th><th>Created</th><th>Actions</th></tr></thead>
        <tbody>${agentRows}</tbody>
      </table>
    </div>${createAgentForm}`;
  }

  return `
    <h1>Dashboard</h1>
    <p class="subtitle">Welcome back${
    user.name ? `, ${escapeHtml(user.name)}` : ""
  }.</p>
    ${stats}
    <div class="card">
      <div class="card-header"><h2>Your Agents</h2></div>
      ${agentsHtml}
    </div>
    <div class="card">
      <div class="card-header"><h2>Recent Executions</h2></div>
      ${executionsHtml}
    </div>
    <div class="card">
      <div class="card-header"><h2>Scheduled Tasks</h2></div>
      ${tasksHtml}
    </div>
    <div class="card">
      <h2>Account</h2>
      <table>
        <tr><td class="text-muted" style="width:140px">Email</td><td class="mono">${
    escapeHtml(user.email)
  }</td></tr>
        <tr><td class="text-muted">Name</td><td>${
    user.name ? escapeHtml(user.name) : '<span class="text-muted">—</span>'
  }</td></tr>
        <tr><td class="text-muted">Member since</td><td>${
    new Date(user.created_at).toLocaleDateString()
  }</td></tr>
      </table>
    </div>
    <script>
    function startRename(agentId) {
      document.getElementById('agent-name-' + agentId).style.display = 'none';
      document.getElementById('agent-name-edit-' + agentId).style.display = '';
      document.getElementById('agent-name-input-' + agentId).focus();
    }
    function cancelRename(agentId) {
      document.getElementById('agent-name-' + agentId).style.display = '';
      document.getElementById('agent-name-edit-' + agentId).style.display = 'none';
    }
    async function saveAgentName(agentId) {
      var input = document.getElementById('agent-name-input-' + agentId);
      var newName = input.value.trim();
      if (!newName) { alert('Name cannot be empty'); return; }
      try {
        var res = await fetch('/api/agents/' + agentId, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: newName })
        });
        if (!res.ok) { var d = await res.json(); throw new Error(d.error || 'Failed'); }
        var nameSpan = document.getElementById('agent-name-' + agentId);
        nameSpan.querySelector('strong').textContent = newName;
        input.value = newName;
        cancelRename(agentId);
      } catch (err) {
        alert(err.message || 'Failed to rename agent');
      }
    }
    async function deleteAgent(btn) {
      var agentId = btn.dataset.agentId;
      if (!confirm('Delete this agent? This will also delete all its scheduled tasks. This cannot be undone.')) return;
      btn.disabled = true;
      btn.textContent = 'Deleting\u2026';
      try {
        var res = await fetch('/api/agents/' + agentId, { method: 'DELETE' });
        if (!res.ok) { var d = await res.json(); throw new Error(d.error || 'Failed'); }
        window.location.reload();
      } catch (err) {
        alert(err.message || 'Failed to delete agent');
        btn.textContent = 'Delete';
        btn.disabled = false;
      }
    }
    async function retryTask(btn) {
      const taskId = btn.dataset.taskId;
      btn.disabled = true;
      btn.textContent = 'Retrying…';
      try {
        const res = await fetch('/api/scheduled-tasks/' + taskId + '/retry', { method: 'POST' });
        if (!res.ok) { const d = await res.json(); throw new Error(d.error || 'Failed'); }
        location.reload();
      } catch (err) {
        alert(err.message || 'Failed to retry task');
        btn.textContent = 'Retry';
        btn.disabled = false;
      }
    }
    async function deleteTask(btn) {
      if (!confirm('Delete this scheduled task?')) return;
      const taskId = btn.dataset.taskId;
      btn.disabled = true;
      btn.textContent = 'Deleting…';
      try {
        const res = await fetch('/api/scheduled-tasks/' + taskId, { method: 'DELETE' });
        if (!res.ok) { const d = await res.json(); throw new Error(d.error || 'Failed'); }
        btn.closest('tr').remove();
      } catch (err) {
        alert(err.message || 'Failed to delete task');
        btn.textContent = 'Delete';
        btn.disabled = false;
      }
    }
    async function browseFiles(btn) {
      const agentId = btn.dataset.agentId;
      btn.disabled = true;
      btn.textContent = 'Opening\u2026';
      // Open tab synchronously within click gesture to avoid popup blockers
      const tab = window.open('about:blank', '_blank');
      // Write a loading page immediately to prevent browsers from closing
      // empty about:blank popups and to give the user visual feedback
      if (tab) {
        try {
          tab.document.open();
          tab.document.write('<!DOCTYPE html><html><head><title>File Browser</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#1a1a1a;color:#e0e0e0}.loader{text-align:center}.spinner{width:40px;height:40px;border:4px solid #333;border-top-color:#6db3f2;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto 1rem}@keyframes spin{to{transform:rotate(360deg)}}p{color:#999;font-size:0.95rem}</style></head><body><div class="loader"><div class="spinner"></div><p>Starting file browser\u2026</p></div></body></html>');
          tab.document.close();
        } catch (e) {
          // Ignore — cross-origin write restrictions in some browsers
        }
      }
      try {
        const res = await fetch('/api/browse/' + agentId, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        if (tab) {
          tab.location.href = data.url;
        } else {
          window.location.href = data.url;
        }
      } catch (err) {
        const errMsg = String((err && err.message) || 'Unknown error');
        if (tab) {
          try {
            tab.document.open();
            tab.document.write('<!DOCTYPE html><html><head><title>File Browser Error</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#1a1a1a;color:#e0e0e0}.error-box{text-align:center;max-width:500px;padding:2rem}h1{color:#f87171;font-size:1.2rem;margin-bottom:1rem}p{color:#999;margin-bottom:1.5rem}.btn{display:inline-block;padding:0.5rem 1.5rem;background:#333;color:#e0e0e0;border:1px solid #555;border-radius:4px;cursor:pointer;font-size:0.9rem;text-decoration:none}.btn:hover{background:#444}</style></head><body><div class="error-box"><h1>Failed to open file browser</h1><p>' + errMsg.replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</p><a class="btn" href="javascript:window.close()">Close</a></div></body></html>');
            tab.document.close();
          } catch (e) {
            tab.close();
            alert('Failed to open file browser: ' + errMsg);
          }
        } else {
          alert('Failed to open file browser: ' + errMsg);
        }
      } finally {
        btn.textContent = 'Browse';
        btn.disabled = false;
      }
    }
    async function connectSsh(btn) {
      const agentId = btn.dataset.agentId;
      const resultEl = document.getElementById('ssh-result-' + agentId);
      btn.disabled = true;
      btn.textContent = 'Connecting…';
      resultEl.replaceChildren();
      try {
        const res = await fetch('/api/ssh/' + agentId, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ssh-command';
        copyBtn.title = 'Copy SSH command to clipboard';
        copyBtn.setAttribute('aria-label', 'Copy SSH command to clipboard');
        const code = document.createElement('code');
        code.textContent = data.command;
        copyBtn.appendChild(code);
        copyBtn.onclick = function() { navigator.clipboard.writeText(code.textContent); };
        resultEl.replaceChildren(copyBtn);
        btn.textContent = 'SSH';
        btn.disabled = false;
      } catch (err) {
        const span = document.createElement('span');
        span.className = 'ssh-error';
        span.textContent = err.message || 'Failed';
        resultEl.replaceChildren(span);
        btn.textContent = 'SSH';
        btn.disabled = false;
      }
    }
    async function downloadVolume(btn) {
      const agentId = btn.dataset.agentId;
      btn.disabled = true;
      btn.textContent = 'Archiving\u2026';
      try {
        const res = await fetch('/api/download/' + agentId, { method: 'POST' });
        if (!res.ok) {
          let errorMsg = 'Download failed';
          const contentType = res.headers.get('Content-Type') || '';
          if (contentType.includes('application/json')) {
            try {
              const data = await res.json();
              errorMsg = data.error || errorMsg;
            } catch { /* ignore JSON parse errors */ }
          } else {
            const text = await res.text().catch(() => '');
            if (text) errorMsg = text.slice(0, 200);
          }
          throw new Error(errorMsg);
        }
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="([^"]+)"/);
        const filename = match ? match[1] : 'volume.tar.gz';
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch (err) {
        alert(err.message || 'Download failed');
      } finally {
        btn.textContent = 'Download';
        btn.disabled = false;
      }
    }
    // Template selection auto-fills the suggested address
    (function() {
      var tmplSelect = document.getElementById('new-agent-template');
      var addrInput = document.getElementById('new-agent-address');
      if (tmplSelect && addrInput) {
        tmplSelect.addEventListener('change', function() {
          var opt = tmplSelect.options[tmplSelect.selectedIndex];
          var suggested = opt.dataset.address;
          if (suggested && !addrInput.value.trim()) {
            addrInput.value = suggested;
          }
        });
      }
    })();
    async function createAgent() {
      var addrInput = document.getElementById('new-agent-address');
      var tmplSelect = document.getElementById('new-agent-template');
      var errDiv = document.getElementById('create-agent-error');
      var address = addrInput.value.trim().toLowerCase();
      errDiv.style.display = 'none';
      if (!address) { errDiv.textContent = 'Please enter an address'; errDiv.style.display = 'block'; return; }
      if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(address)) {
        errDiv.textContent = 'Address can only contain lowercase letters, numbers, dots, hyphens, and underscores';
        errDiv.style.display = 'block';
        return;
      }
      var body = { address: address };
      if (tmplSelect.value) body.template = tmplSelect.value;
      try {
        var res = await fetch('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        var data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to create agent');
        window.location.reload();
      } catch (err) {
        errDiv.textContent = err.message || 'Failed to create agent';
        errDiv.style.display = 'block';
      }
    }
    function toggleWebhooks(agentId) {
      var row = document.getElementById('webhooks-row-' + agentId);
      if (row.style.display === 'none') {
        row.style.display = '';
        loadWebhooks(agentId);
      } else {
        row.style.display = 'none';
      }
    }
    async function loadWebhooks(agentId) {
      var listEl = document.getElementById('webhooks-list-' + agentId);
      listEl.textContent = '';
      try {
        var res = await fetch('/api/agents/' + agentId + '/webhooks');
        if (!res.ok) throw new Error('Failed to load webhooks');
        var data = await res.json();
        if (data.webhooks.length === 0) {
          var emptyMsg = document.createElement('span');
          emptyMsg.className = 'text-muted text-sm';
          emptyMsg.textContent = 'No webhooks yet. Add one above.';
          listEl.appendChild(emptyMsg);
          return;
        }
        var table = document.createElement('table');
        table.style.cssText = 'width:100%; margin:0;';
        var thead = document.createElement('thead');
        var headerRow = document.createElement('tr');
        ['Name','URL','Active','Triggers','Last Used','Actions'].forEach(function(h) {
          var th = document.createElement('th'); th.textContent = h; headerRow.appendChild(th);
        });
        thead.appendChild(headerRow);
        table.appendChild(thead);
        var tbody = document.createElement('tbody');
        data.webhooks.forEach(function(w) {
          var tr = document.createElement('tr');
          var tdName = document.createElement('td'); tdName.textContent = w.name; tr.appendChild(tdName);
          var tdUrl = document.createElement('td');
          var code = document.createElement('code');
          code.className = 'text-sm';
          code.style.cssText = 'user-select:all; cursor:pointer;';
          code.title = 'Click to copy';
          code.textContent = w.url;
          code.onclick = function() { navigator.clipboard.writeText(w.url); };
          tdUrl.appendChild(code);
          tr.appendChild(tdUrl);
          var tdActive = document.createElement('td');
          var badge = document.createElement('span');
          badge.className = w.is_active ? 'badge badge-success' : 'badge badge-pending';
          badge.textContent = w.is_active ? 'Active' : 'Inactive';
          tdActive.appendChild(badge);
          tr.appendChild(tdActive);
          var tdCount = document.createElement('td'); tdCount.textContent = String(w.trigger_count); tr.appendChild(tdCount);
          var tdLast = document.createElement('td');
          tdLast.className = 'text-muted text-sm';
          tdLast.textContent = w.last_triggered_at ? new Date(w.last_triggered_at).toLocaleDateString() : '\u2014';
          tr.appendChild(tdLast);
          var tdActions = document.createElement('td');
          var toggleBtn = document.createElement('button');
          toggleBtn.className = 'btn-action';
          toggleBtn.textContent = w.is_active ? 'Disable' : 'Enable';
          toggleBtn.onclick = function() { toggleWebhookActive(w.id, agentId, !w.is_active); };
          tdActions.appendChild(toggleBtn);
          tdActions.appendChild(document.createTextNode(' '));
          var delBtn = document.createElement('button');
          delBtn.className = 'btn-action btn-danger';
          delBtn.textContent = 'Delete';
          delBtn.onclick = function() { deleteWebhook(w.id, agentId); };
          tdActions.appendChild(delBtn);
          tr.appendChild(tdActions);
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        listEl.appendChild(table);
      } catch (err) {
        var errMsg = document.createElement('span');
        errMsg.className = 'text-muted text-sm';
        errMsg.style.color = 'red';
        errMsg.textContent = err.message || 'Error loading webhooks';
        listEl.appendChild(errMsg);
      }
    }
    async function createWebhook(agentId) {
      var input = document.getElementById('webhook-name-input-' + agentId);
      var name = input.value.trim();
      if (!name) { alert('Please enter a webhook name'); return; }
      try {
        var res = await fetch('/api/agents/' + agentId + '/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name })
        });
        if (!res.ok) { var d = await res.json(); throw new Error(d.error || 'Failed'); }
        input.value = '';
        loadWebhooks(agentId);
      } catch (err) {
        alert(err.message || 'Failed to create webhook');
      }
    }
    async function deleteWebhook(webhookId, agentId) {
      if (!confirm('Delete this webhook? External services using it will stop working.')) return;
      try {
        var res = await fetch('/api/webhooks/' + webhookId, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete webhook');
        loadWebhooks(agentId);
      } catch (err) {
        alert(err.message || 'Failed to delete webhook');
      }
    }
    async function toggleWebhookActive(webhookId, agentId, newState) {
      try {
        var res = await fetch('/api/webhooks/' + webhookId, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_active: newState })
        });
        if (!res.ok) throw new Error('Failed to update webhook');
        loadWebhooks(agentId);
      } catch (err) {
        alert(err.message || 'Failed to update webhook');
      }
    }
    </script>
  `;
}

export function dashboardPage(data: DashboardData): string {
  return baseLayout("Dashboard", dashboardContent(data), data.user);
}

// ============ SPENDING ANALYTICS ============

/** Spending analytics content only — for use with streamingHtmlResponse. */
export function spendingContent(
  data: SpendingAnalytics,
  user: UserV2,
): string {
  const limitDisplay = data.todayLimit === null
    ? "No limit"
    : `$${data.todayLimit.toFixed(2)}`;
  const todayPct = data.todayLimit === null
    ? 0
    : data.todayLimit <= 0
    ? data.todaySpend > 0 ? 100 : 0
    : Math.min(100, (data.todaySpend / data.todayLimit) * 100);
  const todayBarColor = todayPct >= 95
    ? "var(--red)"
    : todayPct >= 80
    ? "var(--amber)"
    : "var(--green)";

  // Build the daily cost chart (last 30 days, text-based bar chart)
  const maxDailyCost = Math.max(
    ...data.dailyCosts.map((d) => d.cost),
    0.001,
  );

  const dailyChartRows = data.dailyCosts.map((d) => {
    const barWidth = Math.max(1, Math.round((d.cost / maxDailyCost) * 100));
    const dateLabel = new Date(d.date + "T00:00:00").toLocaleDateString(
      "en-US",
      { month: "short", day: "numeric" },
    );
    return `<div style="display:flex;align-items:center;gap:8px;margin-bottom:2px;">
      <span class="mono text-sm" style="min-width:60px;text-align:right;">${dateLabel}</span>
      <div style="flex:1;background:var(--border);border-radius:3px;height:20px;overflow:hidden;">
        <div style="width:${barWidth}%;height:100%;background:var(--primary);border-radius:3px;transition:width 0.3s;" title="$${
      d.cost.toFixed(4)
    } (${d.executions} executions)"></div>
      </div>
      <span class="mono text-sm text-muted" style="min-width:70px;">$${
      d.cost.toFixed(4)
    }</span>
    </div>`;
  }).join("");

  // Per-agent breakdown
  const totalAgentCost = data.perAgent.reduce((s, a) => s + a.cost, 0) ||
    0.001;
  const agentRows = data.perAgent.map((a) => {
    const pct = ((a.cost / totalAgentCost) * 100).toFixed(1);
    const avgCost = a.executions > 0 ? a.cost / a.executions : 0;
    return `<tr>
      <td>${escapeHtml(a.agent_name)}<div class="text-sm text-muted">${
      escapeHtml(a.agent_address)
    }</div></td>
      <td class="mono">${a.executions}</td>
      <td class="mono">$${a.cost.toFixed(4)}</td>
      <td class="mono">$${avgCost.toFixed(4)}</td>
      <td class="mono text-muted">${pct}%</td>
    </tr>`;
  }).join("");

  // Per-trigger breakdown
  const triggerRows = data.perTrigger.map((t) => {
    const avgCost = t.executions > 0 ? t.cost / t.executions : 0;
    return `<tr>
      <td>${triggerBadge(t.trigger_type)}</td>
      <td class="mono">${t.executions}</td>
      <td class="mono">$${t.cost.toFixed(4)}</td>
      <td class="mono">$${avgCost.toFixed(4)}</td>
    </tr>`;
  }).join("");

  // Top expensive executions
  const topRows = data.topExecutions.map((e) => {
    const cost = e.cost_usd ? `$${(e.cost_usd as number).toFixed(4)}` : "—";
    const turns = e.turns ?? "—";
    const elapsed = e.elapsed_ms
      ? `${((e.elapsed_ms as number) / 1000).toFixed(1)}s`
      : "—";
    const createdAt = String(e.created_at || "");
    const titleHint = e.task_title
      ? `<div class="text-sm text-muted truncate" title="${
        escapeHtml(e.task_title as string)
      }">${escapeHtml((e.task_title as string).slice(0, 60))}</div>`
      : "";
    return `<tr>
      <td>${triggerBadge(e.trigger_type as string)}${
      agentBadge(e.agent_name as string | null)
    }${titleHint}</td>
      <td>${statusBadge(e.status as string)}</td>
      <td class="mono">${turns}</td>
      <td class="mono">${elapsed}</td>
      <td class="mono" style="font-weight:600;">${cost}</td>
      <td class="text-muted text-sm"><a href="/execution/${e.id}" class="exec-link">${
      timeAgo(createdAt)
    }</a></td>
    </tr>`;
  }).join("");

  return `
    <h1>Spending Analytics</h1>
    <p class="subtitle">Cost breakdown and usage trends for your agents</p>

    <div class="stat-grid">
      <div class="card stat">
        <div class="stat-value" style="color:${todayBarColor}">$${
    data.todaySpend.toFixed(4)
  }</div>
        <div class="stat-label">Today (24h) / ${limitDisplay}</div>
      </div>
      <div class="card stat">
        <div class="stat-value">$${data.weekSpend.toFixed(4)}</div>
        <div class="stat-label">Last 7 Days</div>
      </div>
      <div class="card stat">
        <div class="stat-value">$${data.monthSpend.toFixed(4)}</div>
        <div class="stat-label">Last 30 Days</div>
      </div>
      <div class="card stat">
        <div class="stat-value">$${data.totalSpend.toFixed(2)}</div>
        <div class="stat-label">All Time (${data.totalExecutions} runs)</div>
      </div>
    </div>

    ${
    data.todayLimit !== null
      ? `<div class="card" style="margin-bottom:24px;">
      <h3>Daily Budget Usage</h3>
      <div style="background:var(--border);border-radius:6px;height:24px;overflow:hidden;margin:12px 0 8px;">
        <div style="width:${todayPct}%;height:100%;background:${todayBarColor};border-radius:6px;transition:width 0.3s;"></div>
      </div>
      <div class="text-sm text-muted">$${data.todaySpend.toFixed(4)} of $${
        data.todayLimit.toFixed(2)
      } used (${todayPct.toFixed(1)}%)</div>
    </div>`
      : ""
  }

    <div class="card">
      <div class="card-header"><h2>Daily Costs (Last 30 Days)</h2></div>
      ${
    data.dailyCosts.length > 0
      ? `<div style="padding:8px 0;">${dailyChartRows}</div>`
      : `<div class="empty-state"><p>No execution data yet.</p></div>`
  }
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px;">
      <div class="card">
        <div class="card-header"><h2>Cost by Agent</h2></div>
        ${
    data.perAgent.length > 0
      ? `<div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Agent</th><th>Runs</th><th>Total</th><th>Avg</th><th>Share</th></tr></thead>
            <tbody>${agentRows}</tbody>
          </table>
        </div>`
      : `<div class="empty-state"><p>No data yet.</p></div>`
  }
      </div>
      <div class="card">
        <div class="card-header"><h2>Cost by Trigger</h2></div>
        ${
    data.perTrigger.length > 0
      ? `<div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Type</th><th>Runs</th><th>Total</th><th>Avg</th></tr></thead>
            <tbody>${triggerRows}</tbody>
          </table>
        </div>`
      : `<div class="empty-state"><p>No data yet.</p></div>`
  }
      </div>
    </div>

    <div class="card" style="margin-top:16px;">
      <div class="card-header"><h2>Most Expensive Executions</h2></div>
      ${
    data.topExecutions.length > 0
      ? `<div style="overflow-x:auto;">
        <table>
          <thead><tr><th>Task</th><th>Status</th><th>Turns</th><th>Duration</th><th>Cost</th><th>When</th></tr></thead>
          <tbody>${topRows}</tbody>
        </table>
      </div>`
      : `<div class="empty-state"><p>No execution data yet.</p></div>`
  }
    </div>

    <style>
      @media (max-width: 768px) {
        div[style*="grid-template-columns:1fr 1fr"] {
          grid-template-columns: 1fr !important;
        }
      }
    </style>
  `;
}

// ============ ADMIN DASHBOARD ============

interface AdminDashboardData {
  currentUser: UserV2;
  allUsers: Record<string, unknown>[];
  recentExecutions: Record<string, unknown>[];
  totalUsers: number;
  totalExecutions: number;
  totalCost: number;
  costPerUser: Record<string, unknown>[];
  pendingVerifications: number;
  pendingTasks: number;
  activeSandboxes: number;
}

/** Admin dashboard content only — for use with streamingHtmlResponse. */
export function adminDashboardContent(data: AdminDashboardData): string {
  const {
    allUsers,
    recentExecutions,
    totalUsers,
    totalExecutions,
    totalCost,
    costPerUser,
    pendingVerifications,
    pendingTasks,
    activeSandboxes,
  } = data;

  const stats = `
    <div class="stat-grid">
      <div class="card stat"><div class="stat-value">${totalUsers}</div><div class="stat-label">Total Users</div></div>
      <div class="card stat"><div class="stat-value">${totalExecutions}</div><div class="stat-label">Total Executions</div></div>
      <div class="card stat"><div class="stat-value">${
    totalCost.toFixed(2)
  }</div><div class="stat-label">Total Cost</div></div>
      <div class="card stat"><div class="stat-value">${pendingVerifications}</div><div class="stat-label">Pending Verifications</div></div>
      <div class="card stat"><div class="stat-value">${pendingTasks}</div><div class="stat-label">Pending Tasks</div></div>
      <div class="card stat"><div class="stat-value">${activeSandboxes}</div><div class="stat-label">Active Sandboxes</div></div>
    </div>`;

  let costPerUserHtml: string;
  if (costPerUser.length === 0) {
    costPerUserHtml =
      `<div class="empty-state"><p>No execution data yet.</p></div>`;
  } else {
    const costRows = costPerUser.map((row) => {
      const cost = (row.total_cost as number) || 0;
      const execs = (row.execution_count as number) || 0;
      const avgCost = execs > 0 ? cost / execs : 0;
      return `<tr>
        <td><span class="truncate"><a href="/admin/user/${
        encodeURIComponent(row.email as string)
      }" style="color: var(--primary); text-decoration: none;" title="${
        escapeHtml(row.email as string)
      }" aria-label="${escapeHtml(row.email as string)}">${
        escapeHtml(row.email as string)
      }</a></span></td>
        <td>${escapeHtml((row.name as string) || "—")}</td>
        <td class="mono">${execs}</td>
        <td class="mono">${cost.toFixed(4)}</td>
        <td class="mono">${avgCost.toFixed(4)}</td>
      </tr>`;
    }).join("");
    costPerUserHtml =
      `<div style="overflow-x: auto;"><table><thead><tr><th>Email</th><th>Name</th><th>Executions</th><th>Total Cost</th><th>Avg Cost</th></tr></thead><tbody>${costRows}</tbody></table></div>`;
  }

  const userRows = allUsers.map((u) => {
    const status = u.status as string;
    const admin = u.is_admin === true;
    const statusBadgeHtml = status === "verified"
      ? `<span class="badge badge-success">verified</span>`
      : `<span class="badge badge-pending">pending</span>`;
    const adminBadge = admin
      ? ` <span class="badge badge-running">admin</span>`
      : "";
    const createdAt = String(u.created_at || "");
    return `<tr>
      <td><span class="truncate"><a href="/admin/user/${
      encodeURIComponent(u.email as string)
    }" style="color: var(--primary); text-decoration: none;" title="${
      escapeHtml(u.email as string)
    }" aria-label="${escapeHtml(u.email as string)}">${
      escapeHtml(u.email as string)
    }</a></span></td>
      <td>${escapeHtml((u.name as string) || "—")}</td>
      <td>${statusBadgeHtml}${adminBadge}</td>
      <td class="text-muted text-sm" title="${escapeHtml(createdAt)}">${
      timeAgo(createdAt)
    }</td>
    </tr>`;
  }).join("");

  let executionsHtml: string;
  if (recentExecutions.length === 0) {
    executionsHtml = `<div class="empty-state"><p>No executions yet.</p></div>`;
  } else {
    const execRows = recentExecutions.map((e) => {
      const createdAt = String(e.created_at || "");
      const elapsed = e.elapsed_ms
        ? `${((e.elapsed_ms as number) / 1000).toFixed(1)}s`
        : "—";
      const cost = e.cost_usd ? `${(e.cost_usd as number).toFixed(4)}` : "—";
      const turns = e.turns ?? "—";
      const userEmail = (e.user_email as string) || "—";
      const isRunning = e.status === "queued" || e.status === "started" ||
        e.status === "running";
      const liveIcon = isRunning
        ? ` <span class="live-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--green);animation:pulse 1.5s infinite;"></span>`
        : "";
      const errorMsg = e.error_message
        ? `<div class="text-sm text-muted truncate" title="${
          escapeHtml(e.error_message as string)
        }">${escapeHtml((e.error_message as string).slice(0, 60))}</div>`
        : "";
      const titleHint = e.task_title
        ? `<div class="text-sm text-muted truncate" title="${
          escapeHtml(e.task_title as string)
        }">${escapeHtml((e.task_title as string).slice(0, 60))}</div>`
        : "";
      return `<tr>
        <td class="text-sm"><span class="truncate"><a href="/admin/user/${
        encodeURIComponent(userEmail)
      }" style="color: var(--primary); text-decoration: none;" title="${
        escapeHtml(userEmail)
      }" aria-label="${escapeHtml(userEmail)}">${
        escapeHtml(userEmail)
      }</a></span></td>
        <td>${triggerBadge(e.trigger_type as string)}${
        agentBadge(e.agent_name as string | null)
      }${titleHint}</td>
        <td>${statusBadge(e.status as string)}${liveIcon}${errorMsg}</td>
        <td class="mono">${turns}</td>
        <td class="mono">${elapsed}</td>
        <td class="mono">${cost}</td>
        <td class="text-muted text-sm" title="${
        escapeHtml(createdAt)
      }"><a href="/admin/execution/${e.id}" class="exec-link">${
        timeAgo(createdAt)
      }</a></td>
      </tr>`;
    }).join("");
    executionsHtml =
      `<div style="overflow-x: auto;"><table><thead><tr><th>User</th><th>Trigger</th><th>Status</th><th>Turns</th><th>Duration</th><th>Cost</th><th>When</th></tr></thead><tbody>${execRows}</tbody></table></div>`;
  }

  return `
    <h1>Admin Dashboard</h1>
    <p class="subtitle">System-wide overview across all users.</p>
    ${stats}
    <div class="card">
      <div class="card-header"><h2>Admin Actions</h2></div>
      <div style="padding: 0 1.5rem 1.5rem;">
        <p class="text-muted text-sm" style="margin-bottom: 12px;">Health-check all sandboxes recorded in the database. Cleans up stale references, recovers stuck workers, and times out stuck executions.</p>
        <button id="sync-sandboxes-btn" style="padding: 8px 16px; background: var(--primary); color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 0.9em;">Sync Sandbox State</button>
        <a href="/admin/snapshots" style="margin-left: 12px; padding: 8px 16px; background: var(--primary); color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 0.9em; text-decoration: none; display: inline-block;">Manage Snapshots</a>
        <span id="sync-sandboxes-result" style="margin-left: 12px; font-size: 0.9em;"></span>
      </div>
      <script>
        document.getElementById('sync-sandboxes-btn').addEventListener('click', async function() {
          const btn = this;
          const result = document.getElementById('sync-sandboxes-result');
          btn.disabled = true;
          btn.textContent = 'Syncing...';
          result.textContent = '';
          try {
            const res = await fetch('/admin/sync-sandboxes', { method: 'POST' });
            const data = await res.json();
            if (data.ok) {
              result.style.color = 'var(--green)';
              result.textContent = 'Done — ' + data.totalChecked + ' checked, ' + data.healthy + ' healthy, ' + data.staleCleaned + ' stale cleaned, ' + (data.orphansCleaned || 0) + ' orphans killed, ' + data.staleWorkers + ' stale workers, ' + data.timedOutExecutions + ' timed out.';
            } else {
              result.style.color = 'var(--red)';
              result.textContent = 'Unexpected response.';
            }
          } catch (err) {
            result.style.color = 'var(--red)';
            result.textContent = 'Error: ' + err.message;
          }
          btn.disabled = false;
          btn.textContent = 'Sync Sandbox State';
        });
      </script>
    </div>
    <div class="card">
      <div class="card-header"><h2>Live Sandboxes</h2></div>
      <div style="padding: 0 1.5rem 1.5rem;">
        <p class="text-muted text-sm" style="margin-bottom: 12px;">Query the Deno Sandbox API for all running sandboxes, reconciled with DB state. Shows orphaned sandboxes and stale DB references.</p>
        <button id="list-sandboxes-btn" style="padding: 8px 16px; background: var(--primary); color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 0.9em;">List Sandboxes</button>
        <span id="list-sandboxes-status" style="margin-left: 12px; font-size: 0.9em;"></span>
        <div id="list-sandboxes-result" style="margin-top: 12px; display: none;">
          <div style="overflow-x: auto;"><table id="sandboxes-table"><thead><tr><th>Sandbox ID</th><th>Status</th><th>Agent</th><th>User</th><th>Worker</th><th>DB Tracked</th><th>Issues</th></tr></thead><tbody></tbody></table></div>
        </div>
      </div>
      <script>
        document.getElementById('list-sandboxes-btn').addEventListener('click', async function() {
          const btn = this;
          const status = document.getElementById('list-sandboxes-status');
          const resultDiv = document.getElementById('list-sandboxes-result');
          const tbody = document.querySelector('#sandboxes-table tbody');
          btn.disabled = true;
          btn.textContent = 'Loading...';
          status.textContent = '';
          try {
            const res = await fetch('/admin/sandboxes');
            const data = await res.json();
            if (data.error) {
              status.style.color = 'var(--red)';
              status.textContent = data.error;
              resultDiv.style.display = 'none';
            } else {
              status.style.color = 'var(--green)';
              status.textContent = data.total + ' sandbox(es): ' + data.apiSandboxes + ' from API, ' + data.dbTracked + ' DB-tracked';
              tbody.innerHTML = '';
              for (const sbx of data.sandboxes) {
                const row = document.createElement('tr');
                const cells = [
                  { text: (sbx.sandboxId || '').substring(0, 16) + '...', style: 'font-family:monospace;font-size:0.85em' },
                  { text: sbx.status || '-' },
                  { text: sbx.agentName || sbx.agentId || '-' },
                  { text: sbx.userEmail || sbx.userId || '-' },
                  { text: sbx.workerStatus || '-' },
                  { text: sbx.dbTracked ? 'Yes' : 'No' },
                ];
                for (const cell of cells) {
                  const td = document.createElement('td');
                  td.textContent = String(cell.text);
                  if (cell.style) td.setAttribute('style', cell.style);
                  row.appendChild(td);
                }
                const issuesTd = document.createElement('td');
                const issueLabels = [];
                if (sbx.orphaned) issueLabels.push('orphaned');
                if (sbx.staleReference) issueLabels.push('stale ref');
                if (issueLabels.length > 0) {
                  issueLabels.forEach(function(label, i) {
                    if (i > 0) issuesTd.appendChild(document.createTextNode(', '));
                    const span = document.createElement('span');
                    span.textContent = label;
                    span.style.color = label === 'orphaned' ? 'var(--red)' : 'var(--yellow)';
                    issuesTd.appendChild(span);
                  });
                } else {
                  issuesTd.textContent = '-';
                }
                row.appendChild(issuesTd);
                tbody.appendChild(row);
              }
              resultDiv.style.display = 'block';
            }
          } catch (err) {
            status.style.color = 'var(--red)';
            status.textContent = 'Error: ' + err.message;
          }
          btn.disabled = false;
          btn.textContent = 'List Sandboxes';
        });
      </script>
    </div>
    <div class="card"><div class="card-header"><h2>Cost Per User</h2></div>${costPerUserHtml}</div>
    <div class="card"><div class="card-header"><h2>All Users</h2></div>
      <div style="overflow-x: auto;"><table><thead><tr><th>Email</th><th>Name</th><th>Status</th><th>Joined</th></tr></thead><tbody>${userRows}</tbody></table></div>
    </div>
    <div class="card"><div class="card-header"><h2>Recent Executions (all users)</h2></div>${executionsHtml}</div>
  `;
}

export function adminDashboardPage(data: AdminDashboardData): string {
  return baseLayout("Admin", adminDashboardContent(data), data.currentUser);
}

// ============ ADMIN USER DETAIL ============

interface AdminUserDetailData {
  currentUser: UserV2;
  targetUser: Record<string, unknown>;
  agents: AgentV2[];
  executions: Record<string, unknown>[];
  scheduledTasks: Record<string, unknown>[];
  totalExecutions: number;
  totalCost: number;
  pendingEmails: number;
}

/** Admin user detail content only — for use with streamingHtmlResponse. */
export function adminUserDetailContent(data: AdminUserDetailData): string {
  const {
    targetUser,
    agents,
    executions,
    scheduledTasks,
    totalExecutions,
    totalCost,
    pendingEmails,
  } = data;

  const email = targetUser.email as string;
  const name = (targetUser.name as string) || "—";
  const status = targetUser.status as string;
  const isAdmin = targetUser.is_admin === true;
  const createdAt = String(targetUser.created_at || "");

  const statusBadgeHtml = status === "verified"
    ? `<span class="badge badge-success">verified</span>`
    : `<span class="badge badge-pending">pending</span>`;
  const adminBadge = isAdmin
    ? ` <span class="badge badge-running">admin</span>`
    : "";

  const stats = `
    <div class="stat-grid">
      <div class="card stat"><div class="stat-value">${totalExecutions}</div><div class="stat-label">Executions</div></div>
      <div class="card stat"><div class="stat-value">${
    totalCost.toFixed(2)
  }</div><div class="stat-label">Total Cost</div></div>
      <div class="card stat"><div class="stat-value">${scheduledTasks.length}</div><div class="stat-label">Scheduled Tasks</div></div>
      <div class="card stat"><div class="stat-value">${pendingEmails}</div><div class="stat-label">Pending Emails</div></div>
    </div>`;

  let executionsHtml: string;
  if (executions.length === 0) {
    executionsHtml = `<div class="empty-state"><p>No executions yet.</p></div>`;
  } else {
    const rows = executions.map((e) => {
      const cAt = String(e.created_at || "");
      const elapsed = e.elapsed_ms
        ? `${((e.elapsed_ms as number) / 1000).toFixed(1)}s`
        : "—";
      const cost = e.cost_usd ? `${(e.cost_usd as number).toFixed(4)}` : "—";
      const turns = e.turns ?? "—";
      const isRunning = e.status === "queued" || e.status === "started" ||
        e.status === "running";
      const liveIcon = isRunning
        ? ` <span class="live-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--green);animation:pulse 1.5s infinite;"></span>`
        : "";
      const errorMsg = e.error_message
        ? `<div class="text-sm text-muted truncate" title="${
          escapeHtml(e.error_message as string)
        }">${escapeHtml((e.error_message as string).slice(0, 80))}</div>`
        : "";
      return `<tr><td>${triggerBadge(e.trigger_type as string)}</td><td>${
        statusBadge(e.status as string)
      }${liveIcon}${errorMsg}</td><td class="mono">${turns}</td><td class="mono">${elapsed}</td><td class="mono">${cost}</td><td class="text-muted text-sm" title="${
        escapeHtml(cAt)
      }"><a href="/admin/execution/${e.id}" class="exec-link">${
        timeAgo(cAt)
      }</a></td></tr>`;
    }).join("");
    executionsHtml =
      `<div style="overflow-x: auto;"><table><thead><tr><th>Trigger</th><th>Status</th><th>Turns</th><th>Duration</th><th>Cost</th><th>When</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  let tasksHtml: string;
  if (scheduledTasks.length === 0) {
    tasksHtml = `<div class="empty-state"><p>No scheduled tasks.</p></div>`;
  } else {
    const taskRows = scheduledTasks.map((t) => {
      const nextRun = String(t.next_run_at || "");
      const recurring = t.is_recurring === true ? "🔄 Yes" : "—";
      const agentName = (t.agent_name as string) || null;
      return `<tr><td><span class="truncate-inline" title="${
        escapeHtml(t.title as string)
      }">${escapeHtml(t.title as string)}</span>${agentBadge(agentName)}</td><td>${
        statusBadge(t.status as string)
      }</td><td>${recurring}</td><td class="text-sm text-muted"><span class="truncate">${
        escapeHtml(String(t.schedule_description || "—"))
      }</span></td><td class="text-muted text-sm" title="${escapeHtml(nextRun)}">${
        timeAgo(nextRun)
      }</td><td>
        <button class="btn-delete-task" data-task-id="${t.id}" onclick="adminDeleteTask(this)">Delete</button>
      </td></tr>`;
    }).join("");
    tasksHtml =
      `<div style="overflow-x: auto;"><table><thead><tr><th>Title</th><th>Status</th><th>Recurring</th><th>Schedule</th><th>Next Run</th><th></th></tr></thead><tbody>${taskRows}</tbody></table></div>`;
  }

  let agentsHtml: string;
  if (agents.length === 0) {
    agentsHtml = `<div class="empty-state"><p>No agents.</p></div>`;
  } else {
    const agentRows = agents.map((a) => {
      const volInfo = a.volume_slug
        ? `<span class="badge badge-success">Active</span> <span class="mono text-sm">${
          escapeHtml(a.volume_slug)
        }</span>`
        : `<span class="badge badge-pending">None</span>`;
      const defaultBadge = a.is_default
        ? ` <span class="badge badge-running">default</span>`
        : "";
      const sandboxInfo = a.sandbox_id
        ? `<span class="badge badge-success">Running</span> <a href="${DENO_CONSOLE_SANDBOX_URL}${
          encodeURIComponent(a.sandbox_id)
        }" target="_blank" rel="noopener noreferrer" class="mono text-sm" style="color: var(--primary);" title="${
          escapeHtml(a.sandbox_id)
        }">${escapeHtml(a.sandbox_id.slice(0, 12))}...</a>`
        : `<span class="badge badge-pending">None</span>`;
      const workerInfo = a.worker_status === "running"
        ? `<span class="badge badge-success">running</span>`
        : a.worker_status === "starting"
        ? `<span class="badge badge-running">starting</span>`
        : `<span class="badge badge-pending">idle</span>`;
      const stopExecsBtn =
        `<button class="stop-execs-btn" data-agent-id="${a.id}" data-agent-name="${
          escapeHtml(a.agent_name)
        }" style="padding: 4px 10px; background: var(--warning, #d69e2e); color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 0.8em; margin-right: 4px;">Stop Execs</button>`;
      const killBtn = a.sandbox_id
        ? `<button class="kill-sandbox-btn" data-agent-id="${a.id}" data-agent-name="${
          escapeHtml(a.agent_name)
        }" style="padding: 4px 10px; background: var(--red, #e53e3e); color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 0.8em;">Kill</button>`
        : "";
      return `<tr>
        <td><strong>${escapeHtml(a.agent_name)}</strong>${defaultBadge}</td>
        <td class="mono text-sm">${escapeHtml(a.agent_address)}</td>
        <td>${volInfo}</td>
        <td>${sandboxInfo}</td>
        <td>${workerInfo}</td>
        <td class="text-muted text-sm">${timeAgo(a.created_at)}</td>
        <td>${stopExecsBtn}${killBtn}</td>
      </tr>`;
    }).join("");
    agentsHtml =
      `<div style="overflow-x: auto;"><table><thead><tr><th>Name</th><th>Address</th><th>Volume</th><th>Sandbox</th><th>Worker</th><th>Created</th><th>Actions</th></tr></thead><tbody>${agentRows}</tbody></table></div>
      <script>
        document.querySelectorAll('.kill-sandbox-btn').forEach(function(btn) {
          btn.addEventListener('click', async function() {
            var agentId = this.dataset.agentId;
            var agentName = this.dataset.agentName;
            if (!confirm('Kill sandbox for agent "' + agentName + '"? This will terminate the sandbox and stop any running executions.')) return;
            this.disabled = true;
            this.textContent = 'Killing...';
            try {
              var res = await fetch('/admin/agent/' + agentId + '/kill-sandbox', { method: 'POST' });
              var data = await res.json();
              if (data.ok) {
                window.location.reload();
              } else {
                alert('Failed: ' + (data.error || 'Unknown error'));
                this.disabled = false;
                this.textContent = 'Kill';
              }
            } catch (err) {
              alert('Error: ' + err.message);
              this.disabled = false;
              this.textContent = 'Kill';
            }
          });
        });
      </script>
      <script>
        document.querySelectorAll('.stop-execs-btn').forEach(function(btn) {
          btn.addEventListener('click', async function() {
            var agentId = this.dataset.agentId;
            var agentName = this.dataset.agentName;
            if (!confirm('Stop all running executions for agent "' + agentName + '"? The sandbox will be kept alive.')) return;
            this.disabled = true;
            this.textContent = 'Stopping...';
            try {
              var res = await fetch('/admin/agent/' + agentId + '/stop-executions', { method: 'POST' });
              var data = await res.json();
              if (data.ok) {
                alert('Stopped ' + data.executions_stopped + ' execution(s). Sandbox preserved.');
                window.location.reload();
              } else {
                alert('Failed: ' + (data.error || 'Unknown error'));
                this.disabled = false;
                this.textContent = 'Stop Execs';
              }
            } catch (err) {
              alert('Error: ' + err.message);
              this.disabled = false;
              this.textContent = 'Stop Execs';
            }
          });
        });
      </script>`;
  }

  return `
    <p><a href="/admin" style="color: var(--primary); text-decoration: none;">&larr; Back to Admin</a></p>
    <h1>${escapeHtml(name !== "—" ? name : email)}</h1>
    <p class="subtitle">${escapeHtml(email)}</p>
    ${stats}
    <div class="card"><h2>User Info</h2>
      <table>
        <tr><td class="text-muted" style="width:140px">Email</td><td class="mono">${
    escapeHtml(email)
  }</td></tr>
        <tr><td class="text-muted">Name</td><td>${escapeHtml(name)}</td></tr>
        <tr><td class="text-muted">Status</td><td>${statusBadgeHtml}${adminBadge}</td></tr>
        <tr><td class="text-muted">Member since</td><td>${
    createdAt ? new Date(createdAt).toLocaleDateString() : "—"
  }</td></tr>
        <tr><td class="text-muted">Agent limit</td><td>
          <form method="POST" action="/admin/update-max-agents" style="display:flex;align-items:center;gap:8px;margin:0;">
            <input type="hidden" name="user_id" value="${targetUser.id}">
            <input type="hidden" name="user_email" value="${escapeHtml(email)}">
            <input type="number" name="max_agents" min="1" max="100" placeholder="${MAX_AGENTS_PER_USER} (default)"
              value="${
    targetUser.max_agents != null ? targetUser.max_agents : ""
  }"
              style="width:120px;padding:4px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:0.9em;">
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
            <span class="text-muted text-sm">${
    targetUser.max_agents != null
      ? `Custom (system default: ${MAX_AGENTS_PER_USER})`
      : `Using system default (${MAX_AGENTS_PER_USER})`
  }</span>
          </form>
        </td></tr>
        <tr><td class="text-muted">Rate limit</td><td>
          <form method="POST" action="/admin/user/${
    encodeURIComponent(email)
  }/rate-limit" style="display:flex;align-items:center;gap:8px;margin:0;">
            <input type="number" name="rate_limit_per_hour" min="0" max="10000"
              placeholder="50 (default)"
              value="${
    targetUser.rate_limit_per_hour != null
      ? String(targetUser.rate_limit_per_hour)
      : ""
  }"
              style="width:120px;padding:4px 8px;border:1px solid #ccc;border-radius:4px;font-size:0.9em;">
            <span class="text-muted text-sm">/ hour</span>
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
          </form>
          <div class="text-sm text-muted" style="margin-top:4px;">Leave empty for default (50/hour)</div>
        </td></tr>
        <tr><td class="text-muted">Daily spend limit</td><td>
          <form method="POST" action="/admin/user/${
    encodeURIComponent(email)
  }/daily-spend-limit" style="display:flex;align-items:center;gap:8px;margin:0;">
            <span class="text-muted">$</span>
            <input type="number" name="daily_spend_limit_usd" min="0" max="10000" step="0.01"
              placeholder="5.00 (default)"
              value="${
    targetUser.daily_spend_limit_usd != null
      ? String(targetUser.daily_spend_limit_usd)
      : ""
  }"
              style="width:120px;padding:4px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:0.9em;">
            <span class="text-muted text-sm">USD / 24h</span>
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
          </form>
          <div class="text-sm text-muted" style="margin-top:4px;">Leave empty for no limit. Default for new users: $5/day.</div>
        </td></tr>
        <tr><td class="text-muted">Execution timeout</td><td>
          <form method="POST" action="/admin/user/${
    encodeURIComponent(email)
  }/execution-timeout" style="display:flex;align-items:center;gap:8px;margin:0;">
            <input type="number" name="execution_timeout_seconds" min="60" max="1800"
              placeholder="1200 (default)"
              value="${
    targetUser.execution_timeout_seconds != null
      ? String(targetUser.execution_timeout_seconds)
      : ""
  }"
              style="width:120px;padding:4px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:0.9em;">
            <span class="text-muted text-sm">seconds</span>
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
          </form>
          <div class="text-sm text-muted" style="margin-top:4px;">Leave empty for default (1200s / 20 min). Range: 60–1800s.</div>
        </td></tr>
        <tr><td class="text-muted">Max turns</td><td>
          <form method="POST" action="/admin/user/${
    encodeURIComponent(email)
  }/max-turns" style="display:flex;align-items:center;gap:8px;margin:0;">
            <input type="number" name="max_turns_per_execution" min="5" max="500"
              placeholder="100 (default)"
              value="${
    targetUser.max_turns_per_execution != null
      ? String(targetUser.max_turns_per_execution)
      : ""
  }"
              style="width:120px;padding:4px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:0.9em;">
            <span class="text-muted text-sm">per execution</span>
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
          </form>
          <div class="text-sm text-muted" style="margin-top:4px;">Leave empty for default (100 turns). Range: 5–500.</div>
        </td></tr>
        <tr><td class="text-muted">Anthropic API key</td><td>
          <form method="POST" action="/admin/user/${
    encodeURIComponent(email)
  }/api-key" style="display:flex;align-items:center;gap:8px;margin:0;">
            <input type="password" name="api_key"
              placeholder="${
    targetUser.custom_anthropic_api_key
      ? "Custom key set (enter new to replace)"
      : "Using system default"
  }"
              style="width:260px;padding:4px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:0.9em;">
            <button type="submit" style="padding:4px 12px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Save</button>
            ${
    targetUser.custom_anthropic_api_key
      ? `<button type="button" onclick="clearApiKey(this)" data-email="${
        escapeHtml(email)
      }" style="padding:4px 12px;background:#dc3545;color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.85em;">Clear</button>`
      : ""
  }
          </form>
          <div class="text-sm text-muted" style="margin-top:4px;">${
    targetUser.custom_anthropic_api_key
      ? "Custom key is set. Enter a new key to replace, or click Clear to revert to system default."
      : "Leave empty to use system default. Paste a key to override for this user."
  }</div>
        </td></tr>
      </table>
    </div>
    <div class="card"><div class="card-header"><h2>Agents (${agents.length})</h2></div>${agentsHtml}</div>
    <div class="card"><div class="card-header"><h2>Executions</h2></div>${executionsHtml}</div>
    <div class="card"><div class="card-header"><h2>Scheduled Tasks (${scheduledTasks.length})</h2></div>${tasksHtml}</div>
    <script>
      async function adminDeleteTask(btn) {
        if (!confirm('Delete this scheduled task?')) return;
        var taskId = btn.dataset.taskId;
        btn.disabled = true;
        btn.textContent = 'Deleting\u2026';
        try {
          var res = await fetch('/admin/scheduled-tasks/' + taskId, { method: 'DELETE' });
          if (!res.ok) { var d = await res.json(); throw new Error(d.error || 'Failed'); }
          btn.closest('tr').remove();
        } catch (err) {
          alert(err.message || 'Failed to delete task');
          btn.textContent = 'Delete';
          btn.disabled = false;
        }
      }
      async function clearApiKey(btn) {
        if (!confirm('Clear custom API key and revert to system default?')) return;
        btn.disabled = true;
        btn.textContent = 'Clearing\u2026';
        try {
          var res = await fetch('/admin/user/' + encodeURIComponent(btn.dataset.email) + '/api-key', { method: 'DELETE' });
          if (!res.ok) { var d = await res.json(); throw new Error(d.error || 'Failed'); }
          location.reload();
        } catch (err) {
          alert(err.message || 'Failed to clear API key');
          btn.textContent = 'Clear';
          btn.disabled = false;
        }
      }
    </script>
  `;
}

export function adminUserDetailPage(data: AdminUserDetailData): string {
  return baseLayout(
    `User: ${(data.targetUser.email as string)}`,
    adminUserDetailContent(data),
    data.currentUser,
  );
}

// ============ EXECUTION DETAIL PAGE ============

interface ExecutionDetailData {
  execution: Record<string, unknown>;
  isLive: boolean;
  isAdmin: boolean;
  backUrl: string;
}

export function executionDetailPage(
  data: ExecutionDetailData,
  user: UserV2,
): string {
  const { execution: e, isLive, isAdmin, backUrl } = data;

  const id = e.id as number;
  const status = e.status as string;
  const triggerType = e.trigger_type as string;
  const agentName = (e.agent_name as string) || null;
  const turns = e.turns ?? "—";
  const elapsedMs = e.elapsed_ms as number | null;
  const elapsed = elapsedMs ? `${(elapsedMs / 1000).toFixed(1)}s` : "—";
  const costUsd = e.cost_usd as number | null;
  const cost = costUsd ? `$${costUsd.toFixed(4)}` : "—";
  const createdAt = String(e.created_at || "");
  const completedAt = e.completed_at ? String(e.completed_at) : null;
  const errorMessage = (e.error_message as string) || null;
  const logOutput = (e.log_output as string) || null;
  const userEmail = (e.user_email as string) || null;
  const sandboxId = (e.sandbox_id as string) || null;
  const taskTitle = (e.task_title as string) || null;
  const taskDescription = (e.task_description as string) || null;

  const liveIndicator = isLive
    ? `<span class="live-indicator"><span class="live-dot"></span> Live</span>`
    : "";

  const userRow = isAdmin && userEmail
    ? `<tr><td class="text-muted" style="width:140px">User</td><td class="mono">${
      escapeHtml(userEmail)
    }</td></tr>`
    : "";

  const errorRow = errorMessage
    ? `<tr><td class="text-muted">Error</td><td style="color: var(--red);">${
      escapeHtml(errorMessage.slice(0, 500))
    }</td></tr>`
    : "";

  const sandboxRow = isAdmin && sandboxId
    ? `<tr><td class="text-muted">Sandbox</td><td><a href="${DENO_CONSOLE_SANDBOX_URL}${
      encodeURIComponent(sandboxId)
    }" target="_blank" rel="noopener noreferrer" class="mono text-sm" style="color: var(--primary);">${
      escapeHtml(sandboxId)
    }</a></td></tr>`
    : "";

  const logHtml = logOutput
    ? `<pre class="log-output" id="log-output">${escapeHtml(logOutput)}</pre>`
    : isLive
    ? `<pre class="log-output" id="log-output">Connecting to live stream...</pre>`
    : `<div class="empty-state"><p>No log output available for this execution.</p></div>`;

  const isStoppable = isAdmin &&
    ["queued", "started", "running"].includes(status);
  const stopButton = isStoppable
    ? `<button id="stop-exec-btn" class="btn-action" style="margin-left: 12px; background: var(--warning, #d69e2e);" onclick="stopExecution(this, ${id})">Stop</button>`
    : "";

  const stopScript = isStoppable
    ? `
    <script>
    async function stopExecution(btn, execId) {
      if (!confirm('Stop this execution? It will be marked as force-stopped.')) return;
      btn.disabled = true;
      btn.textContent = 'Stopping…';
      try {
        const res = await fetch('/admin/execution/' + execId + '/stop', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        location.reload();
      } catch (err) {
        alert(err.message || 'Failed to stop execution');
        btn.textContent = 'Stop';
        btn.disabled = false;
      }
    }
    </script>`
    : "";

  const isRetryable = (status === "failure" || status === "timeout") &&
    (taskTitle || taskDescription);
  const retryButton = isRetryable
    ? `<button id="retry-exec-btn" class="btn-action" style="margin-left: 12px;" onclick="retryExecution(this, ${id})">Retry</button>`
    : "";

  const retryScript = isRetryable
    ? `
    <script>
    async function retryExecution(btn, execId) {
      if (!confirm('Retry this execution? The task will be re-sent to the agent.')) return;
      btn.disabled = true;
      btn.textContent = 'Retrying…';
      try {
        const res = await fetch('/api/execution/' + execId + '/retry', { method: 'POST' });
        if (!res.ok) { const d = await res.json(); throw new Error(d.error || 'Failed'); }
        const data = await res.json();
        btn.textContent = 'Retry started — redirecting…';
        var newExecUrl = ${
      isAdmin ? "'\/admin\/execution\/'" : "'\/execution\/'"
    } + data.executionId;
        setTimeout(function() { location.href = newExecUrl; }, 500);
      } catch (err) {
        alert(err.message || 'Failed to retry execution');
        btn.textContent = 'Retry';
        btn.disabled = false;
      }
    }
    </script>`
    : "";

  const streamScript = isLive
    ? `
    <script>
    (function() {
      const logEl = document.getElementById('log-output');
      const statusEl = document.getElementById('exec-status');
      const liveEl = document.getElementById('live-badge');
      let receivedAny = false;
      let completed = false;
      let consecutiveErrors = 0;
      let bytesSent = 0;
      var MAX_RETRIES = 8;

      function connect() {
        var streamUrl = '/api/execution/${id}/stream';
        if (bytesSent > 0) streamUrl += '?offset=' + bytesSent;
        var evtSource = new EventSource(streamUrl);
        evtSource.onopen = function() {
          consecutiveErrors = 0;
          if (liveEl) liveEl.textContent = 'LIVE';
        };
        evtSource.addEventListener('log', function(event) {
          var data = JSON.parse(event.data);
          if (!receivedAny) {
            logEl.textContent = '';
            receivedAny = true;
          }
          if (data.text) {
            logEl.textContent += data.text;
            bytesSent += data.text.length;
            logEl.scrollTop = logEl.scrollHeight;
          }
          if (data.done) {
            completed = true;
            evtSource.close();
            if (liveEl) liveEl.style.display = 'none';
            if (statusEl && data.status) {
              var cls = data.status === 'success' ? 'badge-success' : 'badge-error';
              statusEl.className = 'badge ' + cls;
              statusEl.textContent = data.status;
            }
          }
        });
        evtSource.onerror = function() {
          evtSource.close();
          if (completed) return;
          consecutiveErrors++;
          if (consecutiveErrors < MAX_RETRIES) {
            if (liveEl) liveEl.textContent = 'Reconnecting\u2026';
            setTimeout(connect, Math.min(1000 * Math.pow(2, consecutiveErrors - 1), 10000));
          } else {
            if (!receivedAny) {
              logEl.textContent = 'Connection lost. Refresh the page to try again.';
            }
            if (liveEl) liveEl.style.display = 'none';
          }
        };
      }
      connect();
    })();
    </script>`
    : "";

  return baseLayout(
    `Execution #${id}`,
    `
    <p><a href="${
      escapeHtml(backUrl)
    }" style="color: var(--primary); text-decoration: none;">&larr; Back</a></p>
    <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 8px;">
      <h1>Execution #${id}</h1>
      <span id="live-badge">${liveIndicator}</span>
      ${stopButton}${retryButton}
    </div>

    <div class="card" style="margin-bottom: 16px;">
      <table>
        ${userRow}
        <tr><td class="text-muted" style="width:140px">Status</td><td><span id="exec-status" class="badge ${
      status === "success"
        ? "badge-success"
        : status === "failure" || status === "timeout"
        ? "badge-error"
        : status === "started" || status === "running"
        ? "badge-running"
        : "badge-pending"
    }">${escapeHtml(status)}</span></td></tr>
        <tr><td class="text-muted">Trigger</td><td>${
      triggerBadge(triggerType)
    }${agentBadge(agentName)}</td></tr>
        <tr><td class="text-muted">Turns</td><td class="mono">${turns}</td></tr>
        <tr><td class="text-muted">Duration</td><td class="mono">${elapsed}</td></tr>
        <tr><td class="text-muted">Cost</td><td class="mono">${cost}</td></tr>
        <tr><td class="text-muted">Started</td><td class="text-sm">${
      createdAt ? new Date(createdAt).toLocaleString() : "—"
    }</td></tr>
        <tr><td class="text-muted">Completed</td><td class="text-sm">${
      completedAt ? new Date(completedAt).toLocaleString() : "—"
    }</td></tr>
        ${errorRow}
        ${sandboxRow}
      </table>
    </div>

    ${
      taskTitle || taskDescription
        ? `<div class="card" style="margin-bottom: 16px;">
      <div class="card-header"><h2>Task Input</h2></div>
      ${
          taskTitle
            ? `<div style="padding: 12px 16px 0;"><strong>${
              escapeHtml(taskTitle)
            }</strong></div>`
            : ""
        }
      ${
          taskDescription
            ? `<pre class="task-input-body">${
              escapeHtml(taskDescription)
            }</pre>`
            : ""
        }
    </div>`
        : ""
    }

    <div class="card">
      <div class="card-header"><h2>Agent Log</h2></div>
      ${logHtml}
    </div>
    ${streamScript}
    ${retryScript}
    ${stopScript}
  `,
    user,
  );
}

// ============ JSON & HTML HELPERS ============

// ============ VOICE PAGE ============

export function voicePage(
  user: UserV2,
  agents: AgentV2[],
): string {
  const singleAgent = agents.length === 1;
  const defaultAgent = agents.find((a) => a.is_default) || agents[0];
  const agentOptions = agents
    .map(
      (a) =>
        `<option value="${a.id}" ${a.is_default ? "selected" : ""}>${
          escapeHtml(a.agent_name)
        } (${escapeHtml(a.agent_address)})</option>`,
    )
    .join("");

  const content = `
    <script>document.body.classList.add('voice-page');</script>
    <style>
      body.voice-page, body.voice-page * {
        -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;
      }
      body.voice-page { height: 100vh; height: 100dvh; overflow: hidden; position: fixed; width: 100%; touch-action: manipulation; }
      body.voice-page main {
        height: calc(100vh - 50px); height: calc(100dvh - 50px);
        overflow: hidden; padding: 0 !important;
        display: flex; flex-direction: column;
      }
      .voice-container {
        display: flex; flex-direction: column; align-items: center;
        flex: 1; min-height: 0; overflow: hidden;
        padding: 16px 24px 0;
      }
      .voice-container h1,
      .voice-container .subtitle,
      .voice-agent-select {
        flex-shrink: 0;
      }
      .voice-agent-select {
        width: 100%; max-width: 400px; margin-bottom: 16px;
      }
      .voice-agent-select select {
        width: 100%; padding: 10px 14px; font-size: 1em;
        border: 1px solid var(--border); border-radius: 8px;
        background: var(--card-bg); color: var(--fg);
      }
      .voice-transcript {
        width: 100%; max-width: 600px; flex: 1;
        min-height: 0;
        overflow-y: auto; margin-bottom: 16px;
        padding: 16px; background: var(--card-bg);
        border: 1px solid var(--border); border-radius: 12px;
        -webkit-user-select: text; user-select: text; -webkit-touch-callout: default;
      }
      .voice-transcript * {
        -webkit-user-select: text; user-select: text; -webkit-touch-callout: default;
      }
      .voice-msg {
        margin-bottom: 12px; padding: 10px 14px;
        border-radius: 10px; max-width: 85%; font-size: 0.95em;
        line-height: 1.5;
      }
      .voice-msg-user {
        background: var(--primary); color: #fff;
        margin-left: auto; border-bottom-right-radius: 4px;
      }
      .voice-msg-assistant {
        background: #f3f4f6; color: var(--fg);
        margin-right: auto; border-bottom-left-radius: 4px;
      }
      .voice-msg-system {
        background: #ecfdf5; color: #059669; text-align: center;
        margin: 0 auto; font-size: 0.85em; padding: 6px 14px;
      }
      .voice-controls {
        display: flex; flex-direction: column; align-items: center; gap: 12px;
        flex-shrink: 0; padding: 12px 0;
      }
      .mic-btn {
        width: 72px; height: 72px; border-radius: 50%;
        background: var(--primary); color: #fff; border: none;
        cursor: pointer; display: flex; align-items: center;
        justify-content: center; transition: all 0.2s;
        box-shadow: 0 4px 12px rgba(37, 99, 235, 0.3);
        touch-action: none; -webkit-user-select: none; user-select: none;
        -webkit-tap-highlight-color: transparent; outline: none;
      }
      .mic-btn:focus-visible { outline: 3px solid var(--primary); outline-offset: 4px; }
      .mic-btn:hover { background: var(--primary-hover); transform: scale(1.05); }
      .mic-btn:disabled { background: var(--muted); cursor: not-allowed; transform: none; box-shadow: none; }
      .mic-btn.listening {
        background: var(--red); animation: pulse 1.5s ease-in-out infinite;
        box-shadow: 0 4px 20px rgba(220, 38, 38, 0.4);
      }
      @keyframes pulse {
        0%, 100% { transform: scale(1); }
        50% { transform: scale(1.08); }
      }
      .mic-btn svg { width: 28px; height: 28px; }
      .voice-status {
        font-size: 0.85em; color: var(--muted); min-height: 1.4em;
      }
      .voice-status.voice-error {
        color: var(--red); font-weight: 500; font-size: 0.95em;
      }
      .voice-new-btn {
        font-size: 0.85em; color: var(--primary); background: none;
        border: 1px solid var(--border); border-radius: 6px;
        padding: 4px 12px; cursor: pointer;
      }
      .voice-new-btn:hover { background: #f3f4f6; }
      .voice-msg-interim {
        background: rgba(37, 99, 235, 0.6); color: #fff;
        margin-left: auto; border-bottom-right-radius: 4px;
        font-style: italic;
      }
      .voice-msg-thinking {
        background: #e5e7eb; margin-right: auto; border-bottom-left-radius: 4px;
        display: flex; align-items: center; gap: 4px;
        padding: 12px 18px; min-height: 0;
      }
      .voice-msg-thinking .dot {
        width: 8px; height: 8px; border-radius: 50%;
        background: #9ca3af; animation: bounce-dot 1.4s ease-in-out infinite;
      }
      .voice-msg-thinking .dot:nth-child(2) { animation-delay: 0.2s; }
      .voice-msg-thinking .dot:nth-child(3) { animation-delay: 0.4s; }
      @keyframes bounce-dot {
        0%, 80%, 100% { transform: translateY(0); }
        40% { transform: translateY(-8px); }
      }
      @media (prefers-reduced-motion: reduce) {
        .voice-msg-thinking .dot {
          animation: none;
        }
      }
      .voice-unsupported {
        text-align: center; padding: 40px; color: var(--muted);
      }
      .voice-live-bar {
        flex-shrink: 0; width: 100%;
        background: rgba(0, 0, 0, 0.85); color: #fff;
        padding: 12px 24px; font-size: 1em; line-height: 1.4;
        display: none; z-index: 100; backdrop-filter: blur(8px);
        border-top: 2px solid var(--primary);
      }
      .voice-live-bar.active { display: flex; align-items: center; gap: 12px; }
      .voice-live-dot {
        width: 10px; height: 10px; border-radius: 50%;
        background: #ef4444; flex-shrink: 0;
        animation: pulse-dot 1.2s ease-in-out infinite;
      }
      @keyframes pulse-dot {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.5; transform: scale(0.8); }
      }
      .voice-live-text {
        flex: 1; min-height: 1.4em;
        overflow: hidden; text-overflow: ellipsis;
      }
      .voice-live-text.placeholder { color: rgba(255,255,255,0.5); font-style: italic; }
      @media (max-width: 600px) {
        .voice-container { padding: 12px 16px 0; }
        .voice-container h1 { font-size: 1.4em; margin-bottom: 2px; }
        .voice-container .subtitle { font-size: 0.85em; margin-bottom: 12px; }
        .voice-controls { padding: 8px 0; }
      }
    </style>

    <div class="voice-container">
      <h1 style="margin-bottom: 4px;">Voice</h1>
      <p class="subtitle">Speak to post tasks to your agent. Tasks are dispatched automatically once your request is clear enough.</p>

      ${
    singleAgent
      ? `<input type="hidden" id="voice-agent" value="${
        defaultAgent?.id ?? ""
      }">`
      : `<div class="voice-agent-select">
        <select id="voice-agent">${agentOptions}</select>
      </div>`
  }

      <div class="voice-transcript" id="transcript"></div>

      <div class="voice-controls">
        <button class="mic-btn" id="mic-btn" title="Tap or hold to speak (Shift on desktop)" aria-label="Microphone">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
            <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
            <line x1="12" y1="19" x2="12" y2="23"></line>
            <line x1="8" y1="23" x2="16" y2="23"></line>
          </svg>
        </button>
        <div class="voice-status" id="voice-status"></div>
        <button class="voice-new-btn" id="new-task-btn" style="display:none;">New task</button>
      </div>
    </div>

    <div class="voice-live-bar" id="voice-live-bar">
      <span class="voice-live-dot"></span>
      <span class="voice-live-text placeholder" id="voice-live-text">Listening...</span>
    </div>

    <div class="voice-unsupported" id="unsupported" style="display:none;">
      <h2>Speech recognition not supported</h2>
      <p>Your browser does not support the Web Speech API. Please use Chrome, Edge, or Safari.</p>
    </div>

    <script>
    (function() {
      var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRecognition) {
        document.querySelector('.voice-container').style.display = 'none';
        document.getElementById('unsupported').style.display = 'block';
        return;
      }

      var micBtn = document.getElementById('mic-btn');
      var statusEl = document.getElementById('voice-status');
      var transcript = document.getElementById('transcript');
      var agentSelect = document.getElementById('voice-agent');
      var newTaskBtn = document.getElementById('new-task-btn');
      var liveBar = document.getElementById('voice-live-bar');
      var liveText = document.getElementById('voice-live-text');

      var hasKeyboard = window.matchMedia('(pointer: fine)').matches;
      var idleHint = hasKeyboard
        ? 'Tap the mic or hold Shift to speak'
        : 'Tap or hold the mic to speak';
      var tapHint = hasKeyboard ? 'Tap the mic or press Shift' : 'Tap the mic';

      // Preload UI sounds
      var beepSound = new Audio('/audio/beep.wav');
      var boopSound = new Audio('/audio/boop.wav');
      beepSound.preload = 'auto';
      boopSound.preload = 'auto';

      var conversationHistory = [];
      var isListening = false;
      var isProcessing = false;
      var interimBubble = null;
      var micPermissionGranted = false;
      var pttActive = false;       // true while PTT button held — accumulate speech
      var pttAccumulated = '';     // buffered final transcripts during PTT
      var pttRestarting = false;   // true during abort+restart to upgrade to continuous
      var pttRestartCount = 0;    // auto-restart loop protection
      var pttRestartWindowStart = 0;
      var pttRestartedFromError = false; // prevents double restart from error+end pair

      statusEl.textContent = idleHint;

      // Keep micPermissionGranted in sync with actual permission state
      // so it resets if the user revokes mic access after granting it
      if (navigator.permissions && navigator.permissions.query) {
        try {
          navigator.permissions
            .query({ name: 'microphone' })
            .then(function(result) {
              if (result && 'state' in result) {
                micPermissionGranted = result.state === 'granted';
                result.onchange = function() {
                  micPermissionGranted = result.state === 'granted';
                };
              }
            })
            .catch(function() {});
        } catch (e) {
          // Some browsers throw for unsupported permission names
        }
      }

      if (agentSelect.tagName === 'SELECT') {
        agentSelect.addEventListener('change', function() {
          conversationHistory = [];
          transcript.innerHTML = '';
          setStatus('Agent changed. ' + idleHint + '.');
        });
      }

      var recognition = new SpeechRecognition();
      recognition.continuous = false; // toggled to true during PTT
      recognition.interimResults = true;
      recognition.lang = 'en-US';

      function addMessage(role, text) {
        var div = document.createElement('div');
        div.className = 'voice-msg voice-msg-' + role;
        div.textContent = text;
        transcript.appendChild(div);
        transcript.scrollTop = transcript.scrollHeight;
      }

      function setStatus(text) {
        statusEl.textContent = text;
      }

      function resetConversation() {
        conversationHistory = [];
        transcript.innerHTML = '';
        newTaskBtn.style.display = 'none';
        setStatus(idleHint);
      }

      newTaskBtn.addEventListener('click', resetConversation);

      function startRecognitionWithVisualizer(onFail) {
        try {
          recognition.start();
        } catch (e) {
          console.log('[Voice] recognition.start() threw:', e);
          if (onFail) onFail();
        }
      }

      // Dual-mode: tap to toggle, hold to push-to-talk
      var pttThreshold = 200; // ms — hold longer = push-to-talk
      var pointerDownTime = 0;
      var pttTimer = null;
      var isPTT = false;
      var pttPendingStop = false; // true if released before onstart fired
      var handledByPointer = false; // suppress click when pointer handled it
      var shiftPTT = false; // true when Shift key is driving PTT
      var pttPointerId = -1; // tracks which pointer started PTT
      var pointerStartedOnMic = false; // true when pointerdown was on mic button

      function pttCleanup() {
        pttPointerId = -1;
        pointerStartedOnMic = false;
        clearTimeout(pttTimer);
        pttTimer = null;
        shiftPTT = false;
        if (isPTT) {
          pttActive = false; // signal onend to flush
          if (isListening) {
            recognition.stop(); // onend will reset continuous and flush
          } else {
            pttPendingStop = true;
            recognition.continuous = false;
          }
          isPTT = false;
        }
      }

      micBtn.addEventListener('pointerdown', function(e) {
        if (e.button !== 0) return; // ignore non-primary buttons
        e.preventDefault();
        if (isProcessing) return;
        handledByPointer = true;
        pointerDownTime = Date.now();
        isPTT = false;
        pttPendingStop = false;
        pttPointerId = e.pointerId;
        pointerStartedOnMic = true;

        // Capture pointer so touch-move off button doesn't fire pointercancel
        micBtn.setPointerCapture(e.pointerId);

        pttTimer = setTimeout(function() {
          isPTT = true;
          pttActive = true;
          pttAccumulated = '';
          pttRestartCount = 0;
          pttRestartWindowStart = 0;
          if (!isListening) {
            recognition.continuous = true; // don't stop on pauses during PTT
            startRecognitionWithVisualizer();
          } else {
            // Already listening from a tap — upgrade to continuous mode.
            // Must restart recognition for the continuous flag to take effect.
            pttRestarting = true;
            recognition.abort();
            recognition.continuous = true;
            startRecognitionWithVisualizer();
          }
        }, pttThreshold);
      });

      document.addEventListener('pointerup', function(e) {
        if (e.button !== 0) return;
        // Only handle pointerup for the pointer that started on the mic button
        if (!pointerStartedOnMic) return;
        if (pttPointerId !== -1 && e.pointerId !== pttPointerId) return;
        pttPointerId = -1;
        pointerStartedOnMic = false;
        clearTimeout(pttTimer);
        // Clear handledByPointer after a tick so the synthetic click from this
        // pointer interaction is still suppressed, but it resets for keyboard use
        setTimeout(function() { handledByPointer = false; }, 0);

        // Always clean up PTT state, even if processing
        if (isPTT) {
          pttActive = false; // signal onend to flush
          if (isListening) {
            recognition.stop(); // onend will reset continuous and flush
          } else {
            pttPendingStop = true;
            recognition.continuous = false;
          }
          isPTT = false;
          return; // don't fall through to tap-toggle
        }

        if (isProcessing) return;

        var elapsed = Date.now() - pointerDownTime;
        if (elapsed < pttThreshold) {
          // Quick tap — toggle
          if (isListening) {
            recognition.stop();
          } else {
            startRecognitionWithVisualizer();
          }
        }
      });

      // pointercancel fires on system gestures or interrupted touches.
      // Clear pointer tracking and the PTT timer (prevent late PTT activation),
      // but do NOT stop active recognition — auto-restart handles browser-initiated ends.
      document.addEventListener('pointercancel', function(e) {
        if (pttPointerId !== -1 && e.pointerId === pttPointerId) {
          pttPointerId = -1;
          pointerStartedOnMic = false;
          clearTimeout(pttTimer);
          pttTimer = null;
          // If PTT timer hasn't fired yet, isPTT is false — nothing more to do.
          // If PTT is already active, let recognition continue; onend auto-restart
          // handles browser-side stops, and the user can't release a cancelled pointer
          // so we treat it as if the hold continues until recognition gives up.
        }
      });

      micBtn.addEventListener('contextmenu', function(e) {
        e.preventDefault();
      });

      // Prevent Android Chrome long-press text selection on mic button
      micBtn.addEventListener('touchstart', function(e) {
        e.preventDefault();
      }, { passive: false });

      micBtn.addEventListener('touchmove', function(e) {
        e.preventDefault();
      }, { passive: false });

      document.addEventListener('selectstart', function(e) {
        if (!document.body.classList.contains('voice-page')) return;
        // Allow text selection inside transcript area
        // e.target may be a text node (no closest method), so walk up to the nearest Element
        var node = e.target;
        if (node && !node.closest && node.parentElement) node = node.parentElement;
        if (node && node.closest && node.closest('.voice-transcript')) return;
        e.preventDefault();
      });

      // Keyboard/accessibility fallback: Enter/Space activate via click
      micBtn.addEventListener('click', function(e) {
        if (handledByPointer) {
          handledByPointer = false;
          return;
        }
        if (isProcessing) return;
        if (isListening) {
          recognition.stop();
        } else {
          startRecognitionWithVisualizer();
        }
      });

      // Desktop hotkey: hold Shift to push-to-talk
      function shiftPTTRollback() {
        shiftPTT = false;
        isPTT = false;
        pttActive = false;
        pttAccumulated = '';
        recognition.continuous = false;
      }
      document.addEventListener('keydown', function(e) {
        if (e.key !== 'Shift') return;
        if (e.repeat) return;
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        if (isPTT || pttActive || shiftPTT) return;
        if (isProcessing) return;
        var target = e.target;
        var tag = '';
        var isEditable = false;
        if (target instanceof HTMLElement) {
          tag = (target.tagName || '').toLowerCase();
          isEditable = target.isContentEditable;
        }
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || isEditable) return;
        e.preventDefault();
        shiftPTT = true;
        isPTT = true;
        pttActive = true;
        pttAccumulated = '';
        pttRestartCount = 0;
        pttRestartWindowStart = 0;
        if (!isListening) {
          recognition.continuous = true;
          startRecognitionWithVisualizer(shiftPTTRollback);
        } else {
          pttRestarting = true;
          recognition.abort();
          recognition.continuous = true;
          startRecognitionWithVisualizer(shiftPTTRollback);
        }
      });
      document.addEventListener('keyup', function(e) {
        if (e.key !== 'Shift') return;
        if (!shiftPTT) return;
        e.preventDefault();
        shiftPTT = false;
        pttActive = false;
        if (isListening) {
          recognition.stop();
        } else {
          pttPendingStop = true;
          recognition.continuous = false;
        }
        isPTT = false;
      });
      window.addEventListener('blur', function() {
        if (shiftPTT) {
          shiftPTT = false;
          pttCleanup();
        }
      });

      recognition.onstart = function() {
        isListening = true;
        micPermissionGranted = true;
        // If PTT was released before onstart fired, stop immediately
        if (pttPendingStop) {
          pttPendingStop = false;
          recognition.stop();
          return;
        }
        micBtn.classList.add('listening');
        statusEl.classList.remove('voice-error');
        setStatus('Listening...');
        beepSound.currentTime = 0;
        beepSound.play().catch(function() {});
        // Don't reset live text if we have accumulated PTT text
        if (!pttAccumulated) {
          liveText.textContent = 'Listening...';
          liveText.classList.add('placeholder');
        }
        liveBar.classList.add('active');
        console.log('[Voice] onstart');
      };

      recognition.onend = function() {
        console.log('[Voice] onend, pttActive=' + pttActive + ', pttRestarting=' + pttRestarting);
        isListening = false;

        // If we're restarting to upgrade to continuous mode, skip cleanup
        if (pttRestarting) {
          pttRestarting = false;
          return;
        }

        // If onerror already restarted recognition, skip duplicate restart
        if (pttRestartedFromError) {
          pttRestartedFromError = false;
          return;
        }

        // If button is still held (browser ended recognition on its own),
        // restart recognition instead of flushing
        if (pttActive) {
          var now = Date.now();
          if (now - pttRestartWindowStart > 3000) {
            pttRestartCount = 0;
            pttRestartWindowStart = now;
          }
          pttRestartCount++;
          if (pttRestartCount <= 5) {
            console.log('[Voice] onend while PTT active — restarting recognition (' + pttRestartCount + ')');
            recognition.continuous = true;
            try {
              recognition.start();
              return;
            } catch (e) {
              console.log('[Voice] restart failed:', e);
            }
          } else {
            console.log('[Voice] too many restarts, giving up');
          }
          // Restart failed or too many restarts — fall through to flush
          pttActive = false;
          isPTT = false;
        }

        recognition.continuous = false; // reset for tap-toggle mode

        // Normal end (tap-toggle, or PTT button was released)
        micBtn.classList.remove('listening');
        liveBar.classList.remove('active');
        boopSound.currentTime = 0;
        boopSound.play().catch(function() {});

        // Flush accumulated PTT text if any
        if (pttAccumulated.trim()) {
          if (interimBubble) {
            interimBubble.remove();
            interimBubble = null;
          }
          addMessage('user', pttAccumulated);
          conversationHistory.push({ role: 'user', content: pttAccumulated });
          sendToServer(pttAccumulated);
          pttAccumulated = '';
        } else {
          if (interimBubble) {
            interimBubble.remove();
            interimBubble = null;
          }
        }

        if (!isProcessing) {
          setStatus(idleHint);
        }
      };

      recognition.onerror = function(event) {
        console.log('[Voice] onerror:', event.error);
        isListening = false;

        // If restarting to upgrade to continuous, ignore the abort error
        if (pttRestarting && event.error === 'aborted') {
          return;
        }
        pttRestarting = false;

        // If PTT is still active and error is recoverable, restart
        if (pttActive && (event.error === 'no-speech' || event.error === 'aborted')) {
          var now = Date.now();
          if (now - pttRestartWindowStart > 3000) {
            pttRestartCount = 0;
            pttRestartWindowStart = now;
          }
          pttRestartCount++;
          if (pttRestartCount <= 5) {
            console.log('[Voice] recoverable error during PTT — restarting (' + pttRestartCount + ')');
            recognition.continuous = true;
            try {
              pttRestartedFromError = true; // prevent onend from double-restarting
              recognition.start();
              return;
            } catch (e) {
              pttRestartedFromError = false;
              console.log('[Voice] restart after error failed:', e);
            }
          }
          // Restart failed or too many restarts — flush what we have
          pttActive = false;
          isPTT = false;
        }

        // If error during PTT with non-recoverable error, flush accumulated text
        if (pttActive) {
          pttActive = false;
          isPTT = false;
        }

        recognition.continuous = false; // reset for tap-toggle mode
        micBtn.classList.remove('listening');
        liveBar.classList.remove('active');

        // Flush accumulated PTT text if any
        if (pttAccumulated.trim()) {
          if (interimBubble) { interimBubble.remove(); interimBubble = null; }
          addMessage('user', pttAccumulated);
          conversationHistory.push({ role: 'user', content: pttAccumulated });
          sendToServer(pttAccumulated);
          pttAccumulated = '';
          return; // processing will set status
        }

        if (event.error === 'no-speech') {
          setStatus('No speech detected. Try again.');
        } else if (event.error === 'not-allowed') {
          if (micPermissionGranted) {
            setStatus(tapHint + ' to continue.');
          } else {
            setStatus('Microphone access denied. Please allow mic access.');
            statusEl.classList.add('voice-error');
          }
        } else if (event.error === 'audio-capture') {
          setStatus('Microphone busy — try again.');
          statusEl.classList.add('voice-error');
        } else if (event.error === 'aborted') {
          if (!isProcessing) {
            setStatus(idleHint);
          }
        } else {
          setStatus('Error: ' + event.error);
          statusEl.classList.add('voice-error');
        }
      };

      recognition.onresult = function(event) {
        var lastResult = event.results[event.results.length - 1];
        console.log('[Voice] onresult, isFinal=' + lastResult.isFinal);
        pttRestartCount = 0; // reset restart loop protection on successful result
        var finalText = '';
        var interimText = '';

        // Only process new results from event.resultIndex to avoid
        // re-processing previously-final segments on cumulative updates
        for (var i = event.resultIndex; i < event.results.length; i++) {
          var result = event.results[i];
          if (result.isFinal) {
            finalText += result[0].transcript;
          } else {
            interimText += result[0].transcript;
          }
        }

        if (pttActive) {
          // PTT mode: accumulate final text, show combined in interim bubble
          if (finalText.trim()) {
            pttAccumulated += (pttAccumulated ? ' ' : '') + finalText.trim();
          }
          var displayText = pttAccumulated ? (interimText ? pttAccumulated + ' ' + interimText : pttAccumulated) : interimText;
          if (displayText) {
            if (!interimBubble) {
              interimBubble = document.createElement('div');
              interimBubble.className = 'voice-msg voice-msg-interim';
              transcript.appendChild(interimBubble);
            }
            interimBubble.textContent = displayText;
            transcript.scrollTop = transcript.scrollHeight;
            liveText.textContent = displayText;
            liveText.classList.remove('placeholder');
          }
        } else {
          // Tap-toggle mode: existing behavior
          if (interimText) {
            if (!interimBubble) {
              interimBubble = document.createElement('div');
              interimBubble.className = 'voice-msg voice-msg-interim';
              transcript.appendChild(interimBubble);
            }
            interimBubble.textContent = interimText;
            transcript.scrollTop = transcript.scrollHeight;
            liveText.textContent = interimText;
            liveText.classList.remove('placeholder');
          } else if (interimBubble && !finalText.trim()) {
            interimBubble.remove();
            interimBubble = null;
          }

          if (finalText.trim()) {
            if (interimBubble) {
              interimBubble.remove();
              interimBubble = null;
            }
            liveText.textContent = finalText;
            liveText.classList.remove('placeholder');
            addMessage('user', finalText);
            conversationHistory.push({ role: 'user', content: finalText });
            sendToServer(finalText);
          }
        }
      };

      function showThinkingBubble() {
        if (document.getElementById('thinking-bubble')) return;
        var bubble = document.createElement('div');
        bubble.className = 'voice-msg voice-msg-thinking';
        bubble.id = 'thinking-bubble';
        bubble.innerHTML = '<span class="dot"></span><span class="dot"></span><span class="dot"></span>';
        transcript.appendChild(bubble);
        transcript.scrollTop = transcript.scrollHeight;
      }

      function removeThinkingBubble() {
        var bubble = document.getElementById('thinking-bubble');
        if (bubble) bubble.remove();
      }

      function sendToServer(text) {
        isProcessing = true;
        micBtn.disabled = true;
        setStatus('Processing...');
        showThinkingBubble();

        fetch('/api/voice/task', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: text,
            agentId: parseInt(agentSelect.value, 10),
            history: conversationHistory.slice(0, -1)
          })
        })
        .then(function(res) { return res.json(); })
        .then(function(data) {
          removeThinkingBubble();
          isProcessing = false;
          micBtn.disabled = false;

          if (data.error) {
            addMessage('system', 'Error: ' + data.error);
            conversationHistory.pop();
            setStatus(tapHint + ' to try again');
            return;
          }

          addMessage('assistant', data.response);
          conversationHistory.push({ role: 'assistant', content: data.response });

          if (data.dispatched) {
            addMessage('system', 'Task dispatched — check your email for results.');
            newTaskBtn.style.display = 'inline-block';
            conversationHistory = [];
            setStatus('Task sent! ' + tapHint + ' for another.');
          } else if (data.needsClarification) {
            setStatus(tapHint + ' to respond');
          } else {
            setStatus(tapHint + ' to continue');
          }
        })
        .catch(function(err) {
          removeThinkingBubble();
          isProcessing = false;
          micBtn.disabled = false;
          conversationHistory.pop();
          addMessage('system', 'Network error. Please try again.');
          setStatus(tapHint + ' to try again');
        });
      }
    })();
    </script>`;

  return baseLayout("Voice", content, user);
}

export function knowledgeAgentPicker(
  user: UserV2,
  agents: AgentV2[],
): string {
  let agentListHtml = "";
  for (const agent of agents) {
    agentListHtml += `
      <div style="padding: 0.75rem 0; border-bottom: 1px solid var(--border);">
        <a href="/knowledge/${agent.id}" style="font-weight: 500; font-size: 1rem;">
          ${escapeHtml(agent.agent_name)}
        </a>
        <span style="color: var(--muted); font-size: 0.85rem; margin-left: 0.5rem;">${
      escapeHtml(agent.agent_address)
    }</span>
      </div>`;
  }

  return baseLayout(
    "Knowledge Base",
    `<div style="max-width: 600px; margin: 2rem auto;">
      <h1 style="margin-bottom: 0.5rem;">Knowledge Base</h1>
      <p style="color: var(--muted); margin-bottom: 1.5rem;">Choose an agent to browse its knowledge base.</p>
      ${agentListHtml}
    </div>`,
    user,
  );
}

// ============ SNAPSHOT MANAGEMENT ============

interface SnapshotManagementData {
  currentUser: UserV2;
  snapshots: SandboxSnapshot[];
  installScriptTemplate: string;
}

export function snapshotManagementPage(data: SnapshotManagementData): string {
  return baseLayout(
    "Snapshot Management",
    snapshotManagementContent(data),
    data.currentUser,
  );
}

export function snapshotManagementContent(
  data: SnapshotManagementData,
): string {
  const { snapshots, installScriptTemplate } = data;

  const statusBadge = (s: SandboxSnapshot) => {
    const colors: Record<string, string> = {
      creating: "var(--amber)",
      ready: "var(--green)",
      failed: "var(--red)",
      deleted: "var(--muted)",
    };
    const color = colors[s.status] || "var(--muted)";
    return `<span style="display:inline-block;padding:2px 8px;border-radius:4px;font-size:0.8em;background:${color};color:white;">${
      escapeHtml(s.status)
    }</span>`;
  };

  const defaultBadge = (s: SandboxSnapshot) =>
    s.is_default
      ? ` <span style="display:inline-block;padding:2px 8px;border-radius:4px;font-size:0.8em;background:var(--primary);color:white;">default</span>`
      : "";

  const snapshotRows = snapshots.length === 0
    ? `<tr><td colspan="7" style="text-align:center;padding:24px;color:var(--muted);">No snapshots yet. Create one below.</td></tr>`
    : snapshots
      .map(
        (s) =>
          `<tr data-snapshot-id="${s.id}">
        <td><strong>${escapeHtml(s.name)}</strong>${defaultBadge(s)}</td>
        <td class="mono text-sm">${escapeHtml(s.snapshot_slug)}</td>
        <td>${statusBadge(s)}</td>
        <td class="text-sm">${escapeHtml(s.region)}</td>
        <td class="text-sm">${escapeHtml(s.created_by_email || "—")}</td>
        <td class="text-sm">${new Date(s.created_at).toLocaleDateString()}</td>
        <td>
          ${
            s.status === "creating"
              ? `<button class="snapshot-action-btn" data-action="ssh" data-id="${s.id}" style="padding:4px 8px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.8em;margin:2px;">SSH</button>
               <button class="snapshot-action-btn" data-action="run-script" data-id="${s.id}" style="padding:4px 8px;background:var(--amber);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.8em;margin:2px;">Run Script</button>
               <button class="snapshot-action-btn" data-action="finalize" data-id="${s.id}" style="padding:4px 8px;background:var(--green);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.8em;margin:2px;">Finalize</button>`
              : ""
          }
          ${
            s.status === "ready" && !s.is_default
              ? `<button class="snapshot-action-btn" data-action="set-default" data-id="${s.id}" style="padding:4px 8px;background:var(--primary);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.8em;margin:2px;">Set Default</button>`
              : ""
          }
          ${
            !s.is_default
              ? `<button class="snapshot-action-btn" data-action="delete" data-id="${s.id}" style="padding:4px 8px;background:var(--red);color:white;border:none;border-radius:4px;cursor:pointer;font-size:0.8em;margin:2px;">Delete</button>`
              : ""
          }
        </td>
      </tr>
      ${
            s.description || s.install_script || s.error_message
              ? `<tr class="snapshot-details-row" data-snapshot-id="${s.id}" style="display:none;">
          <td colspan="7" style="background:var(--bg);padding:12px;">
            ${
                s.description
                  ? `<p style="margin-bottom:8px;"><strong>Description:</strong> ${
                    escapeHtml(s.description)
                  }</p>`
                  : ""
              }
            ${
                s.error_message
                  ? `<p style="margin-bottom:8px;color:var(--red);"><strong>Error:</strong> ${
                    escapeHtml(s.error_message)
                  }</p>`
                  : ""
              }
            ${
                s.install_script
                  ? `<details><summary style="cursor:pointer;color:var(--primary);font-size:0.9em;">Install Script</summary><pre style="margin-top:8px;padding:12px;background:var(--card-bg);border:1px solid var(--border);border-radius:6px;overflow-x:auto;font-size:0.85em;max-height:300px;">${
                    escapeHtml(s.install_script)
                  }</pre></details>`
                  : ""
              }
          </td>
        </tr>`
              : ""
          }`,
      )
      .join("");

  return `
    <p style="margin-bottom: 16px;"><a href="/admin" style="color: var(--primary); text-decoration: none;">&larr; Back to Admin</a></p>
    <h1 style="margin-bottom: 24px;">Snapshot Management</h1>

    <div class="card" style="margin-bottom: 24px;">
      <div class="card-header"><h2>Snapshots</h2></div>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr><th>Name</th><th>Slug</th><th>Status</th><th>Region</th><th>Created By</th><th>Date</th><th>Actions</th></tr>
          </thead>
          <tbody>${snapshotRows}</tbody>
        </table>
      </div>
    </div>

    <div class="card" style="margin-bottom: 24px;">
      <div class="card-header"><h2>Create New Snapshot</h2></div>
      <div style="padding: 0 1.5rem 1.5rem;">
        <form id="create-snapshot-form">
          <div style="margin-bottom: 12px;">
            <label style="display:block;font-weight:600;margin-bottom:4px;">Name *</label>
            <input type="text" name="name" required placeholder="e.g. agent-toolchain-v2" style="width:100%;max-width:400px;padding:8px;border:1px solid var(--border);border-radius:6px;">
          </div>
          <div style="margin-bottom: 12px;">
            <label style="display:block;font-weight:600;margin-bottom:4px;">Description</label>
            <textarea name="description" rows="2" placeholder="What's in this snapshot..." style="width:100%;max-width:600px;padding:8px;border:1px solid var(--border);border-radius:6px;resize:vertical;"></textarea>
          </div>
          <div style="margin-bottom: 12px;">
            <label style="display:block;font-weight:600;margin-bottom:4px;">Install Script</label>
            <textarea name="install_script" rows="10" style="width:100%;max-width:600px;padding:8px;border:1px solid var(--border);border-radius:6px;resize:vertical;font-family:monospace;font-size:0.85em;">${
    escapeHtml(installScriptTemplate)
  }</textarea>
            <div class="text-sm text-muted" style="margin-top:4px;">Pre-filled from the install script template. Customize per-snapshot if needed.</div>
          </div>
          <button type="submit" style="padding:8px 20px;background:var(--primary);color:white;border:none;border-radius:6px;cursor:pointer;">Create Staging Sandbox</button>
          <span id="create-snapshot-result" style="margin-left: 12px; font-size: 0.9em;"></span>
        </form>
      </div>
    </div>

    <div class="card" style="margin-bottom: 24px;">
      <div class="card-header"><h2>Install Script Template</h2></div>
      <div style="padding: 0 1.5rem 1.5rem;">
        <p class="text-muted text-sm" style="margin-bottom: 12px;">Default install script pre-filled when creating new snapshots. Edit here to update the template.</p>
        <form id="save-install-script-form">
          <textarea name="install_script" rows="12" style="width:100%;max-width:600px;padding:8px;border:1px solid var(--border);border-radius:6px;resize:vertical;font-family:monospace;font-size:0.85em;">${
    escapeHtml(installScriptTemplate)
  }</textarea>
          <div style="margin-top:8px;">
            <button type="submit" style="padding:8px 16px;background:var(--primary);color:white;border:none;border-radius:6px;cursor:pointer;">Save Template</button>
            <span id="save-script-result" style="margin-left: 12px; font-size: 0.9em;"></span>
          </div>
        </form>
      </div>
    </div>

    <div id="action-output" class="card" style="margin-bottom: 24px; display: none;">
      <div class="card-header"><h2>Action Output</h2></div>
      <div style="padding: 0 1.5rem 1.5rem;">
        <pre id="action-output-content" style="padding:12px;background:var(--bg);border:1px solid var(--border);border-radius:6px;overflow-x:auto;font-size:0.85em;max-height:400px;overflow-y:auto;white-space:pre-wrap;"></pre>
      </div>
    </div>

    <script>
    // Toggle snapshot detail rows on name click
    document.querySelectorAll('tbody tr:not(.snapshot-details-row)').forEach(function(row) {
      var nameCell = row.querySelector('td:first-child');
      if (nameCell) {
        nameCell.style.cursor = 'pointer';
        nameCell.addEventListener('click', function() {
          var snapshotId = row.dataset.snapshotId;
          if (!snapshotId) return;
          var detailRow = document.querySelector('.snapshot-details-row[data-snapshot-id="' + snapshotId + '"]');
          if (detailRow) {
            detailRow.style.display = detailRow.style.display === 'none' ? '' : 'none';
          }
        });
      }
    });

    // Snapshot action buttons
    document.querySelectorAll('.snapshot-action-btn').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var action = this.dataset.action;
        var id = this.dataset.id;
        var outputDiv = document.getElementById('action-output');
        var outputContent = document.getElementById('action-output-content');

        if (action === 'delete' && !confirm('Delete this snapshot?')) return;
        if (action === 'finalize' && !confirm('Finalize this snapshot? The staging sandbox will be killed and the volume will be snapshotted.')) return;

        this.disabled = true;
        var origText = this.textContent;
        this.textContent = 'Working...';

        try {
          var res = await fetch('/admin/snapshots/' + id + '/' + action, { method: 'POST' });
          var data = await res.json();
          if (data.ok) {
            if (data.output) {
              outputDiv.style.display = 'block';
              if (data.exitCode != null && data.exitCode !== 0) {
                outputContent.textContent = 'Install script exited with code ' + data.exitCode + ':\\n\\n' + data.output;
                outputContent.style.color = 'var(--red, #e53e3e)';
              } else {
                outputContent.textContent = data.output;
                outputContent.style.color = '';
              }
            }
            if (data.sshInfo) {
              outputDiv.style.display = 'block';
              outputContent.textContent = 'SSH Command: ' + data.sshInfo.command + '\\n\\nHostname: ' + data.sshInfo.hostname + '\\nUsername: ' + data.sshInfo.username;
            }
            if (action === 'delete' || action === 'set-default' || action === 'finalize') {
              window.location.reload();
            } else {
              this.disabled = false;
              this.textContent = origText;
            }
          } else {
            alert('Error: ' + (data.error || 'Unknown error'));
            this.disabled = false;
            this.textContent = origText;
          }
        } catch (err) {
          alert('Error: ' + err.message);
          this.disabled = false;
          this.textContent = origText;
        }
      });
    });

    // Create snapshot form
    document.getElementById('create-snapshot-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var form = this;
      var btn = form.querySelector('button[type="submit"]');
      var result = document.getElementById('create-snapshot-result');
      var outputDiv = document.getElementById('action-output');
      var outputContent = document.getElementById('action-output-content');

      btn.disabled = true;
      btn.textContent = 'Creating...';
      result.textContent = '';

      try {
        var formData = new FormData(form);
        var res = await fetch('/admin/snapshots/create-staging', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: formData.get('name'),
            description: formData.get('description'),
            install_script: formData.get('install_script'),
          }),
        });
        var data = await res.json();
        if (data.ok) {
          result.style.color = 'var(--green)';
          result.textContent = 'Staging sandbox created!';
          if (data.sshInfo) {
            outputDiv.style.display = 'block';
            outputContent.textContent = 'SSH Command: ' + data.sshInfo.command + '\\n\\nHostname: ' + data.sshInfo.hostname + '\\nUsername: ' + data.sshInfo.username;
          }
          setTimeout(function() { window.location.reload(); }, 2000);
        } else {
          result.style.color = 'var(--red)';
          result.textContent = 'Error: ' + (data.error || 'Unknown error');
          btn.disabled = false;
          btn.textContent = 'Create Staging Sandbox';
        }
      } catch (err) {
        result.style.color = 'var(--red)';
        result.textContent = 'Error: ' + err.message;
        btn.disabled = false;
        btn.textContent = 'Create Staging Sandbox';
      }
    });

    // Save install script template
    document.getElementById('save-install-script-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var form = this;
      var btn = form.querySelector('button[type="submit"]');
      var result = document.getElementById('save-script-result');

      btn.disabled = true;
      btn.textContent = 'Saving...';
      result.textContent = '';

      try {
        var formData = new FormData(form);
        var res = await fetch('/admin/snapshots/save-install-script', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ install_script: formData.get('install_script') }),
        });
        var data = await res.json();
        if (data.ok) {
          result.style.color = 'var(--green)';
          result.textContent = 'Saved!';
        } else {
          result.style.color = 'var(--red)';
          result.textContent = 'Error: ' + (data.error || 'Unknown error');
        }
      } catch (err) {
        result.style.color = 'var(--red)';
        result.textContent = 'Error: ' + err.message;
      }
      btn.disabled = false;
      btn.textContent = 'Save Template';
    });
    </script>`;
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function htmlResponse(
  html: string,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

export function redirect(
  url: string,
  headers?: Record<string, string>,
): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: url, ...headers },
  });
}
