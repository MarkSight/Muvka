import type { GenerationRecipe } from "@markartland/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { initialGenerationRecipe, withPromptText } from "../generation/creationComposerModel";
import {
  DRAFT_STORAGE_PREFIX,
  MAX_DRAFTS,
  listDrafts,
  readDraft,
  removeDraft,
  saveDraft,
} from "./creationDraftStore";

/* 草稿系统：按会话保存、空草稿不落盘、坏数据丢弃、按时间淘汰、用户隔离。 */

const privateScope = { kind: "private" } as const;
const typed = (text: string): GenerationRecipe => withPromptText(initialGenerationRecipe(), text);

describe("creation draft store", () => {
  beforeEach(() => window.localStorage.clear());

  it("keeps the new-session draft and each session's draft apart", () => {
    saveDraft(window.localStorage, "usr_1", null, typed("新会话想法"), privateScope, 1);
    saveDraft(window.localStorage, "usr_1", "thr_a", typed("A 的下一镜"), privateScope, 2);
    expect(readDraft(window.localStorage, "usr_1", null)?.recipe.prompt.text).toBe("新会话想法");
    expect(readDraft(window.localStorage, "usr_1", "thr_a")?.recipe.prompt.text).toBe("A 的下一镜");
    expect(listDrafts(window.localStorage, "usr_1").map((draft) => draft.slot)).toEqual([
      "thr_a",
      "new",
    ]);
  });

  it("never stores a draft that looks empty (whitespace, punctuation or references only)", () => {
    const referencesOnly = {
      ...typed(""),
      inputs: [{ mediaVersionId: "mv_1", role: "first_frame", ordinal: 0, frozenHash: "h" }],
    } as GenerationRecipe;
    for (const recipe of [typed("   \n "), typed("，。…"), referencesOnly]) {
      saveDraft(window.localStorage, "usr_1", "thr_a", recipe, privateScope, 1);
      expect(readDraft(window.localStorage, "usr_1", "thr_a")).toBeNull();
    }
    window.localStorage.setItem(
      `${DRAFT_STORAGE_PREFIX}usr_1`,
      JSON.stringify({
        new: { slot: "new", updatedAt: 1, scope: privateScope, recipe: typed(" ") },
      }),
    );
    expect(listDrafts(window.localStorage, "usr_1")).toEqual([]);
  });

  it("an emptied draft clears its slot instead of storing nothing", () => {
    saveDraft(window.localStorage, "usr_1", "thr_a", typed("x"), privateScope, 1);
    saveDraft(window.localStorage, "usr_1", "thr_a", typed("   "), privateScope, 2);
    expect(readDraft(window.localStorage, "usr_1", "thr_a")).toBeNull();
    expect(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}usr_1`)).toBeNull();
  });

  it("drops unreadable entries and survives corrupted storage", () => {
    window.localStorage.setItem(
      `${DRAFT_STORAGE_PREFIX}usr_1`,
      JSON.stringify({ thr_a: { slot: "thr_a", recipe: { modality: "audio" } }, bad: 3 }),
    );
    expect(listDrafts(window.localStorage, "usr_1")).toEqual([]);
    window.localStorage.setItem(`${DRAFT_STORAGE_PREFIX}usr_1`, "{not json");
    expect(listDrafts(window.localStorage, "usr_1")).toEqual([]);
  });

  it("evicts the oldest drafts beyond the cap", () => {
    for (let index = 0; index <= MAX_DRAFTS; index += 1) {
      saveDraft(
        window.localStorage,
        "usr_1",
        `thr_${index}`,
        typed(`p${index}`),
        privateScope,
        index,
      );
    }
    const drafts = listDrafts(window.localStorage, "usr_1");
    expect(drafts).toHaveLength(MAX_DRAFTS);
    expect(drafts.some((draft) => draft.slot === "thr_0")).toBe(false);
  });

  it("isolates users and removes on demand", () => {
    saveDraft(window.localStorage, "usr_1", "thr_a", typed("mine"), privateScope, 1);
    expect(readDraft(window.localStorage, "usr_2", "thr_a")).toBeNull();
    removeDraft(window.localStorage, "usr_1", "thr_a");
    expect(readDraft(window.localStorage, "usr_1", "thr_a")).toBeNull();
  });
});
