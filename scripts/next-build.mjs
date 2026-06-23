import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const appDir = process.cwd();
const distDir = join(appDir, ".next");
const env = {
  ...process.env,
  MARKARTLAND_DATA_DIR:
    process.env.MARKARTLAND_DATA_DIR || join(tmpdir(), "markartland-next-build-data"),
};

const result = spawnSync("next", ["build"], {
  env,
  shell: process.platform === "win32",
  stdio: "inherit",
});

if (result.status === 0) process.exit(0);

if (process.platform !== "win32") process.exit(result.status ?? 1);

try {
  createWindowsStandaloneWithoutSymlinks();
  console.log("Rebuilt Next standalone output without symlinks for Windows packaging.");
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(result.status ?? 1);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function copyPath(src, dest) {
  if (!existsSync(src)) return;
  mkdirSync(dirname(dest), { recursive: true });
  const stats = statSync(src);
  if (stats.isDirectory()) {
    cpSync(src, dest, { recursive: true, dereference: true, force: true });
  } else {
    cpSync(src, dest, { dereference: true, force: true });
  }
}

function listFiles(dir, suffix) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffix));
    else if (entry.isFile() && full.endsWith(suffix)) out.push(full);
  }
  return out;
}

function copyTraceFile(traceFile, outputPath, tracingRoot, copied) {
  const traceData = readJson(traceFile);
  const traceFileDir = dirname(traceFile);
  for (const relativeFile of traceData.files ?? []) {
    const tracedFilePath = resolve(traceFileDir, relativeFile);
    const fileOutputPath = join(outputPath, relative(tracingRoot, tracedFilePath));
    if (copied.has(fileOutputPath)) continue;
    copied.add(fileOutputPath);
    copyPath(tracedFilePath, fileOutputPath);
  }
}

function writeStandaloneServer({ outputPath, tracingRoot, requiredServerFiles }) {
  const relativeAppDir = requiredServerFiles.relativeAppDir || relative(tracingRoot, appDir);
  const serverOutputPath = join(outputPath, relativeAppDir, "server.js");
  const nextConfig = {
    ...requiredServerFiles.config,
    distDir: `./${relative(appDir, distDir).replace(/\\/g, "/")}`,
  };
  mkdirSync(dirname(serverOutputPath), { recursive: true });
  writeFileSync(
    serverOutputPath,
    `const path = require("path");

const dir = path.join(__dirname);

process.env.NODE_ENV = "production";
process.chdir(__dirname);

const currentPort = parseInt(process.env.PORT, 10) || 3000;
const hostname = process.env.HOSTNAME || "0.0.0.0";
let keepAliveTimeout = parseInt(process.env.KEEP_ALIVE_TIMEOUT, 10);
const nextConfig = ${JSON.stringify(nextConfig)};

process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);

require("next");
const { startServer } = require("next/dist/server/lib/start-server");

if (
  Number.isNaN(keepAliveTimeout) ||
  !Number.isFinite(keepAliveTimeout) ||
  keepAliveTimeout < 0
) {
  keepAliveTimeout = undefined;
}

startServer({
  dir,
  isDev: false,
  config: nextConfig,
  hostname,
  port: currentPort,
  allowRetry: false,
  keepAliveTimeout,
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
    "utf8",
  );
}

function createWindowsStandaloneWithoutSymlinks() {
  const requiredPath = join(distDir, "required-server-files.json");
  if (!existsSync(requiredPath)) {
    throw new Error("Next build failed before required-server-files.json was created.");
  }

  const requiredServerFiles = readJson(requiredPath);
  const tracingRoot = resolve(appDir, "..", "..");
  const outputPath = join(distDir, "standalone");
  rmSync(outputPath, { recursive: true, force: true });

  const copied = new Set();
  for (const file of requiredServerFiles.files ?? []) {
    copyPath(join(appDir, file), join(outputPath, requiredServerFiles.relativeAppDir, file));
  }
  copyPath(
    join(appDir, "package.json"),
    join(outputPath, requiredServerFiles.relativeAppDir, "package.json"),
  );

  for (const traceFile of [
    join(distDir, "next-server.js.nft.json"),
    ...listFiles(join(distDir, "server"), ".nft.json"),
  ]) {
    copyTraceFile(traceFile, outputPath, tracingRoot, copied);
  }

  writeStandaloneServer({ outputPath, tracingRoot, requiredServerFiles });
  if (!existsSync(join(outputPath, requiredServerFiles.relativeAppDir, "server.js"))) {
    throw new Error("Windows standalone rebuild did not create server.js.");
  }
}
