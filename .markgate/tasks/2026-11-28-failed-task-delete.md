记录标识：2026-11-28-failed-task-delete
任务形态：修复 bug

## 入口闸门

用户在任务队列确认“删除所选”后，所选失败记录应从列表消失。保留未选记录、项目隔离、运行中任务及单条操作的现有行为。使用隔离的测试任务执行删除。

完整链路经过任务页和队列浮窗的勾选、确认、客户端请求、项目批量路由、任务中心删除和列表刷新。核对勾选数量与单请求限制，以及中断后再操作的结果。

## 分工

项目 `D:\3.开发\Muvka`，基线 `0fd2e558`。保留工作区已有修改。

| 任务 ID | 负责人 | 写入边界与交付 |
| --- | --- | --- |
| 2026-11-28-failed-task-delete | Codex | 独占本次实现、测试、复盘，负责复现、修复和验收。 |
| 2026-11-28-failed-task-delete-storage-review | DSH | 只读核查任务中心、数据库与旧任务的删除路径，交回发现、现有测试依据。 |
| 2026-11-28-failed-task-delete-route-review | Claude Desktop | 只读复核批量路由约束及请求数量。原生创建入口返回 claude_native_create_unavailable，未创建会话。 |

DSH 已为存储复核建立会话 `1d759feb-f265-4747-be09-94af6ed30bba`，原通道两次投递均返回 `new_session_model_route_changed`，状态未收到原生回合。

## 开发说明

只读现场统计显示两组失败记录，数量为 94 和 22，任务表无入向外键。两处界面均提交整个勾选数组，项目路由拒绝单次超过 50 个编号的请求。原有批量路由、删除、列表及卡片的四个测试文件在修改实现前通过 36 项。

改动范围（本次文件）：apps/web/src/lib/taskBatch.ts,apps/web/src/lib/client/taskQueueStore.ts,apps/web/src/lib/client/taskQueueStore.test.ts,apps/web/src/app/api/projects/[projectId]/tasks/route.ts,apps/web/src/app/p/[projectId]/tasks/page.tsx,apps/web/src/components/queue/GlobalQueueWidget.tsx,apps/web/src/components/queue/GlobalQueueWidget.test.tsx,apps/web/src/lib/i18n/dictionaries.ts,apps/web/playwright.tasks.config.ts,apps/web/src/app/tasksDelete.e2e.test.tsx,CHANGELOG.md,docs/fixlog/2026-11-28-批量删除失败任务.md,.markgate/tasks/2026-11-28-failed-task-delete.md,.markgate/regressions/2026-11-28-failed-task-delete/proof.md

契约词：TASK_BATCH_MAX_IDS
owner：apps/web/src/lib/taskBatch.ts
检索命令：rg -l TASK_BATCH_MAX_IDS apps/web/src
命中文件数：3

共享 owner：apps/web/src/lib/client/taskQueueStore.ts
消费路径：apps/web/src/app/p/[projectId]/tasks/page.tsx；apps/web/src/components/queue/GlobalQueueWidget.tsx
覆盖测试：apps/web/src/app/tasksDelete.e2e.test.tsx

## 测试层级

先用隔离数据库中的 95 条失败记录及一条成功记录，复现勾选 94 条并确认删除。预测旧页面会发送一次 94 条的请求，得到 HTTP 400。修复后同一操作应收到两个成功响应，两个队列入口都应只剩一条未选失败记录和一条成功记录。取消确认应发送零次删除请求。

实际结果：旧生产构建两个入口均输出“提交 94 条，后台返回 400”。修复版三轮共 12 个浏览器用例通过；取消确认时零请求，确认一次分为 50 和 44。中断后数据库里仍有 46 条（含未选的失败项和已完成项），重新确认 44 条后只剩这两条。两组单元及界面契约测试分别通过 70 项和 33 项。生产构建退出 0。

MarkGate `regress` 仅临时撤下两个界面的修复并重新编译，四项浏览器用例均红，退出 1。恢复修复、重新编译后同四项均绿，退出 0。证据在 `.markgate/regressions/2026-11-28-failed-task-delete/proof.md`。

## 设计符合性对照

行为 | 实现位置 | 回归用例
--- | --- | ---
两个入口一次确认超过 50 条 | apps/web/src/lib/client/taskQueueStore.ts:deleteSelectedTasks | apps/web/src/app/tasksDelete.e2e.test.tsx::勾选 94 条失败任务
按真实结果合计 | apps/web/src/lib/client/taskQueueStore.ts:batch.skipped.length | apps/web/src/lib/client/taskQueueStore.test.ts::sums actual deletions and skips across two full batches
发生请求错误时停止后续提交 | apps/web/src/lib/client/taskQueueStore.ts:await api | apps/web/src/lib/client/taskQueueStore.test.ts::stops sending further batches after a request fails
路由保留单次上限 | apps/web/src/app/api/projects/[projectId]/tasks/route.ts:readBatchTaskIds | apps/web/src/app/api/projects/[projectId]/tasks/route.test.ts::an oversized list

## 决策记录

按既有 API 和历史测试保留每个请求 50 条的限制。分批处理一次确认的选区，刷新时保留用户排除的记录。

首次核对有 18 条分镜任务尚未结束，先在独立服务中完成验收。用户随后明确要求“直接重启”。经旧进程身份核验和构建目录边界核验，使用启动器的停服入口切换已经实测的构建，保留上一份构建供回退。

## 反向回归对冲

旧接口的单次 51 条仍返回 400，未结束任务和其他项目的任务仍受保护。旧生产构建上的取消确认已核对为零删除请求，同一操作在新构建继续通过。受影响的列表布局、渐进加载、字典与项目队列接线均通过原有用例。

## 逐文件审查

apps/web/src/lib/taskBatch.ts | PASS | 请求上限在浏览器和路由之间共用。

apps/web/src/lib/client/taskQueueStore.ts | PASS | 切取确认快照，按顺序等待每批结果，错误停止后续请求。

apps/web/src/lib/client/taskQueueStore.test.ts | PASS | 整两批、跳过条数和中断后不发第三批均有断言。

apps/web/src/app/api/projects/[projectId]/tasks/route.ts | PASS | 复用同值上限，沿用既有输入校验与项目守卫。

apps/web/src/app/p/[projectId]/tasks/page.tsx | PASS | 一次确认，完成或中断均重新获取列表。

apps/web/src/components/queue/GlobalQueueWidget.tsx | PASS | 在每批返回后合计，刷新时保留用户取消的勾选。

apps/web/src/components/queue/GlobalQueueWidget.test.tsx | PASS | 核对接入共用删除入口与危险操作确认。

apps/web/src/lib/i18n/dictionaries.ts | PASS | 三种语言均补上中断后核对剩余项的提示。

apps/web/playwright.tasks.config.ts | PASS | 生产构建的浏览器测试沿用项目已有的隔离数据根。

apps/web/src/app/tasksDelete.e2e.test.tsx | PASS | 两个实际界面分别操作 SQLite 任务，涵盖取消、正常删除、断开重试和刷新。

CHANGELOG.md | PASS | 当日条目链接本次复盘。

docs/fixlog/2026-11-28-批量删除失败任务.md | PASS | 现场统计、修复前响应和修复后剩余行均与运行结果对应。

## 内部自检

状态：DONE

本机 4520 服务已从 PID 27556 重启为 2740。健康握手通过，登录页 HTTP 200 且携带新版构建 ID `aJT5cosZaSm0B4frMgF4y`，实际返回的任务页脚本 SHA-256 与隔离验收的构建相同。删除操作只在测试数据上执行。

紧邻重启时的现场为 15 条排队、1 条运行。新进程开始执行任务后复查，镜头 3-1 的在途分镜图片任务进入已取消，队列中 1 条正在运行并有新心跳，14 条仍排队。没有手动重投图片生成。桌面复核通道的单项阻塞见分工。代码审查是自评，浏览器输出、数据库计数和文件摘要来自实际运行。
