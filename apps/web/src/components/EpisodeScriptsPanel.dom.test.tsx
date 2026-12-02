// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { EpisodeScriptsPanel, type EpisodeFull } from "./EpisodeScriptsPanel";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/CreativeDocumentGenerateButton", () => ({
  CreativeDocumentGenerateButton: ({ label }: { label: string }) => <button>{label}</button>,
}));

const apiMock = vi.mocked(api);
let episodes: EpisodeFull[];
let revision: number;
function episode(id: string, number: number, name: string, content: string): EpisodeFull {
  return { id, episode: number, name, content, extractState: "idle", errorReason: null, version: 1, updatedAt: 0 };
}

beforeEach(() => {
  episodes = [episode("e1", 1, "Opening", "The bell rings."), episode("e2", 2, "Arrival", "The boat arrives.")];
  revision = 1;
  apiMock.mockReset();
  apiMock.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/episodes")) return { episodes } as never;
    if (path.includes("/revisions")) {
      if (init?.method === "POST") {
        episodes[0] = { ...episodes[0]!, version: 2, content: "The original scene returns." };
        revision = 2;
      }
      return {
        version: revision,
        revisions: [{ id: "old", version: 1, note: "Before the rewrite", named: true, createdAt: 0 }],
        retention: { automaticLimit: 10 },
        nextCursor: null,
        diff: null,
      } as never;
    }
    const row = episodes.find(({ id }) => path.endsWith(`/episodes/${id}`));
    if (!row) return { projects: [], tasks: [] } as never;
    if (init?.method === "PUT") {
      const json = init.json as { expectedVersion: number; name: string; content: string };
      if (row.version !== json.expectedVersion) throw new Error("version_conflict");
      const saved = { ...row, content: json.content, name: json.name, version: row.version + 1 };
      episodes = episodes.map((current) => current.id === row.id ? saved : current);
      return { episode: saved } as never;
    }
    return { episode: row } as never;
  });
});

afterEach(cleanup);

function open(requestedEpisodeId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onFocusEpisode = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <EpisodeScriptsPanel projectId="p1" requestedEpisodeId={requestedEpisodeId} onFocusEpisode={onFocusEpisode} />
    </QueryClientProvider>,
  );
  return { client, onFocusEpisode };
}

describe("episode writing desk", () => {
  it("opens the requested story immediately and keeps a title and body draft when a switch is canceled", async () => {
    const { onFocusEpisode } = open("e2");
    await screen.findByText("The boat arrives.");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByPlaceholderText("Episode title"), { target: { value: "Draft title" } });
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "Draft body" } });
    const select = screen.getByRole("combobox", { name: "Episode" });
    fireEvent.change(select, { target: { value: "e1" } });
    fireEvent.click(within(await screen.findByRole("dialog")).getAllByRole("button", { name: "Cancel" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByPlaceholderText("Episode title")).toHaveProperty("value", "Draft title");
    expect(document.querySelector("textarea")).toHaveProperty("value", "Draft body");
    expect(onFocusEpisode).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "e1" } });
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }));
    await screen.findByText("The bell rings.");
    expect(onFocusEpisode).toHaveBeenCalledWith("e1");
  });

  it("preserves the draft when remote content changes and saves only after a conflict retry", async () => {
    const { client } = open();
    await screen.findByText("The bell rings.");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "My working draft." } });
    episodes[0] = { ...episodes[0]!, version: 2, content: "New remote content." };
    await act(() => client.invalidateQueries({ queryKey: ["episode", "p1", "e1"] }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(false));
    expect(document.querySelector("textarea")).toHaveProperty("value", "My working draft.");
    expect(episodes[0]?.content).toBe("New remote content.");
    await waitFor(() => expect(client.isFetching({ queryKey: ["episode", "p1", "e1"] })).toBe(0));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog");
    expect(episodes[0]?.content).toBe("New remote content.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("My working draft.");
    expect(episodes[0]?.version).toBe(3);
  });

  it("opens revision history and refreshes the reader after confirming a restore", async () => {
    open();
    await screen.findByText("The bell rings.");
    fireEvent.click(screen.getByText("Episode revision history", { selector: "summary" }));
    await screen.findByRole("button", { name: /^Before the rewrite/ });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    await screen.findByText("The original scene returns.");
    expect(screen.queryByText("The bell rings.")).toBeNull();
  });
});
