import { describe, expect, it } from "vitest";
import { annualizedVolFromDailyVariance } from "@/lib/risk/annualized-vol";

describe("annualizedVolFromDailyVariance", () => {
  it("annualizes a daily variance over 252 days", () => {
    expect(annualizedVolFromDailyVariance(0.0001)).toBeCloseTo(0.158745, 6);
    expect(annualizedVolFromDailyVariance(0)).toBe(0);
  });

  it("returns null, never zero, when the variance is missing or invalid", () => {
    for (const v of [null, undefined, NaN, Infinity, -0.0001, "0.0001"]) {
      expect(annualizedVolFromDailyVariance(v)).toBeNull();
    }
  });
});
