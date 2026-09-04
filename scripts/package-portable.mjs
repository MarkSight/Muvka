#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_NAME = "MarkArtLand-Trial-Windows-x64";
const RELEASE_ROOT = join(ROOT, "release");
const FINAL_DIR = join(RELEASE_ROOT, RELEASE_NAME);
const WORKSPACE_PACKAGES = ["shared", "db", "agent", "skills", "providers", "tasks"];
const TRIAL_BUILD_ENV = "trial";

function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: "inherit",
    shell: process.platform === "win32" && !command.endsWith(".exe"),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
}

function pnpm(args, options = {}) {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
    return run(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  return run(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, options);
}

function withPreservedInstallMetadata(callback) {
  const metadataRoot = join(ROOT, "node_modules");
  const names = [".modules.yaml", ".package-map.json", ".pnpm-workspace-state-v1.json"];
  const snapshots = names.map((name) => {
    const path = join(metadataRoot, name);
    return { path, contents: existsSync(path) ? readFileSync(path) : null };
  });
  try {
    return callback();
  } finally {
    for (const snapshot of snapshots) {
      if (snapshot.contents) writeFileSync(snapshot.path, snapshot.contents);
    }
  }
}

export function assertInside(parent, child) {
  const value = relative(resolve(parent), resolve(child));
  if (value.startsWith("..") || isAbsolute(value)) {
    throw new Error(`Unsafe portable path: ${child}`);
  }
}

function copyDirectory(source, target) {
  if (!existsSync(source)) throw new Error(`Required source directory missing: ${source}`);
  cpSync(source, target, { recursive: true, force: true });
}

function replaceWorkspacePackages(webRoot) {
  const scopeRoot = join(webRoot, "node_modules", "@markartland");
  mkdirSync(scopeRoot, { recursive: true });
  for (const name of WORKSPACE_PACKAGES) {
    const source = join(ROOT, "packages", name);
    const target = join(scopeRoot, name);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    copyFileSync(join(source, "package.json"), join(target, "package.json"));
    copyDirectory(join(source, "dist"), join(target, "dist"));
    if (name === "db") copyDirectory(join(source, "drizzle"), join(target, "drizzle"));
  }

  const virtualStore = join(webRoot, "node_modules", ".pnpm");
  if (existsSync(virtualStore)) {
    for (const entry of readdirSync(virtualStore)) {
      if (entry.startsWith("@markartland+")) {
        rmSync(join(virtualStore, entry), { recursive: true, force: true });
      }
    }
    rmSync(join(virtualStore, "node_modules", "@markartland"), {
      recursive: true,
      force: true,
    });
  }
}

const PRUNED_DIRECTORY_NAMES = new Set([
  "__tests__",
  "test",
  "tests",
  "docs",
  "example",
  "examples",
  "benchmark",
  "benchmarks",
  ".github",
]);

function pruneProductionTree(root) {
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (PRUNED_DIRECTORY_NAMES.has(entry.name)) {
          rmSync(path, { recursive: true, force: true });
        } else {
          visit(path);
        }
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      const removableDocumentation =
        /^(readme|changelog|contributing|authors|history)(\..+)?$/.test(lower) &&
        !lower.startsWith("license");
      if (
        removableDocumentation ||
        lower.endsWith(".map") ||
        lower.endsWith(".d.ts") ||
        lower.endsWith(".d.mts") ||
        lower.endsWith(".d.cts") ||
        /\.(test|spec)\.[cm]?js$/.test(lower)
      ) {
        rmSync(path, { force: true });
      }
    }
  };
  visit(root);
}

function installNativeSqlite(webRoot) {
  const source = join(
    ROOT,
    "apps",
    "web",
    "node_modules",
    "better-sqlite3",
    "build",
    "Release",
    "better_sqlite3.node",
  );
  if (!existsSync(source))
    throw new Error("better-sqlite3 prebuilt binary is missing before packaging");
  const packageLink = join(webRoot, "node_modules", "better-sqlite3");
  const packageRoot = realpathSync(packageLink);
  assertInside(webRoot, packageRoot);
  const destination = join(packageRoot, "build", "Release", "better_sqlite3.node");
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

export function requiredPortablePaths() {
  return [
    "MarkArtLand.exe",
    "runtime/node.exe",
    "runtime/boot.cjs",
    "app/package.json",
    "app/scripts/runtime-host.mjs",
    "app/apps/web/.next/BUILD_ID",
    "app/apps/web/node_modules/next/dist/bin/next",
    "app/apps/web/node_modules/better-sqlite3/package.json",
  ];
}

export function buildObfuscatedBoot(source) {
  const encoded = gzipSync(Buffer.from(source, "utf8"), { level: 9 }).toString("base64");
  return `"use strict";const{gunzipSync:g}=require("node:zlib"),{join:j}=require("node:path");process.env.MARKARTLAND_PORTABLE_APP_ROOT=j(__dirname,"..","app");const s=g(Buffer.from("${encoded}","base64")).toString("utf8");import("data:text/javascript;base64,"+Buffer.from(s).toString("base64")).then(m=>m.runPortableLauncher()).catch(e=>{console.error("["+(e.code||"PORTABLE_START_FAILED")+"] "+e.message);process.exitCode=1});`;
}

function writeLaunchers(stageRoot) {
  const policySource = readFileSync(join(ROOT, "scripts", "trial-policy.mjs"), "utf8");
  const policyUrl = `data:text/javascript;base64,${Buffer.from(policySource).toString("base64")}`;
  const launcherSource = readFileSync(
    join(ROOT, "scripts", "portable-launcher.mjs"),
    "utf8",
  ).replace('"./trial-policy.mjs"', `"${policyUrl}"`);
  const runtimeRoot = join(stageRoot, "runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  copyFileSync(process.execPath, join(runtimeRoot, "node.exe"));
  writeFileSync(join(runtimeRoot, "boot.cjs"), buildObfuscatedBoot(launcherSource), "utf8");
  const windowsRoot = process.env.WINDIR || "C:\\Windows";
  const compiler = join(windowsRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(compiler)) {
    throw new Error(`Windows C# compiler is missing: ${compiler}`);
  }
  run(compiler, [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    `/win32icon:${join(ROOT, "apps", "web", "public", "favicon.ico")}`,
    `/out:${join(stageRoot, "MarkArtLand.exe")}`,
    join(ROOT, "scripts", "portable-windows-launcher.cs"),
  ]);
}

function writeRuntimeFiles(stageRoot) {
  const appRoot = join(stageRoot, "app");
  const rootPackage = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(
    join(appRoot, "package.json"),
    `${JSON.stringify({ name: rootPackage.name, version: rootPackage.version, private: true, type: "module" }, null, 2)}\n`,
  );
  mkdirSync(join(appRoot, "scripts"), { recursive: true });
  copyFileSync(
    join(ROOT, "scripts", "runtime-host.mjs"),
    join(appRoot, "scripts", "runtime-host.mjs"),
  );
}

function writeReadme(stageRoot) {
  writeFileSync(
    join(stageRoot, "使用说明.txt"),
    [
      "MarkArtLand Windows x64 绿色试用版",
      "",
      "1. 保持本文件夹结构不变。",
      "2. 双击“MarkArtLand.exe”。",
      "3. 首次启动会在当前 Windows 用户目录创建 .markartland 数据目录。",
      "4. 试用期包含 2026-09-30 当天，2026-10-01 起停止使用。",
      "5. 本包已内置 Node、Next、SQLite 原生组件、数据库迁移和技能库。",
      "",
      "说明：这是本地离线试用限制与基础代码混淆，不等同于不可绕过的硬件 DRM。",
      "",
    ].join("\r\n"),
    "utf8",
  );
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function collectFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files.sort();
}

function collectPortableJunctions(root) {
  const junctions = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink() || lstatSync(path).isSymbolicLink()) {
        const target = realpathSync(path);
        assertInside(root, target);
        junctions.push({ path: relative(root, path), target: relative(root, target) });
      } else if (entry.isDirectory()) {
        visit(path);
      }
    }
  };
  visit(root);
  return junctions;
}

function verifyPortableTree(stageRoot) {
  const missing = requiredPortablePaths().filter(
    (path) => !existsSync(join(stageRoot, ...path.split("/"))),
  );
  const webRoot = join(stageRoot, "app", "apps", "web");
  const sqliteLink = join(webRoot, "node_modules", "better-sqlite3");
  const additional = [
    join(realpathSync(sqliteLink), "build", "Release", "better_sqlite3.node"),
    join(webRoot, "node_modules", "@markartland", "db", "drizzle", "meta", "_journal.json"),
    join(webRoot, "node_modules", "@markartland", "skills", "dist", "library"),
  ];
  for (const path of additional) if (!existsSync(path)) missing.push(relative(stageRoot, path));
  if (missing.length) throw new Error(`Portable runtime is incomplete: ${missing.join(", ")}`);

  const forbidden = [
    join(stageRoot, "启动 MarkArtLand.cmd"),
    join(webRoot, "src"),
    join(webRoot, ".next", "cache"),
    ...WORKSPACE_PACKAGES.map((name) => join(webRoot, "node_modules", "@markartland", name, "src")),
  ].filter(existsSync);
  if (forbidden.length) {
    throw new Error(`Portable runtime still contains development sources: ${forbidden.join(", ")}`);
  }

  const executable = readFileSync(join(stageRoot, "MarkArtLand.exe"));
  if (executable.length < 4096 || executable[0] !== 0x4d || executable[1] !== 0x5a) {
    throw new Error("Portable Windows launcher is not a valid PE executable");
  }

  const sourceMaps = collectFiles(join(webRoot, ".next")).filter((path) => path.endsWith(".map"));
  if (sourceMaps.length) {
    throw new Error(`Portable runtime still contains source maps: ${sourceMaps[0]}`);
  }

  const nodeExe = join(stageRoot, "runtime", "node.exe");
  const result = spawnSync(
    nodeExe,
    [
      "-e",
      "const D=require('./node_modules/better-sqlite3');const d=new D(':memory:');if(d.prepare('select 1 v').get().v!==1)process.exit(2);d.close();console.log('SQLITE_ABI_OK')",
    ],
    { cwd: webRoot, encoding: "utf8" },
  );
  if (result.status !== 0 || !result.stdout.includes("SQLITE_ABI_OK")) {
    throw new Error(`Packaged SQLite ABI check failed: ${result.stderr || result.stdout}`);
  }
}

function writeManifest(stageRoot) {
  const files = collectFiles(stageRoot).filter((path) => !path.endsWith(`${sep}manifest.json`));
  const entries = files.map((path) => ({
    path: relative(stageRoot, path).split(sep).join("/"),
    bytes: statSync(path).size,
    sha256: hashFile(path),
  }));
  writeFileSync(
    join(stageRoot, "manifest.json"),
    `${JSON.stringify(
      {
        product: "MarkArtLand",
        edition: "trial",
        platform: "win32-x64",
        node: process.version,
        files: entries.length,
        bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
        entries,
      },
      null,
      2,
    )}\n`,
  );
}

function publishStage(stageRoot) {
  const backup = join(RELEASE_ROOT, `.${RELEASE_NAME}-previous-${process.pid}`);
  const junctions = collectPortableJunctions(stageRoot);
  rmSync(backup, { recursive: true, force: true });
  if (existsSync(FINAL_DIR)) renameSync(FINAL_DIR, backup);
  try {
    renameSync(stageRoot, FINAL_DIR);
    for (const junction of junctions) {
      const path = join(FINAL_DIR, junction.path);
      unlinkSync(path);
      symlinkSync(join(FINAL_DIR, junction.target), path, "junction");
    }
    verifyPortableTree(FINAL_DIR);
    rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (existsSync(backup) && !existsSync(FINAL_DIR)) renameSync(backup, FINAL_DIR);
    throw error;
  }
}

export function packagePortable() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Windows x64 is required to build this portable edition");
  }
  mkdirSync(RELEASE_ROOT, { recursive: true });
  const stageRoot = join(RELEASE_ROOT, `.${RELEASE_NAME}-building-${process.pid}`);
  assertInside(RELEASE_ROOT, stageRoot);
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(join(stageRoot, "app", "apps"), { recursive: true });
  const webRoot = join(stageRoot, "app", "apps", "web");
  try {
    const buildEnv = { ...process.env, NEXT_PUBLIC_MARKARTLAND_EDITION: TRIAL_BUILD_ENV };
    pnpm(["--filter", "./packages/*", "build"]);
    pnpm(["--filter", "@markartland/web", "build"], { env: buildEnv });
    withPreservedInstallMetadata(() =>
      pnpm(["--filter", "@markartland/web", "deploy", "--prod", "--legacy", webRoot]),
    );
    copyDirectory(join(ROOT, "apps", "web", ".next"), join(webRoot, ".next"));
    copyDirectory(join(ROOT, "apps", "web", "public"), join(webRoot, "public"));
    rmSync(join(webRoot, "src"), { recursive: true, force: true });
    for (const name of [
      "next.config.ts",
      "next-env.d.ts",
      "postcss.config.mjs",
      "tailwind.config.ts",
      "tsconfig.json",
      "vitest.config.ts",
    ]) {
      rmSync(join(webRoot, name), { force: true });
    }
    writeFileSync(
      join(webRoot, "next.config.mjs"),
      "export default { compress: true, poweredByHeader: false };\n",
    );
    replaceWorkspacePackages(webRoot);
    installNativeSqlite(webRoot);
    pruneProductionTree(join(webRoot, "node_modules"));
    rmSync(join(webRoot, ".next", "cache"), { recursive: true, force: true });
    for (const path of collectFiles(join(webRoot, ".next"))) {
      if (path.endsWith(".map")) rmSync(path, { force: true });
    }
    writeRuntimeFiles(stageRoot);
    writeLaunchers(stageRoot);
    writeReadme(stageRoot);
    verifyPortableTree(stageRoot);
    writeManifest(stageRoot);
    publishStage(stageRoot);
    rmSync(join(ROOT, "apps", "web", ".next"), { recursive: true, force: true });
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true });
    rmSync(join(ROOT, "apps", "web", ".next"), { recursive: true, force: true });
    throw error;
  }
  const manifest = JSON.parse(readFileSync(join(FINAL_DIR, "manifest.json"), "utf8"));
  console.log(`PORTABLE_READY ${FINAL_DIR}`);
  console.log(`PORTABLE_FILES ${manifest.files}`);
  console.log(`PORTABLE_BYTES ${manifest.bytes}`);
  return FINAL_DIR;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    packagePortable();
  } catch (error) {
    console.error(`PORTABLE_BUILD_FAILED ${error.message}`);
    process.exitCode = 1;
  }
}
