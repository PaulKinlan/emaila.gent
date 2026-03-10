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

export interface SendEmailOptions {
  from?: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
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

// ============ INBOUND EMAIL (WEBHOOK) ============

/**
 * Parsed inbound email from a Resend webhook.
 *
 * Resend's inbound webhook sends a POST with this shape:
 * https://resend.com/docs/dashboard/webhooks/event-types#emailreceived
 */
export interface InboundEmail {
  emailId: string | null;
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
    from: data.from as string,
    to: Array.isArray(data.to) ? data.to as string[] : [data.to as string],
    subject: (data.subject as string) || null,
    text: (data.text as string) || null,
    html: (data.html as string) || null,
    attachments,
  };
}

/**
 * Retrieve the full content of a received email via the Resend API.
 *
 * The email.received webhook does NOT include the email body (html/text) or
 * attachment content. This function calls GET /emails/receiving/{id} to fetch
 * the complete email including body and headers.
 *
 * See: https://resend.com/docs/api-reference/emails/retrieve-received-email
 */
export async function retrieveReceivedEmail(emailId: string): Promise<{
  html: string | null;
  text: string | null;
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

  const attachments: InboundAttachment[] = [];
  if (Array.isArray(data.attachments)) {
    for (const att of data.attachments) {
      attachments.push({
        name: att.filename || att.name || "attachment",
        type: att.content_type || att.type || "application/octet-stream",
        size: att.size || 0,
        content: att.content || "",
      });
    }
  }

  return {
    html: data.html || null,
    text: data.text || null,
    headers: data.headers || [],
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
