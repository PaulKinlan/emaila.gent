/**
 * Schedule parser — converts natural language schedules into concrete timestamps.
 *
 * Two-tier approach:
 * 1. Try simple pattern matching first (fast, no API call, deterministic)
 * 2. Fall back to Claude for complex expressions
 *
 * All timestamps returned in ISO 8601 format for PostgreSQL compatibility.
 */

import Anthropic from "@anthropic-ai/sdk";

function toIsoUtc(date: Date): string {
  return date.toISOString();
}

function trySimpleParse(
  text: string,
): { nextRunAt: string; isRecurring: boolean; interpreted: string } | null {
  const lower = text.toLowerCase().trim();
  const now = Date.now();

  const relativeMatch = lower.match(
    /^in\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|days?)$/,
  );
  if (relativeMatch) {
    const amount = parseInt(relativeMatch[1]);
    const unit = relativeMatch[2];
    let ms = 0;
    if (unit.startsWith("min")) ms = amount * 60 * 1000;
    else if (unit.startsWith("h")) ms = amount * 60 * 60 * 1000;
    else if (unit.startsWith("d")) ms = amount * 24 * 60 * 60 * 1000;
    const target = new Date(now + ms);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: false,
      interpreted: `In ${amount} ${unit} (${toIsoUtc(target)})`,
    };
  }

  if (
    lower === "in half an hour" || lower === "in 30 minutes" ||
    lower === "in 30 mins"
  ) {
    const target = new Date(now + 30 * 60 * 1000);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: false,
      interpreted: `In 30 minutes (${toIsoUtc(target)})`,
    };
  }
  if (lower === "in an hour" || lower === "in 1 hour") {
    const target = new Date(now + 60 * 60 * 1000);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: false,
      interpreted: `In 1 hour (${toIsoUtc(target)})`,
    };
  }

  const tomorrowMatch = lower.match(
    /^tomorrow(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/,
  );
  if (tomorrowMatch) {
    const target = new Date(now);
    target.setUTCDate(target.getUTCDate() + 1);
    let hours = tomorrowMatch[1] ? parseInt(tomorrowMatch[1]) : 9;
    const minutes = tomorrowMatch[2] ? parseInt(tomorrowMatch[2]) : 0;
    const ampm = tomorrowMatch[3];
    if (ampm === "pm" && hours < 12) hours += 12;
    if (ampm === "am" && hours === 12) hours = 0;
    target.setUTCHours(hours, minutes, 0, 0);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: false,
      interpreted: `Tomorrow at ${hours.toString().padStart(2, "0")}:${
        minutes.toString().padStart(2, "0")
      } UTC`,
    };
  }

  return null;
}

const SCHEDULE_PROMPT =
  `You are a scheduling assistant. Given a natural language time expression and the current UTC datetime, return the next occurrence.

Rules:
- If no time is specified, default to 09:00 UTC
- For recurring schedules ("every Monday"), return the NEXT occurrence
- For relative times ("in 2 hours"), calculate from now
- For specific dates ("next Thursday"), calculate the date
- Always return UTC times in ISO 8601 format

Respond with ONLY a JSON object:
{
  "next_run_at": "2026-01-15T09:00:00.000Z",
  "is_recurring": true/false,
  "interpreted_schedule": "Every Monday at 09:00 UTC"
}`;

export async function parseSchedule(
  scheduleText: string,
): Promise<{ nextRunAt: string; isRecurring: boolean; interpreted: string }> {
  const simple = trySimpleParse(scheduleText);
  if (simple) {
    console.log(
      `⏰ Schedule parsed locally: "${scheduleText}" → ${simple.nextRunAt}`,
    );
    return simple;
  }

  console.log(`⏰ Schedule requires LLM: "${scheduleText}"`);
  const client = new Anthropic();
  const now = toIsoUtc(new Date());

  const response = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 256,
    system: SCHEDULE_PROMPT,
    messages: [{
      role: "user",
      content:
        `Current UTC time: ${now}\nSchedule expression: "${scheduleText}"`,
    }],
  });

  const text = response.content[0].type === "text"
    ? response.content[0].text
    : "";
  const jsonMatch = text.match(/\{[\s\S]*\}/);

  if (!jsonMatch) {
    const fallback = toIsoUtc(new Date(Date.now() + 60 * 60 * 1000));
    console.warn(`⏰ Schedule parse failed, falling back to +1hr: ${fallback}`);
    return {
      nextRunAt: fallback,
      isRecurring: false,
      interpreted: scheduleText,
    };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    return {
      nextRunAt: parsed.next_run_at,
      isRecurring: parsed.is_recurring ?? false,
      interpreted: parsed.interpreted_schedule ?? scheduleText,
    };
  } catch {
    const fallback = toIsoUtc(new Date(Date.now() + 60 * 60 * 1000));
    console.warn(
      `⏰ Schedule JSON parse failed, falling back to +1hr: ${fallback}`,
    );
    return {
      nextRunAt: fallback,
      isRecurring: false,
      interpreted: scheduleText,
    };
  }
}

export async function getNextRecurrence(
  scheduleDescription: string,
): Promise<string> {
  const result = await parseSchedule(scheduleDescription);

  // Validate that the returned date is in the future.
  // parseSchedule uses Claude which can sometimes return past dates.
  const nextDate = new Date(result.nextRunAt);
  const now = new Date();

  if (nextDate <= now) {
    console.warn(
      `⚠️ getNextRecurrence for "${scheduleDescription}" returned past date ${result.nextRunAt}, retrying with explicit hint`,
    );

    // Retry once with a stronger hint to Claude
    const retryResult = await parseSchedule(
      `${scheduleDescription} (IMPORTANT: the next occurrence must be AFTER ${now.toISOString()}, not before)`,
    );
    const retryDate = new Date(retryResult.nextRunAt);

    if (retryDate <= now) {
      // Still in the past — fall back to 1 hour from now
      const fallback = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      console.warn(
        `⚠️ getNextRecurrence retry also returned past date, falling back to +1hr: ${fallback}`,
      );
      return fallback;
    }

    return retryResult.nextRunAt;
  }

  return result.nextRunAt;
}
