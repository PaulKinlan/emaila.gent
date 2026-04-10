/**
 * Tests for lib/email-filter.ts — sender blocklist and header heuristics.
 */

import { assertEquals } from "@std/assert";
import { isAutomatedEmail, isBlockedSender } from "../lib/email-filter.ts";

// ============ isBlockedSender ============

Deno.test("isBlockedSender - allows normal email addresses", () => {
  const result = isBlockedSender("alice@example.com");
  assertEquals(result.blocked, false);
});

Deno.test("isBlockedSender - blocks noreply local part", () => {
  const result = isBlockedSender("noreply@example.com");
  assertEquals(result.blocked, true);
  assertEquals(result.reason, "blocked local part: noreply");
});

Deno.test("isBlockedSender - blocks no-reply local part", () => {
  const result = isBlockedSender("no-reply@example.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks mailer-daemon", () => {
  const result = isBlockedSender("mailer-daemon@example.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks newsletter", () => {
  const result = isBlockedSender("newsletter@company.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks bounce- prefix pattern", () => {
  const result = isBlockedSender("bounce-12345@example.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks prvs= pattern (VERP)", () => {
  const result = isBlockedSender("prvs=abc123@example.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks SRS0= pattern", () => {
  const result = isBlockedSender("SRS0=abc@example.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks sendgrid.net domain", () => {
  const result = isBlockedSender("user@sendgrid.net");
  assertEquals(result.blocked, true);
  assertEquals(result.reason, "blocked domain: sendgrid.net");
});

Deno.test("isBlockedSender - blocks subdomain of blocked domain", () => {
  const result = isBlockedSender("user@bounce.sendgrid.net");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - blocks amazonses.com", () => {
  const result = isBlockedSender("user@amazonses.com");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - case insensitive", () => {
  const result = isBlockedSender("NoReply@Example.COM");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - handles angle bracket format", () => {
  const result = isBlockedSender("Some Name <noreply@example.com>");
  assertEquals(result.blocked, true);
});

Deno.test("isBlockedSender - allows normal address in angle brackets", () => {
  const result = isBlockedSender("Alice Smith <alice@example.com>");
  assertEquals(result.blocked, false);
});

Deno.test("isBlockedSender - handles address without @", () => {
  const result = isBlockedSender("invalid-email");
  assertEquals(result.blocked, false);
});

// ============ isAutomatedEmail ============

Deno.test("isAutomatedEmail - returns false for no headers", () => {
  const result = isAutomatedEmail(undefined);
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - returns false for empty array headers", () => {
  const result = isAutomatedEmail([]);
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - returns false for empty object headers", () => {
  const result = isAutomatedEmail({});
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - detects List-Unsubscribe (object format)", () => {
  const result = isAutomatedEmail({
    "List-Unsubscribe": "<mailto:unsub@x.com>",
  });
  assertEquals(result.automated, true);
  assertEquals(result.reason.includes("List-Unsubscribe"), true);
});

Deno.test("isAutomatedEmail - detects List-Unsubscribe (array format)", () => {
  const result = isAutomatedEmail([
    { name: "List-Unsubscribe", value: "<mailto:unsub@x.com>" },
  ]);
  assertEquals(result.automated, true);
});

Deno.test("isAutomatedEmail - detects Precedence: bulk", () => {
  const result = isAutomatedEmail({ Precedence: "bulk" });
  assertEquals(result.automated, true);
  assertEquals(result.reason.includes("Precedence: bulk"), true);
});

Deno.test("isAutomatedEmail - detects Precedence: list", () => {
  const result = isAutomatedEmail({ Precedence: "list" });
  assertEquals(result.automated, true);
});

Deno.test("isAutomatedEmail - detects Auto-Submitted: auto-generated", () => {
  const result = isAutomatedEmail({ "Auto-Submitted": "auto-generated" });
  assertEquals(result.automated, true);
});

Deno.test("isAutomatedEmail - ignores Auto-Submitted: no", () => {
  const result = isAutomatedEmail({ "Auto-Submitted": "no" });
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - X-Auto-Response-Suppress alone is not enough (score=2)", () => {
  const result = isAutomatedEmail({ "X-Auto-Response-Suppress": "All" });
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - X-Auto-Response-Suppress + Precedence triggers block", () => {
  const result = isAutomatedEmail({
    "X-Auto-Response-Suppress": "All",
    Precedence: "bulk",
  });
  assertEquals(result.automated, true);
});

Deno.test("isAutomatedEmail - allows normal email headers", () => {
  const result = isAutomatedEmail({
    From: "alice@example.com",
    Subject: "Hello",
    "Content-Type": "text/plain",
  });
  assertEquals(result.automated, false);
});

Deno.test("isAutomatedEmail - case insensitive header matching", () => {
  const result = isAutomatedEmail({ "list-unsubscribe": "<mailto:x@y.com>" });
  assertEquals(result.automated, true);
});
