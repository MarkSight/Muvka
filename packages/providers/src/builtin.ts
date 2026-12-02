/**
 * 内置 provider 目录：逐条声明 provider 的输入项、端点、传输方式与模型清单。
 *
 * 全是声明式数据，没有可执行代码：`transport` 只能从枚举里选，请求逻辑留在本包的适配器里。
 * 读它的地方有 `/api/providers` 系列路由、默认模型解析（`defaultModels.ts`）与任务 worker 的
 * provider 解析；`endpoints.submitPath`/`pollPath` 为空串表示该 provider 不走通用的
 * HTTP 提交/轮询路径。
 *
 * 模型能力字段（`supportsAudio`、`maxReferenceImages`、`durations`、`resolutions`、
 * `supportsNegativePrompt` 等）都有契约测试逐条核对，改之前先看：
 *   - `packages/providers/src/__tests__/generationContractMatrix.test.ts`
 *   - `packages/providers/src/__tests__/negativePromptCapability.test.ts`
 *   - `packages/providers/src/__tests__/builtinPromoModels.test.ts`
 *   - `packages/providers/src/__tests__/videoCapabilities.test.ts`
 * 没有测试或 profile 佐证的能力不要在注释里断言。
 * 蒙版编辑（`maskEdit`）本目录一律不声明：没有契约测试或部署证据，同步图片传输层的编辑请求
 * 形态也未实现；该能力只来自用户注册的本地节点图探针（`comfy.ts`）。
 *
 * 被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描（D-013）：
 * 注释里不得出现「ASCII 引号包住中文再接等值比较运算符」的片段；同一测试还按
 * `BUILTIN_PROVIDERS` 断言 LTX 条目的 `kind`/`promptFormat`/`supportsAudio`。
 *
 * 合法的 mode×分辨率×时长组合以 `productionProfiles.ts` 为准；这里的扁平 `durations`/`resolutions`
 * 只服务于旧目录引用（Vidu Q3、LTX 两条已注明）。本地服务（LM Studio、ComfyUI、vLLM-Omni）
 * 的地址随机器变，保留可编辑输入；只有云厂商的官方端点才标记 `fixed`。
 */
import {
  type ModelParameterSpec,
  type ProviderDef,
  TEXT_GENERATION_TOKEN_LIMIT,
} from "@muvka/shared";

/** 本地模型的上下文/输出上限，单位 token。远端发现接口只返回模型 id，拿不到真实值，取 128k 兜底。 */
const LOCAL_TEXT_MODEL_TOKEN_LIMIT = 128 * 1024;

export const COMFYUI_DRAMA3_TTS_MODEL = "comfyui-drama3-tts";

/** 「API Key」输入项，密码框、必填。 */
const apiKeyInput = {
  key: "apiKey",
  label: "API Key",
  type: "password" as const,
  required: true,
  placeholder: "",
};

/** baseUrl 输入项：默认非必填，`placeholder` 是未填写时的提示地址。 */
const baseUrlInput = (placeholder: string) => ({
  key: "baseUrl",
  label: "Base URL",
  type: "url" as const,
  required: false,
  placeholder,
});

/**
 * 云厂商官方端点用的输入项：地址随定义发布（下面的 `endpoints.baseUrl` 是唯一事实来源），
 * 设置界面不渲染这个输入，`providerBaseUrl` 只从定义里取值。仅用于地址真正固定的云厂商；
 * 本地服务（LM Studio、ComfyUI、vLLM-Omni）与自带端点的服务保留可编辑字段，因为地址取决于
 * 用户的机器或网关。
 */
const officialBaseUrlInput = (baseUrl: string) => ({
  ...baseUrlInput(baseUrl),
  fixed: true,
});

/**
 * Qwen3-TTS 官方公布的 10 个语种（README 佐证）。vLLM-Omni 实际接受的 `language` 取值写法
 * 本机部署未核实，沿用英文语种名；取值不被服务端接受时由连接测试 / E-401 暴露。
 */
const QWEN3_TTS_LANGUAGES = [
  "Chinese",
  "English",
  "Japanese",
  "Korean",
  "German",
  "French",
  "Russian",
  "Portuguese",
  "Spanish",
  "Italian",
];

/**
 * Vidu Q3 的音频子类型参数：仅在请求原生音轨时可发送，写入点是 `vendorVideo.ts` 的
 * `applyModelParameters`。证据是同名契约测试用例，改名必须同步（守卫测试会核对）。
 */
const VIDU_AUDIO_TYPE_PARAMETER: ModelParameterSpec = {
  key: "audioKind",
  wireKey: "audio_type",
  labelKey: "generation.modelParams.audioKind",
  type: "enum",
  options: [
    { value: "dialogue", labelKey: "generation.modelParams.audioKind.dialogue" },
    { value: "sfx", labelKey: "generation.modelParams.audioKind.sfx" },
  ],
  default: "dialogue",
  appliesWhen: "native_audio",
  evidence: {
    kind: "contract_test",
    ref: "packages/providers/src/__tests__/modelParameterContract.test.ts#Vidu 音频子类型 audio_type 显式直通，缺省绝不出现",
  },
};

/** 内置 provider 定义列表，全部是声明式数据。 */
export const BUILTIN_PROVIDERS = [
  {
    id: "qwen-studio",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "Local Qwen gateway (OpenAI-compatible)",
    description: "Qwen3.8-27B-FP8 through the studio OpenAI-compatible gateway",
    transport: "openai_compatible",
    inputs: [apiKeyInput, { ...baseUrlInput("http://127.0.0.1:8002/v1"), required: true }],
    endpoints: {
      baseUrl: "http://127.0.0.1:8002/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Qwen3.8 27B FP8",
        modelName: "Qwen3.8-27B-FP8",
        supportsThinking: false,
        contextWindow: 32_768,
        maxOutputTokens: 32_768,
        supportsPromptCache: false,
      },
    ],
  },
  {
    id: "openai-compatible",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    name: "OpenAI-Compatible",
    description: "Any OpenAI-compatible endpoint (bring your own key and base URL)",
    transport: "openai_compatible",
    inputs: [apiKeyInput, { ...baseUrlInput("https://api.example.com/v1"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Custom model",
        modelName: "custom",
        supportsThinking: false,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
      },
    ],
  },
  {
    id: "anthropic",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 50,
    name: "Claude",
    description: "Anthropic Claude models with prompt caching",
    transport: "anthropic",
    inputs: [apiKeyInput],
    endpoints: {
      baseUrl: "",
      submitPath: "",
      pollPath: "",
      authHeader: "x-api-key",
      authPrefix: "",
    },
    models: [
      {
        kind: "text",
        name: "Claude Sonnet 4.6",
        modelName: "claude-sonnet-4-6",
        supportsThinking: true,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
        supportsFileUpload: true,
        supportsSkillUpload: true,
      },
      {
        kind: "text",
        name: "Claude Haiku 4.5",
        modelName: "claude-haiku-4-5-20251001",
        supportsThinking: false,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
        supportsFileUpload: true,
        supportsSkillUpload: true,
      },
    ],
  },
  {
    // 官方 MiniMax M 系列文本 API，走 @ai-sdk/minimax；与下面的 Hailuo 视频适配器是两个
    // 不同的文本/视频 provider，别合并。
    id: "minimax",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    // 显示名带模态（2026-10-12 产品决策）：下面的 Hailuo 视频适配器也叫 MiniMax，
    // 两条连接在主标题上必须一眼分得清谁连文本、谁连视频。id 仍是 `minimax`。
    name: "MiniMax Text",
    description: "MiniMax M-series language models through the official API",
    transport: "minimax",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api.minimax.io/anthropic/v1")],
    endpoints: {
      baseUrl: "https://api.minimax.io/anthropic/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "x-api-key",
      authPrefix: "",
    },
    models: [
      {
        kind: "text",
        name: "MiniMax M3",
        modelName: "minimax-m3",
        supportsThinking: true,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: false,
      },
    ],
  },
  {
    id: "deepseek",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 60,
    name: "DeepSeek",
    description: "DeepSeek chat and reasoner models",
    transport: "openai_compatible",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api.deepseek.com/v1")],
    endpoints: {
      baseUrl: "https://api.deepseek.com/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "DeepSeek V4 Flash",
        modelName: "deepseek-v4-flash",
        supportsThinking: false,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
      },
      {
        kind: "text",
        name: "DeepSeek V4 Pro",
        modelName: "deepseek-v4-pro",
        supportsThinking: true,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
      },
    ],
  },
  {
    id: "kimi",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 60,
    name: "Kimi",
    description: "Moonshot Kimi models",
    transport: "openai_compatible",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api.moonshot.cn/v1")],
    endpoints: {
      baseUrl: "https://api.moonshot.cn/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Kimi K2",
        modelName: "kimi-k2-0905-preview",
        supportsThinking: false,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: true,
      },
    ],
  },
  {
    id: "openrouter",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    name: "OpenRouter",
    description: "Aggregated routing across many models",
    transport: "openai_compatible",
    inputs: [apiKeyInput, officialBaseUrlInput("https://openrouter.ai/api/v1")],
    endpoints: {
      baseUrl: "https://openrouter.ai/api/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Auto Router",
        modelName: "openrouter/auto",
        supportsThinking: false,
        contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
        maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
        supportsPromptCache: false,
      },
    ],
  },
  {
    id: "lmstudio",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "LM Studio",
    description: "Local LM Studio server (OpenAI-compatible, no API key needed)",
    transport: "openai_compatible",
    inputs: [
      { ...baseUrlInput("http://127.0.0.1:1234/v1"), required: true },
      { ...apiKeyInput, required: false },
    ],
    endpoints: {
      baseUrl: "http://127.0.0.1:1234/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Loaded local model",
        modelName: "local-model",
        supportsThinking: false,
        // 远端发现只回已加载模型的 id，取不到真实上下文长度，这两个值就是动态加载模型的本机兜底能力。
        // 输出额度要留够长分镜/工具调用载荷；实际调用还会叠加 purpose 与总调用预算。
        contextWindow: LOCAL_TEXT_MODEL_TOKEN_LIMIT,
        maxOutputTokens: LOCAL_TEXT_MODEL_TOKEN_LIMIT,
        supportsPromptCache: false,
      },
      {
        kind: "text",
        name: "Qwen3.6 27B (vision)",
        modelName: "qwen3.6-27b",
        supportsThinking: false,
        supportsVision: true,
        contextWindow: LOCAL_TEXT_MODEL_TOKEN_LIMIT,
        maxOutputTokens: LOCAL_TEXT_MODEL_TOKEN_LIMIT,
        supportsPromptCache: false,
      },
    ],
  },
  {
    id: "comfyui",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "ComfyUI",
    description: "ComfyUI service for image and video workflows and Drama3 TTS",
    transport: "comfyui",
    inputs: [{ ...baseUrlInput("http://127.0.0.1:8281"), required: true }],
    endpoints: {
      baseUrl: "http://127.0.0.1:8281",
      submitPath: "/prompt",
      pollPath: "/history/{id}",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "image",
        name: "ComfyUI image workflow",
        modelName: "comfyui-image",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1:1", "9:16", "16:9", "3:4", "4:3"],
      },
      {
        kind: "video",
        name: "ComfyUI video workflow",
        modelName: "comfyui-video",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: false,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
      },
      {
        kind: "video",
        name: "ComfyUI LTX-2.3 workflow",
        modelName: "comfyui-video-ltx",
        // frameStep=8、dimensionMultiple=32——这两个值只作说明；运行时以 ComfyUI workflow JSON 为准。
        promptFormat: "ltx_paragraph",
        // 保守兜底值；实际容量由上传的 workflow 分析结果决定。
        maxReferenceImages: 1,
        supportsAudio: true,
        durations: [5, 10, 15],
      },
      {
        // 「配置 A」：hybrid fl2va+ref2va 合并（block_range_adaln，25–49 层）+ turbo
        // v4-step600 LoRA + SageAttention2 + SigmaShift（video 12.0 / audio 3.0）、
        // euler/beta 10 步。2026-09-11 与旧的按 checkpoint 拆分 fl2va/ref2va 的方案、
        // 以及 Sol-H3-attention 变体（配置 C）对比后选中：胜在速度、稳定性和音质；
        // 对比结论按速度、稳定性和音质取舍。
        // 跑在两张专用 GPU 上（不是 GPU0 的生产 fl2va 实例），前面是 comfy_gateway.py
        // 这个按最闲转发的反向代理——所以 baseUrl 与 provider 默认值不同。
        // 配置 A 在生产验证稳定之前，GPU0 保持不动。
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (image-to-video)",
        modelName: "comfyui-minimax-h3-configa-i2v",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["768P", "2K"],
        endpoints: { baseUrl: "http://127.0.0.1:8191" },
      },
      {
        // 配置 A 的文生视频图（没有首帧输入），后端同上。
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (text-to-video)",
        modelName: "comfyui-minimax-h3-configa-t2v",
        promptFormat: "first_frame",
        maxReferenceImages: 0,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
        endpoints: { baseUrl: "http://127.0.0.1:8191" },
      },
      {
        // 配置 A 的参考图条件变体——完整取舍见上面的 i2v 条目，后端同为那两台 GPU 的负载均衡入口。
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (reference)",
        modelName: "comfyui-minimax-h3-configa-ref2va",
        promptFormat: "minimax_h3_reference",
        maxReferenceImages: 9,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["768P", "2K"],
        endpoints: { baseUrl: "http://127.0.0.1:8191" },
      },
      {
        kind: "image",
        name: "ComfyUI Studio Qwen-Image (text-to-image)",
        modelName: "comfyui-studio-image-t2i",
        modes: ["text"],
        supportsNegativePrompt: true,
      },
      {
        kind: "image",
        // 参考档位只锁身份，按文字改背景 / 动作不可靠，名称里直接标明以免误选。
        name: "ComfyUI Studio Qwen-Image (single reference, identity lock only)",
        modelName: "comfyui-studio-image-ref1",
        modes: ["multi_reference"],
        maxReferenceImages: 1,
      },
      {
        kind: "image",
        name: "ComfyUI Studio Qwen-Image (dual reference, identity lock only)",
        modelName: "comfyui-studio-image-ref2",
        modes: ["multi_reference"],
        maxReferenceImages: 2,
      },
      {
        kind: "image",
        // 合成档位：参考图进文本编码器，按提示词重新构图并保持人物；部署证据 2026-10-07。
        name: "ComfyUI Studio Qwen-Image (single reference compose, re-composes the scene from the prompt)",
        modelName: "comfyui-studio-image-compose1",
        modes: ["multi_reference"],
        maxReferenceImages: 1,
      },
      {
        kind: "image",
        // 合成档位：参考图进文本编码器，按提示词重新构图并保持人物；部署证据 2026-10-07。
        name: "ComfyUI Studio Qwen-Image (dual reference compose, re-composes the scene from the prompt)",
        modelName: "comfyui-studio-image-compose2",
        modes: ["multi_reference"],
        maxReferenceImages: 2,
      },
      {
        kind: "video",
        name: "ComfyUI MiniMax H3 Studio (text-to-video)",
        modelName: "comfyui-minimax-h3-studio-t2v",
        promptFormat: "minimax_h3_basic",
        maxReferenceImages: 0,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
      },
      {
        kind: "video",
        name: "ComfyUI MiniMax H3 Studio (image-to-video)",
        modelName: "comfyui-minimax-h3-studio-i2v",
        promptFormat: "minimax_h3_basic",
        maxReferenceImages: 1,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
      },
      {
        kind: "video",
        name: "ComfyUI MiniMax H3 Studio (first+last frame)",
        modelName: "comfyui-minimax-h3-studio-fl2v",
        promptFormat: "minimax_h3_basic",
        maxReferenceImages: 2,
        supportsAudio: true,
        supportsMultiKeyframe: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
      },
      {
        kind: "video",
        name: "ComfyUI MiniMax H3 Studio (lipsync)",
        modelName: "comfyui-minimax-h3-studio-lipsync",
        promptFormat: "minimax_h3_basic",
        maxReferenceImages: 1,
        supportsAudio: true,
        supportsLipsync: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
      },
      {
        kind: "tts",
        name: "Drama3 TTS",
        modelName: COMFYUI_DRAMA3_TTS_MODEL,
        voiceModes: ["reference_clone"],
        requiresExplicitSelection: true,
      },
    ],
  },
  {
    id: "generic-image",
    version: "1.0",
    defaultConcurrency: 3,
    defaultRateLimitPerMin: 0,
    name: "Generic Image API",
    description: "Async image generation endpoint (submit + poll), OpenAI-images compatible",
    transport: "generic_async_job",
    inputs: [apiKeyInput, { ...baseUrlInput("https://api.example.com"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "/v1/images/generations",
      pollPath: "/v1/images/tasks/{id}",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "image",
        name: "Default image model",
        modelName: "default",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1:1", "9:16", "16:9", "3:4", "4:3"],
      },
    ],
  },
  {
    id: "generic-video",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Generic Video API",
    description: "Async video generation endpoint (submit + poll)",
    transport: "generic_async_job",
    inputs: [apiKeyInput, { ...baseUrlInput("https://api.example.com"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "/v1/videos/generations",
      pollPath: "/v1/videos/tasks/{id}",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "video",
        name: "First-frame video model",
        modelName: "first-frame-default",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: false,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
      },
      {
        kind: "video",
        name: "Seedance 2.0 compatible",
        modelName: "seedance-2-0",
        promptFormat: "seedance_2",
        maxReferenceImages: 4,
        supportsAudio: true,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
      },
      {
        kind: "video",
        name: "Wan 2.6 single-image first-frame",
        modelName: "wan-2-6-i2v",
        promptFormat: "wan_2_6_single_image",
        maxReferenceImages: 1,
        supportsAudio: false,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
      },
    ],
  },
  {
    id: "generic-tts",
    version: "1.0",
    defaultConcurrency: 3,
    defaultRateLimitPerMin: 0,
    name: "Generic TTS API",
    description: "Text-to-speech endpoint with a declared voice list",
    transport: "generic_tts",
    inputs: [apiKeyInput, { ...baseUrlInput("https://api.example.com"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "/v1/audio/speech",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "tts",
        name: "Default TTS",
        modelName: "default-tts",
        voiceModes: ["preset"],
        speechDialect: "openai",
        voices: [
          {
            title: "Warm female",
            voiceId: "f_warm_1",
            gender: "female",
            ageHint: "young adult",
            styleHint: "warm",
          },
          {
            title: "Deep male",
            voiceId: "m_deep_1",
            gender: "male",
            ageHint: "adult",
            styleHint: "authoritative",
          },
          {
            title: "Bright child",
            voiceId: "c_bright_1",
            gender: "neutral",
            ageHint: "child",
            styleHint: "energetic",
          },
          {
            title: "Narrator",
            voiceId: "n_calm_1",
            gender: "neutral",
            ageHint: "adult",
            styleHint: "calm narration",
          },
        ],
      },
    ],
  },
  {
    // 自部署识别服务模板：没有官方端点，地址由用户填写；响应形状未核实，一律 text（D-808）。
    id: "generic-transcription",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "Generic speech recognition API (self-hosted)",
    description: "Speech-to-text endpoint on your own server",
    transport: "generic_transcription",
    inputs: [
      { ...apiKeyInput, required: false },
      { ...baseUrlInput("http://127.0.0.1:9000/v1"), required: true },
    ],
    endpoints: {
      baseUrl: "",
      submitPath: "/audio/transcriptions",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "transcription",
        name: "Default transcription",
        modelName: "default",
        responseShape: "text",
      },
    ],
  },
  {
    // 自建 Qwen3-TTS-12Hz-1.7B-CustomVoice，由 vLLM-Omni 的 OpenAI 兼容
    // /v1/audio/speech 提供（走 generic_tts 传输）。它只认固定的预设 `voice` id。
    // 本地服务无鉴权，不需要 API key。
    // 单进程自建（与 `comfyui` 同理），不是可横向扩展的云 API：这个 id 只对应这一处本地部署，
    // 所以并发取 1，而不是 generic-tts 模板的 3。
    id: "qwen3-tts-customvoice-local",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "Qwen3-TTS CustomVoice (self-hosted)",
    description:
      "Local Qwen3-TTS-12Hz-1.7B-CustomVoice via vLLM-Omni — fixed preset voices, no API key needed",
    transport: "generic_tts",
    inputs: [{ ...baseUrlInput("http://127.0.0.1:8003"), required: true }],
    endpoints: {
      baseUrl: "http://127.0.0.1:8003",
      submitPath: "/v1/audio/speech",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "tts",
        name: "Qwen3-TTS CustomVoice 1.7B",
        modelName: "Qwen3-TTS-12Hz-1.7B-CustomVoice",
        voiceModes: ["preset"],
        speechDialect: "vllm_omni_qwen3",
        // 官方 README 佐证 1.7B 支持 instruct；部署侧从未发送过，未核实。
        supportsInstructions: true,
        languages: QWEN3_TTS_LANGUAGES,
        // 这个 checkpoint 公布的 9 个 premium 预设音色。括号里是 Qwen 模型卡给的母语提示：
        // 每个音色都能说所有支持的语言，用母语只是质量最好。
        voices: [
          {
            title: "Vivian",
            voiceId: "vivian",
            gender: "female",
            ageHint: "young adult",
            styleHint: "bright, slightly edgy (Chinese)",
          },
          {
            title: "Serena",
            voiceId: "serena",
            gender: "female",
            ageHint: "young adult",
            styleHint: "warm, gentle (Chinese)",
          },
          {
            title: "Uncle_Fu",
            voiceId: "uncle_fu",
            gender: "male",
            ageHint: "senior",
            styleHint: "low, mellow (Chinese)",
          },
          {
            title: "Dylan",
            voiceId: "dylan",
            gender: "male",
            ageHint: "young adult",
            styleHint: "clear, natural (Beijing dialect)",
          },
          {
            title: "Eric",
            voiceId: "eric",
            gender: "male",
            ageHint: "young adult",
            styleHint: "husky, bright (Sichuan dialect)",
          },
          {
            title: "Ryan",
            voiceId: "ryan",
            gender: "male",
            ageHint: "adult",
            styleHint: "dynamic, rhythmic (English)",
          },
          {
            title: "Aiden",
            voiceId: "aiden",
            gender: "male",
            ageHint: "adult",
            styleHint: "sunny, clear midrange (English)",
          },
          {
            title: "Ono_Anna",
            voiceId: "ono_anna",
            gender: "female",
            ageHint: "young adult",
            styleHint: "playful, nimble (Japanese)",
          },
          {
            title: "Sohee",
            voiceId: "sohee",
            gender: "female",
            ageHint: "young adult",
            styleHint: "warm, emotive (Korean)",
          },
        ],
      },
    ],
  },
  {
    // Qwen3-TTS VoiceDesign：文字描述 → 音色（设计阶段产出锚点用）。官方文档佐证；本机部署未核实
    // （设计 D-401 / E-401）。端点由用户服务器侧部署决定，不写死地址，必须在连接里填 Base URL。
    // vLLM-Omni 一个进程服务一个 checkpoint，并发取 1；与 ComfyUI 争显存，容量未核实。
    id: "qwen3-tts-voicedesign-local",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "Qwen3-TTS VoiceDesign (self-hosted)",
    description:
      "Local Qwen3-TTS-12Hz-1.7B-VoiceDesign via vLLM-Omni — design a voice from a text description; deployment not verified",
    transport: "generic_tts",
    inputs: [{ ...baseUrlInput("http://your-gpu-server:PORT"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "/v1/audio/speech",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "tts",
        name: "Qwen3-TTS VoiceDesign 1.7B",
        modelName: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        voices: [],
        voiceModes: ["design"],
        speechDialect: "vllm_omni_qwen3",
        // 官方文档：VoiceDesign 以 instructions 描述音色（必填）。
        supportsInstructions: true,
        languages: QWEN3_TTS_LANGUAGES,
      },
    ],
  },
  {
    // Qwen3-TTS Base：锚点参考音频 + 逐字转写克隆音色（所有台词的统一合成模型，U-V2）。
    // 官方文档佐证；本机部署未核实。Base 是否接受 instructions 未核实（E-404），故不声明。
    // vLLM 版本是否支持 Base 在线克隆未核实（设计 §3）。端点同样不写死。
    id: "qwen3-tts-base-local",
    version: "1.0",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    name: "Qwen3-TTS Base (self-hosted)",
    description:
      "Local Qwen3-TTS-12Hz-1.7B-Base via vLLM-Omni — clone a voice from an anchor clip and its transcript; deployment not verified",
    transport: "generic_tts",
    inputs: [{ ...baseUrlInput("http://your-gpu-server:PORT"), required: true }],
    endpoints: {
      baseUrl: "",
      submitPath: "/v1/audio/speech",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "tts",
        name: "Qwen3-TTS Base 1.7B",
        modelName: "Qwen3-TTS-12Hz-1.7B-Base",
        voices: [],
        voiceModes: ["reference_clone"],
        speechDialect: "vllm_omni_qwen3",
        supportsInstructions: false,
        languages: QWEN3_TTS_LANGUAGES,
      },
    ],
  },
  {
    // Seedance（ByteDance）走火山方舟 Volcengine Ark——Bearer 鉴权、提交+轮询、原生音频，
    // 传输层是第一方的 seedance_ark 适配器。
    id: "seedance-volcengine",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Seedance (Volcengine Ark)",
    description: "ByteDance Seedance video generation via Volcengine Ark (text/image-to-video).",
    transport: "seedance_ark",
    inputs: [apiKeyInput, officialBaseUrlInput("https://ark.cn-beijing.volces.com/api/v3")],
    endpoints: {
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "video",
        name: "Seedance 2.5",
        modelName: "doubao-seedance-2-5-260628",
        promptFormat: "seedance_2",
        // 官方 Seedance 2.5 的参考素材上限：图 30 / 视频 10 / 音频 10 / 合计 50（设计 §18）。
        // ark 传输层按请求逐个映射，这里只声明契约。
        maxReferenceImages: 30,
        supportsAudio: true,
        // Seedance 2.5 经 Ark 接受 negative_prompt（seedance_ark 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [
          4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
          28, 29, 30,
        ],
        resolutions: ["480p", "720p", "1080p"],
      },
      {
        kind: "video",
        name: "Seedance 2.0",
        modelName: "doubao-seedance-2-0-260128",
        promptFormat: "seedance_2",
        maxReferenceImages: 1,
        supportsAudio: true,
        // D-016：Seedance 2.0 经 Ark 接受 negative_prompt（seedance_ark 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12],
        resolutions: ["480p", "720p"],
      },
      {
        kind: "video",
        name: "Seedance 1.5 Pro",
        modelName: "doubao-seedance-1-5-pro-251215",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: true,
        // D-016：Seedance 1.5 Pro 经 Ark 接受 negative_prompt（seedance_ark 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12],
        resolutions: ["480p", "720p", "1080p"],
      },
    ],
  },
  {
    // Doubao Seedream / SeedEdit image generation on Volcengine Ark — the
    // "豆包图片" model family. Shares Ark's credential and `/api/v3` host with
    // the Seedance video provider above, but a DIFFERENT request shape:
    // `/images/generations` is SYNCHRONOUS (it answers 200 with `data[0].url`
    // and never mints a job id), which is why this is `openai_image` and not
    // `generic_async_job` — a submit/poll transport pointed at this endpoint
    // always dies with "Submit response missing job id".
    //
    // `officialBaseUrlInput` pins the host: `/api/v3` is the documented API
    // base, and the commonly-mistyped `/api/plan/v3` (the Agent Plan console
    // path) is NOT an API route and answers 404.
    id: "doubao-seedream",
    version: "1.0",
    defaultConcurrency: 3,
    defaultRateLimitPerMin: 0,
    name: "Doubao Image (Volcengine Ark)",
    description: "ByteDance Doubao Seedream/SeedEdit image generation via Volcengine Ark.",
    transport: "openai_image",
    inputs: [apiKeyInput, officialBaseUrlInput("https://ark.cn-beijing.volces.com/api/v3")],
    endpoints: {
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      submitPath: "/images/generations",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "image",
        name: "Seedream 5.0 Pro",
        modelName: "doubao-seedream-5-0-pro-260628",
        modes: ["text", "single_image", "multi_reference"],
        // Ark 图片生成 API 的 Pro 上限为 2K；错误声明 4K 会使资产默认生成被 400 拒绝。
        aspectRatios: ["1K", "2K"],
      },
      {
        kind: "image",
        name: "Seedream 5.0",
        modelName: "doubao-seedream-5-0-260128",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1K", "2K", "4K"],
      },
      {
        kind: "image",
        name: "Seedream 5.0 Flash",
        modelName: "doubao-seedream-5-0-flash-260915",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1K", "2K"],
      },
      {
        kind: "image",
        name: "Seedream 4.5",
        modelName: "doubao-seedream-4-5-251128",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1K", "2K", "4K"],
      },
      {
        // Verified live: this is the model that actually answered a real
        // generation while 4.5 was flagged `Retiring` in the model listing.
        kind: "image",
        name: "Seedream 4.0",
        modelName: "doubao-seedream-4-0-250828",
        modes: ["text", "single_image", "multi_reference"],
        aspectRatios: ["1K", "2K", "4K"],
      },
    ],
  },
  {
    // Hailuo（MiniMax）——Bearer 鉴权；提交 → 查询 → files/retrieve 取结果 URL。
    // 显示名带模态（2026-10-12 产品决策）：与上面的官方文本连接 `MiniMax Text` 成对，
    // 这条只承载视频模型（H3 / Hailuo）。id 仍是 `hailuo-minimax`。
    id: "hailuo-minimax",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "MiniMax Video",
    description: "MiniMax Hailuo video generation (text/image-to-video, first-last frame).",
    transport: "minimax_video",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api.minimaxi.com")],
    endpoints: {
      baseUrl: "https://api.minimaxi.com",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "video",
        name: "Hailuo 2.3",
        modelName: "MiniMax-Hailuo-2.3",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: false,
        durations: [6, 10],
        resolutions: ["768P", "1080P"],
      },
      {
        kind: "video",
        name: "Hailuo 02",
        modelName: "MiniMax-Hailuo-02",
        promptFormat: "first_last_frame",
        maxReferenceImages: 2,
        supportsAudio: false,
        durations: [6, 10],
        resolutions: ["512P", "768P", "1080P"],
      },
      {
        // MiniMax 云端 H3 走 v2 端点族（/v2/video_generation、multimodal content 数组、
        // 用 task_id 查询）。2026-09-06 的官方契约：4–15 s、768P/2K、多参考图，
        // 首帧与尾帧角色互斥。H3 Max 不是等价的多参考兜底，故意不登记。
        // 上面两条 v1 的 Hailuo 2.3/02 保持原样。
        kind: "video",
        name: "MiniMax H3",
        modelName: "MiniMax-H3",
        promptFormat: "minimax_h3_reference",
        maxReferenceImages: 9,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["768P", "2K"],
        aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      },
    ],
  },
  {
    // Vidu——鉴权头是 `Token {key}`；按 mode 分提交路径，轮询 creations。
    id: "vidu",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Vidu",
    description: "Vidu video generation (text/image-to-video, first-last frame, audio).",
    transport: "vidu_video",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api.vidu.cn/ent/v2")],
    endpoints: {
      baseUrl: "https://api.vidu.cn/ent/v2",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Token ",
    },
    models: [
      {
        kind: "video",
        name: "Vidu Q3 Turbo",
        // wire id 官方全小写（platform.vidu.com 端点页，2026-09-12 核实）；原混用
        // 大小写 "ViduQ3-turbo" 已校正。展示 label 保持不变以兼容既有引用；账号/
        // 地区侧的实际接受值未用真实凭据验证，canary 复核。
        // 合法 mode×分辨率×时长组合声明见 productionProfiles.ts 的 Vidu Q3 组合
        // profile（D-019）；此处的扁平 durations/resolutions 仅为旧目录兼容。
        modelName: "viduq3-turbo",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: true,
        // D-016：Vidu API 接受 negative_prompt（vidu_video 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [2, 4, 5, 6, 8, 10],
        resolutions: ["540p", "720p", "1080p"],
        // 首批模型专属参数：迁移原 `VideoJobParams.audioKind`（D-1206）。取值沿用 2026-09-11 设计
        // 与既有契约测试的「对话 / 音效」两类；官方契约未另行核实的取值不进 options。
        parameters: [VIDU_AUDIO_TYPE_PARAMETER],
      },
      {
        kind: "video",
        name: "Vidu Q3 Pro",
        // 同上：官方 wire id 全小写；原 "ViduQ3-pro" 已校正，label 不变，canary 复核。
        modelName: "viduq3-pro",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: true,
        // D-016：Vidu API 接受 negative_prompt（vidu_video 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [2, 4, 5, 6, 8, 10],
        resolutions: ["540p", "720p", "1080p"],
        // 首批模型专属参数：迁移原 `VideoJobParams.audioKind`（D-1206）。取值沿用 2026-09-11 设计
        // 与既有契约测试的「对话 / 音效」两类；官方契约未另行核实的取值不进 options。
        parameters: [VIDU_AUDIO_TYPE_PARAMETER],
      },
    ],
  },
  {
    // Wan（阿里 DashScope）——Bearer 鉴权 + X-DashScope-Async 头；请求体是嵌套的
    // input/parameters；轮询 /tasks/{id}。注意：确切的 model id 与分辨率取值需要用
    // 你的 Model Studio 账号再核对一遍。
    id: "wan-dashscope",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Wan 2.7 (Alibaba DashScope)",
    description: "Alibaba Wan 2.7 video generation via DashScope (text/image-to-video).",
    transport: "dashscope_video",
    inputs: [apiKeyInput, officialBaseUrlInput("https://dashscope.aliyuncs.com/api/v1")],
    endpoints: {
      baseUrl: "https://dashscope.aliyuncs.com/api/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "video",
        name: "Wan 2.7 Image-to-Video",
        modelName: "wan2.7-i2v",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: false,
        // D-016：Wan 2.x DashScope 接受 negative_prompt（dashscope_video 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [5],
        resolutions: ["480P", "720P", "1080P"],
      },
      {
        kind: "video",
        name: "Wan 2.7 Text-to-Video",
        modelName: "wan2.7-t2v",
        promptFormat: "multi_reference",
        maxReferenceImages: 0,
        supportsAudio: false,
        // D-016：Wan 2.x DashScope 接受 negative_prompt（dashscope_video 传输层会转发）。
        supportsNegativePrompt: true,
        durations: [5],
        resolutions: ["480P", "720P", "1080P"],
      },
    ],
  },
  {
    // 可灵（快手）——新统一契约：Bearer API Key 鉴权（JWT 双密钥只用于 legacy /v1 接口）；
    // 提交按模式分 /text-to-video/{model} 与 /image-to-video/{model}，查询统一 /tasks。
    // 官方域名 2026-10 已从 api.klingai.com 切到 api-singapore.klingai.com（鉴权页注明）。
    // 在售型号与档位见 productionProfiles.ts 的 Kling profile；flat durations/resolutions
    // 只服务于旧目录兼容，与 Vidu/LTX 同一口径。
    id: "kling",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Kling",
    description: "Kling AI video generation (text/image-to-video, first-last frame, audio).",
    transport: "kling_video",
    inputs: [apiKeyInput, officialBaseUrlInput("https://api-singapore.klingai.com")],
    endpoints: {
      baseUrl: "https://api-singapore.klingai.com",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "video",
        name: "Kling 3.0",
        modelName: "kling-3.0",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: true,
        durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["720p", "1080p", "4k"],
        aspectRatios: ["16:9", "9:16", "1:1"],
      },
      {
        kind: "video",
        name: "Kling 3.0 Turbo",
        modelName: "kling-3.0-turbo",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: false,
        durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
      },
      {
        kind: "video",
        name: "Kling 2.6",
        modelName: "kling-2.6",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        // audio=native 官方只允许 1080p，且首尾帧同出时也只支持 1080p；该交叉约束
        // 会在 profile 层保守声明，这里只标裸能力。
        supportsAudio: true,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
      },
      {
        kind: "video",
        name: "Kling 2.5 Turbo",
        modelName: "kling-2.5-turbo",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: false,
        durations: [5, 10],
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
      },
    ],
  },
] as ProviderDef[];
