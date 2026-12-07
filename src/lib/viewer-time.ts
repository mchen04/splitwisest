const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TIME_ZONE_LENGTH = 64;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatters.set(timeZone, formatter);
  return formatter;
}

export function viewerTimeZone(clientTimeZone: string | null | undefined): string {
  if (typeof clientTimeZone !== "string" || clientTimeZone.length === 0 || clientTimeZone.length > MAX_TIME_ZONE_LENGTH) {
    return "UTC";
  }
  try {
    formatterFor(clientTimeZone);
    return clientTimeZone;
  } catch {
    return "UTC";
  }
}

function partsInZone(value: Date, timeZone: string): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(viewerTimeZone(timeZone)).formatToParts(value)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return parts;
}

export function viewerDate(value: unknown, timeZone: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && DATE_ONLY.test(value)) return value;
  const instant = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(instant.getTime())) return typeof value === "string" ? value.slice(0, 10) : null;
  const parts = partsInZone(instant, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function viewerDateTime(value: unknown, timeZone: string): string | null {
  if (value === null || value === undefined) return null;
  const instant = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(instant.getTime())) return String(value);
  const zone = viewerTimeZone(timeZone);
  const parts = partsInZone(instant, zone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} (${zone})`;
}
