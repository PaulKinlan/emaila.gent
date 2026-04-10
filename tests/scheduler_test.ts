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
