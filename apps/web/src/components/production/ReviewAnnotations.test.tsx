import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  invalidateQueries: vi.fn(),
  refetch: vi.fn(),
  mutates: [vi.fn(), vi.fn()],
  queryState: {} as Record<string, unknown>,
  mutationOptions: [] as Array<Record<string, any>>,
  stateValues: [true, ""] as unknown[],
}));

vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("react", async (importActual) => {
  const actual = await importActual<typeof import("react")>();
  return {
    ...actual,
    useState: vi.fn((initial: unknown) => {
      const value = mocks.stateValues.length > 0 ? mocks.stateValues.shift() : initial;
      return [value, vi.fn()];
    }),
  };
});
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  useQuery: (options: Record<string, unknown>) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    refetch: mocks.refetch,
    ...mocks.queryState,
    options,
  }),
  useMutation: (options: Record<string, any>) => {
    const index = mocks.mutationOptions.push(options) - 1;
    return { mutate: mocks.mutates[index], isPending: false };
  },
}));

import {
  createReviewAnnotation,
  listReviewAnnotations,
  setReviewAnnotationStatus,
} from "../../lib/server/dataObjects/reviewAnnotationCommands";
import { type ReviewAnnotationLabels, ReviewAnnotations } from "./ReviewAnnotations";

const labels: ReviewAnnotationLabels = {
  title: "Review notes",
  loading: "Loading notes",
  loadFailed: "Retry notes",
  empty: "No review notes",
  placeholder: "Write a review note",
  inputLabel: "Review note body",
  add: "Add note",
  resolve: "Resolve note",
  reopen: "Reopen note",
  saveFailed: "Could not add note",
  statusFailed: "Could not update note",
};

function render(
  state: Record<string, unknown>,
  nextLabels: ReviewAnnotationLabels = labels,
  body = "",
) {
  mocks.queryState = state;
  mocks.mutationOptions = [];
  mocks.stateValues = [true, body];
  return renderToStaticMarkup(
    <ReviewAnnotations
      projectId="project-a"
      targetKind="storyboard"
      targetId="storyboard-a"
      labels={nextLabels}
    />,
  );
}

function mutationAt(index: number) {
  const options = mocks.mutationOptions[index];
  expect(options).toBeDefined();
  if (!options) throw new Error(`missing mutation options at index ${index}`);
  return options;
}

function fakeDb(selectResults: unknown[] = []) {
  const insertRun = vi.fn();
  const updateRun = vi.fn();
  const insertValues = vi.fn(() => ({ run: insertRun }));
  const updateSet = vi.fn(() => ({
    where: vi.fn(() => ({ run: updateRun })),
  }));
  const db = {
    select: vi.fn(() => {
      const result = selectResults.shift();
      const chain: any = {
        from: vi.fn(() => chain),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        get: vi.fn(() => result),
        all: vi.fn(() => result ?? []),
      };
      return chain;
    }),
    insert: vi.fn(() => ({ values: insertValues })),
    update: vi.fn(() => ({ set: updateSet })),
  };
  return { db: db as any, insertRun, updateRun };
}

const context = {
  projectId: "project-a",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op-a",
};

describe("ReviewAnnotations component contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mutationOptions = [];
  });

  it("renders loading, empty, error retry, and multiple annotation states", () => {
    expect(render({ isLoading: true })).toContain(labels.loading);
    expect(render({})).toContain(labels.empty);

    const failed = render({ isError: true });
    expect(failed).toContain(labels.loadFailed);

    const html = render({
      data: {
        annotations: [
          {
            id: "ann-open",
            body: "First note",
            status: "open",
            actor: "Ava",
            snapshotVersion: 3,
            createdAt: 1_700_000_000_000,
          },
          {
            id: "ann-resolved",
            body: "Second note",
            status: "resolved",
            actor: "Bo",
            snapshotVersion: null,
            createdAt: 1_700_000_001_000,
          },
        ],
      },
    });
    expect(html).toContain("First note");
    expect(html).toContain("Second note");
    expect(html).toContain("v3");
    expect(html).toContain(labels.resolve);
    expect(html).toContain(labels.reopen);
  });

  it("uses supplied labels for three locales instead of hard-coded visible copy", () => {
    for (const localeLabels of [
      labels,
      Object.fromEntries(Object.keys(labels).map((key) => [key, `简体-${key}`])),
      Object.fromEntries(Object.keys(labels).map((key) => [key, `繁體-${key}`])),
    ] as ReviewAnnotationLabels[]) {
      const html = render({}, localeLabels);
      expect(html).toContain(localeLabels.title);
      expect(html).toContain(localeLabels.empty);
      expect(html).toContain(localeLabels.inputLabel);
      expect(html).toContain(localeLabels.add);
    }
  });

  it("creates a trimmed annotation and actively refetches the exact target query", async () => {
    render({}, labels, "  actionable note  ");
    mutationAt(0).mutationFn("actionable note");
    expect(mocks.api).toHaveBeenCalledWith("/api/projects/project-a/review-annotations", {
      method: "POST",
      json: { targetKind: "storyboard", targetId: "storyboard-a", body: "actionable note" },
    });
    await mutationAt(0).onSuccess();
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["review-annotations", "project-a", "storyboard", "storyboard-a"],
      refetchType: "active",
    });
  });

  it("resolves and reopens through the shared status mutation and actively refetches", async () => {
    render({});
    await mutationAt(1).mutationFn({ annotationId: "ann-a", status: "resolved" });
    await mutationAt(1).mutationFn({ annotationId: "ann-a", status: "open" });
    expect(mocks.api).toHaveBeenNthCalledWith(1, "/api/projects/project-a/review-annotations", {
      method: "PATCH",
      json: { annotationId: "ann-a", status: "resolved" },
    });
    expect(mocks.api).toHaveBeenNthCalledWith(2, "/api/projects/project-a/review-annotations", {
      method: "PATCH",
      json: { annotationId: "ann-a", status: "open" },
    });
    await mutationAt(1).onSuccess();
    expect(mocks.invalidateQueries).toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: "active" }),
    );
  });
});

describe("review annotation command contract", () => {
  it("rejects null/non-string inputs, illegal enums, and oversized bodies without writing", () => {
    const { db, insertRun, updateRun } = fakeDb();
    expect(createReviewAnnotation(db, context, null as any)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(
      createReviewAnnotation(db, context, {
        targetKind: "storyboard",
        targetId: 1 as any,
        body: "note",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      createReviewAnnotation(db, context, {
        targetKind: "scene" as any,
        targetId: "storyboard-a",
        body: "note",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      createReviewAnnotation(db, context, {
        targetKind: "storyboard",
        targetId: "storyboard-a",
        body: "x".repeat(10_001),
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(setReviewAnnotationStatus(db, context, null as any, "resolved")).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(setReviewAnnotationStatus(db, context, "ann-a", "closed" as any)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
  });

  it("rejects dangling or cross-project targets for create and list", () => {
    const createDb = fakeDb([undefined]);
    expect(
      createReviewAnnotation(createDb.db, context, {
        targetKind: "storyboard",
        targetId: "storyboard-other-project",
        body: "note",
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(createDb.insertRun).not.toHaveBeenCalled();

    const listDb = fakeDb([undefined]);
    expect(
      listReviewAnnotations(listDb.db, context, {
        targetKind: "video_track",
        targetId: "missing-track",
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
  });

  it("treats repeated resolve as idempotent and emits no write or duplicate event", () => {
    const current = {
      id: "ann-a",
      projectId: "project-a",
      targetKind: "storyboard",
      targetId: "storyboard-a",
      body: "done",
      status: "resolved",
      actor: "user",
      source: "api",
      snapshotVersion: null,
      createdAt: 1,
      updatedAt: 2,
    };
    const { db, updateRun } = fakeDb([current, { id: "storyboard-a" }]);
    const result = setReviewAnnotationStatus(db, context, "ann-a", "resolved");
    expect(result).toMatchObject({ ok: true, reused: true, changes: [] });
    expect(updateRun).not.toHaveBeenCalled();
  });
});
