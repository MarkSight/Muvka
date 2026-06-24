import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 回归守卫：桌面安装包必须把 Next.js web 运行时打进 Contents/Resources/web。
// 缺失会让 main.ts 的 spawn 因 cwd 目录不存在而以 `spawn <execPath> ENOENT` 崩溃在主进程
// （2026-06-23 修复，见 docs/fixlog/20260623-mac安装包启动spawn-enoent.md）。
// 这是 tripwire——运行期真实验证是「打包后启动 .app，服务器起来且 /api/auth/me 返回 200」；
// 本测试只防止三处契约被静默改坏。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

test("main.ts 从 Resources/web 启动 Next 服务（经 serverCommand）", () => {
  // 启动命令的所有者是 serverCommand.ts；main.ts 通过 packagedServerCommand 委托它。
  const main = read("apps/desktop/src/main.ts");
  assert.match(
    main,
    /packagedServerCommand\(\s*\{/,
    "main.ts 必须通过 packagedServerCommand 取得打包态启动命令",
  );

  const serverCommand = read("apps/desktop/src/serverCommand.ts");
  assert.match(
    serverCommand,
    /join\(\s*paths\.resourcesPath\s*,\s*"web"\s*\)/,
    "serverCommand.ts 必须从 resourcesPath/web 解析 web 运行时目录",
  );
  assert.match(
    serverCommand,
    /"next",\s*"dist",\s*"bin",\s*"next"/,
    "serverCommand.ts 必须用打进包内的 next 可执行入口启动服务",
  );
  // 守住「不是 standalone server.js」这条根因边界（只看实际字符串字面量，不看注释）。
  assert.doesNotMatch(
    serverCommand,
    /["']server\.js["']/,
    "serverCommand.ts 必须用 next start，而非 standalone server.js（standalone 追踪不到 drizzle/skills 数据文件）",
  );
});

test("electron-builder 把暂存的 web 目录作为 extraResources 打入安装包", () => {
  const pkg = JSON.parse(read("apps/desktop/package.json"));
  const extra = pkg.build?.extraResources ?? [];
  assert.ok(
    extra.some((entry) => entry && entry.from === "web" && entry.to === "web"),
    "build.extraResources 必须包含 { from: 'web', to: 'web' }",
  );

  for (const script of ["package", "package:mac", "package:win"]) {
    const cmd = pkg.scripts?.[script] ?? "";
    assert.match(cmd, /stage-web/, `${script} 必须在打包前执行 stage-web 暂存 web 运行时`);
    assert.ok(
      cmd.indexOf("stage-web") < cmd.indexOf("electron-builder"),
      `${script} 必须先 stage-web 再运行 electron-builder`,
    );
  }
});

test("暂存脚本目标目录、next 配置落地与 extraResources 来源一致", () => {
  const stage = read("scripts/stage-desktop-web.mjs");
  // 暂存目录必须是 apps/desktop/web（即 extraResources 的 from 来源）。
  assert.match(
    stage,
    /"apps",\s*"desktop",\s*"web"/,
    "stage-desktop-web.mjs 必须暂存到 apps/desktop/web",
  );
  // next start 解析 .ts 配置需要 typescript，而 --prod 已剥离；必须落地纯 JS 配置。
  assert.match(stage, /next\.config\.mjs/, "暂存脚本必须写出纯 JS 的 next.config.mjs");
  assert.match(stage, /next\.config\.ts/, "暂存脚本必须移除 .ts 配置以避免运行时拉取 typescript");
});

test("暂存脚本必须为 Electron ABI 重建原生模块并做加载实测", () => {
  // 根因 3：staged better-sqlite3 的 ABI（NODE_MODULE_VERSION）与 Electron 不匹配会让安装版登录时
  // ERR_DLOPEN_FAILED → 500 server_error。electron-builder 不重建 extraResources，必须在 staging 自己做。
  const stage = read("scripts/stage-desktop-web.mjs");
  // 必须用 prebuild-install（cwd 限定在 staged 包目录，不外溢到仓库根开发态 node_modules）。
  // 不能用 @electron/rebuild：其 --module-dir 会向上走到仓库根、把开发态 better-sqlite3 也改成
  // Electron ABI，导致随后 pnpm test/dev 反向 ERR_DLOPEN_FAILED。
  assert.match(
    stage,
    /prebuild-install/,
    "stage-desktop-web.mjs 必须用 prebuild-install 为 Electron 重抓 staged 原生模块",
  );
  assert.match(
    stage,
    /runtime=electron/,
    "prebuild-install 必须以 runtime=electron 取 Electron ABI 包",
  );
  assert.match(stage, /better-sqlite3/, "stage-desktop-web.mjs 必须针对 better-sqlite3 重建");
  assert.match(
    stage,
    /ELECTRON_RUN_AS_NODE/,
    "stage-desktop-web.mjs 必须用 ELECTRON_RUN_AS_NODE 实测原生模块能在 Electron ABI 下加载",
  );
});
