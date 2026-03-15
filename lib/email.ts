/**
 * Email sending and receiving via the Resend API.
 *
 * Replaces Val Town's `std/email` module.
 *
 * Sending: POST https://api.resend.com/emails
 * Receiving: Resend inbound webhooks deliver parsed email JSON to our endpoint.
 *
 * Environment variables:
 * - RESEND_API_KEY: API key for sending emails
 * - RESEND_WEBHOOK_SECRET: (optional) webhook signing secret for verifying inbound emails
 * - EMAIL_FROM: The "from" address for outgoing emails (e.g. "agent@emaila.gent")
 */

const RESEND_API_URL = "https://api.resend.com";
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_ATTACHMENT_SIZE_MB = `${(MAX_ATTACHMENT_SIZE / 1024 / 1024).toFixed(0)}MB`;

export interface SendEmailOptions {
  from?: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  headers?: Record<string, string>;
  attachments?: {
    content: string; // base64-encoded
    filename: string;
    type?: string;
  }[];
}

/**
 * Send an email via the Resend API.
 */
export async function sendEmail(opts: SendEmailOptions): Promise<{ id: string }> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) {
    throw new Error("RESEND_API_KEY environment variable is not set");
  }

  const fromAddress = opts.from || Deno.env.get("EMAIL_FROM") || "Email Agent <agent@emaila.gent>";

  const body: Record<string, unknown> = {
    from: fromAddress,
    to: [opts.to],
    subject: opts.subject,
  };

  if (opts.text) body.text = opts.text;
  if (opts.html) body.html = opts.html;
  if (opts.replyTo) body.reply_to = opts.replyTo;
  if (opts.headers && Object.keys(opts.headers).length > 0) body.headers = opts.headers;

  if (opts.attachments && opts.attachments.length > 0) {
    body.attachments = opts.attachments.map((a) => ({
      content: a.content,
      filename: a.filename,
      type: a.type,
    }));
  }

  const response = await fetch(`${RESEND_API_URL}/emails`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Resend API error (${response.status}): ${errorText}`);
  }

  const result = await response.json();
  return { id: result.id };
}

/**
 * Send a proactive cost alert email to a user approaching their daily spend limit.
 */
export async function sendCostAlertEmail(opts: {
  to: string;
  name?: string | null;
  spent: number;
  limit: number;
  threshold: number;
}): Promise<void> {
  const { to, name, spent, limit, threshold } = opts;
  const remaining = Math.max(0, limit - spent);
  const greeting = name ? `Hi ${name}` : "Hi";
  const level = threshold >= 95 ? "Critical" : "Warning";

  const subject = `[emaila.gent] Spending alert: ${threshold}% of daily limit used`;

  const text = `${greeting},

This is a ${level.toLowerCase()} spending alert. You've used ${threshold}% of your daily spend limit.

  Spent so far: $${spent.toFixed(2)}
  Daily limit: $${limit.toFixed(2)}
  Remaining: $${remaining.toFixed(2)}

Your limit is based on a rolling 24-hour window, so budget will free up as older executions age out.

${threshold >= 95 ? "You're very close to your limit. New emails and scheduled tasks will be deferred once the limit is reached." : "You still have some budget remaining, but you may want to be selective about which tasks to send."}

You can view your execution history and costs at https://emaila.gent/dashboard

- emaila.gent`;

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 480px; margin: 0 auto; padding: 24px;">
  <p>${greeting},</p>
  <p>This is a <strong>${level.toLowerCase()}</strong> spending alert. You've used <strong>${threshold}%</strong> of your daily spend limit.</p>
  <table style="border-collapse: collapse; width: 100%; margin: 16px 0;">
    <tr><td style="padding: 8px; border: 1px solid #ddd;">Spent so far</td><td style="padding: 8px; border: 1px solid #ddd;"><strong>$${spent.toFixed(2)}</strong></td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;">Daily limit</td><td style="padding: 8px; border: 1px solid #ddd;">$${limit.toFixed(2)}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd; color: ${remaining < 0.50 ? "#c00" : "#333"};">Remaining</td><td style="padding: 8px; border: 1px solid #ddd; color: ${remaining < 0.50 ? "#c00" : "#333"};">$${remaining.toFixed(2)}</td></tr>
  </table>
  <p style="font-size: 0.9em; color: #666;">Your limit is based on a rolling 24-hour window, so budget will free up as older executions age out.</p>
  ${threshold >= 95
    ? `<p style="color: #c00;"><strong>You're very close to your limit.</strong> New emails and scheduled tasks will be deferred once the limit is reached.</p>`
    : `<p>You still have some budget remaining, but you may want to be selective about which tasks to send.</p>`}
  <p><a href="https://emaila.gent/dashboard" style="color: #0066cc;">View your execution history and costs</a></p>
</body></html>`;

  await sendEmail({ to, subject, text, html });
}

// ============ INBOUND EMAIL (WEBHOOK) ============

/**
 * Parsed inbound email from a Resend webhook.
 *
 * Resend's inbound webhook sends a POST with this shape:
 * https://resend.com/docs/dashboard/webhooks/event-types#emailreceived
 */
export interface InboundEmail {
  emailId: string | null;
  messageId: string | null;
  from: string;
  to: string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  attachments: InboundAttachment[];
  headers?: Record<string, string>[];
}

export interface InboundAttachment {
  name: string;
  type: string;
  size: number;
  content: string; // base64-encoded content
}

/**
 * Parse a Resend inbound webhook payload into our InboundEmail type.
 *
 * NOTE: The webhook payload contains metadata only — it does NOT include the
 * email body (html/text) or attachment content. The caller must use
 * `retrieveReceivedEmail(emailId)` to fetch the full content.
 *
 * Resend webhook payload for email.received:
 * {
 *   "type": "email.received",
 *   "created_at": "...",
 *   "data": {
 *     "email_id": "...",
 *     "from": "sender@example.com",
 *     "to": ["recipient@yourdomain.com"],
 *     "subject": "...",
 *     "attachments": [{ "filename": "...", "content_type": "...", "size": ... }]
 *   }
 * }
 */
export function parseInboundWebhook(payload: Record<string, unknown>): InboundEmail | null {
  // Handle both direct data and wrapped event
  const data = (payload.data as Record<string, unknown>) || payload;

  if (!data.from) return null;

  const attachments: InboundAttachment[] = [];
  if (Array.isArray(data.attachments)) {
    for (const att of data.attachments) {
      const a = att as Record<string, unknown>;
      attachments.push({
        name: (a.filename as string) || (a.name as string) || "attachment",
        type: (a.content_type as string) || (a.type as string) || "application/octet-stream",
        size: (a.size as number) || 0,
        content: (a.content as string) || "",
      });
    }
  }

  return {
    emailId: (data.email_id as string) || null,
    messageId: null, // Populated later by retrieveReceivedEmail
    from: data.from as string,
    to: Array.isArray(data.to) ? data.to as string[] : [data.to as string],
    subject: (data.subject as string) || null,
    text: (data.text as string) || null,
    html: (data.html as string) || null,
    attachments,
  };
}

/**
 * Download attachment content from the Resend Attachments API.
 *
 * The received email API returns attachment metadata only (id, filename, etc.)
 * but NOT the content. This fetches the download URL and then the actual content.
 */
async function downloadAttachmentContent(
  apiKey: string,
  emailId: string,
  attachmentId: string,
): Promise<string> {
  const metaResp = await fetch(
    `${RESEND_API_URL}/emails/receiving/${emailId}/attachments/${attachmentId}`,
    { headers: { "Authorization": `Bearer ${apiKey}` } },
  );
  if (!metaResp.ok) {
    const errText = await metaResp.text();
    throw new Error(`Attachment metadata fetch failed (${metaResp.status}): ${errText}`);
  }
  const meta = await metaResp.json();

  if (!meta.download_url) {
    throw new Error("No download_url in attachment metadata");
  }

  // Pre-download size check using metadata size when available
  const metaSize = Number(meta.size);
  if (Number.isFinite(metaSize) && metaSize > MAX_ATTACHMENT_SIZE) {
    throw new Error(`Attachment too large (${(metaSize / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
  }

  const contentResp = await fetch(meta.download_url);
  if (!contentResp.ok) {
    throw new Error(`Attachment download failed (${contentResp.status})`);
  }

  // Pre-download size check using Content-Length header when available
  const declaredSize = Number(contentResp.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > MAX_ATTACHMENT_SIZE) {
    await contentResp.body?.cancel();
    throw new Error(`Attachment too large (${(declaredSize / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
  }

  const buffer = await contentResp.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  // Final size check after download (in case metadata/headers were missing or inaccurate)
  if (bytes.length > MAX_ATTACHMENT_SIZE) {
    throw new Error(`Attachment too large (${(bytes.length / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
  }

  return base64Encode(bytes);
}

/**
 * Extract text/html body from a raw email by downloading and parsing MIME.
 * Used as a fallback when the Resend API returns empty text/html fields.
 */
async function extractBodyFromRawEmail(downloadUrl: string): Promise<{
  text: string | null;
  html: string | null;
}> {
  const resp = await fetch(downloadUrl);
  if (!resp.ok) throw new Error(`Raw email download failed (${resp.status})`);
  const rawEmail = await resp.text();

  // Find boundary for multipart parsing
  const boundaryMatch = rawEmail.match(/boundary="?([^"\r\n;]+)"?/);
  if (!boundaryMatch) {
    // Not multipart — body is everything after the header block
    const headerEnd = rawEmail.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      const altEnd = rawEmail.indexOf("\n\n");
      if (altEnd === -1) return { text: null, html: null };
      return { text: rawEmail.slice(altEnd + 2), html: null };
    }
    return { text: rawEmail.slice(headerEnd + 4), html: null };
  }

  const boundary = boundaryMatch[1];
  const parts = rawEmail.split(`--${boundary}`);
  let text: string | null = null;
  let html: string | null = null;

  for (const part of parts) {
    // Find header/body separator
    let headerEnd = part.indexOf("\r\n\r\n");
    let bodyOffset = 4;
    if (headerEnd === -1) {
      headerEnd = part.indexOf("\n\n");
      bodyOffset = 2;
    }
    if (headerEnd === -1) continue;

    const headers = part.slice(0, headerEnd).toLowerCase();

    // Skip attachment parts — only use inline/body parts for the email body
    if (headers.includes("content-disposition: attachment")) continue;

    let body = part.slice(headerEnd + bodyOffset).replace(/--\s*$/, "").trim();

    // Determine charset for proper decoding (default to UTF-8)
    const charsetMatch = headers.match(/charset="?([^";\r\n\s]+)/);
    const charset = charsetMatch ? charsetMatch[1] : "utf-8";

    if (headers.includes("content-transfer-encoding: base64")) {
      try {
        const raw = atob(body.replace(/\s/g, ""));
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        body = new TextDecoder(charset).decode(bytes);
      } catch { /* leave as-is */ }
    } else if (headers.includes("content-transfer-encoding: quoted-printable")) {
      const decoded = body
        .replace(/=\r?\n/g, "")
        .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
      body = new TextDecoder(charset).decode(bytes);
    }

    if (headers.includes("content-type: text/plain") && !text) text = body;
    if (headers.includes("content-type: text/html") && !html) html = body;
  }

  return { text, html };
}

/**
 * Extract attachments from a raw MIME email.
 * Used as a fallback when the Resend Attachments API fails to provide content.
 */
async function extractAttachmentsFromRawEmail(downloadUrl: string): Promise<InboundAttachment[]> {
  const resp = await fetch(downloadUrl);
  if (!resp.ok) throw new Error(`Raw email download failed (${resp.status})`);
  const rawEmail = await resp.text();

  return extractAttachmentsFromMimeParts(rawEmail, 0);
}

function extractAttachmentsFromMimeParts(mimeContent: string, depth: number): InboundAttachment[] {
  if (depth > 3) return []; // Prevent infinite recursion
  const attachments: InboundAttachment[] = [];

  const boundaryMatch = mimeContent.match(/boundary="?([^"\r\n;]+)"?/);
  if (!boundaryMatch) return [];

  const boundary = boundaryMatch[1];
  const parts = mimeContent.split(`--${boundary}`);

  for (const part of parts) {
    if (part.startsWith("--") || !part.trim()) continue; // Closing boundary or empty

    let headerEnd = part.indexOf("\r\n\r\n");
    let bodyOffset = 4;
    if (headerEnd === -1) {
      headerEnd = part.indexOf("\n\n");
      bodyOffset = 2;
    }
    if (headerEnd === -1) continue;

    const headersStr = part.slice(0, headerEnd);
    const headersLower = headersStr.toLowerCase();
    const body = part.slice(headerEnd + bodyOffset).replace(/--\s*$/, "").trim();

    // Recurse into nested multipart (e.g., multipart/mixed containing attachments)
    if (headersLower.includes("content-type: multipart/")) {
      attachments.push(...extractAttachmentsFromMimeParts(headersStr + "\n\n" + body, depth + 1));
      continue;
    }

    // Check if this part is an attachment
    const isAttachment = headersLower.includes("content-disposition: attachment") ||
      headersLower.includes('content-disposition: inline; filename');
    const filenameMatch = headersStr.match(/filename="?([^"\r\n;]+)"?/i) ||
      headersStr.match(/name="?([^"\r\n;]+)"?/i);

    if (!isAttachment && !filenameMatch) continue; // Skip body parts

    const filename = filenameMatch ? filenameMatch[1].trim() : "attachment";
    const contentTypeMatch = headersStr.match(/content-type:\s*([^\r\n;]+)/i);
    const contentType = contentTypeMatch ? contentTypeMatch[1].trim() : "application/octet-stream";

    let content: string;
    let estimatedSize: number;

    if (headersLower.includes("content-transfer-encoding: base64")) {
      // Already base64 — strip whitespace and use directly
      content = body.replace(/\s/g, "");
      estimatedSize = Math.floor(content.length * 3 / 4);
    } else if (headersLower.includes("content-transfer-encoding: quoted-printable")) {
      const decoded = body
        .replace(/=\r?\n/g, "")
        .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
      content = base64Encode(bytes);
      estimatedSize = bytes.length;
    } else {
      // 7bit/8bit — encode as base64
      const encoder = new TextEncoder();
      const bytes = encoder.encode(body);
      content = base64Encode(bytes);
      estimatedSize = bytes.length;
    }

    if (estimatedSize > MAX_ATTACHMENT_SIZE) {
      console.log(`📎 Skipping raw MIME attachment "${filename}" (${(estimatedSize / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
      attachments.push({ name: filename, type: contentType, size: estimatedSize, content: "" });
      continue;
    }

    attachments.push({ name: filename, type: contentType, size: estimatedSize, content });
  }

  return attachments;
}

/**
 * Retrieve the full content of a received email via the Resend API.
 *
 * The email.received webhook does NOT include the email body (html/text) or
 * attachment content. This function calls GET /emails/receiving/{id} to fetch
 * the complete email including body, headers, and attachment content.
 *
 * See: https://resend.com/docs/api-reference/emails/retrieve-received-email
 */
export async function retrieveReceivedEmail(emailId: string, expectedAttachmentCount?: number): Promise<{
  html: string | null;
  text: string | null;
  messageId: string | null;
  headers: Record<string, string>[];
  attachments: InboundAttachment[];
}> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) {
    throw new Error("RESEND_API_KEY environment variable is not set");
  }

  console.log(`📨 Retrieving received email content from Resend API (id: ${emailId})`);

  const response = await fetch(`${RESEND_API_URL}/emails/receiving/${emailId}`, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Resend Retrieve Received Email API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();

  // Diagnostic logging (enable with EMAIL_DEBUG=1 env var)
  if (Deno.env.get("EMAIL_DEBUG")) {
    console.log(`📨 Resend API response keys: ${Object.keys(data).join(", ")}`);
    console.log(`📨 html length: ${data.html?.length ?? "null"}, text length: ${data.text?.length ?? "null"}`);
    console.log(`📨 raw: ${data.raw ? JSON.stringify({ download_url: "present", expires_at: data.raw.expires_at }) : "null"}`);
    console.log(`📨 attachments count: ${data.attachments?.length ?? 0}`);
    if (data.attachments?.length > 0) {
      console.log(`📨 attachment[0] keys: ${Object.keys(data.attachments[0]).join(", ")}`);
    }
  }

  // Extract Message-ID for threading
  let messageId: string | null = data.message_id || null;
  if (!messageId && data.headers) {
    if (Array.isArray(data.headers)) {
      for (const h of data.headers) {
        const name = (h.name || "").toLowerCase();
        if (name === "message-id") {
          messageId = h.value || null;
          break;
        }
      }
    } else if (typeof data.headers === "object") {
      // Plain object format from Resend API
      for (const [key, value] of Object.entries(data.headers)) {
        if (key.toLowerCase() === "message-id") {
          messageId = String(value) || null;
          break;
        }
      }
    }
  }
  if (messageId) {
    console.log(`📨 Message-ID: ${messageId}`);
  }

  // Download attachment content via the Attachments API
  const attachments: InboundAttachment[] = [];

  // The retrieve-email endpoint returns attachment metadata (id, filename, etc.)
  // but never includes content. Fetch via list-attachments to get download_url.
  let attachmentList = Array.isArray(data.attachments) ? data.attachments : [];
  // deno-lint-ignore no-explicit-any
  const needsListFetch = attachmentList.length > 0 &&
    attachmentList.some((a: any) => !a.content);

  if (needsListFetch) {
    try {
      console.log(`📎 Fetching attachment download URLs via list-attachments API...`);
      const listResp = await fetch(
        `${RESEND_API_URL}/emails/receiving/${emailId}/attachments`,
        { headers: { "Authorization": `Bearer ${apiKey}` } },
      );
      if (listResp.ok) {
        const listData = await listResp.json();
        if (Array.isArray(listData.data) && listData.data.length > 0) {
          attachmentList = listData.data;
          console.log(`📎 Got ${attachmentList.length} attachment(s) from list-attachments API`);
        }
      } else {
        console.error(`⚠️ List-attachments API failed (${listResp.status}): ${await listResp.text()}`);
      }
    } catch (err) {
      console.error(`⚠️ Failed to fetch attachment list:`, err);
    }
  }

  for (const att of attachmentList) {
    const size = att.size || 0;
    const name = att.filename || att.name || "attachment";
    const type = att.content_type || att.type || "application/octet-stream";

    if (size > MAX_ATTACHMENT_SIZE) {
      console.log(`📎 Skipping attachment "${name}" (${(size / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
      attachments.push({ name, type, size, content: "" });
      continue;
    }

    let content = att.content || "";
    let oversizeDetected = false;

    // Try download_url first (from list-attachments API), then fall back to ID-based fetch
    if (!content && att.download_url) {
      try {
        console.log(`📎 Downloading attachment "${name}" via download_url (${(size / 1024).toFixed(1)}KB)...`);
        const contentResp = await fetch(att.download_url);
        if (!contentResp.ok) {
          throw new Error(`Download failed (${contentResp.status})`);
        }
        // Pre-download size check using Content-Length header
        const declaredSize = Number(contentResp.headers.get("content-length"));
        if (Number.isFinite(declaredSize) && declaredSize > MAX_ATTACHMENT_SIZE) {
          await contentResp.body?.cancel();
          oversizeDetected = true;
          throw new Error(`Attachment too large (${(declaredSize / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
        }
        const buffer = await contentResp.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.length > MAX_ATTACHMENT_SIZE) {
          oversizeDetected = true;
          throw new Error(`Attachment too large (${(bytes.length / 1024 / 1024).toFixed(1)}MB exceeds ${MAX_ATTACHMENT_SIZE_MB} limit)`);
        }
        content = base64Encode(bytes);
        console.log(`📎 Downloaded attachment "${name}" successfully (${bytes.length} bytes)`);
      } catch (err) {
        console.error(`⚠️ Failed to download attachment "${name}" via download_url:`, err);
      }
    }

    if (!content && !oversizeDetected && att.id) {
      try {
        console.log(`📎 Downloading attachment "${name}" (id: ${att.id}, ${(size / 1024).toFixed(1)}KB)...`);
        content = await downloadAttachmentContent(apiKey, emailId, att.id);
        console.log(`📎 Downloaded attachment "${name}" successfully`);
      } catch (err) {
        console.error(`⚠️ Failed to download attachment "${name}" (id: ${att.id}):`, err);
      }
    }

    attachments.push({ name, type, size, content });
  }

  // Attachment summary logging
  const withContent = attachments.filter((a) => a.content).length;
  const withoutContent = attachments.length - withContent;
  if (attachments.length > 0 || (expectedAttachmentCount && expectedAttachmentCount > 0)) {
    console.log(`📎 Attachment summary: ${attachments.length} from API (${withContent} with content, ${withoutContent} empty), webhook expected ${expectedAttachmentCount ?? "unknown"}`);
  }

  // Fallback: extract attachments from raw MIME when API-based download failed
  const hasEmptyContent = attachments.some((a) => !a.content);
  const apiMissingAttachments = attachmentList.length === 0 && expectedAttachmentCount && expectedAttachmentCount > 0;
  if ((hasEmptyContent || apiMissingAttachments) && data.raw?.download_url) {
    try {
      console.log(`📎 Attempting raw MIME fallback for attachment content...`);
      const rawAttachments = await extractAttachmentsFromRawEmail(data.raw.download_url);
      if (rawAttachments.length > 0) {
        if (attachments.length > 0) {
          // Fill in missing content by matching filename
          for (const att of attachments) {
            if (!att.content) {
              const match = rawAttachments.find((r) => r.name === att.name);
              if (match && match.content) {
                att.content = match.content;
                att.size = match.size;
                console.log(`📎 Filled attachment "${att.name}" from raw MIME (${match.size} bytes)`);
              }
            }
          }
        } else {
          // No API attachments at all — use raw MIME attachments directly
          attachments.push(...rawAttachments);
          console.log(`📎 Got ${rawAttachments.length} attachment(s) from raw MIME fallback`);
        }
      }
    } catch (err) {
      console.error(`⚠️ Raw MIME attachment extraction failed:`, err);
    }
  }

  // Body: use API fields, fall back to raw email download if both are empty
  let html = data.html || null;
  let text = data.text || null;

  if (!html && !text && data.raw?.download_url) {
    console.log(`📨 text and html both empty, falling back to raw email download`);
    try {
      const rawBody = await extractBodyFromRawEmail(data.raw.download_url);
      html = rawBody.html;
      text = rawBody.text;
      console.log(`📨 Extracted from raw email: text=${text?.length ?? 0} chars, html=${html?.length ?? 0} chars`);
    } catch (err) {
      console.error(`⚠️ Failed to extract body from raw email:`, err);
    }
  }

  // Normalize headers: Resend API returns a plain object, code expects array of {name, value}
  let normalizedHeaders: Record<string, string>[] = [];
  if (Array.isArray(data.headers)) {
    normalizedHeaders = data.headers;
  } else if (data.headers && typeof data.headers === "object") {
    normalizedHeaders = Object.entries(data.headers).map(
      ([name, value]) => ({ name, value: String(value) }),
    );
  }

  return {
    html,
    text,
    messageId,
    headers: normalizedHeaders,
    attachments,
  };
}

/**
 * Verify a Resend webhook signature (optional but recommended).
 *
 * Resend uses Svix for webhook delivery, which signs payloads with
 * svix-id, svix-timestamp, and svix-signature headers.
 */
export async function verifyWebhookSignature(
  _payload: string,
  _headers: Headers,
): Promise<boolean> {
  const secret = Deno.env.get("RESEND_WEBHOOK_SECRET");
  if (!secret) {
    // No secret configured — skip verification
    return true;
  }

  // Svix verification: https://docs.svix.com/receiving/verifying-payloads/how
  const svixId = _headers.get("svix-id");
  const svixTimestamp = _headers.get("svix-timestamp");
  const svixSignature = _headers.get("svix-signature");

  if (!svixId || !svixTimestamp || !svixSignature) {
    console.warn("⚠️ Missing Svix headers for webhook verification");
    return false;
  }

  // Verify timestamp is within 5 minutes
  const timestamp = parseInt(svixTimestamp, 10);
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > 300) {
    console.warn("⚠️ Webhook timestamp too old or in the future");
    return false;
  }

  // Compute expected signature
  const signedContent = `${svixId}.${svixTimestamp}.${_payload}`;
  const secretBytes = base64Decode(secret.replace("whsec_", ""));
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedContent));
  const expected = base64Encode(new Uint8Array(signature));

  // Compare against all provided signatures (comma-separated)
  const signatures = svixSignature.split(" ");
  for (const sig of signatures) {
    const [, sigValue] = sig.split(",");
    if (sigValue === expected) return true;
  }

  console.warn("⚠️ Webhook signature mismatch");
  return false;
}

function base64Decode(str: string): Uint8Array {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}
