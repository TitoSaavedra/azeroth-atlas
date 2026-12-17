import { describe, expect, it } from "vitest";
import { formatCopper, formatDuration, formatYards } from "./format";

describe("formatDuration", () => {
  it("formats boundary durations below 60 s, below 1 h, and at 1 h+", () => {
    expect(formatDuration(0, "en")).toBe("0 s");
    expect(formatDuration(59, "en")).toBe("59 s");
    expect(formatDuration(60, "en")).toBe("1 min 0 s");
    expect(formatDuration(3599, "en")).toBe("59 min 59 s");
    expect(formatDuration(3600, "en")).toBe("1 h 0 min");
  });

  it("rounds fractional seconds to whole seconds before bucketing", () => {
    expect(formatDuration(59.4, "en")).toBe("59 s");
    expect(formatDuration(59.6, "en")).toBe("1 min 0 s");
    expect(formatDuration(3599.6, "en")).toBe("1 h 0 min");
  });

  it("uses locale number formatting for large hour counts", () => {
    const enExpected = `${new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(1000)} h 0 min`;
    const esExpected = `${new Intl.NumberFormat("es", { maximumFractionDigits: 0 }).format(1000)} h 0 min`;
    expect(formatDuration(3_600_000, "en")).toBe(enExpected);
    expect(formatDuration(3_600_000, "es")).toBe(esExpected);
  });

  it("throws RangeError on negative or non-finite seconds", () => {
    expect(() => formatDuration(-1, "en")).toThrow(RangeError);
    expect(() => formatDuration(Number.NaN, "en")).toThrow(RangeError);
    expect(() => formatDuration(Number.POSITIVE_INFINITY, "en")).toThrow(RangeError);
  });
});

describe("formatCopper", () => {
  it("formats zero and non-zero denominations omitting zero parts", () => {
    expect(formatCopper(0)).toBe("0c");
    expect(formatCopper(1)).toBe("1c");
    expect(formatCopper(99)).toBe("99c");
    expect(formatCopper(100)).toBe("1s");
    expect(formatCopper(10_000)).toBe("1g");
    expect(formatCopper(10_005)).toBe("1g 5c");
    expect(formatCopper(10_203)).toBe("1g 2s 3c");
  });

  it("throws RangeError on negative or non-integer copper amounts", () => {
    expect(() => formatCopper(-1)).toThrow(RangeError);
    expect(() => formatCopper(1.5)).toThrow(RangeError);
    expect(() => formatCopper(Number.NaN)).toThrow(RangeError);
    expect(() => formatCopper(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("formatYards", () => {
  it("formats values below 1,000 yd as whole yards and 1,000 yd+ as k yd with locale separators", () => {
    expect(formatYards(0, "en")).toBe("0 yd");
    expect(formatYards(999.4, "en")).toBe("999 yd");
    expect(formatYards(999.4, "es")).toBe("999 yd");

    const en1k = `${new Intl.NumberFormat("en", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(1)} k yd`;
    const es1k = `${new Intl.NumberFormat("es", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(1)} k yd`;
    expect(formatYards(1000, "en")).toBe(en1k);
    expect(formatYards(1000, "es")).toBe(es1k);
    expect(formatYards(1000, "en")).not.toBe(formatYards(1000, "es"));

    const enLarge = `${new Intl.NumberFormat("en", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(1234.5)} k yd`;
    const esLarge = `${new Intl.NumberFormat("es", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(1234.5)} k yd`;
    expect(formatYards(1_234_500, "en")).toBe(enLarge);
    expect(formatYards(1_234_500, "es")).toBe(esLarge);
  });

  it("throws RangeError on negative or non-finite yards", () => {
    expect(() => formatYards(-0.1, "en")).toThrow(RangeError);
    expect(() => formatYards(Number.NaN, "es")).toThrow(RangeError);
    expect(() => formatYards(Number.POSITIVE_INFINITY, "en")).toThrow(RangeError);
  });
});
