import { describe, expect, it } from "vitest";
import {
  appendChapterSummary,
  emptyMemory,
  extractTail,
  formatMemoryForPrompt,
  mergeKeyFacts,
  normalizeKeyFacts,
  parseMemoryDelta,
  reduceMemory,
  synopsisNeedsCompression,
} from "./novelMemory";

describe("extractTail", () => {
  it("returns the whole text when shorter than the limit", () => {
    expect(extractTail("short", 100)).toBe("short");
  });

  it("keeps only the last maxChars and starts on a line boundary", () => {
    const body = `${"a".repeat(50)}\n${"b".repeat(300)}`;
    const tail = extractTail(body, 320);
    expect(tail.length).toBeLessThanOrEqual(320);
    // The leading partial "aaa…" line is dropped; the tail is all b's.
    expect(tail.startsWith("b")).toBe(true);
  });
});

describe("mergeKeyFacts", () => {
  it("overwrites character state, unions threads, removes resolved/paid items", () => {
    const prev = {
      characters: { Lin: "alive", Mei: "captured" },
      openThreads: ["who poisoned the king", "Lin's missing brother"],
      foreshadow: ["the cracked jade pendant"],
      timeline: ["Day 1"],
      canon: ["magic costs lifespan"],
    };
    const next = mergeKeyFacts(prev, {
      characters: { Mei: "freed" },
      openThreads: ["the rival sect's plot"],
      resolvedThreads: ["who poisoned the king"],
      paidOff: ["the cracked jade pendant"],
      timeline: ["Day 2"],
      canon: ["the North gate is sealed"],
    });
    expect(next.characters).toEqual({ Lin: "alive", Mei: "freed" });
    expect(next.openThreads).toEqual(["Lin's missing brother", "the rival sect's plot"]);
    expect(next.foreshadow).toEqual([]); // paid off
    expect(next.timeline).toEqual(["Day 1", "Day 2"]);
    expect(next.canon).toEqual(["magic costs lifespan", "the North gate is sealed"]);
  });

  it("dedupes repeated threads across chapters", () => {
    const merged = mergeKeyFacts(
      { ...emptyMemory().keyFacts, openThreads: ["A"] },
      { openThreads: ["A", "B"] },
    );
    expect(merged.openThreads).toEqual(["A", "B"]);
  });
});

describe("appendChapterSummary + compression flag", () => {
  it("appends one labeled line per chapter", () => {
    let s = appendChapterSummary("", 0, "Arrival", "Lin reaches the city.");
    s = appendChapterSummary(s, 1, "Betrayal", "Mei turns on Lin.");
    expect(s.split("\n")).toHaveLength(2);
    expect(s).toContain("第1章《Arrival》");
    expect(s).toContain("第2章《Betrayal》");
  });

  it("flags compression once the synopsis grows past the threshold", () => {
    expect(synopsisNeedsCompression("x".repeat(10), 100)).toBe(false);
    expect(synopsisNeedsCompression("x".repeat(200), 100)).toBe(true);
  });
});

describe("reduceMemory", () => {
  it("folds a written chapter into all three layers", () => {
    const state = reduceMemory(emptyMemory(), {
      index: 0,
      title: "Arrival",
      content: "Lin steps off the boat. The harbor reeks of salt and smoke.",
      delta: {
        summary: "Lin arrives at the port city and senses danger.",
        characters: { Lin: "arrived at the port" },
        openThreads: ["why the harbor is guarded"],
      },
    });
    expect(state.lastChapterIndex).toBe(0);
    expect(state.rollingSynopsis).toContain("Lin arrives");
    expect(state.keyFacts.characters.Lin).toBe("arrived at the port");
    expect(state.keyFacts.openThreads).toEqual(["why the harbor is guarded"]);
    expect(state.tail).toContain("harbor reeks");
  });
});

describe("parseMemoryDelta", () => {
  it("parses a fenced JSON object with prose around it", () => {
    const payload = JSON.stringify({
      summary: "A duel breaks out.",
      characters: { Lin: "wounded" },
      resolvedThreads: ["who poisoned the king"],
      canon: ["duels are to the death"],
    });
    const raw = ["Here is the memory update:", "```json", payload, "```", "Done."].join("\n");
    const delta = parseMemoryDelta(raw);
    expect(delta.summary).toBe("A duel breaks out.");
    expect(delta.characters).toEqual({ Lin: "wounded" });
    expect(delta.resolvedThreads).toEqual(["who poisoned the king"]);
    expect(delta.canon).toEqual(["duels are to the death"]);
  });

  it("returns an empty delta when nothing parses", () => {
    expect(parseMemoryDelta("no json here")).toEqual({});
  });
});

describe("normalizeKeyFacts + formatMemoryForPrompt", () => {
  it("coerces loose DB json and renders a prompt block", () => {
    const facts = normalizeKeyFacts({
      characters: { Lin: "alive" },
      openThreads: "thread one\nthread two",
      canon: ["magic costs lifespan"],
    });
    expect(facts.openThreads).toEqual(["thread one", "thread two"]);
    const block = formatMemoryForPrompt({
      rollingSynopsis: "第1章: Lin arrives.",
      keyFacts: facts,
      lastChapterIndex: 0,
      tail: "the harbor reeks of salt",
    });
    expect(block).toContain("前情提要");
    expect(block).toContain("Lin：alive");
    expect(block).toContain("设定铁律");
    expect(block).toContain("上一章结尾原文");
  });
});
