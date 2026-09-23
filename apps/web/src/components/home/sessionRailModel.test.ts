import { describe, expect, it } from "vitest";
import {
  IDLE_RENAME,
  type SessionRailItem,
  appendSessionPage,
  cancelRename,
  commitRename,
  filterSessions,
  lastOpenedThreadKey,
  projectBadgeTail,
  readLastOpenedThreadId,
  resolveExclusiveDrawer,
  restorableThreadId,
  sessionThreadsUrl,
  setRenameDraft,
  sortSessions,
  startRename,
  visibleSessions,
  writeLastOpenedThreadId,
} from "./sessionRailModel";

/* D-005：排序稳定、搜索过滤、光标拼接、rename 流转、抽屉互斥。 */

function item(overrides: Partial<SessionRailItem> & { id: string }): SessionRailItem {
  return {
    title: `Session ${overrides.id}`,
    scopeKind: "private",
    projectId: null,
    lastSubmittedAt: 0,
    deletedAt: 0,
    favorite: false,
    ...overrides,
  };
}

describe("sortSessions (D-005 lastSubmittedAt,id 倒序)", () => {
  it("sorts by lastSubmittedAt descending, then id descending", () => {
    const input = [
      item({ id: "thr_a", lastSubmittedAt: 10 }),
      item({ id: "thr_c", lastSubmittedAt: 30 }),
      item({ id: "thr_b", lastSubmittedAt: 20 }),
    ];
    const sorted = sortSessions(input);
    expect(sorted.map((s) => s.id)).toEqual(["thr_c", "thr_b", "thr_a"]);
  });

  it("breaks lastSubmittedAt ties by id descending and never mutates the input", () => {
    const input = [
      item({ id: "thr_2", lastSubmittedAt: 5 }),
      item({ id: "thr_1", lastSubmittedAt: 5 }),
      item({ id: "thr_3", lastSubmittedAt: 5 }),
    ];
    const sorted = sortSessions(input);
    expect(sorted.map((s) => s.id)).toEqual(["thr_3", "thr_2", "thr_1"]);
    // Stable and repeatable: a second sort over the first result is identical,
    // and the caller's array keeps its original order.
    expect(sortSessions(sorted).map((s) => s.id)).toEqual(["thr_3", "thr_2", "thr_1"]);
    expect(input.map((s) => s.id)).toEqual(["thr_2", "thr_1", "thr_3"]);
    // Favorites do not reorder the list (D-005 keeps the single sort key).
    const withFavorite = [
      item({ id: "thr_old", lastSubmittedAt: 1, favorite: true }),
      item({ id: "thr_new", lastSubmittedAt: 2, favorite: false }),
    ];
    expect(sortSessions(withFavorite).map((s) => s.id)).toEqual(["thr_new", "thr_old"]);
  });
});

describe("filterSessions / visibleSessions", () => {
  const sessions = [
    item({ id: "a", title: "Sunset timelapse" }),
    item({ id: "b", title: "Character turnaround" }),
    item({ id: "c", title: "SUNSET storyboard", deletedAt: 123 }),
  ];

  it("matches titles case-insensitively and trims the query", () => {
    // filterSessions is a pure text filter — soft-deleted rows are hidden by
    // the visible pipeline, not by the filter itself.
    expect(filterSessions(sessions, "  sunset ").map((s) => s.id)).toEqual(["a", "c"]);
    expect(filterSessions(sessions, "").map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("hides soft-deleted rows behind the visible pipeline (D-015)", () => {
    // Sorted (id desc) after the deleted row is dropped.
    expect(visibleSessions(sessions, "").map((s) => s.id)).toEqual(["b", "a"]);
    expect(visibleSessions(sessions, "sunset").map((s) => s.id)).toEqual(["a"]);
    expect(visibleSessions([], "anything")).toEqual([]);
  });
});

describe("appendSessionPage (光标拼接 + 搜索竞态去重)", () => {
  it("concatenates pages in order", () => {
    const merged = appendSessionPage([item({ id: "a" }), item({ id: "b" })], [item({ id: "c" })]);
    expect(merged.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("drops rows already present in the current list or duplicated inside the page", () => {
    const merged = appendSessionPage(
      [item({ id: "a", lastSubmittedAt: 9 }), item({ id: "b", lastSubmittedAt: 1 })],
      [item({ id: "b", lastSubmittedAt: 99 }), item({ id: "a" }), item({ id: "c" })],
    );
    expect(merged.map((s) => s.id)).toEqual(["a", "b", "c"]);
    // Existing rows keep their content; only unseen ids are appended.
    expect(merged.find((s) => s.id === "a")?.lastSubmittedAt).toBe(9);
    expect(merged.find((s) => s.id === "b")?.lastSubmittedAt).toBe(1);
  });
});

describe("sessionThreadsUrl (C-002 光标拼接)", () => {
  it("always sends the limit and only sends set params", () => {
    expect(sessionThreadsUrl({})).toBe("/api/creation/threads?limit=30");
    expect(sessionThreadsUrl({ cursor: "10:thr_x" })).toBe(
      "/api/creation/threads?limit=30&cursor=10%3Athr_x",
    );
    expect(sessionThreadsUrl({ query: " sunset ", cursor: null })).toBe(
      "/api/creation/threads?limit=30&query=sunset",
    );
    expect(sessionThreadsUrl({ cursor: "5:thr", query: "cat", limit: 50 })).toBe(
      "/api/creation/threads?limit=50&query=cat&cursor=5%3Athr",
    );
  });
});

describe("resolveExclusiveDrawer (抽屉互斥)", () => {
  const closed = { historyOpen: false, assetsOpen: false };

  it("opens one drawer and closes the other", () => {
    expect(resolveExclusiveDrawer(closed, "history", true)).toEqual({
      historyOpen: true,
      assetsOpen: false,
    });
    expect(
      resolveExclusiveDrawer({ historyOpen: true, assetsOpen: false }, "assets", true),
    ).toEqual({ historyOpen: false, assetsOpen: true });
  });

  it("closing one drawer leaves the other untouched", () => {
    expect(
      resolveExclusiveDrawer({ historyOpen: true, assetsOpen: false }, "history", false),
    ).toEqual({ historyOpen: false, assetsOpen: false });
    expect(
      resolveExclusiveDrawer({ historyOpen: false, assetsOpen: true }, "assets", false),
    ).toEqual({ historyOpen: false, assetsOpen: false });
    expect(
      resolveExclusiveDrawer({ historyOpen: true, assetsOpen: false }, "assets", false),
    ).toEqual({ historyOpen: true, assetsOpen: false });
  });
});

describe("rename flow (D-005 用户标题不被覆盖)", () => {
  it("starts editing from the current title and tracks the draft", () => {
    const editing = setRenameDraft(startRename(IDLE_RENAME, "thr_1", "Old title"), "New title");
    expect(editing).toEqual({ editingId: "thr_1", draftTitle: "New title" });
    expect(cancelRename()).toEqual(IDLE_RENAME);
  });

  it("commits only a non-empty, changed title", () => {
    const editing = setRenameDraft(startRename(IDLE_RENAME, "thr_1", "Old title"), "New title");
    const committed = commitRename(editing, "Old title");
    expect(committed.submission).toEqual({ id: "thr_1", title: "New title" });
    expect(committed.state).toEqual(IDLE_RENAME);
  });

  it("rejects empty, whitespace-only and unchanged drafts without a PATCH", () => {
    const base = startRename(IDLE_RENAME, "thr_1", "Old title");
    expect(commitRename(setRenameDraft(base, "   "), "Old title").submission).toBeNull();
    expect(commitRename(setRenameDraft(base, "Old title"), "Old title").submission).toBeNull();
    expect(commitRename(setRenameDraft(base, ""), "Old title").submission).toBeNull();
    // No editing id → nothing to commit.
    expect(commitRename(IDLE_RENAME, "Old title").submission).toBeNull();
  });
});

describe("projectBadgeTail (D-005 项目徽标)", () => {
  it("returns the last four characters for project sessions only", () => {
    expect(projectBadgeTail("prj_1a2b3c4d")).toBe("3c4d");
    expect(projectBadgeTail("ab12")).toBe("ab12");
    expect(projectBadgeTail(null)).toBeNull();
  });
});

/* 20260912 浏览器实测修复（D-002/D-005 刷新恢复）: last-opened-thread 持久化。 */

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe("lastOpenedThread persistence (刷新恢复, storage 注入纯函数)", () => {
  it("round-trips the id under the per-user key and removes it on null", () => {
    const storage = fakeStorage();
    writeLastOpenedThreadId(storage, "usr_1", "thr_boat");
    expect(storage.getItem(lastOpenedThreadKey("usr_1"))).toBe("thr_boat");
    // Per-user isolation: another user never sees this id.
    expect(readLastOpenedThreadId(storage, "usr_2")).toBeNull();
    expect(readLastOpenedThreadId(storage, "usr_1")).toBe("thr_boat");
    writeLastOpenedThreadId(storage, "usr_1", null);
    expect(readLastOpenedThreadId(storage, "usr_1")).toBeNull();
  });

  it("trims whitespace and degrades to null when storage throws", () => {
    writeLastOpenedThreadId(fakeStorage(), "usr_1", "  thr_1  ");
    const throwing = {
      getItem: () => {
        throw new Error("privacy mode");
      },
      setItem: () => {
        throw new Error("privacy mode");
      },
      removeItem: () => {
        throw new Error("privacy mode");
      },
    };
    expect(readLastOpenedThreadId(throwing, "usr_1")).toBeNull();
    expect(() => writeLastOpenedThreadId(throwing, "usr_1", "thr_1")).not.toThrow();
  });

  it("restores only ids the loaded, non-deleted list still shows", () => {
    const items = [
      { id: "thr_live", deletedAt: 0 },
      { id: "thr_dead", deletedAt: 123 },
    ];
    expect(restorableThreadId("thr_live", items)).toBe("thr_live");
    expect(restorableThreadId("thr_dead", items)).toBeNull();
    expect(restorableThreadId("thr_ghost", items)).toBeNull();
    expect(restorableThreadId(null, items)).toBeNull();
    expect(restorableThreadId("thr_live", [])).toBeNull();
  });
});
