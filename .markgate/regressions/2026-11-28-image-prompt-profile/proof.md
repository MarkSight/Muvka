## MarkGate 回归证明
仓库: D:/3.开发/Muvka
HEAD: 0fd2e558
时间: 2026-11-28T00:39:25+0800
测试命令: bash -c cd apps/web && exec node node_modules/vitest/vitest.mjs run --maxWorkers 2 --silent=true --reporter=dot src/lib/server/promptGeneration.test.ts src/lib/server/workerImageContinuity.test.ts "src/app/api/projects/[projectId]/generation-capabilities/route.test.ts" src/lib/server/imageModelReferenceLimit.test.ts -t "Studio|动态 ComfyUI 工作流引用|个人连接显式引用"
修复文件: apps/web/src/lib/server/modelRef.ts apps/web/src/lib/server/workers.ts apps/web/src/lib/server/promptGeneration.ts apps/web/src/app/api/projects/[projectId]/generation-capabilities/route.ts apps/web/src/lib/server/imageRefineCapability.ts

RED（去掉修复）退出码=1（期望非 0）

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[6/7]⎯


 Test Files  4 failed (4)
      Tests  7 failed | 1 passed | 89 skipped (97)
   Start at  00:39:16
   Duration  3.79s (transform 6.39s, setup 67ms, import 10.76s, tests 1.03s, environment 0ms)


GREEN（带修复）退出码=0（期望 0）
 RUN  v4.1.12 D:/3.开发/Muvka/apps/web

--·---------·-----···-----------------------------------------···--------------------------------

 Test Files  4 passed (4)
      Tests  8 passed | 89 skipped (97)
   Start at  00:39:21
   Duration  3.66s (transform 6.18s, setup 83ms, import 10.58s, tests 919ms, environment 0ms)


裁决: ✅ 通过：去掉修复 RED、带修复 GREEN —— 该测试确实锁住此 bug。
