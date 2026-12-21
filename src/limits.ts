import type { AssistantMessage } from "@earendil-works/pi-ai";

export type LimitKind = "subscription" | "api-budget";
export type Limit = { kind: LimitKind; resetAt?: number; resetKey?: string };

const chatgptSignals = [
  /^subscription_sharing_usage_limit_exceeded\b/i,
  /^You have hit your ChatGPT usage limit\b/i,
];

const openAiBudgetSignals = [
  /^insufficient_quota\b/i,
  /^billing_hard_limit_reached\b/i,
  /^out of budget\b/i,
];

const HOUR = 60 * 60_000;
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const claudeReset = /^(?:([a-z]{3}) (\d{1,2})(?:, (\d{4}))?(?:,| at) )?(\d{1,2})(?::(\d{2}))?\s*(am|pm) \(([^()]{1,64})\)$/i;

/** Recognise only verified terminal exhaustion for the matching account mode. */
export function classifyLimit(
  message: Pick<AssistantMessage, "provider" | "stopReason" | "errorMessage">,
  now = Date.now(),
): Limit | null {
  if (message.stopReason !== "error" || !message.errorMessage) return null;

  const error = message.errorMessage.trim().replace(/^Error:\s*/i, "");
  if (message.provider === "claude-subscription") {
    const result = error.replace(/^Claude Code returned an error result:\s*/i, "");
    if (!/^You've hit your \S/i.test(result)) return null;
    const reset = result.split(/\s+[·•-]\s+/).slice(1)
      .map((segment) => /^(?:your .+ )?resets (.+)$/i.exec(segment)?.[1])
      .find((label) => label !== undefined);
    const stated = reset === undefined ? null : parseClaudeReset(reset, now);
    return stated === null ? { kind: "subscription" } : { kind: "subscription", ...stated };
  }
  if (message.provider === "openai-codex" && chatgptSignals.some((signal) => signal.test(error))) {
    return { kind: "subscription" };
  }
  if (message.provider === "openai") {
    const body = error.replace(/^(?:OpenAI API error \(\d{3}\)|\d{3}):\s*/i, "");
    const code = body.startsWith("{") ? parseError(body)?.code : body;
    if (code && openAiBudgetSignals.some((signal) => signal.test(code))) {
      return { kind: "api-budget" };
    }
  }
  if (message.provider === "zai") {
    const body = error.replace(/^\d{3}:\s*/, "");
    const detail = parseError(body);
    if (detail && /^(?:1308|1310|131[6-9]|132[01])$/.test(detail.code)) {
      const resetAt = detail.message ? parseStatedReset(detail.message) : null;
      return resetAt === null ? { kind: "subscription" } : { kind: "subscription", resetAt };
    }
  }
  if (message.provider === "anthropic" && /^out of budget\b/i.test(error)) {
    return { kind: "api-budget" };
  }
  return null;
}

function parseError(body: string): { code: string; message?: string } | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return null;
    const detail = isRecord(parsed.error) ? parsed.error : parsed;
    const code = typeof detail.code === "string" ? detail.code : detail.type;
    if (typeof code !== "string") return null;
    return { code, message: typeof detail.message === "string" ? detail.message : undefined };
  } catch {
    return null;
  }
}

function parseStatedReset(message: string): number | null {
  const match = /\b(?:Your limit will reset at|Resets at)\s+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))(?=$|[.!?\s])/i.exec(message);
  if (!match) return null;
  const timestamp = Date.parse(match[1]);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function parseClaudeReset(label: string, now: number): { resetAt: number; resetKey: string } | null {
  const result = claudeReset.exec(label);
  if (!result || !Number.isFinite(now)) return null;
  const [, monthName, dayText, yearText, hourText, minuteText = "0", meridiemText, zone] = result;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const meridiem = meridiemText.toLowerCase();
  const month = monthName === undefined ? undefined : months.indexOf(monthName.toLowerCase()) + 1;
  if (hour < 1 || hour > 12 || minute > 59 || month === 0) return null;
  const local = zoneClock(zone);
  if (!local) return null;
  const target = { hour: hour % 12 + (meridiem === "pm" ? 12 : 0), minute };
  let resetAt: number | null;
  if (month === undefined) {
    resetAt = firstLocalTime(local, now, now + 49 * HOUR, (time) => time.hour === target.hour && time.minute === target.minute);
  } else {
    const year = yearText === undefined ? local(now).year : Number(yearText);
    const day = Number(dayText);
    const wall = Date.UTC(year, month - 1, day, target.hour, target.minute);
    resetAt = firstLocalTime(local, wall - 15 * HOUR, wall + 15 * HOUR, (time) =>
      time.year === year && time.month === month && time.day === day && time.hour === target.hour && time.minute === target.minute);
  }
  return resetAt === null ? null : { resetAt, resetKey: `${zone}:${hour}:${minute}:${meridiem}` };
}

type LocalTime = { year: number; month: number; day: number; hour: number; minute: number };

function zoneClock(zone: string): ((time: number) => LocalTime) | null {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  return (time) => {
    const parts = new Map(formatter.formatToParts(time).map((part) => [part.type, Number(part.value)]));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? Number.NaN;
    return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute") };
  };
}

function firstLocalTime(local: (time: number) => LocalTime, from: number, to: number, matches: (time: LocalTime) => boolean): number | null {
  // The first occurrence is the next stated local time, including across DST changes.
  for (let candidate = Math.floor(from / 60_000) * 60_000 + 60_000; candidate <= to; candidate += 60_000) {
    if (matches(local(candidate))) return candidate;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
