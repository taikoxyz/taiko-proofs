import { BadRequestException } from "@nestjs/common";
import { MAX_RANGE_DAYS, parseDateRange } from "../src/common/date";

describe("parseDateRange", () => {
  it("accepts a normal date-only range", () => {
    const { startDate, endDate, endIsDateOnly } = parseDateRange("2026-11-01", "2026-11-30");
    expect(startDate.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(endDate.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(endIsDateOnly).toBe(true);
  });

  it("defaults to the last N days when no bounds are given", () => {
    const { startDate, endDate } = parseDateRange(undefined, "2026-12-02", 7);
    expect(startDate.toISOString()).toBe("2026-11-25T00:00:00.000Z");
    expect(endDate.toISOString()).toBe("2026-12-02T00:00:00.000Z");
  });

  it("accepts a range of exactly the maximum span", () => {
    expect(MAX_RANGE_DAYS).toBe(731);
    expect(() => parseDateRange("2024-01-01", "2026-01-01")).not.toThrow();
  });

  it("rejects a range one day over the maximum span", () => {
    expect(() => parseDateRange("2024-01-01", "2026-01-02")).toThrow(BadRequestException);
  });

  it("rejects ranges wider than the maximum span", () => {
    expect(() => parseDateRange("0100-01-01", "9999-12-30")).toThrow(BadRequestException);
    expect(() => parseDateRange("2020-01-01", "2026-01-01")).toThrow(BadRequestException);
  });

  it("rejects start after end", () => {
    expect(() => parseDateRange("2026-12-02", "2026-11-01")).toThrow(BadRequestException);
    expect(() => parseDateRange("2026-12-02T12:00:00Z", "2026-12-02T11:00:00Z")).toThrow(
      BadRequestException
    );
  });

  it("treats a date-only end as covering that whole day", () => {
    expect(() => parseDateRange("2026-12-01T12:00:00Z", "2026-12-01")).not.toThrow();
    expect(() => parseDateRange("2026-12-02T00:00:01Z", "2026-12-01")).toThrow(BadRequestException);
  });

  it("accepts a start earlier today when end is omitted", () => {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    expect(() => parseDateRange(start.toISOString())).not.toThrow();
  });

  it("rejects dates that do not parse", () => {
    expect(() => parseDateRange("2024-W01-1", "2026-11-01")).toThrow(BadRequestException);
    expect(() => parseDateRange("2026-11-01", "not-a-date")).toThrow(BadRequestException);
  });
});
