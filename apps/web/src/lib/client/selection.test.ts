import { describe, expect, it } from "vitest";
import {
  addManySelection,
  clearSelection,
  pruneSelection,
  readyIds,
  replaceSelection,
  toggleSelection,
} from "./selection";

describe("selection owner", () => {
  it("toggles ids without mutating the previous set", () => {
    const prev = new Set(["a"]);
    const next = toggleSelection(prev, "b");
    expect([...next]).toEqual(["a", "b"]);
    expect([...prev]).toEqual(["a"]);
    expect([...toggleSelection(next, "a")]).toEqual(["b"]);
  });

  it("distinguishes additive and replacement selection", () => {
    expect([...addManySelection(new Set(["a"]), ["b", "c"])]).toEqual(["a", "b", "c"]);
    expect([...replaceSelection(["b", "c"])]).toEqual(["b", "c"]);
  });

  it("clears and prunes disappeared ids", () => {
    expect([...clearSelection()]).toEqual([]);
    expect([...pruneSelection(new Set(["a", "b", "c"]), ["b", "d"])]).toEqual(["b"]);
  });

  it("returns selected ids that are executable", () => {
    const rows = [
      { id: "a", busy: false },
      { id: "b", busy: true },
      { id: "c", busy: false },
    ];
    expect(
      readyIds(
        rows,
        new Set(["a", "b"]),
        (row) => row.id,
        (row) => !row.busy,
      ),
    ).toEqual(["a"]);
  });
});
