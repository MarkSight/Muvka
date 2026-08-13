import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { StatusAnnouncer } from "./StatusAnnouncer";

describe("StatusAnnouncer", () => {
  beforeEach(() => useStatusAnnouncerStore.getState().reset());

  it("renders both live channels", () => {
    const store = useStatusAnnouncerStore.getState();
    store.announce("Saved");
    store.announce("Action required", "assertive");
    const html = renderToStaticMarkup(<StatusAnnouncer />);
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-live="assertive"');
    expect(useStatusAnnouncerStore.getState()).toMatchObject({
      politeText: "Saved",
      assertiveText: "Action required",
    });
  });
});
