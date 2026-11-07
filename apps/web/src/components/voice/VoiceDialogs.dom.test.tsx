import { subscribeOpenSettings } from "@/lib/client/openSettings";
/**
 * 音色设计 / 上传 / 选用对话框、旁白音色设置与制作页「角色音色」清单（D-410）。
 *
 * 守护的契约：
 *   1. 设计：模型必须显式选（不替用户挑隐式默认），没有 TTS 模型时给去设置的提示并禁用提交；
 *      提交的 JSON 与路由约定一致（`assetId / model / instructions? / candidateCount`）；
 *   2. 上传：授权声明与逐字转写缺一不可，「已获授权」必须写说话人姓名；multipart 字段与路由约定一致；
 *   3. 旁白：只列已就绪且没绑给角色的音色；设置 / 清空都走 `PUT narrator-voice`；
 *   4. 任何服务端错误码以白话展示，不露原码。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FetchRoute,
  polyfillDialog,
  renderWithClient,
  stubFetch,
  voiceProfile,
} from "../__fixtures__/voiceSoundFixtures";
import { NarratorVoiceSetting } from "./NarratorVoiceSetting";
import { VoiceDesignDialog } from "./VoiceDesignDialog";
import { VoicePickerDialog } from "./VoicePickerDialog";
import { VoiceRosterPanel } from "./VoiceRosterPanel";
import { VoiceUploadDialog } from "./VoiceUploadDialog";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: dicts[state.locale], locale: state.locale, setLocale: () => {} }) };
});

const ASSET = { id: "ast_lin", name: "Lin Wan" };
const t = DICTIONARIES.en;

const catalog = (models: unknown[]) =>
  ({
    match: /\/api\/me\/catalog\?kind=tts/,
    respond: () => ({ json: { models } }),
  }) satisfies FetchRoute;

const TTS_MODEL = {
  providerId: "qwen3-tts-voicedesign-local",
  providerName: "Qwen3 Design",
  modelName: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
  name: "Qwen3 VoiceDesign",
  kind: "tts",
  voiceModes: ["design"],
};

beforeEach(() => {
  state.locale = "en";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("VoiceDesignDialog", () => {
  it("没有 TTS 模型：提示去设置，提交禁用，且可点击去设置按钮打开设置", async () => {
    const listener = vi.fn();
    const unsub = subscribeOpenSettings(listener);
    stubFetch([catalog([])]);
    renderWithClient(<VoiceDesignDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    expect(await screen.findByText(t.voiceModelNone)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: t.voiceDesignSubmit }) as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: t.refineGoToSettings }));
    expect(listener).toHaveBeenCalledWith("connections");
    unsub();
  });

  it("提交：显式带上模型、描述与候选数，成功后通知并关闭", async () => {
    const { calls } = stubFetch([
      catalog([TTS_MODEL]),
      {
        method: "POST",
        match: /\/voice-profiles\/design$/,
        respond: () => ({ json: { taskIds: ["t1"], createdTaskIds: ["t1"] } }),
      },
    ]);
    const onClose = vi.fn();
    renderWithClient(<VoiceDesignDialog projectId="prj_1" asset={ASSET} onClose={onClose} />);
    await screen.findByRole("option", { name: /VoiceDesign/ });
    fireEvent.change(screen.getByLabelText(t.voiceDesignDescriptionLabel), {
      target: { value: "  a warm low voice  " },
    });
    fireEvent.change(screen.getByLabelText(t.voiceDesignCountLabel), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: t.voiceDesignSubmit }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({
      assetId: ASSET.id,
      model: `${TTS_MODEL.providerId}::${TTS_MODEL.modelName}`,
      instructions: "a warm low voice",
      candidateCount: 2,
    });
  });

  it("描述留空时不发 instructions（由服务端按角色设定写）", async () => {
    const { calls } = stubFetch([
      catalog([TTS_MODEL]),
      { method: "POST", match: /\/design$/, respond: () => ({ json: { taskIds: [] } }) },
    ]);
    renderWithClient(<VoiceDesignDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    await screen.findByRole("option", { name: /VoiceDesign/ });
    fireEvent.click(screen.getByRole("button", { name: t.voiceDesignSubmit }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    const body = calls.find((call) => call.method === "POST")?.json as Record<string, unknown>;
    expect(body).not.toHaveProperty("instructions");
  });

  it("服务端 invalid_input 以白话展示并保持对话框打开", async () => {
    stubFetch([
      catalog([TTS_MODEL]),
      {
        method: "POST",
        match: /\/design$/,
        respond: () => ({ status: 400, json: { error: "tts_mode_unsupported" } }),
      },
    ]);
    const onClose = vi.fn();
    renderWithClient(<VoiceDesignDialog projectId="prj_1" asset={ASSET} onClose={onClose} />);
    await screen.findByRole("option", { name: /VoiceDesign/ });
    fireEvent.click(screen.getByRole("button", { name: t.voiceDesignSubmit }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t.diagnosticCode_tts_mode_unsupported);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("TTS 模型按音色模式过滤", () => {
  it("设计对话框不列只支持克隆 / 预设的模型，没有支持设计的模型时提示去设置", async () => {
    stubFetch([catalog([{ ...TTS_MODEL, voiceModes: ["reference_clone"] }])]);
    renderWithClient(<VoiceDesignDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    expect(await screen.findByText(t.voiceModelNone)).toBeTruthy();
    expect(screen.queryByRole("option", { name: /VoiceDesign/ })).toBeNull();
  });

  it("上传对话框只列支持克隆的模型", async () => {
    stubFetch([
      catalog([
        { ...TTS_MODEL, voiceModes: ["design"] },
        {
          ...TTS_MODEL,
          providerId: "b",
          modelName: "Base",
          name: "Qwen3 Base",
          voiceModes: ["reference_clone"],
        },
      ]),
    ]);
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    expect(await screen.findByRole("option", { name: /Base/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /VoiceDesign/ })).toBeNull();
  });
});

describe("VoiceUploadDialog", () => {
  function fill(options: {
    consent?: "own" | "authorized" | null;
    transcript?: string;
    speaker?: string;
  }) {
    const file = new File([new Uint8Array([82, 73, 70, 70])], "sample.wav", { type: "audio/wav" });
    fireEvent.change(screen.getByLabelText(t.voiceUploadFileLabel), { target: { files: [file] } });
    if (options.transcript !== undefined)
      fireEvent.change(screen.getByLabelText(t.voiceUploadTranscriptLabel), {
        target: { value: options.transcript },
      });
    if (options.consent === "own") fireEvent.click(screen.getByLabelText(t.voiceConsentOwn));
    if (options.consent === "authorized") {
      fireEvent.click(screen.getByLabelText(t.voiceConsentAuthorized));
      if (options.speaker !== undefined)
        fireEvent.change(screen.getByLabelText(t.voiceUploadSpeakerLabel), {
          target: { value: options.speaker },
        });
    }
  }
  const submit = () =>
    screen.getByRole("button", { name: t.voiceUploadSubmit }) as HTMLButtonElement;
  const tts = {
    ...TTS_MODEL,
    providerId: "qwen3-tts-base-local",
    modelName: "Base",
    name: "Qwen3 Base",
    voiceModes: ["reference_clone"],
  };

  it("没有可用的克隆模型时提示去设置，且点击去设置按钮打开设置", async () => {
    const listener = vi.fn();
    const unsub = subscribeOpenSettings(listener);
    stubFetch([catalog([])]);
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    expect(await screen.findByText(t.voiceModelNone)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: t.refineGoToSettings }));
    expect(listener).toHaveBeenCalledWith("connections");
    unsub();
  });

  it("缺授权声明或转写时提交禁用，并说明原因", async () => {
    stubFetch([catalog([tts])]);
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    await screen.findByRole("option", { name: /Base/ });
    expect(submit().disabled).toBe(true);
    expect(screen.getByText(t.voiceConsentRequired)).toBeTruthy();
    expect(screen.getByText(t.voiceUploadNotice)).toBeTruthy();
    fill({ transcript: "hello", consent: null });
    expect(submit().disabled).toBe(true);
    fill({ transcript: "hello", consent: "own" });
    expect(submit().disabled).toBe(false);
  });

  it("「已获授权」必须写说话人姓名", async () => {
    stubFetch([catalog([tts])]);
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    await screen.findByRole("option", { name: /Base/ });
    fill({ transcript: "hello", consent: "authorized" });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(t.voiceUploadSpeakerLabel), {
      target: { value: "Ms. Chen" },
    });
    expect(submit().disabled).toBe(false);
  });

  it("提交 multipart：字段与上传路由一致", async () => {
    const { calls } = stubFetch([
      catalog([tts]),
      {
        method: "POST",
        match: /\/voice-profiles\/upload$/,
        respond: () => ({ json: { taskIds: ["t9"] } }),
      },
    ]);
    const onClose = vi.fn();
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={onClose} />);
    await screen.findByRole("option", { name: /Base/ });
    fill({ transcript: "  exact words  ", consent: "authorized", speaker: "Ms. Chen" });
    fireEvent.click(submit());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const form = calls.find((call) => call.method === "POST")?.form;
    expect(form).toMatchObject({
      assetId: ASSET.id,
      model: "qwen3-tts-base-local::Base",
      transcript: "exact words",
      consentKind: "authorized_speaker",
      speakerName: "Ms. Chen",
    });
    expect(form?.file).toBeInstanceOf(File);
  });

  it.each([
    ["voice_sample_too_short", 400],
    ["voice_sample_too_long", 400],
    ["invalid_media_type", 415],
    ["payload_too_large", 413],
    ["voice_consent_required", 400],
    ["voice_transcript_required", 400],
    ["file_required", 400],
  ] as const)("服务端 %s 以白话展示", async (code, status) => {
    stubFetch([
      catalog([tts]),
      { method: "POST", match: /\/upload$/, respond: () => ({ status, json: { error: code } }) },
    ]);
    renderWithClient(<VoiceUploadDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    await screen.findByRole("option", { name: /Base/ });
    fill({ transcript: "hello", consent: "own" });
    fireEvent.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      (t as unknown as Record<string, string>)[`diagnosticCode_${code}`],
    );
  });
});

describe("VoicePickerDialog", () => {
  it("只列已就绪的音色，被其他角色占用的不可选；选用发 bind", async () => {
    const { calls } = stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({
          json: {
            narratorVoiceProfileId: null,
            profiles: [
              voiceProfile({ id: "vp_free", name: "Free voice" }),
              voiceProfile({ id: "vp_used", name: "Used voice", boundAssetId: "ast_other" }),
              voiceProfile({ id: "vp_draft", name: "Draft voice", state: "draft" }),
              voiceProfile({ id: "vp_gone", name: "Retired voice", state: "retired" }),
            ],
          },
        }),
      },
      { method: "PUT", match: /\/voice$/, respond: () => ({ json: { asset: { id: ASSET.id } } }) },
    ]);
    const onClose = vi.fn();
    renderWithClient(<VoicePickerDialog projectId="prj_1" asset={ASSET} onClose={onClose} />);
    expect(await screen.findByText("Free voice")).toBeTruthy();
    expect(screen.getByText("Used voice")).toBeTruthy();
    expect(screen.getByText(t.voicePickerInUse)).toBeTruthy();
    expect(screen.queryByText("Draft voice")).toBeNull();
    expect(screen.queryByText("Retired voice")).toBeNull();
    expect(screen.getAllByRole("button", { name: t.voiceUseThis })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: t.voiceUseThis }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "PUT")?.json).toEqual({
      action: "bind",
      profileId: "vp_free",
    });
  });

  it("没有可选音色：引导设计或上传", async () => {
    stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: null, profiles: [] } }),
      },
    ]);
    renderWithClient(<VoicePickerDialog projectId="prj_1" asset={ASSET} onClose={() => {}} />);
    expect(await screen.findByText(t.voicePickerEmpty)).toBeTruthy();
  });
});

describe("NarratorVoiceSetting", () => {
  const profiles = [
    voiceProfile({ id: "vp_n", name: "Narrator candidate" }),
    voiceProfile({ id: "vp_c", name: "Character voice", boundAssetId: "ast_lin" }),
    voiceProfile({ id: "vp_d", name: "Draft voice", state: "draft" }),
  ];

  it("未设置：提示旁白句会失败；只列已就绪且未绑角色的音色", async () => {
    stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: null, profiles } }),
      },
    ]);
    renderWithClient(<NarratorVoiceSetting projectId="prj_1" />);
    expect(await screen.findByText(t.voiceNarratorNotSet)).toBeTruthy();
    expect(screen.getByRole("option", { name: "Narrator candidate" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Character voice" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Draft voice" })).toBeNull();
  });

  it("设置与清空都走 PUT narrator-voice", async () => {
    const { calls } = stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: "vp_n", profiles } }),
      },
      {
        method: "PUT",
        match: /\/narrator-voice$/,
        respond: (call) => ({
          json: {
            narratorVoiceProfileId: (call.json as { voiceProfileId: string | null }).voiceProfileId,
          },
        }),
      },
    ]);
    renderWithClient(<NarratorVoiceSetting projectId="prj_1" />);
    const clear = await screen.findByRole("button", { name: t.voiceNarratorClear });
    fireEvent.click(clear);
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.json).toEqual({ voiceProfileId: null }),
    );
  });

  it("旁白被占用 / 未就绪的错误以白话展示", async () => {
    stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: null, profiles } }),
      },
      {
        method: "PUT",
        match: /\/narrator-voice$/,
        respond: () => ({ status: 409, json: { error: "voice_profile_in_use" } }),
      },
    ]);
    renderWithClient(<NarratorVoiceSetting projectId="prj_1" />);
    await screen.findByRole("option", { name: "Narrator candidate" });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "vp_n" } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t.diagnosticCode_voice_profile_in_use);
  });
});

describe("VoiceRosterPanel", () => {
  it("顶部旁白音色，下面每个角色一张音色卡；没有角色时给空状态", async () => {
    stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: null, profiles: [] } }),
      },
      { match: /\/tasks$/, respond: () => ({ json: { tasks: [] } }) },
      {
        match: /\/assets$/,
        respond: () => ({
          json: {
            assets: [
              { id: "ast_lin", type: "character", name: "Lin Wan" },
              { id: "ast_zhou", type: "character", name: "Zhou Lan" },
              { id: "ast_room", type: "scene", name: "Studio" },
            ],
          },
        }),
      },
    ]);
    renderWithClient(<VoiceRosterPanel projectId="prj_1" />);
    expect(await screen.findByText("Lin Wan")).toBeTruthy();
    expect(screen.getByText("Zhou Lan")).toBeTruthy();
    expect(screen.queryByText("Studio")).toBeNull();
    expect(screen.getByText(t.voiceNarrator)).toBeTruthy();
  });

  it("没有角色", async () => {
    stubFetch([
      {
        match: /\/voice-profiles$/,
        respond: () => ({ json: { narratorVoiceProfileId: null, profiles: [] } }),
      },
      { match: /\/tasks$/, respond: () => ({ json: { tasks: [] } }) },
      { match: /\/assets$/, respond: () => ({ json: { assets: [] } }) },
    ]);
    renderWithClient(<VoiceRosterPanel projectId="prj_1" />);
    expect(await screen.findByText(t.voiceRosterEmpty)).toBeTruthy();
  });
});
