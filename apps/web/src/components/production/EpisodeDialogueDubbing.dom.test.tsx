// @vitest-environment jsdom
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithClient, stubFetch } from "../__fixtures__/voiceSoundFixtures";
import { EpisodeDialogueDubbing } from "./EpisodeDialogueDubbing";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.zh, locale: "zh" }) };
});

const t = DICTIONARIES.zh;
const board = (id: string, line: string, state = "idle", audioPath: string | null = null) => ({
  id,
  videoDesc: { dialogue: [{ speaker: "角色", line }] },
  audioState: state,
  audioPath,
});
const summary = /\/storyboards\?scriptEpisodeId=ep_1&view=summary$/;

function renderDubbing(onGoToAudio = vi.fn()) {
  renderWithClient(
    <EpisodeDialogueDubbing projectId="prj_1" episodeId="ep_1" onGoToAudio={onGoToAudio} />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("episode dialogue dubbing", () => {
  it("sends only missing dialogue in one request, then offers delivery without regenerating clips", async () => {
    const completed = board("already", "已生成", "succeeded", "already.wav");
    const silent = board("silent", " ");
    let rows = [completed, silent, board("missing-1", "你好"), board("missing-2", "再见")];
    const { calls } = stubFetch([
      { match: summary, respond: () => ({ json: { storyboards: rows } }) },
      {
        method: "POST",
        match: /\/storyboards\/tts$/,
        respond: () => {
          rows = [
            completed,
            silent,
            board("missing-1", "你好", "succeeded", "one.wav"),
            board("missing-2", "再见", "succeeded", "two.wav"),
          ];
          return { json: { taskIds: ["one", "two"] } };
        },
      },
    ]);
    renderDubbing();
    fireEvent.click(await screen.findByRole("button", { name: `${t.episodeDubbingAction} (2)` }));
    const dialog = await screen.findByRole("dialog");
    expect(calls.some((call) => call.url.endsWith("/tts"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: t.confirmAction }));
    const delivery = await screen.findByRole("link", { name: t.episodeDubbingDelivery });
    expect(delivery.getAttribute("href")).toBe("/p/prj_1/delivery");
    expect(calls.filter((call) => call.url.endsWith("/tts")).map((call) => call.json)).toEqual([
      { storyboardIds: ["missing-1", "missing-2"], onlyMissing: true },
    ]);
  });

  it("does not submit again while dubbing and links to voice setup", async () => {
    const { calls } = stubFetch([
      {
        match: summary,
        respond: () => ({
          json: { storyboards: [board("running", "你好", "generating"), board("next", "再见")] },
        }),
      },
    ]);
    const onGoToAudio = vi.fn();
    renderDubbing(onGoToAudio);
    const button = await screen.findByRole<HTMLButtonElement>("button", {
      name: `${t.episodeDubbingAction} (1)`,
    });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: t.episodeDubbingVoices }));
    expect(onGoToAudio).toHaveBeenCalledOnce();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("shows the episode's dubbing failure and lets the user retry", async () => {
    stubFetch([
      {
        match: summary,
        respond: () => ({
          json: {
            storyboards: [
              { ...board("failed", "你好", "failed"), audioError: "storyboard_no_dialogue" },
            ],
          },
        }),
      },
    ]);
    renderDubbing();
    expect(await screen.findByRole("listitem")).toBeTruthy();
    expect(screen.getByRole("button", { name: `${t.episodeDubbingAction} (1)` })).toBeTruthy();
  });
});
