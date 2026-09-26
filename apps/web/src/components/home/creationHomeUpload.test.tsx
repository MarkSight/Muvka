/**
 * F-015 shell wiring (DOM): the composer's upload entry really posts through the
 * scope-aware client command and lands the stored version as a draft reference.
 *
 * The shell owns the transport (`uploadCreationAssets` → `POST
 * /api/creation/assets/upload` with the draft scope); the composer only reports
 * the picked files. Both halves are observed here through a real mount.
 */

import { FeedbackProvider } from "@/components/feedback/FeedbackProvider";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { CreationHomeShell } from "./CreationHomeShell";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const uploadCreationAssets = vi.fn();
const triggerMediaVersionDownload = vi.fn();
vi.mock("@/lib/client/creationHomeClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/creationHomeClient")>();
  return {
    ...actual,
    uploadCreationAssets: (...args: unknown[]) => uploadCreationAssets(...args),
    triggerMediaVersionDownload: (...args: unknown[]) => triggerMediaVersionDownload(...args),
  };
});

const apiMock = vi.fn();
const requestJsonMock = vi.fn();
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  requestJson: (...args: unknown[]) => requestJsonMock(...args),
}));

const USER = {
  id: "usr_1",
  name: "Mark",
  locale: "en",
  role: "user",
  canPreview: false,
  preview: false,
};

function renderShell(initialActiveThreadId?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <FeedbackProvider>
          <CreationHomeShell initialTier="desktop" initialActiveThreadId={initialActiveThreadId} />
        </FeedbackProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const THREAD = {
  id: "thr_1",
  title: "Lighthouse",
  scopeKind: "private" as const,
  projectId: null,
  lastSubmittedAt: 1,
  deletedAt: 0,
  favorite: false,
};

const READY_OUTPUT = {
  id: "out_1",
  requestId: "req_1",
  ordinal: 0,
  state: "ready",
  hasNativeAudio: false,
  lateResult: false,
  mediaVersionId: "mv_1",
  errorReason: null,
  width: 1080,
  height: 1920,
  durationMs: 4000,
  mediaKind: "video",
};

beforeEach(() => {
  useFeedbackStore.getState().reset();
  uploadCreationAssets.mockReset();
  triggerMediaVersionDownload.mockReset();
  apiMock.mockReset();
  requestJsonMock.mockReset();
  requestJsonMock.mockImplementation((url: string) => {
    if (url === "/api/generations/catalog") {
      return Promise.resolve({ ok: true, data: { models: localCatalogFixture() } });
    }
    if (typeof url === "string" && url.includes("requests=1")) {
      return Promise.resolve({
        ok: true,
        data: {
          thread: THREAD,
          requests: {
            items: [
              {
                id: "req_1",
                state: "succeeded",
                modality: "video",
                promptText: "a lighthouse in the storm",
                createdAt: 1,
                parentRequestId: null,
                operation: null,
                outputs: [READY_OUTPUT],
              },
            ],
            nextCursor: null,
          },
        },
      });
    }
    // The shell's asset drawer query fires alongside upload wiring even when
    // this suite never opens the drawer; give it a well-formed empty page.
    if (typeof url === "string" && url.startsWith("/api/creation/assets?")) {
      return Promise.resolve({ ok: true, data: { items: [], nextCursor: null } });
    }
    return Promise.resolve({ ok: true, data: {} });
  });
  apiMock.mockImplementation((path: string) => {
    if (typeof path === "string" && path.startsWith("/api/creation/threads")) {
      return Promise.resolve({ items: [THREAD], nextCursor: null });
    }
    if (path === "/api/projects") return Promise.resolve({ projects: [] });
    // ConnectionStatusLight lives in the shell's status slot; a missing
    // `connections` map would crash the tree instead of testing uploads.
    if (typeof path === "string" && path.startsWith("/api/status/connections")) {
      return Promise.resolve({ connections: {} });
    }
    if (typeof path === "string" && path.endsWith("/tasks")) {
      return Promise.resolve({ tasks: [] });
    }
    return Promise.resolve({});
  });
  vi.stubGlobal("fetch", (url: string) => {
    if (url === "/api/auth/me") {
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ user: USER }) });
    }
    return Promise.resolve({ status: 200, ok: true, json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CreationHomeShell scope-aware upload (F-015)", () => {
  it("posts the picked files with the private draft scope and appends the stored version as a reference", async () => {
    uploadCreationAssets.mockResolvedValue([
      {
        id: "mv_up_1",
        name: "poster.png",
        size: 3,
        type: "image/png",
        mediaKind: "image",
        reused: false,
      },
    ]);
    const { container } = renderShell();
    // The catalog boots the draft onto the local H3 family first.
    await waitFor(() =>
      expect(container.querySelector('[data-chip="model"] button')).not.toBeNull(),
    );

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    const file = new File([new Uint8Array([1, 2, 3])], "poster.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(uploadCreationAssets).toHaveBeenCalledTimes(1));
    expect(uploadCreationAssets.mock.calls[0]?.[0]).toEqual({
      scope: { kind: "private" },
      files: [file],
    });
    // The stored version becomes a draft reference (picker dedupe/role rules);
    // 20260925: the picked file name is the asset label — the reference
    // thumbnail carries it in its alt/title, the mention menu in its option.
    await waitFor(() =>
      expect(container.querySelector('[data-reference-tray="true"]')).not.toBeNull(),
    );
    const thumb = container.querySelector('[data-reference-thumb="true"] img');
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute("alt")).toContain("poster.png");
    expect(container.querySelector('[data-reference-role="reference_image"]')).not.toBeNull();
    // No error feedback for a clean upload.
    expect(useFeedbackStore.getState().visible).toHaveLength(0);
  });

  it("reports a per-file rejection through the Feedback owner and keeps the draft", async () => {
    uploadCreationAssets.mockResolvedValue([{ error: "file_too_large", name: "huge.mp4" }]);
    const { container } = renderShell();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "huge.mp4", { type: "video/mp4" })] },
    });

    await waitFor(() => expect(useFeedbackStore.getState().visible).toHaveLength(1));
    expect(useFeedbackStore.getState().visible[0]).toMatchObject({
      tone: "error",
      message: "Could not upload huge.mp4.",
      mergeKey: "creation-upload",
    });
    expect(container.querySelector('[data-reference-tray="true"]')).toBeNull();
  });

  it("reports a whole-request failure through the Feedback owner", async () => {
    uploadCreationAssets.mockRejectedValue(new Error("upload_failed_413"));
    const { container } = renderShell();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(useFeedbackStore.getState().visible).toHaveLength(1));
    expect(useFeedbackStore.getState().visible[0]).toMatchObject({
      tone: "error",
      mergeKey: "creation-upload",
    });
  });
});

/**
 * F-017: the home surface wires the shared download command and lets the
 * candidate card explain the actions it does not wire (archive).
 */
describe("CreationHomeShell candidate download (F-017)", () => {
  it("downloads a ready candidate through the authorized media entry", async () => {
    const { container } = renderShell("thr_1");

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-action="download"]')).not.toBeNull(),
    );
    const download = container.querySelector<HTMLButtonElement>(
      '[data-candidate-action="download"]',
    );
    if (!download) throw new Error("download action missing");
    expect(download.disabled).toBe(false);
    expect(download).toHaveAttribute("data-candidate-action-wired", "true");
    fireEvent.click(download);

    expect(triggerMediaVersionDownload).toHaveBeenCalledWith("mv_1", "video-1-mv_1");
  });

  it("wires the archive action to open the asset inspector on that version", async () => {
    const { container } = renderShell("thr_1");

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-action="archive"]')).not.toBeNull(),
    );
    const archive = container.querySelector<HTMLButtonElement>('[data-candidate-action="archive"]');
    if (!archive) throw new Error("archive action missing");
    expect(archive.disabled).toBe(false);
    expect(archive).toHaveAttribute("data-candidate-action-wired", "true");
    fireEvent.click(archive);

    // The candidate's own archive quick action lands in the restored asset
    // inspector drawer, focused on this version (T037).
    await waitFor(() =>
      expect(container.querySelector('aside[aria-label="Asset inspector"]')).toHaveAttribute(
        "aria-hidden",
        "false",
      ),
    );
  });
});
