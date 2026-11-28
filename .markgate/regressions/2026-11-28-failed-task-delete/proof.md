## MarkGate 回归证明
仓库: D:/3.开发/Muvka
HEAD: 0fd2e558
时间: 2026-11-28T01:10:36+0800
测试命令: bash -c cd apps/web && node ../../scripts/next-build.mjs && node node_modules/@playwright/test/cli.js test -c playwright.tasks.config.ts
修复文件: apps/web/src/app/p/[projectId]/tasks/page.tsx apps/web/src/components/queue/GlobalQueueWidget.tsx

RED（去掉修复）退出码=1（期望非 0）
        at D:\3.开发\Muvka\apps\web\src\app\tasksDelete.e2e.test.tsx:97:76

    Error Context: test-results\tasksDelete\src-app-tasksDelete.e2e-re-eeab6-后中断后可以继续删除剩余勾选项（2026-11-28）\error-context.md

    attachment #2: trace (application/zip) ─────────────────────────────────────────────────────────
    test-results\tasksDelete\src-app-tasksDelete.e2e-re-eeab6-后中断后可以继续删除剩余勾选项（2026-11-28）\trace.zip
    Usage:

        npx playwright show-trace test-results\tasksDelete\src-app-tasksDelete.e2e-re-eeab6-后中断后可以继续删除剩余勾选项（2026-11-28）\trace.zip

    ────────────────────────────────────────────────────────────────────────────────────────────────


[1A[2K  4 failed
    src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 任务页勾选 94 条失败任务后可以删除（2026-11-28） ────────────
    src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 工作助手勾选 94 条失败任务后可以删除（2026-11-28） ───────────
    src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 任务页勾选 94 条失败任务后中断后可以继续删除剩余勾选项（2026-11-28） ──
    src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 工作助手勾选 94 条失败任务后中断后可以继续删除剩余勾选项（2026-11-28） ─

GREEN（带修复）退出码=0（期望 0）
[2m[WebServer] [22mWarning: Cannot polyfill `Path2D`, rendering may be broken.


Running 4 tests using 1 worker

[1A[2K(node:31940) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
(Use `node --trace-warnings ...` to show where the warning was created)


[1A[2K(node:31940) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
(Use `node --trace-warnings ...` to show where the warning was created)


[1A[2K[1/4] src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 任务页勾选 94 条失败任务后可以删除（2026-11-28）
[1A[2K[2/4] src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 工作助手勾选 94 条失败任务后可以删除（2026-11-28）
[1A[2K[3/4] src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 任务页勾选 94 条失败任务后中断后可以继续删除剩余勾选项（2026-11-28）
[1A[2K[4/4] src\app\tasksDelete.e2e.test.tsx:13:7 › regression: 工作助手勾选 94 条失败任务后中断后可以继续删除剩余勾选项（2026-11-28）
[1A[2K  4 passed (7.9s)

裁决: ✅ 通过：去掉修复 RED、带修复 GREEN —— 该测试确实锁住此 bug。
