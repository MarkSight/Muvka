import { type ProviderDef, TEXT_GENERATION_TOKEN_LIMIT } from "@markartland/shared";

const LOCAL_TEXT_MODEL_TOKEN_LIMIT = 128 * 1024;

const apiKeyInput = {
  key: "apiKey",
  label: "API Key",
  type: "password" as const,
  required: true,
  placeholder: "",
};

const baseUrlInput = (placeholder: string) => ({
  key: "baseUrl",
  label: "Base URL",
  type: "url" as const,
  required: false,
  placeholder,
});

/**
 * The vendor's official endpoint ships with the definition (`endpoints.baseUrl`
 * below is the single source of truth) — the settings UI never renders this
 * input and `providerBaseUrl` always resolves it from the definition. Only for
 * cloud vendors whose URL is truly fixed; local servers (LM Studio, ComfyUI,
 * vLLM-Omni) and bring-your-own endpoints keep an editable field because their
 * address depends on the user's machine or gateway.
 */
const officialBaseUrlInput = (baseUrl: string) => ({
  ...baseUrlInput(baseUrl),
  fixed: true,
});

/** Built-in provider definitions. All declarative — see ProviderRegistry. */
export const BUILTIN_PROVIDERS = [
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
    // Official MiniMax M-series text API via @ai-sdk/minimax. This is a
    // separate text provider from the existing Hailuo video adapter below.
    id: "minimax",
    version: "1.0",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    name: "MiniMax",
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
        // Remote discovery only returns the loaded model id, so these values
        // are the host-side fallback capability for dynamically loaded models.
        // Keep enough output room for long storyboard/tool payloads; the
        // execution layer still applies purpose and total-call budgets.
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
    description: "Local ComfyUI server — image/video generation via workflow API files",
    transport: "comfyui",
    inputs: [{ ...baseUrlInput("http://127.0.0.1:8188"), required: true }],
    endpoints: {
      baseUrl: "http://127.0.0.1:8188",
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
        // frameStep=8, dimensionMultiple=32 — documented here for reference; the
        // ComfyUI workflow JSON is the runtime owner of these values.
        promptFormat: "ltx_paragraph",
        // Conservative fallback; uploaded workflow analysis is the runtime owner.
        maxReferenceImages: 1,
        supportsAudio: true,
        durations: [5, 10, 15],
      },
      {
        // "Config A": hybrid fl2va+ref2va merge (block_range_adaln, layers
        // 25-49) + turbo v4-step600 LoRA + SageAttention2 + SigmaShift
        // (video 12.0 / audio 3.0), euler/beta/10 steps. Chosen 2026-09-11
        // after a head-to-head against the old per-checkpoint fl2va/ref2va
        // split and against a Sol-H3-attention variant (Config C) — Config A
        // won on speed, stability and audio quality; see
        // docs/deploy/2026-09-12-h3-inference-acceleration-research.md.
        // Runs on two dedicated GPUs (not GPU0's production fl2va instance)
        // behind comfy_gateway.py, a least-busy load-balancing reverse proxy
        // in front of both — hence the distinct baseUrl. GPU0 stays
        // untouched until Config A proves stable in production.
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (image-to-video)",
        modelName: "comfyui-minimax-h3-configa-i2v",
        promptFormat: "first_frame",
        maxReferenceImages: 1,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["768P", "2K"],
        endpoints: { baseUrl: "http://192.0.2.10:8191" },
      },
      {
        // Config A, text-to-video graph (no first-frame input) — same backend.
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (text-to-video)",
        modelName: "comfyui-minimax-h3-configa-t2v",
        promptFormat: "first_frame",
        maxReferenceImages: 0,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["480P", "768P", "2K"],
        endpoints: { baseUrl: "http://192.0.2.10:8191" },
      },
      {
        // Config A, reference-conditioned variant — see the i2v entry above
        // for the full rationale. Same two-GPU load-balanced backend.
        kind: "video",
        name: "ComfyUI MiniMax H3 Config A (reference)",
        modelName: "comfyui-minimax-h3-configa-ref2va",
        promptFormat: "minimax_h3_reference",
        maxReferenceImages: 9,
        supportsAudio: true,
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        resolutions: ["768P", "2K"],
        endpoints: { baseUrl: "http://192.0.2.10:8191" },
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
    // Self-hosted Qwen3-TTS-12Hz-1.7B-CustomVoice, served via vLLM-Omni's
    // OpenAI-compatible /v1/audio/speech endpoint (generic_tts transport).
    // Unlike the -Base variant (voice cloning via ref_audio/ref_text, not
    // representable in TtsModelDefSchema), CustomVoice takes a fixed preset
    // `voice` id — a direct match for the existing {voice} contract, no
    // transport changes needed. No API key: local, unauthenticated server.
    // Single self-hosted GPU process (like "comfyui"), not a scalable cloud
    // API — this id is only ever the one local deployment, so it gets the
    // same serial default rather than the generic-tts template's 3.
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
        // The 9 premium preset speakers documented for this checkpoint.
        // Native-language hint per Qwen's model card; each can speak any
        // supported language, native language just gives best quality.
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
    // Seedance (ByteDance) on Volcengine Ark — Bearer auth, submit+poll, native
    // audio. Transport = first-party seedance_ark adapter.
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
        // Official Seedance 2.5 reference caps: 30 images / 10 videos /
        // 10 audios / 50 total (design §18). The ark transport maps them per
        // request; the catalog only declares the contract.
        maxReferenceImages: 30,
        supportsAudio: true,
        // Seedance 2.5 accepts negative_prompt via Ark (seedance_ark transport forwards it).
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
        // D-016: Seedance 2.0 accepts negative_prompt via Ark (seedance_ark transport forwards it).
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
        // D-016: Seedance 1.5 Pro accepts negative_prompt via Ark (seedance_ark transport forwards it).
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
        aspectRatios: ["1K", "2K", "4K"],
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
    // Hailuo (MiniMax) — Bearer auth; submit → query → files/retrieve for URL.
    id: "hailuo-minimax",
    version: "1.0",
    defaultConcurrency: 2,
    defaultRateLimitPerMin: 0,
    name: "Hailuo (MiniMax)",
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
        // MiniMax cloud H3 on the v2 endpoint family (/v2/video_generation,
        // multimodal content array, task_id query). Official contract as of
        // 2026-09-06: 4–15 s, 768P/2K, multi-reference with first/last-frame
        // role exclusivity. H3 Max is NOT an equivalent multi-ref fallback and
        // is deliberately not declared. The legacy v1 Hailuo 2.3/02 entries
        // above stay untouched.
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
    // Vidu — auth header is "Token {key}"; per-mode submit paths, poll creations.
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
        // D-016: Vidu API accepts negative_prompt (vidu_video transport forwards it).
        supportsNegativePrompt: true,
        durations: [2, 4, 5, 6, 8, 10],
        resolutions: ["540p", "720p", "1080p"],
      },
      {
        kind: "video",
        name: "Vidu Q3 Pro",
        // 同上：官方 wire id 全小写；原 "ViduQ3-pro" 已校正，label 不变，canary 复核。
        modelName: "viduq3-pro",
        promptFormat: "first_frame",
        maxReferenceImages: 2,
        supportsAudio: true,
        // D-016: Vidu API accepts negative_prompt (vidu_video transport forwards it).
        supportsNegativePrompt: true,
        durations: [2, 4, 5, 6, 8, 10],
        resolutions: ["540p", "720p", "1080p"],
      },
    ],
  },
  {
    // Wan (Alibaba DashScope) — Bearer auth + X-DashScope-Async header; nested
    // input/parameters body; poll /tasks/{id}. NOTE: exact model ids and
    // resolution tokens should be confirmed against your Model Studio account.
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
        // D-016: Wan 2.x DashScope accepts negative_prompt (dashscope_video transport forwards it).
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
        // D-016: Wan 2.x DashScope accepts negative_prompt (dashscope_video transport forwards it).
        supportsNegativePrompt: true,
        durations: [5],
        resolutions: ["480P", "720P", "1080P"],
      },
    ],
  },
] as ProviderDef[];
