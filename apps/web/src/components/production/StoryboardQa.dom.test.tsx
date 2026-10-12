/**
 * 成片质量警示（D-322）与角色设定板确认门（U2）的展示。
 *
 * 守护的契约：
 *   1. 分镜规划警示逐条给白话，点名镜号（集层面的警示写「整集」），空列表什么都不渲染；
 *   2. 设定板：没有设定图不显示；未确认给「确认」；已确认给「撤销确认」；确认后换了图给「已更新，需重新确认」；
 *      失败以白话展示；
 *   3. 首帧存疑（`keyframe_confirmation_required`）的失败原因按证据分三种白话（版式 / 复制 / 两者），
 *      不露原码与证据 JSON；
 *   4. 未确认角色在分镜引用处（`character_sheet_unconfirmed`）与台词放不下（`dialogue_overflow`）都有白话。
 */
import { CharacterSheetConfirmation } from "@/components/assets/CharacterSheetConfirmation";
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { polyfillDialog, renderWithClient, stubFetch } from "../__fixtures__/voiceSoundFixtures";
import { PlanFindingsList } from "./PlanFindingsList";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: dicts[state.locale], locale: state.locale, setLocale: () => {} }) };
});

const t = DICTIONARIES.en;

beforeEach(() => {
  state.locale = "en";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PlanFindingsList", () => {
  const labels = new Map([
    ["sb1", "3"],
    ["sb2", "4"],
  ]);

  it("没有警示：不渲染任何东西", () => {
    const { container } = renderWithClient(
      <PlanFindingsList findings={[]} shotLabelOf={(id) => labels.get(id) ?? null} />,
    );
    expect(container.textContent).toBe("");
  });

  it("逐条白话并点名镜号；集层面的警示写整集", () => {
    renderWithClient(
      <PlanFindingsList
        findings={[
          { code: "dialogue_overflow", shotIds: ["sb1"], detail: { needMs: 18000 } },
          { code: "static_run", shotIds: ["sb1", "sb2"], detail: { length: 2 } },
          { code: "script_density", shotIds: [], detail: {} },
        ]}
        shotLabelOf={(id) => labels.get(id) ?? null}
      />,
    );
    expect(screen.getByText(t.planFindingsTitle)).toBeTruthy();
    expect(screen.getByText(t.planFinding_dialogue_overflow)).toBeTruthy();
    expect(screen.getByText(t.planFinding_static_run)).toBeTruthy();
    expect(screen.getByText(t.planFinding_script_density)).toBeTruthy();
    expect(screen.getByText(t.planFindingShots.replace("{shots}", "3"))).toBeTruthy();
    expect(screen.getByText(t.planFindingShots.replace("{shots}", "3, 4"))).toBeTruthy();
    expect(screen.getByText(t.planFindingEpisode)).toBeTruthy();
    expect(document.body.textContent).not.toContain("dialogue_overflow");
  });

  it.each(["zh", "ja"] as const)("%s 界面文案本地化", (locale) => {
    state.locale = locale;
    renderWithClient(
      <PlanFindingsList
        findings={[{ code: "no_reverse_shot", shotIds: ["sb1"], detail: {} }]}
        shotLabelOf={() => "3"}
      />,
    );
    expect(screen.getByText(DICTIONARIES[locale].planFinding_no_reverse_shot)).toBeTruthy();
  });
});

describe("CharacterSheetConfirmation", () => {
  const base = {
    id: "ast_lin",
    generatedImagePath: "storage/images/sheet-1.png",
    referenceImagePath: null,
    sheetConfirmedImagePath: null,
  };

  it("没有设定图：什么都不显示", () => {
    stubFetch([]);
    const { container } = renderWithClient(
      <CharacterSheetConfirmation
        projectId="prj_1"
        asset={{ ...base, generatedImagePath: null }}
      />,
    );
    expect(container.textContent).toBe("");
  });

  it("未确认：提示分镜暂不能引用，并给确认按钮（POST）", async () => {
    const { calls } = stubFetch([
      {
        method: "POST",
        match: /\/assets\/ast_lin\/sheet-confirmation$/,
        respond: () => ({
          json: { sheet: { confirmed: true, imagePath: base.generatedImagePath } },
        }),
      },
    ]);
    renderWithClient(<CharacterSheetConfirmation projectId="prj_1" asset={base} />);
    expect(screen.getByText(t.sheetUnconfirmedStatus)).toBeTruthy();
    expect(screen.getByText(t.sheetUnconfirmedBlocksStoryboards)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.sheetConfirmAction }));
    await waitFor(() => expect(calls[0]?.method).toBe("POST"));
  });

  it("已确认：显示状态与撤销按钮（DELETE）", async () => {
    const { calls } = stubFetch([
      {
        method: "DELETE",
        match: /\/sheet-confirmation$/,
        respond: () => ({ json: { sheet: { confirmed: false, imagePath: null } } }),
      },
    ]);
    renderWithClient(
      <CharacterSheetConfirmation
        projectId="prj_1"
        asset={{ ...base, sheetConfirmedImagePath: base.generatedImagePath }}
      />,
    );
    expect(screen.getByText(t.sheetConfirmedStatus)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.sheetConfirmAction })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.sheetRevokeAction }));
    await waitFor(() => expect(calls[0]?.method).toBe("DELETE"));
  });

  it("确认后换了图：显示已更新需重新确认，给确认按钮", () => {
    stubFetch([]);
    renderWithClient(
      <CharacterSheetConfirmation
        projectId="prj_1"
        asset={{ ...base, sheetConfirmedImagePath: "storage/images/old-sheet.png" }}
      />,
    );
    expect(screen.getByText(t.sheetNeedsReconfirmStatus)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.sheetConfirmAction })).toBeTruthy();
  });

  it("确认失败：以白话展示错误", async () => {
    stubFetch([
      {
        method: "POST",
        match: /\/sheet-confirmation$/,
        respond: () => ({ status: 400, json: { error: "invalid_input" } }),
      },
    ]);
    renderWithClient(<CharacterSheetConfirmation projectId="prj_1" asset={base} />);
    fireEvent.click(screen.getByRole("button", { name: t.sheetConfirmAction }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.trim()).not.toBe("");
    expect(alert.textContent).not.toContain("invalid_input");
  });
});

describe("失败原因里的质量门证据", () => {
  const evidence = (suspicions: string) =>
    `keyframe_confirmation_required: ${suspicions} {"storyboardId":"sb1","splitPanels":2,"textBand":0.4,"copy":{"verdict":"copy_suspected","referenceId":"ref_0"}}`;

  it("首帧版式存疑 / 复制存疑 / 两者都存疑各有白话，且不露证据 JSON", () => {
    expect(diagnosticReasonText(evidence("layout_suspected"), t)).toBe(
      t.diagnosticCode_keyframe_confirmation_layout,
    );
    expect(diagnosticReasonText(evidence("copy_suspected"), t)).toBe(
      t.diagnosticCode_keyframe_confirmation_copy,
    );
    expect(diagnosticReasonText(evidence("layout_suspected+copy_suspected"), t)).toBe(
      t.diagnosticCode_keyframe_confirmation_both,
    );
  });

  it("没有证据细节时用通用白话", () => {
    expect(diagnosticReasonText("keyframe_confirmation_required", t)).toBe(
      t.diagnosticCode_keyframe_confirmation_required,
    );
  });

  it("未确认角色被分镜引用与台词放不下都有白话", () => {
    expect(diagnosticReasonText("character_sheet_unconfirmed", t)).toBe(
      t.diagnosticCode_character_sheet_unconfirmed,
    );
    expect(diagnosticReasonText("dialogue_overflow: dialogue needs 18000 ms", t)).toBe(
      t.diagnosticCode_dialogue_overflow,
    );
  });
});
