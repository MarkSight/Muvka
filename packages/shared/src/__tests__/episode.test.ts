import { describe, expect, it } from "vitest";
import { nextAvailableEpisode } from "../episode.js";

describe("nextAvailableEpisode", () => {
  it("fills the first missing episode before appending", () => {
    expect(nextAvailableEpisode([2])).toBe(1);
    expect(nextAvailableEpisode([1, 3, 4])).toBe(2);
  });

  it("appends after a continuous episode sequence", () => {
    expect(nextAvailableEpisode([])).toBe(1);
    expect(nextAvailableEpisode([1, 2, 3])).toBe(4);
  });
});
