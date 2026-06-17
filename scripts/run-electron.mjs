#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function shouldSuppressElectronStderrLine(line, platform = process.platform) {
  return (
    platform === "darwin" &&
    line.includes("error messaging the mach port for IMKCFRunLoopWakeUpReliable")
  );
}

export function electronBin(cwd = process.cwd()) {
  return createRequire(resolve(cwd, "package.json"))("electron");
}

export function electronSpawnOptions(cwd = process.cwd(), env = process.env) {
  return {
    cwd,
    env,
    stdio: ["inherit", "inherit", "pipe"],
  };
}

function run() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: node scripts/run-electron.mjs <electron args...>");
    process.exitCode = 1;
    return;
  }

  const child = spawn(electronBin(), args, electronSpawnOptions());

  let pending = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!shouldSuppressElectronStderrLine(line)) process.stderr.write(`${line}\n`);
    }
  });
  child.stderr.on("end", () => {
    if (pending && !shouldSuppressElectronStderrLine(pending)) process.stderr.write(pending);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run();
}
