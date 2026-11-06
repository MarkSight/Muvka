/**
 * 识别 worker（D-810）：块级 checkpoint、重试分类、块 wav 清理、不计费。
 * 持久化经注入的 store（生产接线由注册节点完成），规整与调用经注入替身；provider 一律 mock。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptionError } from "@muvka/providers";
import type { TranscriptChunk } from "@muvka/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type SpeechTranscriptionStore,
  type SpeechTranscriptionTask,
  runSpeechTranscription,
} from "./speechTranscriptionWorker";
import type { ResolvedJobProvider } from "./workers";

const resolved = {
  def: { id: "generic-transcription", name: "Generic ASR", models: [] },
  config: {},
  modelName: "asr-1",
} as unknown as ResolvedJobProvider;

let root = "";
beforeEach(() => {
  const base = process.env.CALLIOPE_TEMP_ROOT ?? tmpdir();
  mkdirSync(base, { recursive: true });
  root = mkdtempSync(join(base, "speech-worker-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const task = (over: Partial<SpeechTranscriptionTask> = {}): SpeechTranscriptionTask => ({
  id: "tsk_1",
  projectId: "prj_1",
  model: "generic-transcription::asr-1",
  relatedObject: { kind: "reference_breakdown", id: "rbd_1" },
  ...over,
});

const pending = (index: number): TranscriptChunk => ({
  index,
  startMs: index * 1000,
  endMs: (index + 1) * 1000,
  done: false,
  lines: [],
});

interface Harness {
  store: SpeechTranscriptionStore;
  recorded: TranscriptChunk[];
  attached: Array<{ providerName: string; modelName: string }>;
  chunks: TranscriptChunk[];
}

function harness(chunks: TranscriptChunk[], supersedeAt?: number): Harness {
  const state: Harness = {
    recorded: [],
    attached: [],
    chunks: chunks.map((chunk) => ({ ...chunk })),
    store: undefined as unknown as SpeechTranscriptionStore,
  };
  state.store = {
    load: () => ({
      sourcePath: "/media/ref.mp4",
      workDir: join(root, "speech"),
      chunks: state.chunks.map((chunk) => ({ ...chunk })),
    }),
    recordChunk: (_breakdownId, _taskId, chunk) => {
      if (supersedeAt !== undefined && chunk.index === supersedeAt) {
        return { ok: false, code: "task_superseded" };
      }
      state.recorded.push(chunk);
      const slot = state.chunks.findIndex((entry) => entry.index === chunk.index);
      if (slot >= 0) state.chunks[slot] = chunk;
      return { ok: true };
    },
    attach: (_breakdownId, _taskId, info) => {
      state.attached.push(info);
      return { ok: true };
    },
  };
  return state;
}

/** 默认替身：规整真的写出一个块 wav（用来验证清理），识别回一行文字。 */
function deps(overrides: Record<string, unknown> = {}) {
  return {
    resolveProvider: () => resolved,
    normalizeChunk: vi.fn(async (input: { outputPath: string }) => {
      mkdirSync(join(input.outputPath, ".."), { recursive: true });
      writeFileSync(input.outputPath, Buffer.from([1, 2, 3]));
      return 3;
    }),
    transcribe: vi.fn(
      async (input: { chunk: { index: number; startMs: number; endMs: number } }) => ({
        ...input.chunk,
        done: true as const,
        lines: [
          {
            startMs: input.chunk.startMs,
            endMs: input.chunk.endMs,
            text: `line ${input.chunk.index}`,
          },
        ],
      }),
    ),
    ...overrides,
  };
}

async function failureOf(
  promise: Promise<unknown>,
): Promise<Error & { code?: string; retry?: { retry: boolean } }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string; retry?: { retry: boolean } };
  }
  throw new Error("expected the worker to fail");
}

describe("runSpeechTranscription", () => {
  it("skips chunks that are already done and attaches once all chunks are recorded", async () => {
    const state = harness([
      { ...pending(0), done: true, lines: [{ startMs: 0, endMs: 900, text: "kept" }] },
      pending(1),
      pending(2),
    ]);
    const d = deps();
    await runSpeechTranscription(task(), new AbortController().signal, {
      ...d,
      store: state.store,
    });
    expect(d.transcribe).toHaveBeenCalledTimes(2);
    expect(d.normalizeChunk).toHaveBeenCalledTimes(2);
    expect(state.recorded.map((chunk) => chunk.index)).toEqual([1, 2]);
    expect(state.attached).toEqual([{ providerName: "Generic ASR", modelName: "asr-1" }]);
  });

  it("deletes each chunk wav after it is recorded and leaves no files after completion", async () => {
    const state = harness([pending(0), pending(1)]);
    const d = deps();
    await runSpeechTranscription(task(), new AbortController().signal, {
      ...d,
      store: state.store,
    });
    expect(readdirSync(join(root, "speech"))).toEqual([]);
  });

  it("deletes chunk wavs on cancel and does not attach", async () => {
    const state = harness([pending(0), pending(1)]);
    const controller = new AbortController();
    const d = deps({
      transcribe: vi.fn(async () => {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }),
    });
    await expect(
      runSpeechTranscription(task(), controller.signal, { ...d, store: state.store }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(join(root, "speech"))).toEqual([]);
    expect(state.attached).toEqual([]);
  });

  it("does not retry rejected / language / size failures and keeps the chunks already done", async () => {
    for (const code of [
      "transcription_rejected",
      "transcription_language_unsupported",
      "transcription_audio_too_large",
    ] as const) {
      const state = harness([pending(0), pending(1), pending(2)]);
      let calls = 0;
      const d = deps({
        transcribe: vi.fn(
          async (input: { chunk: { index: number; startMs: number; endMs: number } }) => {
            calls += 1;
            if (calls === 2) throw new TranscriptionError(code, "no", 400);
            return { ...input.chunk, done: true as const, lines: [] };
          },
        ),
      });
      const error = await failureOf(
        runSpeechTranscription(task(), new AbortController().signal, { ...d, store: state.store }),
      );
      expect(error.code).toBe(code);
      expect(error.retry).toEqual({ retry: false });
      expect(state.recorded.map((chunk) => chunk.index)).toEqual([0]);
      expect(state.attached).toEqual([]);
      expect(readdirSync(join(root, "speech"))).toEqual([]);
    }
  });

  it("keeps unreachable / invalid-response / normalization failures retryable and keeps finished chunks", async () => {
    const failures: Error[] = [
      new TranscriptionError("transcription_unreachable", "down", 503),
      new TranscriptionError("transcription_response_invalid", "bad"),
      new Error("transcription_chunk_empty"),
    ];
    for (const failure of failures) {
      const state = harness([pending(0), pending(1)]);
      const d = deps({
        transcribe: vi.fn(
          async (input: { chunk: { index: number; startMs: number; endMs: number } }) => {
            if (input.chunk.index === 1) throw failure;
            return { ...input.chunk, done: true as const, lines: [] };
          },
        ),
      });
      const error = await failureOf(
        runSpeechTranscription(task(), new AbortController().signal, { ...d, store: state.store }),
      );
      expect(error.retry?.retry).not.toBe(false);
      expect(state.recorded.map((chunk) => chunk.index)).toEqual([0]);
      expect(state.attached).toEqual([]);
    }
  });

  it("rejects targets other than reference_breakdown without retry", async () => {
    const state = harness([pending(0)]);
    const d = deps();
    const error = await failureOf(
      runSpeechTranscription(
        task({ relatedObject: { kind: "storyboard", id: "sb_1" } }),
        new AbortController().signal,
        {
          ...d,
          store: state.store,
        },
      ),
    );
    expect(error.code).toBe("transcription_target_unsupported");
    expect(error.retry).toEqual({ retry: false });
    expect(d.transcribe).not.toHaveBeenCalled();
  });

  it("fails without retry when no recognition provider resolves", async () => {
    const state = harness([pending(0)]);
    const d = deps({
      resolveProvider: () => {
        throw new Error("No enabled transcription provider");
      },
    });
    const error = await failureOf(
      runSpeechTranscription(task(), new AbortController().signal, { ...d, store: state.store }),
    );
    expect(error.code).toBe("transcription_provider_missing");
    expect(error.retry).toEqual({ retry: false });
  });

  it("stops quietly when a newer task superseded this one", async () => {
    const state = harness([pending(0), pending(1), pending(2)], 1);
    const d = deps();
    await runSpeechTranscription(task(), new AbortController().signal, {
      ...d,
      store: state.store,
    });
    expect(d.transcribe).toHaveBeenCalledTimes(2);
    expect(state.recorded.map((chunk) => chunk.index)).toEqual([0]);
    expect(state.attached).toEqual([]);
  });

  it("freezes the model ref the task carries when resolving the provider", async () => {
    const state = harness([pending(0)]);
    const resolveProvider = vi.fn(() => resolved);
    const d = deps({ resolveProvider });
    await runSpeechTranscription(task(), new AbortController().signal, {
      ...d,
      store: state.store,
    });
    expect(resolveProvider).toHaveBeenCalledWith("generic-transcription::asr-1");
  });

  it("does not touch billing or usage recording", () => {
    for (const file of ["speechTranscription.ts", "speechTranscriptionWorker.ts"]) {
      // 注释里会解释「为什么不计费」，只检查代码本身。
      const source = readFileSync(join(__dirname, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(source).not.toMatch(
        /withCreditCharge|billedMediaDispatch|recordUnitUsage|from "\.\/(commerce|usage)"/,
      );
    }
    expect(existsSync(join(__dirname, "speechTranscriptionWorker.ts"))).toBe(true);
  });
});
