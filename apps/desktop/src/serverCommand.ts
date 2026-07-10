import { join } from "node:path";

/**
 * Build the command that the packaged desktop shell uses to launch the bundled
 * Next.js server.
 *
 * 打包态运行时托管在 `Contents/Resources/web`，由 `scripts/stage-desktop-web.mjs`
 * 用 `pnpm deploy --prod --legacy` 生成（保留真实 node_modules、workspace 包运行时用
 * `import.meta.url` 读取的 drizzle 迁移与 skills 资源、N-API 的 better-sqlite3 原生模块）。
 * 因此这里跑的是该目录里的 `next start`，**不是** Next standalone 的 `server.js`——
 * standalone 的依赖追踪不会带上那些数据文件，会让 `runMigrations` 找不到迁移目录而崩。
 *
 * `next` 入口是个 JS 文件，靠 `ELECTRON_RUN_AS_NODE=1` 让 Electron 可执行文件当 Node 跑它。
 */
export function packagedServerCommand(paths: {
  resourcesPath: string;
  execPath: string;
  port: number;
  env?: NodeJS.ProcessEnv;
}): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const webDir = join(paths.resourcesPath, "web");
  const nextBin = join(webDir, "node_modules", "next", "dist", "bin", "next");
  return {
    command: paths.execPath,
    args: [nextBin, "start", "-H", "127.0.0.1", "-p", String(paths.port)],
    cwd: webDir,
    env: {
      ...(paths.env ?? process.env),
      ELECTRON_RUN_AS_NODE: "1",
    },
  };
}
