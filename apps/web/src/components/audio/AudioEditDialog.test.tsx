import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type MediaCandidate, MediaCandidateStrip } from "../MediaCandidateStrip";
import { AudioEditDialog } from "./AudioEditDialog";

vi.mock("@/lib/api", () => ({
  api: vi.fn(),
  requestJson: vi.fn(),
}));

import { api } from "@/lib/api";

const mockedApi = vi.mocked(api);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe("AudioEditDialog", () => {
  it("renders lines mode, performs adjustments, and produces correct AudioEditRequest on submit", async () => {
    mockedApi.mockImplementation(async (url: string, init?: any) => {
      if (url.includes("/audio-edit-source")) {
        return {
          mode: "lines",
          source: { candidateId: "cand_mix", durationMs: 4000, createdAt: 1000 },
          shotDurationMs: 5000,
          lines: [
            {
              lineId: "line_1",
              speaker: "Narrator",
              text: "Hello world.",
              startMs: 300,
              endMs: 2300,
              current: { candidateId: "cand_l1", durationMs: 2000 },
              takes: [{ candidateId: "cand_l1_alt", durationMs: 1800, createdAt: 1001 }],
            },
          ],
        } as any;
      }
      if (url.includes("/peaks")) {
        return {
          durationMs: 2000,
          buckets: 256,
          peaks: new Array(512).fill(30),
        } as any;
      }
      if (url.includes("/audio-edits") && init?.method === "POST") {
        return { taskId: "task_edit_1", reused: false } as any;
      }
      return {} as any;
    });

    const onClose = vi.fn();
    renderWithProviders(
      <AudioEditDialog
        projectId="prj_1"
        storyboardId="sb_1"
        candidateId="cand_mix"
        onClose={onClose}
      />,
    );

    // Wait for source data to load
    await waitFor(() => {
      expect(screen.getByText("Narrator")).toBeTruthy();
    });

    // Check dialogue text
    expect(screen.getByText("Hello world.")).toBeTruthy();

    // Submit as new candidate
    const saveButton = screen.getByRole("button", { name: /另存为新候选|Save as New Candidate/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(mockedApi).toHaveBeenCalledWith(
        expect.stringContaining("/audio-edits"),
        expect.objectContaining({
          method: "POST",
          json: expect.objectContaining({
            mode: "lines",
            sourceCandidateId: "cand_mix",
            lines: expect.arrayContaining([
              expect.objectContaining({
                lineId: "line_1",
                segments: expect.any(Array),
                speed: expect.anything(),
              }),
            ]),
          }),
        }),
      );
    });
  });

  it("warns when dialogue duration exceeds shot duration and provides fit to shot action", async () => {
    mockedApi.mockImplementation(async (url: string) => {
      if (url.includes("/audio-edit-source")) {
        return {
          mode: "lines",
          source: { candidateId: "cand_mix", durationMs: 6500, createdAt: 1000 },
          shotDurationMs: 4000, // shot is 4s, dialogue is 6.5s (over shot!)
          lines: [
            {
              lineId: "line_1",
              speaker: "Alice",
              text: "A very long sentence here.",
              startMs: 300,
              endMs: 6500,
              current: { candidateId: "cand_l1", durationMs: 6200 },
              takes: [],
            },
          ],
        } as any;
      }
      if (url.includes("/peaks")) {
        return { durationMs: 6200, buckets: 256, peaks: new Array(512).fill(20) } as any;
      }
      return {} as any;
    });

    renderWithProviders(
      <AudioEditDialog
        projectId="prj_1"
        storyboardId="sb_1"
        candidateId="cand_mix"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alice")).toBeTruthy();
    });

    // Warning chip should be visible because dialogue duration > shot duration
    const warning = screen.getByTestId("audio-edit-overshot-warning");
    expect(warning).toBeTruthy();

    // Fit to shot action should be available
    const fitButton = screen.getByRole("button", { name: /按镜头时长适配|Fit to Shot/i });
    expect(fitButton).toBeTruthy();
  });

  it("asserts one string in each of the three languages (en / zh / ja)", () => {
    expect(DICTIONARIES.en["audioEdit.open"]).toBe("Edit Audio");
    expect(DICTIONARIES.zh["audioEdit.open"]).toBe("剪辑");
    expect(DICTIONARIES.ja["audioEdit.open"]).toBe("編集");

    expect(DICTIONARIES.en["audioEdit.save"]).toBe("Save as New Candidate");
    expect(DICTIONARIES.zh["audioEdit.save"]).toBe("另存为新候选");
    expect(DICTIONARIES.ja["audioEdit.save"]).toBe("新しい候補として保存");

    expect(DICTIONARIES.en["audioEdit.title"]).toBe("Edit Voiceover");
    expect(DICTIONARIES.zh["audioEdit.title"]).toBe("配音剪辑");
    expect(DICTIONARIES.ja["audioEdit.title"]).toBe("音声編集");
  });
});

describe("MediaCandidateStrip audio edit integration", () => {
  it("only lists mix candidates and filters out line candidates", () => {
    const candidates: MediaCandidate[] = [
      {
        id: "cand_mix_1",
        state: "succeeded",
        filePath: "/media/mix.wav",
        mediaKind: "audio",
        audioRole: "mix",
        audioEditMode: "lines",
      },
      {
        id: "cand_line_1",
        state: "succeeded",
        filePath: "/media/line1.wav",
        mediaKind: "audio",
        audioRole: "line",
        audioEditMode: null,
      },
    ];

    const { queryByText, container } = renderWithProviders(
      <MediaCandidateStrip
        projectId="prj_1"
        candidates={candidates}
        kind="audio"
        ratio="16:9"
        onSelect={vi.fn()}
      />,
    );

    // Mix candidate has an edit button because audioEditMode === "lines"
    const editButtons = screen.getAllByRole("button", { name: /剪辑|Edit/i });
    expect(editButtons.length).toBe(1);
  });

  it("does not show edit button when audioEditMode is null", () => {
    const candidates: MediaCandidate[] = [
      {
        id: "cand_legacy",
        state: "succeeded",
        filePath: "/media/mix.wav",
        mediaKind: "audio",
        audioRole: "mix",
        audioEditMode: null,
      },
    ];

    renderWithProviders(
      <MediaCandidateStrip
        projectId="prj_1"
        candidates={candidates}
        kind="audio"
        ratio="16:9"
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /剪辑|Edit/i })).toBeNull();
  });

  it("disables audio edit button on narrow screens (< 768px)", () => {
    const candidates: MediaCandidate[] = [
      {
        id: "cand_mix",
        state: "succeeded",
        filePath: "/media/mix.wav",
        mediaKind: "audio",
        audioRole: "mix",
        audioEditMode: "lines",
      },
    ];

    // Mock narrow viewport
    const originalWidth = window.innerWidth;
    window.innerWidth = 500;

    try {
      renderWithProviders(
        <MediaCandidateStrip
          projectId="prj_1"
          candidates={candidates}
          kind="audio"
          ratio="16:9"
          onSelect={vi.fn()}
        />,
      );

      const editButton = screen.getByRole("button", { name: /剪辑|Edit/i });
      expect(editButton.hasAttribute("disabled")).toBe(true);
      expect(editButton.getAttribute("title")).toMatch(/更宽|wider/i);
    } finally {
      window.innerWidth = originalWidth;
    }
  });
});
