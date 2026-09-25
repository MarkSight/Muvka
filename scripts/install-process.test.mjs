import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { runInstallProcess } from "./install-process.mjs";

// Regression: docs/fixlog/20260920-runtime-install-boundary.md
test("progress arrives before completion; trickling output cannot extend the deadline", async () => {
  let progress = "";
  let finished = false;
  const result = await runInstallProcess(
    process.execPath,
    ["-e", "setInterval(() => console.log('progress'), 30)"],
    {
      timeoutMs: 3000,
      stdout: {
        write: (chunk) => {
          assert.equal(finished, false);
          progress += chunk;
        },
      },
    },
  );
  finished = true;
  assert.ok(progress.includes("progress"));
  assert.equal(result.timedOut, true);
  assert.equal(result.error, undefined);
});

test("cancellation kills descendants, returns control and removes signal handlers", async () => {
  const controller = new AbortController();
  const before = process.listenerCount("SIGINT");
  let descendant;
  let pending = "";
  const result = await runInstallProcess(
    process.execPath,
    [
      "-e",
      `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `,
    ],
    {
      signal: controller.signal,
      timeoutMs: 5000,
      stdout: {
        // A pipe may split "<pid>\r\n" across chunks; only a complete line is the pid.
        write: (chunk) => {
          if (descendant !== undefined) return;
          pending += String(chunk);
          const newline = pending.indexOf("\n");
          if (newline === -1) return;
          descendant = Number(pending.slice(0, newline).trim());
          controller.abort();
        },
      },
    },
  );
  assert.equal(result.cancelled, true);
  assert.equal(result.error, undefined);
  assert.equal(process.listenerCount("SIGINT"), before);
  assert.ok(descendant > 0);
  // Windows process handles can remain observable briefly after termination.
  if (process.platform === "win32") {
    const check = spawnSync("tasklist", ["/FI", `PID eq ${descendant}`, "/FO", "CSV", "/NH"], {
      encoding: "utf8",
    });
    assert.ok(!check.stdout.includes(`"${descendant}"`));
  } else {
    assert.throws(() => process.kill(descendant, 0), /ESRCH/);
  }
});

test("successful commands and spawn failures settle without leaving timers", async () => {
  const ok = await runInstallProcess(process.execPath, ["-e", "console.log('ready')"], {
    echoOutput: false,
  });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /ready/);
  const missing = await runInstallProcess("markartland-nonexistent-installer", [], {
    echoOutput: false,
  });
  assert.equal(missing.error.code, "ENOENT");
});
