import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePnpmCommand } from "./markartland.mjs";
import { securityHeadersConfig } from "./security-headers.mjs";

// 把 Next.js web 应用打包成自洽运行时，放进 apps/desktop/web，由 electron-builder
// 的 extraResources 拷进安装包的 Contents/Resources/web。
//
// 桌面壳（apps/desktop/src/main.ts）在打包后通过 `next start` 托管这个目录。若该目录
// 不存在，spawn 的 cwd 缺失会以 `spawn <execPath> ENOENT` 崩溃在主进程——这正是本脚本
// 要消除的根因。
//
// 三个真实约束决定了这里必须用「完整真实 node_modules」而不是 Next standalone：
//   1. @markartland/db 在运行时用 import.meta.url 读 drizzle 迁移 SQL（migrate.ts），
//      @markartland/skills 同理读 library/ 资源——这些是数据文件，Next 的依赖追踪不会
//      把它们打进 standalone，故必须保留完整的 workspace 包文件。
//   2. better-sqlite3 是原生模块，按构建机 Node 的 ABI 预编译（NODE_MODULE_VERSION），
//      和 Electron 内置 Node 的 ABI 不同（系统 Node 141 vs Electron 35 的 133）。electron-builder
//      只重建桌面壳自身 node_modules 的原生依赖，**不碰 extraResources 里的 staged web**，
//      所以必须在这里把 staged web 的 better-sqlite3 换成 Electron ABI 的预编译二进制（用
//      prebuild-install，cwd 限定在该包目录，只动 staged 副本、不外溢到仓库根的开发态 node_modules），
//      否则安装版加载 better_sqlite3.node 会 ERR_DLOPEN_FAILED → 登录时 500 server_error。
//   3. `next start` 解析 next.config 时，若是 .ts 配置会尝试加载 typescript；--prod 部署
//      已剥离 devDependencies，会触发自动安装并失败。故落地时换成纯 JS 的 next.config.mjs。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = join(ROOT, "apps", "web");
const STAGE_DIR = join(ROOT, "apps", "desktop", "web");
const nodeRequire = createRequire(import.meta.url);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: options.shell ?? false,
    env: process.env,
  });
  if (result.error) {
    throw new Error(`${command} 启动失败：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`命令失败：${[command, ...args].join(" ")}`);
  }
}

// pnpm 在 Windows 上是 pnpm.cmd，且暂存目录路径可能含空格——绝不能用 shell:true 拼命令行
// （会把含空格的参数拆断）。复用 markartland.mjs 的 resolvePnpmCommand：Windows 下解析成
// `cmd /d /s /c pnpm …`、shell:false，由 Node 正确转义每个参数；pnpm 缺失时回退 corepack。
function pnpm(args) {
  const [command, commandArgs, options] = resolvePnpmCommand(args);
  run(command, commandArgs, options);
}

// 在 staged 目录里定位某个包/包内文件的绝对路径，兼容两种 pnpm node-linker 布局：
//   - hoisted：依赖直接铺在 node_modules/<pkg>（真实目录）
//   - isolated（默认）：依赖在 node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>
// 先查 hoisted 顶层，再回退 .pnpm 虚拟 store（按版本前缀匹配，不硬编码版本号，升级不失效）。
function findInStaged(pkg, ...rest) {
  const nm = join(STAGE_DIR, "node_modules");
  const top = join(nm, pkg, ...rest);
  if (existsSync(top)) return top;
  const pnpmDir = join(nm, ".pnpm");
  if (!existsSync(pnpmDir)) return null;
  const prefix = `${pkg}@`;
  const dir = readdirSync(pnpmDir).find((name) => name.startsWith(prefix));
  if (!dir) return null;
  const full = join(pnpmDir, dir, "node_modules", pkg, ...rest);
  return existsSync(full) ? full : null;
}

// 用 prebuild-install 把 staged better-sqlite3 换成 Electron ABI 的预编译二进制。
//
// 为什么不用 @electron/rebuild：它的 `--module-dir` 语义是「项目根」，给 staged 目录时会向上
// 走到仓库根 node_modules，把**开发态**的 better-sqlite3 一起改成 Electron ABI（133），导致
// 之后 `pnpm test`/`pnpm dev`（系统 Node ABI 141）反过来加载失败。prebuild-install 以 cwd
// （better-sqlite3 包目录）为界，只往该包的 build/Release 写入下载来的预编译二进制，绝不外溢；
// 且走预编译、无需本机 C++ 工具链（对没有 VS Build Tools 的 Windows 友好）。
function rebuildStagedNativeForElectron(electronVersion) {
  const sqlitePkgDir = findInStaged("better-sqlite3");
  const prebuildBin = findInStaged("prebuild-install", "bin.js");
  if (!sqlitePkgDir || !prebuildBin) {
    throw new Error(
      `找不到 staged 的 better-sqlite3 或 prebuild-install（sqlite=${sqlitePkgDir}, prebuild=${prebuildBin}）`,
    );
  }
  const result = spawnSync(
    process.execPath,
    [prebuildBin, "--runtime=electron", `--target=${electronVersion}`, "--force"],
    { cwd: sqlitePkgDir, stdio: "inherit", env: process.env },
  );
  if (result.error) {
    throw new Error(`prebuild-install 启动失败：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `为 Electron v${electronVersion} 下载 better-sqlite3 预编译包失败（prebuild-install 退出 ${result.status}）。若网络受限，请配置 better-sqlite3 二进制镜像（npm_config_better_sqlite3_binary_host_mirror）后重试。`,
    );
  }
}

function electronBinaryPath() {
  const electronDir = join(ROOT, "apps", "desktop", "node_modules", "electron");
  const bin = nodeRequire(electronDir); // electron 包入口导出可执行文件的绝对路径
  if (typeof bin !== "string" || !existsSync(bin)) {
    throw new Error(`找不到 Electron 可执行文件：${String(bin)}`);
  }
  return bin;
}

// 用 Electron 二进制（ELECTRON_RUN_AS_NODE）实测 staged better-sqlite3 能否加载。
// 这是上次打包翻车的根因（NODE_MODULE_VERSION 141 vs 133 → ERR_DLOPEN_FAILED → 登录 500）。
function assertNativeLoadsUnderElectron(moduleDir) {
  const probe = spawnSync(
    electronBinaryPath(),
    ["-e", "require('better-sqlite3'); console.log('LOAD_OK');"],
    { cwd: moduleDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" },
  );
  if (probe.status !== 0 || !String(probe.stdout).includes("LOAD_OK")) {
    throw new Error(
      `staged better-sqlite3 无法在 Electron ABI 下加载（原生重建失败）：\n${
        probe.stderr || probe.stdout || ""
      }`,
    );
  }
  console.log("better-sqlite3 已可在 Electron ABI 下加载（LOAD_OK）");
}

// 1. 构建 web（含其 workspace 依赖，按拓扑序）。turbo/pnpm 缓存让已构建时几乎瞬时。
pnpm(["--filter", "@markartland/web...", "build"]);
const builtNext = join(WEB_DIR, ".next");
if (!existsSync(join(builtNext, "BUILD_ID"))) {
  throw new Error(`web 构建缺失：构建后仍未找到 ${join(builtNext, "BUILD_ID")}`);
}

// 2. 生成自洽运行时副本：真实 node_modules（含 workspace 包的数据文件与原生 better-sqlite3）。
//    pnpm 10 默认要求 inject-workspace-packages；本仓库未启用，故用 --legacy。
//    关键：强制 package-import-method=copy。否则 pnpm 默认从内容寻址 store 硬链接/reflink
//    原生模块的 `.node`，下一步 prebuild-install **就地重建** staged 副本会改写到被共享的 store
//    inode，把仓库根 node_modules 的 better-sqlite3 一起变成 Electron ABI（133），导致开发态
//    vitest（系统 Node ABI 141）反过来加载失败。copy 让 staged 副本是独立文件，重建只动它自己。
//
//    关键：强制 node-linker=hoisted。pnpm 默认用符号链接把每个依赖挂在 .pnpm 虚拟 store 里，
//    顶层 node_modules 只放软链。这套软链在本地能跑，但 electron-builder 用 extraResources 把
//    apps/desktop/web 拷进安装包时——尤其在 Windows 的 NSIS 打包路径上——会跟随/丢弃部分相对软链，
//    导致安装后 .pnpm 内部的 peer 软链断裂。最直接的受害者是
//    next/dist/server/require-hook.js:39，它在加载期无条件 resolve('styled-jsx/package.json')，
//    一旦 styled-jsx 的软链断裂就抛 MODULE_NOT_FOUND，应用一启动即崩（本次 Windows 安装包翻车根因）。
//    hoisted 让 pnpm 把每个依赖铺平成真实目录、不产软链，从根上消除打包时软链断裂的风险。
rmSync(STAGE_DIR, { recursive: true, force: true });
process.env.npm_config_package_import_method = "copy";
process.env.npm_config_node_linker = "hoisted";
pnpm(["deploy", "--filter=@markartland/web", "--prod", "--legacy", STAGE_DIR]);

// 3. 用刚构建的 .next 覆盖暂存目录里的 .next，确保产物与当前源码一致（不依赖 deploy 对
//    点目录的拷贝行为）。
const stagedNext = join(STAGE_DIR, ".next");
rmSync(stagedNext, { recursive: true, force: true });
cpSync(builtNext, stagedNext, { recursive: true });
// .next/cache 是构建期增量缓存，运行时不需要，且体积大（Windows 上曾让安装包膨胀到数百 MB）。
// 暂存阶段就删掉，既减小打包输入也加快 electron-builder。
rmSync(join(stagedNext, "cache"), { recursive: true, force: true });

// 4. 用纯 JS 配置替换 .ts 配置（见文件头约束 3）。serverExternalPackages 与源配置一致。
rmSync(join(STAGE_DIR, "next.config.ts"), { force: true });
writeFileSync(
  join(STAGE_DIR, "next.config.mjs"),
  `/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return ${JSON.stringify(securityHeadersConfig())};
  },
  serverExternalPackages: [
    "better-sqlite3",
    "@markartland/shared",
    "@markartland/db",
    "@markartland/agent",
    "@markartland/skills",
    "@markartland/providers",
    "@markartland/tasks",
  ],
};
export default nextConfig;
`,
);

// 5. 运行时必需文件缺一不可，缺失就大声失败，不产出半成品安装包。
const required = [
  ["next 可执行入口", join(STAGE_DIR, "node_modules", "next", "dist", "bin", "next")],
  ["drizzle 迁移", join(STAGE_DIR, "node_modules", "@markartland", "db", "drizzle")],
  ["skills 资源库", join(STAGE_DIR, "node_modules", "@markartland", "skills", "library")],
  [
    "better-sqlite3 原生模块",
    join(STAGE_DIR, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"),
  ],
  [".next 构建标识", join(stagedNext, "BUILD_ID")],
];
const missing = required.filter(([, path]) => !existsSync(path));
if (missing.length > 0) {
  throw new Error(
    `暂存的 web 运行时不完整：\n${missing.map(([name, path]) => `  - ${name}：${path}`).join("\n")}`,
  );
}

// 6. 把 staged web 的 better-sqlite3 重建成 Electron 的 ABI（见文件头约束 2）。
const electronVersion = JSON.parse(
  readFileSync(join(ROOT, "apps", "desktop", "node_modules", "electron", "package.json"), "utf8"),
).version;
console.log(`为 Electron v${electronVersion} 重建 staged web 的原生模块（better-sqlite3）…`);
rebuildStagedNativeForElectron(electronVersion);

// 7. 实测 staged better-sqlite3 能在 Electron ABI 下加载——加载不了就大声失败，
//    绝不产出「登录即 server_error」的安装包。
assertNativeLoadsUnderElectron(STAGE_DIR);

console.log(`web 运行时已暂存到 ${STAGE_DIR}`);
