import { describe, expect, it, vi } from "vitest";
import { measured, summarizeMeasures } from "./perf";

describe("server perf measurement", () => {
  it("records sync step duration and result", () => {
    const now = vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(18);
    const records: { name: string; durationMs: number }[] = [];

    const result = measured("startup:migrate", () => "ok", {
      now,
      onMeasure: records.push.bind(records),
    });

    expect(result).toBe("ok");
    expect(records).toEqual([{ name: "startup:migrate", durationMs: 8 }]);
  });

  it("summarizes warmup step timings for diagnostics", () => {
    expect(
      summarizeMeasures([
        { name: "a", durationMs: 1.4 },
        { name: "b", durationMs: 2.6 },
      ]),
    ).toBe("a=1ms b=3ms");
  });
});
