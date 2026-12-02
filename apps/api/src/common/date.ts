import { BadRequestException } from "@nestjs/common";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Largest range (in days) any date-range endpoint accepts. Stats endpoints build one point per
 * day in memory, so an unbounded range lets a single request exhaust the function's memory.
 * The UI presets top out at 90 days; two years leaves room for custom ranges.
 */
export const MAX_RANGE_DAYS = 731;

export function startOfUtcDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * ONE_DAY_MS);
}

function parseDate(value: string, field: "start" | "end"): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Invalid ${field} date`);
  }

  return parsed;
}

export function parseDateRange(
  start?: string,
  end?: string,
  defaultDays = 7
): { startDate: Date; endDate: Date; endIsDateOnly: boolean } {
  const endIsDateOnly = end ? !end.includes("T") : true;
  const startIsDateOnly = start ? !start.includes("T") : endIsDateOnly;

  const now = new Date();
  const rawEnd = end ? parseDate(end, "end") : now;
  const endDate = endIsDateOnly ? startOfUtcDay(rawEnd) : rawEnd;

  const rawStart = start ? parseDate(start, "start") : addDays(endDate, -defaultDays);
  const startDate = startIsDateOnly ? startOfUtcDay(rawStart) : rawStart;

  // A date-only (or omitted) end covers that whole day, as the services query it
  // (endBoundary = end + 1 day), so a start later that same day is still valid.
  const effectiveEnd = endIsDateOnly ? addDays(endDate, 1) : endDate;
  if (startDate.getTime() > effectiveEnd.getTime()) {
    throw new BadRequestException("start must not be after end");
  }

  if (endDate.getTime() - startDate.getTime() > MAX_RANGE_DAYS * ONE_DAY_MS) {
    throw new BadRequestException(`Date range must not exceed ${MAX_RANGE_DAYS} days`);
  }

  return { startDate, endDate, endIsDateOnly };
}
