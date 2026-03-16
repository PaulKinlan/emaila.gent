/**
 * Email Filtering — Blocks automated/spam senders and detects marketing emails.
 *
 * Two layers of defense, both running before any database interaction:
 * 1. Sender address blocklist (known no-reply/automated local parts and bulk domains)
 * 2. Email header heuristics (List-Unsubscribe, Precedence, Auto-Submitted, etc.)
 */

// ============ LAYER 1: SENDER ADDRESS BLOCKLIST ============

/** Known automated/no-reply local parts (case-insensitive exact match). */
const BLOCKED_LOCAL_PARTS = new Set([
  "noreply",
  "no-reply",
  "no_reply",
  "donotreply",
  "do-not-reply",
  "do_not_reply",
  "mailer-daemon",
  "postmaster",
  "bounce",
  "bounces",
  "unsubscribe",
  "notifications",
  "notification",
  "newsletter",
  "marketing",
  "promo",
  "promotions",
  "updates",
  "noreply-comment",
  "auto-confirm",
  "auto-reply",
  "autoreply",
]);

/** Regex patterns for local parts that indicate automated senders. */
const BLOCKED_LOCAL_PATTERNS: RegExp[] = [
  /^bounce[-+]/,
  /^prvs=/,
  /^verp[.-]/,
  /^SRS[0-9]=/i,
];

/** Known bulk email infrastructure domains (not company domains). */
const BLOCKED_DOMAINS = new Set([
  "amazonses.com",
  "sendgrid.net",
  "mailgun.org",
  "mandrillapp.com",
  "postmarkapp.com",
  "mcsv.net",
  "list-manage.com",
]);

/**
 * Check if a sender address should be blocked.
 * Returns { blocked: true, reason } if blocked, { blocked: false } otherwise.
 */
export function isBlockedSender(
  fromAddress: string,
): { blocked: boolean; reason: string } {
  const lower = fromAddress.toLowerCase().trim();

  // Extract bare email from "Name <email>" format
  const match = lower.match(/<([^>]+)>/);
  const bareEmail = match ? match[1] : lower;

  const atIndex = bareEmail.indexOf("@");
  if (atIndex === -1) return { blocked: false, reason: "" };

  const localPart = bareEmail.slice(0, atIndex);
  const domain = bareEmail.slice(atIndex + 1);

  // Check exact local part match
  if (BLOCKED_LOCAL_PARTS.has(localPart)) {
    return { blocked: true, reason: `blocked local part: ${localPart}` };
  }

  // Check local part regex patterns
  for (const pattern of BLOCKED_LOCAL_PATTERNS) {
    if (pattern.test(localPart)) {
      return {
        blocked: true,
        reason: `blocked local part pattern: ${localPart}`,
      };
    }
  }

  // Check domain blocklist (exact match or subdomain of a blocked domain)
  for (const blockedDomain of BLOCKED_DOMAINS) {
    if (domain === blockedDomain || domain.endsWith(`.${blockedDomain}`)) {
      return { blocked: true, reason: `blocked domain: ${domain}` };
    }
  }

  return { blocked: false, reason: "" };
}

// ============ LAYER 2: EMAIL HEADER HEURISTICS ============

/**
 * Helper to find a header value by name (case-insensitive).
 * Handles both Resend API format (plain object) and array of {name, value} objects.
 */
function findHeader(
  headers: Record<string, string>[] | Record<string, string>,
  name: string,
): string | undefined {
  const lowerName = name.toLowerCase();

  // Plain object format: {"Header-Name": "value", ...} (Resend API format)
  if (!Array.isArray(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lowerName) return String(value);
    }
    return undefined;
  }

  // Array format: [{name: "...", value: "..."}, ...]
  for (const h of headers) {
    const headerName = h.name || Object.keys(h)[0];
    const headerValue = h.value || h[headerName];
    if (headerName && headerName.toLowerCase() === lowerName) {
      return String(headerValue);
    }
  }
  return undefined;
}

/**
 * Check email headers for automation signals using a point-based system.
 * Score >= 3 triggers blocking. Returns { automated: true, reason } if blocked.
 */
export function isAutomatedEmail(
  headers?: Record<string, string>[] | Record<string, string>,
): { automated: boolean; reason: string } {
  if (!headers) return { automated: false, reason: "" };
  if (Array.isArray(headers) && headers.length === 0) {
    return { automated: false, reason: "" };
  }
  if (
    !Array.isArray(headers) && typeof headers === "object" &&
    Object.keys(headers).length === 0
  ) {
    return { automated: false, reason: "" };
  }

  let score = 0;
  const signals: string[] = [];

  // List-Unsubscribe header — strong signal of mailing list / marketing
  if (findHeader(headers, "List-Unsubscribe")) {
    score += 3;
    signals.push("List-Unsubscribe");
  }

  // Precedence: bulk | list | junk
  const precedence = findHeader(headers, "Precedence");
  if (precedence && /^(bulk|list|junk)$/i.test(precedence.trim())) {
    score += 3;
    signals.push(`Precedence: ${precedence.trim()}`);
  }

  // Auto-Submitted header (RFC 3834) — anything other than "no" means automated
  const autoSubmitted = findHeader(headers, "Auto-Submitted");
  if (autoSubmitted && autoSubmitted.trim().toLowerCase() !== "no") {
    score += 3;
    signals.push(`Auto-Submitted: ${autoSubmitted.trim()}`);
  }

  // X-Auto-Response-Suppress — indicates automated email infrastructure
  if (findHeader(headers, "X-Auto-Response-Suppress")) {
    score += 2;
    signals.push("X-Auto-Response-Suppress");
  }

  if (score >= 3) {
    return {
      automated: true,
      reason: `automated email signals (score=${score}): ${signals.join(", ")}`,
    };
  }

  return { automated: false, reason: "" };
}
