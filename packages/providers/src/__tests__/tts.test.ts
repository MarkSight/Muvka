import { type ProviderConfig, ProviderDefSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { type TtsRequestError, createTtsTransport } from "../tts.js";

// 期望值来自 docs/designs/2026-10-12-音色设计与本地音效素材库.md D-401 / D-402 / B-402-*。
// 官方 vLLM-Omni 字段形状为文档佐证，本机部署未核实：这里只锁请求体契约，不证明服务端行为。
const config = (providerId: string): ProviderConfig => ({
  id: "cfg",
  providerId,
  enabled: true,
  inputValues: { baseUrl: "http://tts.test:9000" },
  enabledModels: [],
  concurrency: null,
  rateLimitPerMin: null,
  lastTestAt: null,
  lastTestOk: null,
});

function builtin(id: string) {
  const def = BUILTIN_PROVIDERS.find((p) => p.id === id);
  if (!def) throw new Error(`missing builtin ${id}`);
  return def;
}

function recorder() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/wav" } });
  };
  return { calls, fetchImpl };
}

const reference = { audioDataUri: "data:audio/wav;base64,AAAA", transcript: "你好世界" };

describe("D-402 TTS 请求方言", () => {
  it("B-402-preset-openai：generic-tts 模板 preset 请求体无 task_type", async () => {
    const def = builtin("generic-tts");
    const { calls, fetchImpl } = recorder();
    const model = def.models[0]?.modelName as string;
    const result = await createTtsTransport(def, config(def.id), fetchImpl).synthesize({
      mode: "preset",
      text: "你好",
      model,
      voiceId: "f_warm_1",
      format: "wav",
    });
    expect(calls[0]?.body).toEqual({
      model,
      input: "你好",
      voice: "f_warm_1",
      response_format: "wav",
    });
    expect(result.contentType).toBe("audio/wav");
  });

  it("B-402-design：VoiceDesign 发 task_type 与 instructions", async () => {
    const def = builtin("qwen3-tts-voicedesign-local");
    const { calls, fetchImpl } = recorder();
    await createTtsTransport(def, config(def.id), fetchImpl).synthesize({
      mode: "design",
      text: "试听",
      model: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
      instructions: "沉稳的中年男声",
      language: "Chinese",
      format: "wav",
    });
    expect(calls[0]?.body).toEqual({
      model: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
      input: "试听",
      task_type: "VoiceDesign",
      instructions: "沉稳的中年男声",
      language: "Chinese",
      response_format: "wav",
    });
  });

  it("B-402-clone：Base 发 ref_audio data URI 与 ref_text，不带 voice", async () => {
    const def = builtin("qwen3-tts-base-local");
    const { calls, fetchImpl } = recorder();
    await createTtsTransport(def, config(def.id), fetchImpl).synthesize({
      mode: "reference_clone",
      text: "台词",
      model: "Qwen3-TTS-12Hz-1.7B-Base",
      reference,
      format: "wav",
    });
    const body = calls[0]?.body as Record<string, unknown>;
    expect(body).toEqual({
      model: "Qwen3-TTS-12Hz-1.7B-Base",
      input: "台词",
      task_type: "Base",
      ref_audio: reference.audioDataUri,
      ref_text: "你好世界",
      response_format: "wav",
    });
    expect(String(body.ref_audio).startsWith("data:audio/wav;base64,")).toBe(true);
  });

  it("CustomVoice preset 显式发 task_type 与 instructions", async () => {
    const def = builtin("qwen3-tts-customvoice-local");
    const { calls, fetchImpl } = recorder();
    await createTtsTransport(def, config(def.id), fetchImpl).synthesize({
      mode: "preset",
      text: "你好",
      model: "Qwen3-TTS-12Hz-1.7B-CustomVoice",
      voiceId: "vivian",
      instructions: "轻声",
      format: "wav",
    });
    expect(calls[0]?.body).toMatchObject({
      task_type: "CustomVoice",
      voice: "vivian",
      instructions: "轻声",
    });
  });

  it("fail-closed：负例在请求前抛稳定码且不发请求", async () => {
    const base = builtin("qwen3-tts-base-local");
    const design = builtin("qwen3-tts-voicedesign-local");
    const generic = builtin("generic-tts");
    const run = async (
      def: typeof base,
      input: Parameters<ReturnType<typeof createTtsTransport>["synthesize"]>[0],
    ) => {
      const { calls, fetchImpl } = recorder();
      const error = await createTtsTransport(def, config(def.id), fetchImpl)
        .synthesize(input)
        .catch((e: unknown) => e);
      expect(calls).toHaveLength(0);
      return (error as TtsRequestError).code;
    };
    expect(
      await run(base, {
        mode: "design",
        text: "x",
        model: "Qwen3-TTS-12Hz-1.7B-Base",
        instructions: "i",
        format: "wav",
      }),
    ).toBe("tts_mode_unsupported");
    expect(
      await run(design, {
        mode: "design",
        text: "x",
        model: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        instructions: " ",
        format: "wav",
      }),
    ).toBe("tts_instructions_required");
    expect(
      await run(base, {
        mode: "reference_clone",
        text: "x",
        model: "Qwen3-TTS-12Hz-1.7B-Base",
        reference: { audioDataUri: "data:a", transcript: " " },
        format: "wav",
      }),
    ).toBe("tts_reference_transcript_required");
    expect(
      await run(base, {
        mode: "reference_clone",
        text: "x",
        model: "Qwen3-TTS-12Hz-1.7B-Base",
        reference,
        instructions: "快",
        format: "wav",
      }),
    ).toBe("tts_instructions_unsupported");
    expect(
      await run(generic, {
        mode: "preset",
        text: "x",
        model: "default-tts",
        voiceId: "v",
        instructions: "快",
        format: "wav",
      }),
    ).toBe("tts_instructions_unsupported");
  });
});

describe("D-401 内置条目能力标注", () => {
  const tts = (id: string) => {
    const model = builtin(id).models[0];
    if (model?.kind !== "tts") throw new Error("not tts");
    return model;
  };
  it("三条 Qwen3 条目与模板的 voiceModes / supportsInstructions", () => {
    expect(tts("qwen3-tts-voicedesign-local")).toMatchObject({
      voiceModes: ["design"],
      supportsInstructions: true,
      speechDialect: "vllm_omni_qwen3",
    });
    expect(tts("qwen3-tts-base-local")).toMatchObject({
      voiceModes: ["reference_clone"],
      supportsInstructions: false,
      speechDialect: "vllm_omni_qwen3",
    });
    expect(tts("qwen3-tts-customvoice-local")).toMatchObject({
      voiceModes: ["preset"],
      supportsInstructions: true,
      speechDialect: "vllm_omni_qwen3",
    });
    expect(tts("generic-tts")).toMatchObject({ voiceModes: ["preset"], speechDialect: "openai" });
  });
  it("新条目并发 1、无鉴权、baseUrl 可编辑且不写死地址", () => {
    for (const id of ["qwen3-tts-voicedesign-local", "qwen3-tts-base-local"]) {
      const def = ProviderDefSchema.parse(builtin(id));
      expect(def.defaultConcurrency).toBe(1);
      expect(def.endpoints.baseUrl).toBe("");
      expect(def.endpoints.submitPath).toBe("/v1/audio/speech");
    }
  });
});
