# Agent 异常中断与对话展示恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 异常、超时、取消、页面切换或进程重启后，保留用户消息、思考、工具步骤、部分回答和明确的 turn 状态，同时不改变现有模型上下文、工具回滚、流式协议、断线续流和项目状态同步契约。

**Architecture:** 保留 `AgentSession.messages` 作为唯一模型上下文，在 `agent_sessions` 增加独立的展示 transcript。服务端将同一组 `SessionEvent` 同时投影到现有流式协议和持久化展示 transcript；活动 turn 注册表继续只负责实时续流、取消与结算。历史接口只读取持久化 transcript，客户端通过 revision 门控避免用旧 history 快照覆盖刚完成或刚失败的本地消息。

**Tech Stack:** TypeScript、Next.js Route Handlers、AI SDK data-stream、React Query、SQLite、Drizzle、Vitest

---

## 调查结论与修复边界

当前失败链路：

1. `AgentSession.send()` 发出 `reasoning_delta`、`tool_call`、`tool_result` 和文本事件。
2. `agentConversationRuntime.ts` 只在内存保存活动 turn 事件。
3. 异常结束后，stream route 在 `finally` 删除活动 turn；进程退出时内存事件也直接消失。
4. `saveAgentSession()` 只保存模型上下文；`visibleHistory()` 只返回用户/助手文本，并主动排除思考和工具协议。
5. 客户端 `onError`/`onFinish` 触发 history 刷新；`ChatSession` 进入非流式状态后会先用旧 `initialMessages` 覆盖本地消息。
6. 因此用户消息、思考、工具步骤、完成/中断状态会全部或部分消失，只留下模型上下文中允许保留的少量助手文本。

必须保持不变：

- `AgentSession.send()` 的模型消息顺序、缓存标记、工具调用和失败回滚。
- 未完成工具协议不得重新进入模型上下文。
- POST 请求体、现有 data-stream part、`sync` 数据项和项目查询失效规则。
- GET `experimental_resume()` 续流、同项目多会话隔离、显式 Stop 和新 turn 替换旧 turn。
- 正常完成、附件、待用户选择、usage、会话标题和 active session 行为。

## 文件结构

- Create: `apps/web/src/lib/server/agentTranscript.ts` — 展示 transcript 类型、事件投影、终态投影和安全归一化。
- Create: `apps/web/src/lib/server/agentTranscriptStore.ts` — transcript 的加载、迁移兼容和节流持久化。
- Create: `apps/web/src/lib/server/agentTranscript.test.ts` — 事件顺序、终态和安全序列化单元测试。
- Create: `apps/web/src/lib/server/agentTranscriptStore.test.ts` — SQLite 往返、旧会话兼容和中断恢复测试。
- Create: `apps/web/src/components/agent/historyReconciliation.ts` — 客户端 history revision 合并判定。
- Create: `apps/web/src/components/agent/historyReconciliation.test.ts` — 防止旧快照覆盖本地 turn。
- Modify: `packages/db/src/schema.ts` — 增加展示 transcript 字段。
- Create: `packages/db/drizzle/0011_agent_transcript.sql` — 增量迁移。
- Modify: `packages/db/drizzle/meta/_journal.json` and create matching snapshot — 注册迁移。
- Modify: `apps/web/src/lib/server/agent.ts` — 新会话初始化、旧会话回填和 transcript 存取入口。
- Modify: `apps/web/src/lib/server/agentConversationRuntime.ts` — 保留续流事件缓冲，增加可区分的取消原因。
- Modify: `apps/web/src/lib/server/agentStreamWriter.ts` — 复用现有显示裁剪与 usage 计算，不改变 wire protocol。
- Modify: `apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts` — 在流式发送前更新 transcript，终态强制落盘，保留 GET 续流。
- Modify: `apps/web/src/app/api/projects/[projectId]/agent/route.ts` — 返回持久化展示 transcript、pending question 和 turn 状态。
- Modify: `apps/web/src/components/agent/AgentConversation.tsx` — revision 门控、恢复 pending question、渲染 turn 状态。
- Modify: `apps/web/src/lib/i18n/dictionaries.ts` — 完成、等待输入、失败、取消、中断状态文案。
- Modify: `apps/web/src/lib/server/agentHistoryPersistence.test.ts` — 更新历史持久化契约。
- Modify: `apps/web/src/lib/server/agentConversationRuntime.test.ts` — 保留实时续流和取消原因覆盖。
- Modify: `apps/web/src/components/agent/agentStreamLifecycle.test.ts` — 保留 POST/GET/DELETE 与同步契约检查。
- Modify: `docs/ARCHITECTURE.md` and `CHANGELOG.md` — 记录双历史边界、失败恢复范围和兼容约束。

### Task 1: 建立可失败的行为测试

- [ ] **Step 1: 为异常结束后的展示恢复写失败测试**

在 `apps/web/src/lib/server/agentTranscript.test.ts` 建立事件序列：

```ts
const events: SessionEvent[] = [
  { type: "turn_started" },
  { type: "reasoning_delta", text: "检查项目状态" },
  {
    type: "tool_call",
    call: { id: "call-1", name: "read_project_state", arguments: { kind: "script_episode" } },
  },
  { type: "tool_result", callId: "call-1", result: { ok: true } },
  { type: "assistant_delta", text: "已取得资料，继续生成。" },
];
```

断言异常终态后仍包含：

```ts
expect(transcript.messages).toMatchObject([
  { role: "user", content: "开始编写故事骨架" },
  {
    role: "assistant",
    content: "已取得资料，继续生成。",
    parts: [
      { type: "reasoning", reasoning: "检查项目状态" },
      { type: "tool-invocation", toolInvocation: { toolCallId: "call-1", state: "result" } },
      { type: "text", text: "已取得资料，继续生成。" },
    ],
  },
]);
expect(transcript.turn).toMatchObject({ state: "failed" });
```

- [ ] **Step 2: 为旧 history 覆盖本地消息写失败测试**

在 `historyReconciliation.test.ts` 断言：

```ts
expect(
  shouldApplyHistorySnapshot({
    status: "error",
    incomingRevision: 10,
    localTurnStartedRevision: 10,
  }),
).toBe(false);

expect(
  shouldApplyHistorySnapshot({
    status: "error",
    incomingRevision: 11,
    localTurnStartedRevision: 10,
  }),
).toBe(true);
```

- [ ] **Step 3: 为进程重启后的 running turn 写失败测试**

在 store 测试中保存 `state: "running"` 的 transcript，清空活动 turn 注册表后重新加载，断言历史接口投影为 `interrupted`，但消息和 parts 不变。

- [ ] **Step 4: 运行测试确认失败原因**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts agentTranscriptStore.test.ts historyReconciliation.test.ts
```

Expected: FAIL，因为 transcript 类型、存储和 revision 判定尚不存在。

### Task 2: 增加独立展示 transcript 数据模型

- [ ] **Step 1: 增加数据库字段和迁移**

在 `agent_sessions` 增加：

```ts
transcript: text("transcript", { mode: "json" })
  .notNull()
  .$type<AgentTranscriptSnapshot>()
  .default({ version: 1, messages: [], turn: null }),
```

迁移使用非破坏性默认值：

```sql
ALTER TABLE `agent_sessions`
ADD `transcript` text DEFAULT '{"version":1,"messages":[],"turn":null}' NOT NULL;
```

- [ ] **Step 2: 定义展示类型**

在 `agentTranscript.ts` 定义：

```ts
type AgentTurnState =
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

interface AgentTranscriptTurn {
  id: string;
  state: AgentTurnState;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

interface AgentTranscriptSnapshot {
  version: 1;
  messages: AgentTranscriptMessage[];
  turn: AgentTranscriptTurn | null;
  pendingUserQuestion: UserQuestion | null;
}
```

- [ ] **Step 3: 实现纯事件投影器**

投影规则：

- 连续 reasoning 只合并到尾部 reasoning part。
- 连续 text 只合并到尾部 text part。
- tool call 切断 reasoning/text 分组。
- tool result 原位更新匹配调用。
- `assistant_text` 只在当前模型轮未收到 delta 时追加。
- user question 写入 transcript 并将 turn 设为 `waiting_input`。
- 工具参数和结果使用安全 JSON 归一化，并沿用现有 2000 字符显示裁剪。

- [ ] **Step 4: 实现终态投影**

```ts
finishAgentTranscriptTurn(snapshot, {
  state: "completed" | "failed" | "cancelled" | "interrupted",
  finishedAt: Date.now(),
  error,
});
```

即使没有助手文本，也必须创建可渲染的状态记录，确保用户消息后能看到“已中断/失败/取消”。

- [ ] **Step 5: 运行纯投影测试**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts
```

Expected: PASS。

### Task 3: 建立可靠且低放大的持久化边界

- [ ] **Step 1: 实现 transcript store**

`agentTranscriptStore.ts` 提供：

```ts
loadAgentTranscript(projectId, sessionId, legacyMessages)
beginTurn(projectId, sessionId, input)
recordEvent(projectId, sessionId, event)
finishTurn(projectId, sessionId, outcome)
flush(projectId, sessionId)
```

- [ ] **Step 2: 兼容旧会话**

当 `transcript.messages` 为空但 `visibleHistory()` 非空时，只做一次文本回填；后续展示始终以 transcript 为唯一来源。不得把展示 transcript 反向写入 `AgentSession.messages`。

- [ ] **Step 3: 控制 SQLite 写入频率**

- 用户消息、附件、tool call、tool result、user question 和终态立即落盘。
- reasoning/text delta 更新内存投影，并最多每 250ms 写一次快照。
- `finally`、`onError`、显式 Stop 和正常完成必须强制 flush。
- 进程硬退出最多损失最后一个节流窗口，不得丢失整轮用户消息、工具步骤或已落盘状态。

- [ ] **Step 4: 测试数据库往返和异常恢复**

覆盖：

- 完整 parts 顺序和 Unicode 文本。
- 循环对象、函数、原型污染键和超长工具结果。
- 旧会话文本回填一次且不重复。
- `running` 记录在无活动 registry 时转成 `interrupted`。
- 多会话互不覆盖。

- [ ] **Step 5: 运行 store 与迁移测试**

Run:

```powershell
corepack pnpm --filter @markartland/db test -- agentTranscriptMigration.test.ts
corepack pnpm --filter @markartland/web test -- agentTranscriptStore.test.ts
```

Expected: PASS。

### Task 4: 接入流式路由且保持现有契约

- [ ] **Step 1: turn 开始时先持久化用户展示消息**

在调用 `session.send()` 前执行 `beginTurn()`，附件保存为稳定数据引用，不在 transcript 中重复保存 base64。

- [ ] **Step 2: 同一事件先投影 transcript，再写现有 stream**

handler 顺序固定为：

```ts
transcriptStore.recordEvent(projectId, sessionId, event);
agentTurnRegistry.record(projectId, sessionId, event);
writeAgentStreamEvent(writer, event, writerState, meta);
```

`writeAgentStreamEvent()`、`sync` 数据项和 GET 重放继续使用当前实现。

- [ ] **Step 3: 精确区分终态**

- `session.send()` 正常返回：`completed`。
- `user_question` 后返回：`waiting_input`。
- 显式 DELETE Stop：`cancelled`。
- 新 turn 替换旧 turn：旧 turn 为 `interrupted`。
- provider/tool/超时错误：`failed`，保存安全错误摘要。
- 服务重启后残留 `running`：history load 时归档为 `interrupted`。

- [ ] **Step 4: 保留活动 turn GET 续流**

不得删除当前 GET route。活动 registry 存在时：

- history 返回最新持久化 transcript 和 `activeTurn`。
- 客户端通过 `experimental_resume()` 重放 registry 缓冲并继续 tail。
- history 不合成活动事件副本，避免与 resume 重复。

- [ ] **Step 5: 验证 POST/GET/DELETE 和 sync**

扩展 `agentStreamLifecycle.test.ts`，断言：

- POST 不因浏览器断开而取消服务端 turn。
- GET 仍读取 `chatId`、attach 活动 turn、等待 `turn.settled`。
- DELETE 传递 sessionId 和取消原因。
- `turn_started` 与写状态工具仍发出原有 `sync`。
- transcript 记录不改变 stream part 名称。

### Task 5: 修复客户端旧快照覆盖与状态展示

- [ ] **Step 1: 使用 history revision 门控**

提交或 quick action 开始时记录 `history.dataUpdatedAt`。只有服务端返回更高 revision，且本地不再 streaming 时，才允许 `setMessages(initialMessages)`。

- [ ] **Step 2: 恢复完整展示元数据**

history 响应支持：

```ts
{
  messages,
  pendingQuestion,
  turn,
  revision
}
```

恢复 reasoning、tool invocation、附件、usage、pending question 和状态，不再从 `visibleHistory()` 猜测。

- [ ] **Step 3: 渲染 turn 状态**

在最后一条助手消息或状态专用行显示：

- 进行中
- 等待用户输入
- 已完成
- 失败
- 已取消
- 意外中断

失败/中断状态不得覆盖已经生成的文本、思考和工具步骤。

- [ ] **Step 4: 防止 pending question 被旧快照清除**

仅当 incoming revision 更新，或 incoming question id 与本地一致时替换本地 pending question。

- [ ] **Step 5: 运行客户端行为测试**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- historyReconciliation.test.ts agentHistoryRestoration.test.ts agentStreamLifecycle.test.ts
```

Expected: PASS。

### Task 6: 回归验证现有对话与状态同步契约

- [ ] **Step 1: 运行 Agent 与 Web 定向测试**

Run:

```powershell
corepack pnpm --filter @markartland/agent test
corepack pnpm --filter @markartland/web test -- agent
```

Expected: PASS。

- [ ] **Step 2: 运行完整类型检查和测试**

Run:

```powershell
corepack pnpm typecheck
corepack pnpm test
```

Expected: PASS。

- [ ] **Step 3: 手工验证六条关键路径**

1. 正常完成：消息、思考、工具步骤、usage 和“已完成”刷新后不变。
2. provider 抛错：保留用户消息和已显示内容，状态为“失败”。
3. provider 超时：保留内容，状态为“失败”，下一轮仍可继续。
4. 显式 Stop：状态为“已取消”，服务端 turn 确实停止。
5. 页面/窗口切换：GET resume 继续实时输出，无重复 parts。
6. 运行中关闭并重启应用：已落盘内容恢复，状态为“意外中断”。

- [ ] **Step 4: 验证项目状态同步未回归**

执行会写入 script workspace、storyboard、task 的工具调用，确认：

- `sync` 仍触发对应 React Query 失效。
- 写入结果立即出现在业务页面。
- transcript 只负责展示，不参与项目状态写入或模型上下文恢复。

### Task 7: 同步架构与变更文档

- [ ] **Step 1: 更新架构文档**

在 Agent chat panel 章节明确：

- 模型上下文与展示 transcript 是两个独立数据域。
- 活动 registry 是实时续流缓存，不是持久化来源。
- 失败回滚只约束模型协议，不删除用户已见的展示事件。
- history revision 防止旧快照覆盖本地新 turn。

- [ ] **Step 2: 更新 changelog**

记录根因、范围和设计理念：修复异常中断后用户消息、思考、工具步骤和状态丢失；保留既有流式、续流、取消、同步和模型历史契约。

- [ ] **Step 3: 最终验证**

Run:

```powershell
corepack pnpm validate
```

Expected: lint、typecheck、test、build 全部通过。

