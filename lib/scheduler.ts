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

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  weds: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function parseTimeOfDay(
  hourStr: string | undefined,
  minStr: string | undefined,
  ampm: string | undefined,
): { hours: number; minutes: number } {
  let hours = hourStr ? parseInt(hourStr) : 9;
  const minutes = minStr ? parseInt(minStr) : 0;
  if (ampm === "pm" && hours < 12) hours += 12;
  if (ampm === "am" && hours === 12) hours = 0;
  return { hours, minutes };
}

/**
 * For "every <weekday> [at <time>]" schedules, compute the next occurrence of
 * that weekday at the given hour/minute. If today matches the weekday and the
 * target time is still in the future, schedule for today; otherwise schedule
 * for the weekday next week. This avoids an LLM round-trip and — critically —
 * avoids the +1h fallback that caused weekly tasks to re-fire hourly when
 * Claude interpreted "every Thursday at 9am" as today's 9am (in the past).
 */
function nextWeekday(
  targetDow: number,
  hours: number,
  minutes: number,
  now: Date = new Date(),
): Date {
  const target = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hours,
      minutes,
      0,
      0,
    ),
  );
  const currentDow = target.getUTCDay();
  let daysAhead = (targetDow - currentDow + 7) % 7;
  // If it's the target day but the time has already passed, go to next week.
  if (daysAhead === 0 && target.getTime() <= now.getTime()) {
    daysAhead = 7;
  }
  target.setUTCDate(target.getUTCDate() + daysAhead);
  return target;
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
    const { hours, minutes } = parseTimeOfDay(
      tomorrowMatch[1],
      tomorrowMatch[2],
      tomorrowMatch[3],
    );
    target.setUTCHours(hours, minutes, 0, 0);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: false,
      interpreted: `Tomorrow at ${hours.toString().padStart(2, "0")}:${
        minutes.toString().padStart(2, "0")
      } UTC`,
    };
  }

  // "every <weekday> [at <time>]" — handle locally so weekly recurrences don't
  // depend on an LLM that can mis-interpret "this Thursday" as today and fall
  // back to +1h, causing the task to re-fire hourly.
  const weekdayMatch = lower.match(
    /^(?:every\s+)?(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/,
  );
  if (weekdayMatch) {
    const dayName = weekdayMatch[1];
    const targetDow = WEEKDAY_MAP[dayName];
    const { hours, minutes } = parseTimeOfDay(
      weekdayMatch[2],
      weekdayMatch[3],
      weekdayMatch[4],
    );
    const target = nextWeekday(targetDow, hours, minutes, new Date(now));
    const hh = hours.toString().padStart(2, "0");
    const mm = minutes.toString().padStart(2, "0");
    const capitalized = dayName[0].toUpperCase() + dayName.slice(1);
    return {
      nextRunAt: toIsoUtc(target),
      isRecurring: lower.startsWith("every"),
      interpreted: `${capitalized} at ${hh}:${mm} UTC (${toIsoUtc(target)})`,
    };
  }

  return null;
}

/**
 * Pick a proportionate fallback when LLM parse fails, based on cadence hints
 * in the schedule text. A weekly task should not fall back to +1h — that
 * causes hourly re-fire. Returns the ISO timestamp for the fallback.
 */
function cadenceFallback(scheduleText: string, nowMs: number): string {
  const t = scheduleText.toLowerCase();
  let ms: number;
  if (/\b(year|yearly|annually|annual)\b/.test(t)) {
    ms = 365 * 24 * 60 * 60 * 1000;
  } else if (/\b(quarter|quarterly)\b/.test(t)) {
    ms = 90 * 24 * 60 * 60 * 1000;
  } else if (/\b(month|monthly)\b/.test(t)) {
    ms = 30 * 24 * 60 * 60 * 1000;
  } else if (/\b(fortnight|biweekly|bi-weekly)\b/.test(t)) {
    ms = 14 * 24 * 60 * 60 * 1000;
  } else if (
    /\b(week|weekly)\b/.test(t) ||
    /\bevery\s+(mon|tue|wed|thu|fri|sat|sun)/.test(t)
  ) {
    ms = 7 * 24 * 60 * 60 * 1000;
  } else if (/\b(day|daily)\b/.test(t)) {
    ms = 24 * 60 * 60 * 1000;
  } else {
    ms = 60 * 60 * 1000; // +1h default
  }
  return toIsoUtc(new Date(nowMs + ms));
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

  // Schedule parsing is a tiny, structured JSON task — Haiku is plenty and
  // ~6x cheaper than Sonnet. Overridable via SCHEDULER_MODEL for the odd case.
  const model = Deno.env.get("SCHEDULER_MODEL") ||
    "claude-haiku-4-5-20251001";
  const response = await client.messages.create({
    model,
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
    const fallback = cadenceFallback(scheduleText, Date.now());
    console.warn(
      `⏰ Schedule parse failed (no JSON in response), cadence fallback for "${scheduleText}" → ${fallback}`,
    );
    return {
      nextRunAt: fallback,
      isRecurring: /\bevery\b|\bweekly\b|\bdaily\b|\bmonthly\b|\byearly\b/i
        .test(scheduleText),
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
    const fallback = cadenceFallback(scheduleText, Date.now());
    console.warn(
      `⏰ Schedule JSON parse failed, cadence fallback for "${scheduleText}" → ${fallback}`,
    );
    return {
      nextRunAt: fallback,
      isRecurring: /\bevery\b|\bweekly\b|\bdaily\b|\bmonthly\b|\byearly\b/i
        .test(scheduleText),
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
      // Still in the past — fall back proportionate to the cadence in the
      // schedule description. Weekly → +7d, monthly → +30d, etc. A flat +1h
      // fallback caused hourly re-fire for weekly tasks when Claude kept
      // returning today's 9am for "every Thursday at 9am".
      const fallback = cadenceFallback(scheduleDescription, Date.now());
      console.warn(
        `⚠️ getNextRecurrence retry also returned past date, cadence fallback for "${scheduleDescription}" → ${fallback}`,
      );
      return fallback;
    }

    return retryResult.nextRunAt;
  }

  return result.nextRunAt;
}
