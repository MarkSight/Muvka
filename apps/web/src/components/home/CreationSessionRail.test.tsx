import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationSessionRail, type CreationSessionRailProps } from "./CreationSessionRail";

/* D-005/D-010：徽标、按钮、aria、长标题截断、删除二次确认、加载更多。 */

function railProps(overrides: Partial<CreationSessionRailProps> = {}): CreationSessionRailProps {
  return {
    items: [],
    query: "",
    onQueryChange: vi.fn(),
    activeThreadId: null,
    onSelectThread: vi.fn(),
    onNewThread: vi.fn(),
    newThreadPending: false,
    onRenameThread: vi.fn(),
    onToggleFavorite: vi.fn(),
    pendingDeleteId: null,
    onDeleteRequest: vi.fn(),
    onDeleteConfirm: vi.fn(),
    onDeleteCancel: vi.fn(),
    deletePending: false,
    hasMore: false,
    loadMorePending: false,
    onLoadMore: vi.fn(),
    ...overrides,
  };
}

const LONG_TITLE =
  "An extremely long auto-generated session title that must visually truncate instead of wrapping the narrow rail";

describe("CreationSessionRail", () => {
  it("renders the new-session button and controlled search box with aria labels", () => {
    const html = renderToStaticMarkup(<CreationSessionRail {...railProps({ query: "sunset" })} />);
    expect(html).toContain('aria-label="New session"');
    expect(html).toContain('aria-label="Search sessions"');
    expect(html).toContain('value="sunset"');
    expect(html).toContain('placeholder="Search sessions"');
  });

  it("shows the private lock badge with an i18n aria label", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_p",
              title: "Private draft",
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 5,
              deletedAt: 0,
              favorite: false,
            },
          ],
        })}
      />,
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Private session"');
    expect(html).not.toContain("#");
  });

  it("shows the project badge with the projectId tail four", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_j",
              title: "Project session",
              scopeKind: "project",
              projectId: "prj_1a2b3c4d",
              lastSubmittedAt: 9,
              deletedAt: 0,
              favorite: true,
            },
          ],
        })}
      />,
    );
    expect(html).toContain("#3c4d");
    expect(html).toContain('aria-label="Project session 3c4d"');
  });

  it("exposes favorite/rename/delete affordances as real buttons with aria state", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_1",
              title: "One",
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 1,
              deletedAt: 0,
              favorite: true,
            },
          ],
        })}
      />,
    );
    expect(html).toContain('aria-label="Remove favorite"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="Rename session"');
    expect(html).toContain('aria-label="Delete session"');
    // Every interactive affordance is a genuine button element.
    expect((html.match(/<button /g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it("truncates long titles visually and exposes the full text via title", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_long",
              title: LONG_TITLE,
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 1,
              deletedAt: 0,
              favorite: false,
            },
          ],
        })}
      />,
    );
    expect(html).toContain(`title="${LONG_TITLE}"`);
    expect(html).toContain("truncate");
    expect(html).toContain(LONG_TITLE);
  });

  it("swaps the delete row for the two-step confirm copy on the pending row only", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_1",
              title: "Pending",
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 2,
              deletedAt: 0,
              favorite: false,
            },
            {
              id: "thr_2",
              title: "Other",
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 1,
              deletedAt: 0,
              favorite: false,
            },
          ],
          pendingDeleteId: "thr_1",
        })}
      />,
    );
    expect(html).toContain("Delete this session?");
    expect(html).toContain('aria-label="Delete session"');
    expect(html).toContain('aria-label="Cancel"');
    // The pending row is replaced by the confirm copy; other rows keep rendering.
    expect(html).not.toContain("Pending");
    expect(html).toContain("Other");
  });

  it("renders the load-more affordance only when a cursor page remains", () => {
    const withMore = renderToStaticMarkup(
      <CreationSessionRail {...railProps({ hasMore: true })} />,
    );
    expect(withMore).toContain("Load more");
    const withoutMore = renderToStaticMarkup(
      <CreationSessionRail {...railProps({ hasMore: false })} />,
    );
    expect(withoutMore).not.toContain("Load more");
  });

  it("renders the empty state when no sessions exist", () => {
    const html = renderToStaticMarkup(<CreationSessionRail {...railProps()} />);
    expect(html).toContain("No sessions yet");
    expect(html).toContain("text-zinc-400");
  });

  it("marks the active session with aria-current", () => {
    const html = renderToStaticMarkup(
      <CreationSessionRail
        {...railProps({
          items: [
            {
              id: "thr_1",
              title: "Active",
              scopeKind: "private",
              projectId: null,
              lastSubmittedAt: 1,
              deletedAt: 0,
              favorite: false,
            },
          ],
          activeThreadId: "thr_1",
        })}
      />,
    );
    expect(html).toContain('aria-current="true"');
  });
});
