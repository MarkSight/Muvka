/**
 * 测试用的同步媒体工具能力探测。
 *
 * 为什么不能只验 `ffmpeg -version`：交付链路用 `-f lavfi` 造合成源，视频侧还要 `-c:v libx264`
 * 编码。部分裁剪构建（典型是 Krita 自带的 ffmpeg）编译时去掉了 lavfi 输入与 libx264，`-version`
 * 照样成功，测试便不再跳过，却在第一次真正合成时失败，报出与代码无关的错误。
 *
 * 能力分两级：`lavfi` 是音视频合成共用的输入源，`libx264` 只有视频成片需要（音频配方用
 * aac/pcm，不需要它）。按需选择，避免把音效渲染测试误判成不可用。
 *
 * 为什么是同步：`describe.skipIf(...)` 在收集阶段求值，不能 await，所以这里只能用
 * `spawnSync`。业务侧的异步探测在 `ffmpeg.ts` 的 `probe()`。
 */

import { spawnSync } from "node:child_process";

type Capabilities = { available: boolean; lavfi: boolean; libx264: boolean };

/** 探测结果缓存，避免同一进程里多个测试文件重复启动子进程。 */
let cached: Capabilities | null = null;

/** 跑一条命令并把两个流拼起来；进程起不来返回 null。 */
function runSync(command: string, args: string[]): string | null {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) return null;
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

function capabilities(): Capabilities {
  if (cached) return cached;
  const version = runSync("ffmpeg", ["-version"]);
  const probe = runSync("ffprobe", ["-version"]);
  if (version === null || probe === null) {
    cached = { available: false, lavfi: false, libx264: false };
    return cached;
  }
  const formats = runSync("ffmpeg", ["-hide_banner", "-formats"]);
  const encoders = runSync("ffmpeg", ["-hide_banner", "-encoders"]);
  cached = {
    available: true,
    lavfi: formats !== null && /\blavfi\b/.test(formats),
    libx264: encoders !== null && /\blibx264\b/.test(encoders),
  };
  return cached;
}

/**
 * 音频侧用例是否可跑：ffmpeg/ffprobe 可执行且有 `lavfi` 输入。
 *
 * 音效配方渲染只要 lavfi，编码走 aac/pcm，不依赖 libx264。
 */
export function hasMediaTools(): boolean {
  const caps = capabilities();
  return caps.available && caps.lavfi;
}

/**
 * 视频成片用例是否可跑：在 {@link hasMediaTools} 之外还要求 `libx264` 编码器。
 *
 * 交付链路固定用 `-c:v libx264`，缺这个编码器的构建无法完成任何一次真实合成。
 */
export function hasVideoTools(): boolean {
  const caps = capabilities();
  return caps.available && caps.lavfi && caps.libx264;
}

/** 清空能力缓存；改了 PATH 或在同一进程里换了工具链的测试可以调用。 */
export function clearMediaToolsCache(): void {
  cached = null;
}
