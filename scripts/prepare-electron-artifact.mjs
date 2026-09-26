/**
 * Electron 运行时的首次准备 worker：下载、校验并落位一份固定版本的桌面运行时。
 *
 * 进程角色：安装事务的一次性子步骤，只由首次准备流程调用，桌面启动路径永不调用
 * （`scripts/runtime-dependency-policy.test.mjs` 守住这条分工）。手动入口是 `pnpm desktop:prepare`
 * （经 `electron-runtime.mjs` 的 `prepareElectronOnce` 进来）。
 *
 * 状态机：receipt 从 `preparing` 变成 `ready`，中间任何失败都留下残件供下次拒绝覆盖；
 * 版本、平台、架构来自 `electronLayout()`，不接受环境变量改写。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ELECTRON_VERSION, electronLayout, probeElectron } from "./electron-runtime.mjs";

// 只允许首次准备事务调用，桌面启动不经过这里。
const layout = electronLayout();
const receipt = JSON.parse(readFileSync(layout.receipt, "utf8"));
// 已有 ready 的 receipt、版本漂移或 dist 已存在都说明不是首次安装，直接拒绝。
if (
  receipt.status !== "preparing" ||
  receipt.version !== ELECTRON_VERSION ||
  existsSync(layout.dist)
) {
  throw new Error("Artifact preparation is restricted to the first installation.");
}
// `wx` 原子创建：两个安装进程同时进来时只有一个能建成功，失败方不覆盖对方的工作。
writeFileSync(`${layout.receipt}.attempt`, "first installation", { flag: "wx" });
const require = createRequire(import.meta.url);
const packagePath = require.resolve("electron/package.json");
const electronRequire = createRequire(packagePath);
if (electronRequire("./package.json").version !== ELECTRON_VERSION)
  throw new Error("Electron package pin mismatch");
// 下载库允许用环境变量覆盖版本/平台/架构，并可关闭校验和验证或强制绕过缓存；
// 这些都会破坏「固定身份、必须校验」的前提，所以先删干净。仅保留代理开关。
for (const key of Object.keys(process.env)) {
  if (
    /^(?:electron_|npm_config_(?:arch|platform|electron_)|npm_package_config_electron_|force_no_cache)/i.test(
      key,
    ) &&
    key !== "ELECTRON_GET_USE_PROXY"
  )
    delete process.env[key];
}
// 下载与解压库都从 electron 包自身的依赖里解析（`createRequire(packagePath)`），
// 保证用的是这个 pin 版本自带的依赖，取不到则抛错而不是回退到别的副本。
const { downloadArtifact } = await import(
  pathToFileURL(electronRequire.resolve("@electron/get")).href
);
const { extract } = await import(
  pathToFileURL(electronRequire.resolve("@electron-internal/extract-zip")).href
);
const checksums = electronRequire("./checksums.json");
// 镜像可改（内网/加速场景），但版本、文件名与校验和来自本地 pin，不走远端清单。
const mirror =
  process.env.MARKARTLAND_ELECTRON_MIRROR ||
  "https://github.com/electron/electron/releases/download/";
console.log(`Preparing Electron ${ELECTRON_VERSION} once from ${mirror}`);
let lastProgress = 0;
const zip = await downloadArtifact({
  version: ELECTRON_VERSION,
  artifactName: "electron",
  platform: layout.platform,
  arch: layout.arch,
  force: false,
  cacheRoot: join(layout.root, "downloads"),
  checksums,
  mirrorOptions: {
    mirror,
    customDir: `v${ELECTRON_VERSION}`,
    customFilename: `electron-v${ELECTRON_VERSION}-${layout.platform}-${layout.arch}.zip`,
  },
  downloadOptions: {
    signal: AbortSignal.timeout(180_000),
    // 进度按秒节流，避免下载日志刷屏。
    getProgressCallback: ({ transferred, total }) => {
      if (Date.now() - lastProgress > 1000) {
        console.log(`Electron download: ${transferred}/${total || "?"} bytes`);
        lastProgress = Date.now();
      }
    },
  },
});
// 先解到 `.preparing` 候选目录：上次失败留下的残件在这里被发现并拒绝覆盖，
// 不会出现「一半的新运行时覆盖了旧运行时」。
const candidate = `${layout.dist}.preparing`;
if (existsSync(candidate))
  throw new Error("Incomplete first installation exists; refusing overwrite");
await extract(zip, { dir: candidate });
// 校验解出来的可执行文件的真实身份（版本 + 架构），再原子换名到正式目录。
const candidateExecutable = layout.executable.replace(layout.dist, candidate);
const identity = probeElectron(candidateExecutable);
if (identity.version !== ELECTRON_VERSION || identity.arch !== layout.arch)
  throw new Error("Downloaded runtime identity mismatch");
renameSync(candidate, layout.dist);
// receipt 也走「先写临时文件再改名」：崩溃时不会留下半截 JSON。
writeFileSync(`${layout.receipt}.ready`, JSON.stringify({ ...receipt, status: "ready" }), {
  flag: "wx",
});
renameSync(`${layout.receipt}.ready`, layout.receipt);
console.log(
  `Electron ${ELECTRON_VERSION} verified and installed. Further installation is disabled.`,
);
