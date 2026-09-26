/**
 * 安装子进程边界（`scripts/install-process.mjs`）的回归守卫。
 *
 * 为什么用真子进程：这里要守的正是 Node 的进程语义——输出边到边转发、超时按固定截止时间算、
 * 取消要连子孙进程一起收掉、信号监听器不能泄漏。用假 spawn 就绕过了这些行为。
 * 守护的契约：进度输出在结束前就开始转发；持续输出的子进程不能靠「有新输出」延长截止时间；
 * 超时/取消后返回 `{ timedOut | cancelled }` 且 `error` 为 undefined；取消要清掉子孙进程并
 * 复原 SIGINT 监听器数量。
 * 来源：docs/fixlog/20260920-runtime-install-boundary.md。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { runInstallProcess } from "./install-process.mjs";

// 回归来源：docs/fixlog/20260920-runtime-install-boundary.md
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
  // 子进程先打印孙进程 pid 再自我挂起；拿到 pid 就断言它已被一起收掉。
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
        // 管道可能把 `<pid>\r\n` 拆成两个 chunk，只有收到完整一行才算 pid。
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
  // Windows 上进程句柄在终止后可能短暂仍可见，用 tasklist 确认；类 Unix 直接探活。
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
  // 成功路径不转发输出（echoOutput: false），只回传捕获到的 stdout。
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
