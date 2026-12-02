import { describe, expect, it } from "vitest";
import { validSyncInterval } from "./settings";

describe("validSyncInterval", () => {
  it("keeps a valid interval", () => {
    expect(validSyncInterval(1)).toBe(1);
    expect(validSyncInterval(15)).toBe(15);
  });

  it("uses a minute for intervals that would sync nonstop", () => {
    expect(validSyncInterval(0)).toBe(1);
    expect(validSyncInterval(-5)).toBe(1);
    expect(validSyncInterval(NaN)).toBe(1);
    expect(validSyncInterval(0.5)).toBe(1);
  });

  it("caps intervals that overflow the timers", () => {
    const max = validSyncInterval(Number.MAX_SAFE_INTEGER);
    expect(max * 60 * 1000).toBeLessThan(2 ** 31);
    expect(validSyncInterval(100_000)).toBe(max);
    expect(validSyncInterval(Infinity)).toBe(1);
  });

  it("drops fractions of a minute", () => {
    expect(validSyncInterval(2.7)).toBe(2);
  });
});
