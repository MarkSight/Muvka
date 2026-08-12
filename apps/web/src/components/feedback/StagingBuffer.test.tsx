import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InlineFailureState } from "./InlineFailureState";
import { StagingBuffer } from "./StagingBuffer";

describe("StagingBuffer", () => {
  it("renders the isolated preview and three terminal choices", () => {
    const html = renderToStaticMarkup(
      <StagingBuffer
        preview={<strong>Preview</strong>}
        onAccept={() => undefined}
        onKeepOnly={() => undefined}
        onDiscard={() => undefined}
      />,
    );
    expect(html).toContain("Preview");
    expect(html).toContain("Accept");
    expect(html).toContain("Keep without applying");
    expect(html).toContain("Discard");
    expect(html).toContain('tabindex="-1"');
  });

  it("renders a human message, debug code, and optional actions", () => {
    const html = renderToStaticMarkup(
      <InlineFailureState
        message="Could not save"
        code="write:failed"
        onRetry={() => undefined}
        onViewDetails={() => undefined}
      />,
    );
    expect(html).toContain("Could not save");
    expect(html).toContain("write:failed");
    expect(html).toContain("Retry");
    expect(html).toContain("View details");
  });
});
