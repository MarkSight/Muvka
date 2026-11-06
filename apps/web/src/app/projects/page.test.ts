import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectArchiveExportDialog } from "../../components/projects/ProjectArchiveExportDialog";
import { api } from "../../lib/api";
import { uploadProjectArchive } from "../../lib/client/projectArchiveUpload";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import { I18nProvider } from "../../lib/i18n/provider";
import ProjectsPage from "./page";

vi.mock("@/lib/api", () => ({
  api: vi.fn(),
}));

const {
  getProjectCreateDefaults,
  projectGenreLabel,
  showHeaderNewProject,
  projectEpisodeCountLabel,
  templateGraphSizeLabel,
} = ProjectsPage;

describe("project creation defaults", () => {
  it("uses the five game promo defaults and restores comic drama values", () => {
    expect(getProjectCreateDefaults("game_promo")).toEqual({
      episodeCount: 12,
      episodeDurationSec: 30,
      videoRatio: "16:9",
      aspectSet: ["16:9", "9:16"],
      localeSet: ["zh", "en"],
      promoPurpose: "ua_creative",
    });

    expect(getProjectCreateDefaults("comic_drama")).toEqual({
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      aspectSet: ["9:16"],
      localeSet: ["en"],
      promoPurpose: "ua_creative",
    });
  });

  it("returns independent selection arrays for each form state", () => {
    const first = getProjectCreateDefaults("game_promo");
    const second = getProjectCreateDefaults("game_promo");

    expect(first.aspectSet).not.toBe(second.aspectSet);
    expect(first.localeSet).not.toBe(second.localeSet);
  });
});

describe("project creation i18n", () => {
  it("defines the game promo form labels and locale labels in every dictionary", () => {
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.promoPlanClipCount).toBeTruthy();
      expect(dictionary.promoDefaultClipDuration).toBeTruthy();
      expect(dictionary.promoDefaultAspectSet).toBeTruthy();
      expect(dictionary.promoDefaultLocales).toBeTruthy();
      expect(dictionary.promoLocale_zh).toBeTruthy();
      expect(dictionary.promoLocale_en).toBeTruthy();
    }
  });

  it("defines the project-search labels (D-008 intent) in every dictionary", () => {
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.projectsSearchPlaceholder).toBeTruthy();
      expect(dictionary.projectsSearchEmpty).toBeTruthy();
    }
  });
});

describe("project card genre label (D-007)", () => {
  const en = DICTIONARIES.en;
  const zh = DICTIONARIES.zh;

  it("localizes known genre ids and falls back to the raw value", () => {
    expect(projectGenreLabel("urban_workplace_drama", en)).toBe("Urban Workplace Drama");
    expect(projectGenreLabel("urban_workplace_drama", zh)).toBe("都市职场");
    expect(projectGenreLabel("custom genre", en)).toBe("custom genre");
    expect(projectGenreLabel("", en)).toBe("—");
  });
});

describe("empty-state entry (D-008)", () => {
  it("hides the header New project button while the list is empty", () => {
    expect(showHeaderNewProject(0)).toBe(false);
    expect(showHeaderNewProject(3)).toBe(true);
    // 列表还没加载出来时保留入口，避免加载期闪烁
    expect(showHeaderNewProject(undefined)).toBe(true);
  });
});

describe("narrow-screen drawer (D-034)", () => {
  it("hosts the sidebar in SidebarDrawer", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("<SidebarDrawer");
  });
});

describe("project card episode count unit (F-093)", () => {
  it("renders a counted phrase instead of number + unit-name", () => {
    expect(projectEpisodeCountLabel(20, DICTIONARIES.en)).toBe("20 episodes");
    expect(projectEpisodeCountLabel(20, DICTIONARIES.zh)).toBe("20 集");
    expect(projectEpisodeCountLabel(20, DICTIONARIES.ja)).toBe("20 話");
  });
});

describe("template card graph size (F-093)", () => {
  it("is localized in every dictionary", () => {
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.zh)).toBe("12 个对象 · 8 个节点");
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.ja)).toBe("12 オブジェクト · 8 ノード");
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.en)).toBe("12 objects · 8 nodes");
  });

  it("no longer hardcodes the English words in the card", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).not.toContain("objects ·");
  });
});

describe("narrow-screen header button (F-093)", () => {
  it("collapses the header New project label on narrow viewports but keeps an aria-label", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    const start = source.indexOf("showHeaderNewProject(projects.data");
    const block = source.slice(start, start + 900);
    expect(block).toContain("aria-label={t.newProject}");
    expect(block).toContain("hidden sm:inline");
  });
});

describe("narrow-screen header overflow (F-103)", () => {
  it("collapses the back-to-creation link to an icon below sm so the header fits 390px", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    const start = source.indexOf("D-001：项目列表不再是应用入口");
    const block = source.slice(start, source.indexOf("t.logout", start));
    expect(block).toContain("aria-label={t.creationHomeBackToCreate}");
    expect(block).toContain("<Home");
    expect(block).toContain("hidden sm:inline");
  });
});

describe("project archive import, export and duplicate (D-1113)", () => {
  it("defines all project import, export, and clone keys in every dictionary", () => {
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.projectImport).toBeTruthy();
      expect(dictionary.projectImportUploading).toBeTruthy();
      expect(dictionary.projectImportCancel).toBeTruthy();
      expect(dictionary.projectImportResume).toBeTruthy();
      expect(dictionary.projectImporting).toBeTruthy();
      expect(dictionary.projectImportFailed).toBeTruthy();
      expect(dictionary.projectImportViewTask).toBeTruthy();
      expect(dictionary.projectExportArchive).toBeTruthy();
      expect(dictionary.projectExportTitle).toBeTruthy();
      expect(dictionary.projectExportSummary).toBeTruthy();
      expect(dictionary.projectExportMissing).toBeTruthy();
      expect(dictionary.archiveTooLarge).toBeTruthy();
      expect(dictionary.projectExportDownload).toBeTruthy();
      expect(dictionary.projectDuplicate).toBeTruthy();
      expect(dictionary.projectDuplicateConfirm).toBeTruthy();
      expect(dictionary.projectCloneDefaultName).toBeTruthy();
      expect(dictionary.diagnosticCode_archive_invalid).toBeTruthy();
      expect(dictionary.diagnosticCode_archive_too_large).toBeTruthy();
    }
  });

  it("wires project archive upload and export dialog in page.tsx", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("ProjectArchiveExportDialog");
    expect(source).toContain("uploadProjectArchive");
    expect(source).toContain("projectImport");
    expect(source).toContain("projectExportArchive");
    expect(source).toContain("projectDuplicate");
  });

  it("handles importing and failed card states in page.tsx", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("importing");
    expect(source).toContain("projectImportFailed");
    expect(source).toContain("projectImportViewTask");
    expect(source).toContain("/tasks");
  });
});

describe("ProjectArchiveExportDialog (D-1110, D-1113)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders preview summary and enables download", async () => {
    vi.mocked(api).mockResolvedValueOnce({
      tables: 12,
      media: { count: 5, bytes: 1048576, missing: 0 },
      chunks: 2,
      limits: { maxBytes: 104857600, maxEntries: 1000 },
      overLimit: false,
    });

    const view = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ProjectArchiveExportDialog, {
          project: { id: "p1", name: "My Project" },
          open: true,
          onClose: vi.fn(),
        }),
      ),
    );

    await waitFor(() => {
      expect(view.container.textContent).toContain("12 tables · 5 media files · 1.0 MB");
      const downloadBtn = view.getByRole("button", {
        name: "Download package",
      }) as HTMLButtonElement;
      expect(downloadBtn.disabled).toBe(false);
    });
  });

  it("disables download and shows archiveTooLarge warning when over limit", async () => {
    vi.mocked(api).mockResolvedValueOnce({
      tables: 50,
      media: { count: 500, bytes: 9000000000, missing: 2 },
      chunks: 200,
      limits: { maxBytes: 8589934592, maxEntries: 20000 },
      overLimit: true,
    });

    const view = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ProjectArchiveExportDialog, {
          project: { id: "p1", name: "Large Project" },
          open: true,
          onClose: vi.fn(),
        }),
      ),
    );

    await waitFor(() => {
      expect(view.container.textContent).toContain("exceeds the size limit");
      expect(view.container.textContent).toContain("2 missing media files will be omitted");
      const downloadBtn = view.getByRole("button", {
        name: "Download package",
      }) as HTMLButtonElement;
      expect(downloadBtn.disabled).toBe(true);
    });
  });
});

describe("uploadProjectArchive client (D-1113)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("completes chunked upload and commits", async () => {
    vi.mocked(api)
      .mockResolvedValueOnce({ uploadId: "up_1", chunkBytes: 10, chunkCount: 2 })
      .mockResolvedValueOnce({ received: [], byteLength: 20 })
      .mockResolvedValueOnce({ projectId: "prj_new", taskId: "tsk_import" });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({}),
    });
    globalThis.fetch = fetchMock;

    const file = new File(["01234567890123456789"], "archive.zip", { type: "application/zip" });
    const onProgress = vi.fn();

    const result = await uploadProjectArchive({
      file,
      onProgress,
    });

    expect(result).toEqual({ projectId: "prj_new", taskId: "tsk_import" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenLastCalledWith(100);
  });
});
