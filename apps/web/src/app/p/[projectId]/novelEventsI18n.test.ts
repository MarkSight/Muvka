import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../../lib/i18n/dictionaries";

describe("novel events sheet i18n", () => {
  it("has localized labels for all event table headers", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.eventCore).toBeTruthy();
      expect(dict.plotRelevance).toBeTruthy();
      expect(dict.informationDensity).toBeTruthy();
      expect(dict.durationSecondsShort).toBeTruthy();
      expect(dict.emotionalIntensity).toBeTruthy();
      expect(dict.adaptationValue).toBeTruthy();
    }
  });

  it("does not hard-code the event metric headers in the events sheet", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
      "utf8",
    );
    const eventsSheet = source.slice(
      source.indexOf("function EventsSheet"),
      source.indexOf("/* ── shared bits"),
    );

    expect(eventsSheet).not.toContain('"Event"');
    expect(eventsSheet).not.toContain('"Plot"');
    expect(eventsSheet).not.toContain('"Info"');
    expect(eventsSheet).not.toContain('"Sec"');
    expect(eventsSheet).not.toContain('"Emotion"');
    expect(eventsSheet).not.toContain('"Value"');
  });

  it("renders chapter and in-chapter event positions as separate ordered columns", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
      "utf8",
    );
    const eventsSheet = source.slice(
      source.indexOf("function EventsSheet"),
      source.indexOf("/* 鈹€鈹€ shared bits"),
    );

    expect(eventsSheet).toContain("t.chapters");
    expect(eventsSheet).toContain("t.events");
    expect(eventsSheet).toContain("event.chapterIndex + 1");
    expect(eventsSheet).toContain("event.eventIndex + 1");
    expect(eventsSheet).not.toContain("{i + 1}");
  });
});
