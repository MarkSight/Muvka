/**
 * 书稿导入预览组件契约（D-606）：摘要、分章依据、警告、编码选择，以及低置信编码未确认前禁用导入。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { createDraft } from "@/lib/manuscriptImportDraft";
import type { ManuscriptImportPreview as Preview } from "@muvka/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const harness = vi.hoisted(() => ({ locale: "en" as "en" | "zh" | "ja" }));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import { api } from "@/lib/api";
import { DOCUMENT_MAX_BYTES } from "@muvka/shared";
import { ManuscriptImportPanel } from "./ManuscriptImportPanel";
import { ManuscriptImportPreview } from "./ManuscriptImportPreview";

const apiMock = vi.mocked(api);

beforeEach(() => apiMock.mockReset());

afterEach(() => cleanup());

const basePreview: Preview = {
  format: "epub",
  fileName: "book.epub",
  sourceSha256: "a".repeat(64),
  metadata: { title: "Book" },
  encoding: null,
  segments: [
    {
      key: "s0",
      role: "front_matter",
      title: "Preface",
      content: "front",
      charCount: 5,
      origin: "toc",
    },
    {
      key: "s1",
      role: "chapter",
      title: "Chapter 1",
      content: "alpha\n\nbeta\n\ngamma",
      charCount: 18,
      origin: "toc",
    },
    {
      key: "s2",
      role: "chapter",
      title: "Chapter 2",
      content: "delta",
      charCount: 5,
      origin: "toc",
    },
  ],
  totals: { chapters: 2, chars: 23 },
  warnings: [{ code: "pages_without_text", detail: { pages: [3, 7] } }],
};

function renderPreview(
  preview: Preview,
  over: Partial<Parameters<typeof ManuscriptImportPreview>[0]> = {},
) {
  const props = {
    preview,
    draft: createDraft(preview),
    onDraftChange: vi.fn(),
    title: "Book",
    onTitleChange: vi.fn(),
    encodingConfirmed: false,
    onChooseEncoding: vi.fn(),
    onConfirm: vi.fn(),
    onReset: vi.fn(),
    pending: false,
    errorText: null,
    ...over,
  };
  render(<ManuscriptImportPreview {...props} />);
  return props;
}

describe("ManuscriptImportPreview", () => {
  it.each(["en", "zh", "ja"] as const)("renders summary, origin and warnings in %s", (locale) => {
    harness.locale = locale;
    const t = DICTIONARIES[locale as Locale];
    renderPreview(basePreview);
    expect(
      screen.getByText(t.manuscriptSummary.replace("{chapters}", "2").replace("{chars}", "23")),
    ).toBeInTheDocument();
    expect(screen.getByText(t.manuscriptOrigin_toc)).toBeInTheDocument();
    expect(
      screen.getByText(t.manuscriptWarning_pages_without_text.replace("{pages}", "3, 7")),
    ).toBeInTheDocument();
    expect(screen.getByText(t.manuscriptFrontMatter)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: t.manuscriptImportCount.replace("{count}", "2") }),
    ).toBeEnabled();
  });

  it("disables import until a low-confidence encoding is chosen and lists samples", () => {
    harness.locale = "en";
    const t = DICTIONARIES.en;
    const low: Preview = {
      ...basePreview,
      format: "text",
      encoding: {
        name: "gb18030",
        confidence: "low",
        alternatives: [{ name: "big5", sample: "SAMPLE-BIG5" }],
      },
    };
    const onChooseEncoding = vi.fn();
    renderPreview(low, { onChooseEncoding });
    const confirm = screen.getByRole("button", {
      name: t.manuscriptImportCount.replace("{count}", "2"),
    });
    expect(confirm).toBeDisabled();
    expect(screen.getByText("SAMPLE-BIG5")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: t.manuscriptEncodingUse.replace("{encoding}", "big5") }),
    );
    expect(onChooseEncoding).toHaveBeenCalledWith("big5");
    cleanup();
    renderPreview(low, { encodingConfirmed: true });
    expect(
      screen.getByRole("button", { name: t.manuscriptImportCount.replace("{count}", "2") }),
    ).toBeEnabled();
  });

  it("shows the selected chapter paragraphs and emits draft edits", () => {
    harness.locale = "en";
    const t = DICTIONARIES.en;
    const props = renderPreview(basePreview);
    fireEvent.click(screen.getByRole("button", { name: /Chapter 1/ }));
    const body = screen.getByTestId("manuscript-chapter-body");
    expect(within(body).getByText("beta")).toBeInTheDocument();
    // 三段之间有两个拆分点；点第二个：在 gamma 之前拆
    const splits = within(body).getAllByRole("button", { name: t.manuscriptSplitHere });
    expect(splits).toHaveLength(2);
    fireEvent.click(splits[1] as HTMLElement);
    expect(props.onDraftChange).toHaveBeenCalledTimes(1);
    const split = vi.mocked(props.onDraftChange).mock.calls[0]?.[0];
    expect(split.chapters.map((chapter: { title: string }) => chapter.title)).toEqual([
      "Preface",
      "Chapter 1",
      "gamma",
      "Chapter 2",
    ]);
    fireEvent.click(
      screen.getAllByRole("button", { name: t.manuscriptMergeNext })[0] as HTMLElement,
    );
    expect(props.onDraftChange).toHaveBeenCalledTimes(2);
    fireEvent.click(
      screen.getAllByRole("checkbox", { name: t.manuscriptChapterInclude })[0] as HTMLElement,
    );
    expect(vi.mocked(props.onDraftChange).mock.calls[2]?.[0].chapters[0].included).toBe(true);
    fireEvent.change(
      screen.getAllByRole("textbox", { name: t.manuscriptChapterTitle })[1] as HTMLElement,
      {
        target: { value: "Renamed" },
      },
    );
    expect(vi.mocked(props.onDraftChange).mock.calls[3]?.[0].chapters[1].title).toBe("Renamed");
  });

  it("confirms through the import button and shows an error text", () => {
    harness.locale = "en";
    const t = DICTIONARIES.en;
    const props = renderPreview(basePreview, { errorText: "boom" });
    expect(screen.getByRole("alert")).toHaveTextContent("boom");
    fireEvent.click(
      screen.getByRole("button", { name: t.manuscriptImportCount.replace("{count}", "2") }),
    );
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("ManuscriptImportPanel", () => {
  it("uploads a file, retries the same file with an encoding, and cancels the pending preview", async () => {
    harness.locale = "en";
    const t = DICTIONARIES.en;
    const low: Preview = {
      ...basePreview,
      format: "text",
      encoding: {
        name: "gb18030",
        confidence: "low",
        alternatives: [{ name: "big5", sample: "SAMPLE-BIG5" }],
      },
    };
    apiMock.mockResolvedValueOnce(low).mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    render(<ManuscriptImportPanel projectId="p1" onImported={vi.fn()} />);
    const file = new File(["text"], "book.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("manuscript-file-input"), { target: { files: [file] } });
    await screen.findByText("SAMPLE-BIG5");
    expect(apiMock.mock.calls[0]?.[0]).toBe("/api/projects/p1/novel/import-preview");
    const first = apiMock.mock.calls[0]?.[1]?.body as FormData;
    expect(first.get("file")).toBe(file);
    expect(first.get("encoding")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: t.manuscriptEncodingUse.replace("{encoding}", "big5") }),
    );
    const second = apiMock.mock.calls[1]?.[1]?.body as FormData;
    expect(second.get("file")).toBe(file);
    expect(second.get("encoding")).toBe("big5");
    const signal = apiMock.mock.calls[1]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: t.manuscriptChooseAnother }));
    expect(signal?.aborted).toBe(true);
    expect(screen.getByTestId("manuscript-import-panel")).toBeInTheDocument();
  });

  it("rejects an oversized file before uploading", () => {
    harness.locale = "en";
    render(<ManuscriptImportPanel projectId="p1" onImported={vi.fn()} />);
    const big = new File(["x"], "huge.txt", { type: "text/plain" });
    Object.defineProperty(big, "size", { value: DOCUMENT_MAX_BYTES + 1 });
    fireEvent.change(screen.getByTestId("manuscript-file-input"), { target: { files: [big] } });
    expect(screen.getByRole("alert")).toHaveTextContent("huge.txt is larger than 30 MB");
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("previews pasted text and confirms exactly the included chapters", async () => {
    harness.locale = "en";
    const t = DICTIONARIES.en;
    const onImported = vi.fn();
    apiMock.mockResolvedValueOnce(basePreview).mockResolvedValueOnce({ novel: {} });
    render(<ManuscriptImportPanel projectId="p1" onImported={onImported} />);
    fireEvent.change(screen.getByPlaceholderText(t.pasteNovel), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: t.manuscriptPreviewAction }));
    const confirm = await screen.findByRole("button", {
      name: t.manuscriptImportCount.replace("{count}", "2"),
    });
    expect(apiMock.mock.calls[0]?.[0]).toBe("/api/projects/p1/novel/import-preview");
    expect(apiMock.mock.calls[0]?.[1]).toMatchObject({ json: { text: "hello" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
    expect(apiMock.mock.calls[1]?.[0]).toBe("/api/projects/p1/novel");
    expect(apiMock.mock.calls[1]?.[1]).toMatchObject({
      json: {
        mode: "import",
        title: "Book",
        chapters: [
          { title: "Chapter 1", content: "alpha\n\nbeta\n\ngamma" },
          { title: "Chapter 2", content: "delta" },
        ],
      },
    });
  });

  it("shows the translated error for a scanned PDF", async () => {
    harness.locale = "zh";
    const t = DICTIONARIES.zh;
    apiMock.mockRejectedValueOnce(new Error("document_no_text_layer"));
    render(<ManuscriptImportPanel projectId="p1" onImported={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(t.pasteNovel), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: t.manuscriptPreviewAction }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      t.diagnosticCode_document_no_text_layer,
    );
  });
});
