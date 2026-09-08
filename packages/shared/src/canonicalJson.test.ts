import { describe, expect, it } from "vitest";
import { canonicalJsonStringify } from "./canonicalJson.js";

describe("canonicalJsonStringify", () => {
  it("recursively sorts object keys without changing array order", () => {
    expect(
      canonicalJsonStringify({
        z: 1,
        nested: { beta: 2, alpha: 1 },
        rows: [{ z: 3, a: 2 }, "tail"],
        a: null,
      }),
    ).toBe('{"a":null,"nested":{"alpha":1,"beta":2},"rows":[{"a":2,"z":3},"tail"],"z":1}');
  });

  it("preserves JSON primitive semantics", () => {
    expect(canonicalJsonStringify("text")).toBe('"text"');
    expect(canonicalJsonStringify(42)).toBe("42");
    expect(canonicalJsonStringify(null)).toBe("null");
  });

  it("keeps the previous recursive circular-reference failure", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJsonStringify(circular)).toThrow(RangeError);
  });
});
