/**
 * Next 运行时入口的启动包装：用可配置的绑定地址启动 `next dev` 或 `next start`。
 *
 * 进程角色：runtime host（浏览器壳的服务进程）。调用方是 `apps/web` 的 `dev`/`start` 脚本
 * （`pnpm --filter @markartland/web dev|start`），部署机上也可直接
 * `node scripts/next-serve.mjs start`（tmux/systemd）。
 * 绑定地址来自 `MARKARTLAND_HOST`，不设时只绑 `127.0.0.1`（默认行为不变）；端口来自
 * `MARKARTLAND_PORT`，缺省 4520。对外部署还要同时设置请求侧白名单
 * `MARKARTLAND_ALLOWED_HOSTS`（apps/web/src/lib/server/requestSecurity.ts），只设一边不生效。
 * 平台差异：Windows 上 `next` 是 `.cmd` 包装，必须经 shell 执行；其他平台直接执行解出的 bin。
 * 退出码：透传 next 的退出码（spawn 失败或没有退出码时为 1），让调用方与 CI 能看到失败。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") {
  console.error("Usage: node next-serve.mjs <dev|start>");
  process.exit(1);
}

const host = process.env.MARKARTLAND_HOST || "127.0.0.1";
const port = process.env.MARKARTLAND_PORT || "4520";

// 直接解析 next 自己的 bin，而不依赖 PATH：无论经 `pnpm start`（会把 node_modules/.bin 加进 PATH）
// 还是直接 `node scripts/next-serve.mjs`（部署机上没有 PATH 加成）运行，行为都一致。
const nextBin = join(
  process.cwd(),
  "node_modules",
  ".bin",
  process.platform === "win32" ? "next.cmd" : "next",
);
// node_modules 里找不到 shim 时退回 PATH 上的 next（例如依赖被提升到上层目录的布局）。
const command = existsSync(nextBin) ? nextBin : "next";

// Windows 上 next 是 .cmd 包装，spawn 必须经 cmd（shell: true）；这里已分别考虑两个平台，
// 其余平台走直接执行。子进程继承 stdio，交互式输出与信号都透传。
const result = spawnSync(command, [mode, "-H", host, "-p", port], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
