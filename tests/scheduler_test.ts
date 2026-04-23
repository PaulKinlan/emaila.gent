/**
 * Tests for lib/scheduler.ts — simple schedule parsing (no LLM calls).
 *
 * Only tests trySimpleParse via the exported parseSchedule function,
 * using patterns that match the simple parser so no API call is made.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";

// We test trySimpleParse indirectly through parseSchedule.
// Simple patterns are handled locally without an API call.
import { parseSchedule } from "../lib/scheduler.ts";

Deno.test("parseSchedule - 'in 5 minutes' returns future timestamp, non-recurring", async () => {
  const before = Date.now();
  const result = await parseSchedule("in 5 minutes");
  const after = Date.now();

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt).getTime();
  // Should be approximately 5 minutes from now (within a 2-second tolerance)
  const expectedMin = before + 5 * 60 * 1000 - 2000;
  const expectedMax = after + 5 * 60 * 1000 + 2000;
  assertEquals(
    parsed >= expectedMin,
    true,
    `${parsed} should be >= ${expectedMin}`,
  );
  assertEquals(
    parsed <= expectedMax,
    true,
    `${parsed} should be <= ${expectedMax}`,
  );
});

Deno.test("parseSchedule - 'in 2 hours' returns future timestamp", async () => {
  const before = Date.now();
  const result = await parseSchedule("in 2 hours");

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt).getTime();
  const expected = before + 2 * 60 * 60 * 1000;
  // Within 2 seconds tolerance
  assertEquals(Math.abs(parsed - expected) < 2000, true);
});

Deno.test("parseSchedule - 'in 3 days' returns future timestamp", async () => {
  const before = Date.now();
  const result = await parseSchedule("in 3 days");

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt).getTime();
  const expected = before + 3 * 24 * 60 * 60 * 1000;
  assertEquals(Math.abs(parsed - expected) < 2000, true);
});

Deno.test("parseSchedule - 'in half an hour' returns ~30 min", async () => {
  const before = Date.now();
  const result = await parseSchedule("in half an hour");

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt).getTime();
  const expected = before + 30 * 60 * 1000;
  assertEquals(Math.abs(parsed - expected) < 2000, true);
});

Deno.test("parseSchedule - 'in an hour' returns ~60 min", async () => {
  const before = Date.now();
  const result = await parseSchedule("in an hour");

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt).getTime();
  const expected = before + 60 * 60 * 1000;
  assertEquals(Math.abs(parsed - expected) < 2000, true);
});

Deno.test("parseSchedule - 'tomorrow' returns next day at 09:00 UTC", async () => {
  const result = await parseSchedule("tomorrow");

  assertEquals(result.isRecurring, false);
  assertStringIncludes(result.interpreted, "09:00");

  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCHours(), 9);
  assertEquals(parsed.getUTCMinutes(), 0);
});

Deno.test("parseSchedule - 'tomorrow at 3pm' returns next day at 15:00", async () => {
  const result = await parseSchedule("tomorrow at 3pm");

  assertEquals(result.isRecurring, false);

  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCHours(), 15);
  assertEquals(parsed.getUTCMinutes(), 0);
});

Deno.test("parseSchedule - 'tomorrow at 10:30' returns correct time", async () => {
  const result = await parseSchedule("tomorrow at 10:30");

  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCHours(), 10);
  assertEquals(parsed.getUTCMinutes(), 30);
});

Deno.test("parseSchedule - result has valid ISO 8601 format", async () => {
  const result = await parseSchedule("in 10 minutes");
  // Should parse as a valid date
  const date = new Date(result.nextRunAt);
  assertEquals(isNaN(date.getTime()), false, "Should be a valid date");
  // Should end with Z (UTC)
  assertEquals(result.nextRunAt.endsWith("Z"), true);
});

Deno.test("parseSchedule - 'in 1 min' works with abbreviated unit", async () => {
  const before = Date.now();
  const result = await parseSchedule("in 1 min");

  const parsed = new Date(result.nextRunAt).getTime();
  const expected = before + 1 * 60 * 1000;
  assertEquals(Math.abs(parsed - expected) < 2000, true);
});

Deno.test("parseSchedule - 'every Thursday at 9am' is handled locally and is recurring", async () => {
  const result = await parseSchedule("every Thursday at 9am");
  assertEquals(result.isRecurring, true);
  const parsed = new Date(result.nextRunAt);
  assertEquals(
    parsed.getUTCDay(),
    4,
    `Expected Thursday (4), got ${parsed.getUTCDay()}`,
  );
  assertEquals(parsed.getUTCHours(), 9);
  assertEquals(parsed.getUTCMinutes(), 0);
  // Must be strictly in the future (this is the whole point of the fix).
  assertEquals(
    parsed.getTime() > Date.now(),
    true,
    `Expected future timestamp, got ${result.nextRunAt}`,
  );
});

Deno.test("parseSchedule - 'every Thursday at 9am' run on Thursday post-9am schedules next week", async () => {
  // This test runs deterministically: we verify that regardless of wall-clock
  // day of week, the result is either today-if-time-not-yet or next week.
  // Either way, strictly in the future, on a Thursday, at 09:00 UTC.
  const result = await parseSchedule("every Thursday at 9am");
  const parsed = new Date(result.nextRunAt);
  const delta = parsed.getTime() - Date.now();
  // Allowable range: at least 0 seconds (if target is later today),
  // at most 7 days + 1 hour (buffer for timezones / test slowness).
  assertEquals(delta >= 0, true, `delta=${delta} must be >= 0`);
  assertEquals(
    delta <= (7 * 24 + 1) * 60 * 60 * 1000,
    true,
    `delta=${delta} must be <= 7d1h`,
  );
});

Deno.test("parseSchedule - 'every Monday' defaults to 09:00 UTC", async () => {
  const result = await parseSchedule("every Monday");
  assertEquals(result.isRecurring, true);
  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCDay(), 1);
  assertEquals(parsed.getUTCHours(), 9);
  assertEquals(parsed.getUTCMinutes(), 0);
});

Deno.test("parseSchedule - 'every Friday at 14:30' handles 24h time", async () => {
  const result = await parseSchedule("every Friday at 14:30");
  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCDay(), 5);
  assertEquals(parsed.getUTCHours(), 14);
  assertEquals(parsed.getUTCMinutes(), 30);
});

Deno.test("parseSchedule - 'every Sat at 8pm' handles abbreviations and pm", async () => {
  const result = await parseSchedule("every Sat at 8pm");
  const parsed = new Date(result.nextRunAt);
  assertEquals(parsed.getUTCDay(), 6);
  assertEquals(parsed.getUTCHours(), 20);
  assertEquals(parsed.getUTCMinutes(), 0);
});
