import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  runMigrations,
  storyboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTaskThumbnails } from "./taskThumbnail";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function makeTask(id: string, relatedObject: TaskRow["relatedObject"]): TaskRow {
  return {
    id,
    projectId: "prj_1",
    scopeId: null,
    type: "asset_image_generation",
    relatedObject,
    model: null,
    description: "",
    state: "succeeded",
    startTime: 1,
    endTime: 2,
    workerOwner: null,
    workerHeartbeatAt: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 2,
    payload: {},
    createdAt: 1,
  };
}

describe("resolveTaskThumbnails", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves all supported kinds in one query per kind and covers fallbacks", () => {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "ast_generated",
          projectId: "prj_1",
          type: "character",
          name: "Generated",
          generatedImagePath: "generated.png",
          referenceImagePath: "reference.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_reference",
          projectId: "prj_1",
          type: "character",
          name: "Reference",
          referenceImagePath: "reference-only.png",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(derivedAssets)
      .values({
        id: "dast_1",
        projectId: "prj_1",
        baseAssetId: "ast_generated",
        kind: "outfit",
        name: "Derived",
        generatedImagePath: "derived.png",
        createdAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sbd_1",
        projectId: "prj_1",
        order: 1,
        imagePath: "storyboard.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        order: 1,
        storyboardImagePath: "track.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const selectSpy = vi.spyOn(db, "select");
    const result = resolveTaskThumbnails(db, [
      makeTask("tsk_asset_generated", { kind: "asset", id: "ast_generated" }),
      makeTask("tsk_asset_reference", { kind: "asset", id: "ast_reference" }),
      makeTask("tsk_derived", { kind: "derived_asset", id: "dast_1" }),
      makeTask("tsk_storyboard", { kind: "storyboard", id: "sbd_1" }),
      makeTask("tsk_track", { kind: "video_track", id: "trk_1" }),
      makeTask("tsk_missing", { kind: "asset", id: "ast_deleted" }),
      makeTask("tsk_unknown", { kind: "novel", id: "nvl_1" }),
      makeTask("tsk_unrelated", null),
    ]);

    expect(selectSpy).toHaveBeenCalledTimes(4);
    expect(result).toEqual(
      new Map([
        ["tsk_asset_generated", "generated.png"],
        ["tsk_asset_reference", "reference-only.png"],
        ["tsk_derived", "derived.png"],
        ["tsk_storyboard", "storyboard.png"],
        ["tsk_track", "track.png"],
        ["tsk_missing", null],
        ["tsk_unknown", null],
        ["tsk_unrelated", null],
      ]),
    );
  });

  it("downgrades a failed kind query to null without aborting the caller", () => {
    const db = makeDb();
    const selectSpy = vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("database unavailable");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = resolveTaskThumbnails(db, [
      makeTask("tsk_asset", { kind: "asset", id: "ast_1" }),
    ]);

    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(result.get("tsk_asset")).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      "[taskThumbnail] failed to resolve asset thumbnails",
      expect.any(Error),
    );
  });
});
