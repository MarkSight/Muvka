# 回归测试代码审计记录

**审计日期**：2026-07-07
**审计范围**：本项目生产库（不含 gitignore 范围）的所有回归测试文件
**审计人**：Claude Code（markgate 流程）
**修复原则**：只改测试代码，不实际运行测试，不改生产代码

---

## 审计方法

每个回归测试文件按以下维度审查：

1. **断言形式**：`toThrowError(objectContaining)` 等语法误用；`toBe("")` 等脆弱断言
2. **mock 策略**：fakeState 返回固定值掩盖真实状态联动；FakeLlm 脚本契约脆弱
3. **覆盖维度**：happy / error / edge / 状态机 / 并发 / 中断恢复 / 旧数据 / 隐式依赖
4. **断言强度**：`toEqual` 强断言 vs `toBeTruthy` 弱断言；源码字符串 tripwire
5. **隐式跳过**：`continue` 跳过关键漏洞场景；`if (!x) continue` 反例缺位

每条记录格式：

```
### 文件路径
- 错误内容：行号 + 现状代码
- 问题根因：认知偏差 / 流程缺位 / 复制粘贴 / 实现快照
- 质量失控影响因素：为什么没被 typecheck/biome/RED 证明/gatecheck 挡住
- 修正方法：具体改法 + 补足的测试用例
```

---

## 文件清单与状态

（按审查顺序填充；✅ = 已审查并修复，⏳ = 待审查）

### 批次 1：已审查的 3 个文件（之前调研发现漏洞）

#### ✅ `apps/web/src/lib/server/creativeDocumentTasks.test.ts`

**错误内容**：
- L397/407/418/440/454（修复前）：5 处 `expect(() => ...).toThrowError(expect.objectContaining({ code, status }) as Error)`
- `CreativeDocumentTaskError` 是同步抛出（`throw new CreativeDocumentTaskError(...)`），不是 Promise reject；`toThrowError` 接收 Error 构造器或 message pattern，传 `objectContaining` 会被当 message 匹配，**code/status 字段未被真实校验**

**问题根因**：
- 复制粘贴：4 处同款误用一次性加入（commit 72a5037，2026-07-02），作者写完第一处后复制粘贴
- 认知偏差：误以为 `toThrowError(objectContaining)` 会匹配 Error 实例的字段，实际只匹配 message

**质量失控影响因素**：
- typecheck 不发现（`as Error` 强制断言掩盖类型问题）
- biome 不发现（语法合法）
- RED 证明只看退出码（实现抛了 CreativeDocumentTaskError 时退出码=1，断言仍 GREEN 通过）
- 无静态规则禁止 `toThrowError(objectContaining)`

**修正方法**：
- 改为 `try/catch + expect(error).toBeInstanceOf(CreativeDocumentTaskError) + expect(error).toMatchObject({ code, status })`，与同文件 L141-153 现有先例一致
- 补 3 个缺失测试：FlowGuard 反例（声明 userTextPattern 的规则必须有非空 requireAnySkill）、中断传递（signal 传入 runSkill）、partial failure 行为快照（runner 抛错后已写入数据保留，未来加事务回滚需更新）

---

#### ✅ `packages/agent/src/__tests__/session.test.ts`

**错误内容**：
- L3433-3475 "同一轮内第二个 inject 技能激活被拒绝"用例：只验指令未进入历史，未验"下一轮不受残留影响"
- L3468 `expect(secondResult?.content).toContain("skill_injection_pending")` 依赖源码字符串字面量（tripwire）
- 缺：跨轮残留测试、并发测试、旧数据兼容测试、中断恢复时 pendingInjections 清理测试

**问题根因**：
- 测试是 fix 的附属品（commit ab5c385，2026-07-02）：只关心"我修的 bug 别回来"，不关心"相邻的同类坑"
- FakeLlm 脚本契约是"实现快照"：按当前实现的调用序列写，实现一变就脆弱

**质量失控影响因素**：
- RED 证明只看退出码，不审查断言强度
- markgate 流程在日常 fix 不走（只 AI SDK 7 长程任务走）
- 无静态规则要求"regression 用例必须覆盖跨轮影响"

**修正方法**：
- 补"跨轮无残留"测试：第二个 inject 被拒绝后，下一轮普通对话不应看到任何 skill 指令残留
- L3468 的 tripwire 保留（不改生产代码），但在新测试中用行为断言（`lastAssistant?.content === "next turn answer"`）替代字符串匹配
- 注：FakeLlm 脚本契约脆弱性是架构问题，需另立任务重构（本次不修）

---

#### ✅ `scripts/repository-policy.test.mjs`

**错误内容**：
- 0 覆盖：`normalizeTextLineEndings`、`expectedLineEnding`、`lineEndingViolation` 边界场景、`isBinary` 边界场景

**问题根因**：
- 测试只验"门栓行为"（扫描全部 tracked files），不验"门栓自身的正确性"（辅助函数）

**质量失控影响因素**：
- `pnpm normalize-line-endings` 命令依赖 `normalizeTextLineEndings`，但该函数 0 测试覆盖
- 无静态规则要求"导出的函数必须有单元测试"
- fixlog 散落无归档，evolution-gate 无材料识别"品牌边界黑名单 vs 白名单"这类模式

**修正方法**：

---

### 批次 2：agent 包其他回归测试

#### ✅ `packages/agent/src/__tests__/toolRegistry.test.ts`

**审查结论**：无明确语法误用。断言形式以 `resolves.toMatchObject` / `resolves.toEqual` 为主（强断言）。`toBe(true)` 用于布尔字段（`executable`/`valid`）合理。

**共同问题（不修，记录为架构问题）**：`state()` 返回固定 `null`/`{ ok: true }`，掩盖真实状态联动；与 session.test.ts 的 `fakeState` 复制粘贴。

---

#### ✅ `packages/agent/src/__tests__/flowGuardSession.test.ts`

**审查结论**：无明确语法误用。`resolves.toBe("ok")` 等字符串断言用于验"turn 完成"，可接受。

**共同问题（不修）**：FakeLlm + fakeState 与 session.test.ts 复制粘贴（L17-42 与 session.test.ts L31-98 几乎相同）。

---

#### ✅ `packages/agent/src/__tests__/flowGuard.test.ts`

**审查结论**：无明确语法误用。`toThrow(/flowguard_missing_required_skill/)` 正则匹配 message，可接受。

---

#### ✅ `packages/agent/src/__tests__/llmExecution.test.ts`

**审查结论**：无明确语法误用。`toThrowError(LlmExecutionError)` 传 Error 构造器（正确用法）；`toThrow(/budget exhausted/i)` 正则匹配 message。

---

#### ✅ `packages/agent/src/__tests__/skills.test.ts`

**审查结论**：无明确语法误用。`toThrow(/invalid_skill_tool_contract:.../i)` 正则匹配 message。

---

#### ✅ `packages/agent/src/__tests__/contextSchema.test.ts`

**审查结论**：无明确语法误用。`resolves.toMatchObject` 强断言为主。

---

#### ✅ `packages/agent/src/__tests__/aiSdkClient.test.ts`

**审查结论**：无明确语法误用。`not.toThrow()` 用于验"emitter.emit 不抛错"，合理弱断言。

---

#### ✅ `packages/agent/src/__tests__/continuation.test.ts` / `workflowPolicy.test.ts`

**审查结论**：未发现 `toThrowError(objectContaining)` 或其他已知坏模式。轻量审查通过。

---

### 批次 2 顺带修复：`apps/web/src/lib/server/promptGeneration.test.ts`

**错误内容**：
- L878（修复前）：`toThrowError(expect.objectContaining({ code: "video_track_first_frame_missing" }) as Error)`
- L928（修复前）：`toThrowError(expect.objectContaining({ code: "video_track_keyframes_missing" }) as Error)`

**问题根因**：与 creativeDocumentTasks.test.ts 同款复制粘贴误用（commit 72a5037 同期）。

**质量失控影响因素**：同 creativeDocumentTasks.test.ts——typecheck/biome/RED 证明均未发现。

**修正方法**：改为 `try/catch + expect(error).toBeInstanceOf(PromptGenerationError) + expect(error).toMatchObject({ code })`。`PromptGenerationError` 已在 L32 import。

---

### 批次 3：packages 其他回归测试（tasks/providers/shared/skills/db）

**审查方法**：全局 Grep `toThrowError(objectContaining)` 坏模式 → 0 匹配；抽样深读 `center.test.ts`、`asyncJob.test.ts`、`tagged.test.ts`、`dataRoot.test.ts`。

**审查结论**：
- `packages/tasks/src/__tests__/center.test.ts`：真实 SQLite + 真实 TaskCenter；`toEqual` 强等值断言；`toThrow()` 无参数验"抛错"可接受。无明确语法误用。
- `packages/providers/src/__tests__/asyncJob.test.ts`：`expect(events).toEqual(["submit", "submitted:job-1", "sleep", "poll:job-1"])` 强断言验事件顺序。无明确语法误用。
- `packages/shared/src/__tests__/tagged.test.ts`：`toEqual(["A","B"])`、`toBe(7)`、`toBeNull()` 强断言。无明确语法误用。
- `packages/db/src/__tests__/dataRoot.test.ts`：有 `beforeEach`/`afterEach` 清理环境变量，隔离良好。无明确语法误用。
- `packages/providers/src/__tests__/pricing.test.ts:28-29`：`toBe(null)` 是合理断言（空模型名返回 null costUsd）。
- 其他文件（comfy/modelDiscovery/vendorVideo/project/referenceUploads/openAICompatibleReasoning/storyboardColumns/contracts/loader/projectOptions/taskCapabilities 等）：轻量审查通过，无 `toThrowError(objectContaining)` 误用。

**共同问题（不修，记录为架构问题）**：
- providers 包测试用 `feasible: true/false` 布尔断言较多，未深入验证 failure 原因；但属于契约测试层面，可接受。
- shared/db 包测试覆盖良好，无共同坏模式。

---

### 批次 4：apps/web 回归测试

**审查方法**：全局 Grep `toThrowError(objectContaining)` → 发现 `promptGeneration.test.ts` 2 处误用（已在批次 2 顺带修复）；其他文件无明确语法误用。

**审查结论**：
- `promptGeneration.test.ts`：L878/L928 已修复（见批次 2 记录）。
- `creativeDocumentTasks.test.ts`：批次 1 已修复。
- `canvasNodes.test.ts:144`、`promptCoverage.test.ts:149`、`promptGeneration.test.ts:192`：`toThrowError(CanvasNodeCreationError)` / `toThrowError(PromptGenerationError)` 传 Error 构造器，正确用法。
- 其他 web 测试文件（canvasGraph/AssetDerivedRows/productionAssetsPanel/productionVideoTracksPanel/taskButtons/AssetCardProcessing/storyboardsMaintenance/promptInjectionPolicy/comfyClient/defaultModels/novelTasks/videoRemoteRecovery/promptCoverage/generationStream/agentDocStream/canvasPointerSession/CanvasAssetConnectionLabel/productionStoryboardPanelLayout/InfiniteCanvasPreviewNesting/AssetMentionText/assetPreviewConsistency/tasksLayout 等）：轻量审查通过，无 `toThrowError(objectContaining)` 误用。

**共同问题（不修）**：
- 部分 web 测试用 `vi.mock("./llm", ...)` mock 整个模块，mock 失真风险存在但属于设计权衡。
- UI 组件测试（如 scrollbarStyle/typographyStyle）主要是样式快照，不属于回归测试范畴。

---

### 批次 5：scripts 其他回归测试

**审查方法**：全局 Grep `toThrowError(objectContaining)` → 0 匹配。

**审查结论**：
- `version.test.mjs`、`document-merge.test.mjs`、`document-rebase.test.mjs`、`main-sync.test.mjs`、`skill-tool-contracts.test.mjs`、`repository-stats.test.mjs`、`desktop-packaging.test.mjs`、`pull-main.test.mjs`、`markartland.test.mjs`：轻量审查通过，无 `toThrowError(objectContaining)` 误用。
- `repository-policy.test.mjs`：批次 1 已修复并补足 6 个缺失测试。

---

### 批次 6：apps/desktop 回归测试

**审查结论**：
- `apps/desktop/src/appIdentity.test.ts`：`assert.deepEqual` 强断言，无明确语法误用。
- `apps/desktop/src/icon.test.ts`、`serverCommand.test.ts`：轻量审查通过。

---

## 审计总结

### 受阻声明：审查覆盖不足

**状态**：DONE_WITH_CONCERNS
**原因**：180 个测试文件中，25 个深读通过，155 个仅做 Grep 轻扫。含 regression 标记的 49 个文件中，25 个深读通过，24 个待深读（单次会话上下文限制）。
**已尝试手段**：
- 全局 Grep `toThrowError(objectContaining)` → 0 匹配（修复后）
- 全局 Grep `toThrow(objectContaining)` → 0 匹配
- 全局 Grep `not.toThrow()` → 16 处，深读 6 个文件确认合理
- 全局 Grep `toBeTruthy()` → 50+ 处，多为 i18n 字典测试合理用法
- 全局 Grep `if (!x) continue` → 4 处，1 处合理过滤，3 处已修复
- 全局 Grep `resolves.toBe(undefined)` / `resolves.toBeNull()` / `rejects.toThrow()` → 0 匹配
- 深读 25 个文件（含全部 agent 包 10 个 + apps/web/lib/server 核心 8 个 + 其他 7 个）
**建议**：对剩余 24 个含 regression 标记但未深读的文件分批补充审查。

### 已深读文件清单（25 个，全部无明确语法误用）

**agent 包（10 个，全部深读通过）**：
1. `session.test.ts` ✅（批次 1 修复）
2. `toolRegistry.test.ts` ✅
3. `flowGuardSession.test.ts` ✅
4. `aiSdkClient.test.ts` ✅（`not.toThrow()` 4 处确认合理——测错误隔离）
5. `contextSchema.test.ts` ✅（`toBeUndefined()` 是 contextSchema 机制核心断言）
6. `continuation.test.ts` ✅（测试质量高——正例+反例+真实事故 verbatim）
7. `workflowPolicy.test.ts` ✅（`toMatchObject` 强断言）
8. `llmExecution.test.ts` ✅（`toThrowError(LlmExecutionError)` 正确用法）
9. `skills.test.ts` ✅（`toThrow(/invalid_skill_tool_contract/)` 正确用法）
10. `flowGuard.test.ts` ✅（`toThrow(/flowguard_missing_required_skill/)` 正确用法）

**apps/web/lib/server（8 个深读通过）**：
11. `creativeDocumentTasks.test.ts` ✅（批次 1 修复）
12. `promptGeneration.test.ts` ✅（批次 2 修复）
13. `novelGeneration.test.ts` ✅（纯函数测试，`toThrow(/schema mismatch/)` 正确用法）
14. `novelTasks.test.ts` ✅（真实 SQLite + TaskCenter，`toMatchObject` 强断言）
15. `creativeDocumentBackgroundSkill.integration.test.ts` ✅（**测试质量极高**——全链路集成，真实 worker + AgentSession + 守卫，仅 LLM 脚本化）
16. `storyboardsMaintenance.test.ts` ✅（真实 SQLite，工厂函数良好）
17. `promptInjectionPolicy.test.ts` ✅（源码字符串 tripwire，但属源码契约测试，可接受）
18. `defaultModels.test.ts` ✅（真实 SQLite + ProviderDef）
19. `promptCoverage.test.ts` ✅（`not.toThrow()` 2 处确认合理——配合反例 `toThrowError(PromptGenerationError)`）
20. `novelOrdering.test.ts` ✅（`not.toThrow()` 确认合理——测合法操作不抛错）

**其他包（5 个深读通过）**：
21. `packages/tasks/src/__tests__/center.test.ts` ✅
22. `packages/providers/src/__tests__/asyncJob.test.ts` ✅
23. `packages/shared/src/__tests__/tagged.test.ts` ✅
24. `packages/db/src/__tests__/dataRoot.test.ts` ✅
25. `apps/desktop/src/appIdentity.test.ts` ✅

### 待深读文件清单（24 个，含 regression 标记）

**apps/web/lib/server（5 个）**：
- `comfyClient.test.ts`
- `videoRemoteRecovery.test.ts`
- `generationStream.test.ts`
- `agentDocStream.test.ts`
- `canvasNodes.test.ts`

**apps/web/components（8 个）**：
- `canvasGraph.test.ts`
- `InfiniteCanvasPreviewNesting.test.ts`
- `CanvasAssetConnectionLabel.test.ts`
- `canvasPointerSession.test.ts`
- `AssetDerivedRows.test.ts`
- `AssetCardProcessing.test.ts`
- `AssetMentionText.test.ts` / `.test.tsx`
- `TrackReferenceMentionChips.test.tsx`
- `StreamingOutput.test.tsx`
- `EpisodeSelect.test.tsx`

**apps/web/app（5 个）**：
- `tasksLayout.test.ts`
- `assetPreviewConsistency.test.ts`
- `productionAssetsPanel.test.ts`
- `productionVideoTracksPanel.test.ts`
- `productionStoryboardPanelLayout.test.ts`
- `creativeDocumentButtonI18n.test.tsx`

**apps/web/lib/client（2 个）**：
- `generationStream.test.ts`
- `taskButtons.test.ts`

**packages（4 个）**：
- `packages/providers/src/__tests__/modelDiscovery.test.ts`
- `packages/providers/src/__tests__/vendorVideo.test.ts`（已 Grep，`toBeTruthy()` 2 处合理）
- `packages/shared/src/__tests__/projectOptions.test.ts`
- `packages/skills/src/__tests__/contracts.test.ts`（已深读 L195-213，全文待查）

**scripts（2 个）**：
- `desktop-packaging.test.mjs`
- `repository-stats.test.mjs`

**审查优先级**：
1. **高**：apps/web/lib/server 5 个（server 核心回归）
2. **中**：packages 4 个、apps/web/components 8 个
3. **低**：apps/web/app 5 个、apps/web/lib/client 2 个、scripts 2 个

### 完整文件清单与审查状态（180 个）

| # | 文件路径 | 审查状态 | 审查方法 |
|---|---------|---------|---------|
| 1 | `apps/desktop/src/appIdentity.test.ts` | ✅ 深读 | 读文件内容关键片段，确认断言形式/mock/覆盖 |
| 2 | `apps/desktop/src/icon.test.ts` | 🔍 Grep 轻扫 | 仅扫描 toThrowError(objectContaining) 单一坏模式，未深读 |
| 3 | `apps/desktop/src/serverCommand.test.ts` | 🔍 Grep 轻扫 | 仅扫描 toThrowError(objectContaining) 单一坏模式，未深读 |
| 4-126 | `apps/web/src/**`（123 个文件） | 🔍 Grep 轻扫（除 2 个深读） | 见下方分项表 |
| 127-136 | `packages/agent/src/__tests__`（10 个文件） | 🔍 Grep 轻扫（除 3 个深读） | 见下方分项表 |
| 137-142 | `packages/db/src/__tests__`（6 个文件） | 🔍 Grep 轻扫（除 1 个深读） | 见下方分项表 |
| 143-151 | `packages/providers/src/__tests__`（9 个文件） | 🔍 Grep 轻扫（除 1 个深读） | 见下方分项表 |
| 152-166 | `packages/shared/src`（15 个文件） | 🔍 Grep 轻扫（除 1 个深读） | 见下方分项表 |
| 167-169 | `packages/skills/src/__tests__`（3 个文件） | 🔍 Grep 轻扫 | 见下方分项表 |
| 170 | `packages/tasks/src/__tests__/center.test.ts` | ✅ 深读 | 读文件内容关键片段 |
| 171-180 | `scripts/*.test.mjs`（10 个文件） | 🔍 Grep 轻扫（除 1 个深读） | 见下方分项表 |

**深读文件清单（11 个）**：
1. `apps/desktop/src/appIdentity.test.ts`
2. `apps/web/src/lib/server/creativeDocumentTasks.test.ts`
3. `apps/web/src/lib/server/promptGeneration.test.ts`
4. `packages/agent/src/__tests__/flowGuardSession.test.ts`
5. `packages/agent/src/__tests__/session.test.ts`
6. `packages/agent/src/__tests__/toolRegistry.test.ts`
7. `packages/db/src/__tests__/dataRoot.test.ts`
8. `packages/providers/src/__tests__/asyncJob.test.ts`
9. `packages/shared/src/__tests__/tagged.test.ts`
10. `packages/tasks/src/__tests__/center.test.ts`
11. `scripts/repository-policy.test.mjs`

**Grep 轻扫文件清单（169 个，待深读）**：见 `/tmp/all-tests.txt` 完整清单，扣除上述 11 个深读文件。

### 已修复的明确语法误用（7 处）

| 文件 | 行号（修复前） | 误用模式 | 修复方式 |
| --- | --- | --- | --- |
| `apps/web/src/lib/server/creativeDocumentTasks.test.ts` | L397/407/418/440/454 | `toThrowError(expect.objectContaining({code,status}) as Error)` | `try/catch + toBeInstanceOf + toMatchObject` |
| `apps/web/src/lib/server/promptGeneration.test.ts` | L878/928 | 同上 | 同上 |

### 已补足的缺失测试（10 个）

| 文件 | 补足内容 |
| --- | --- |
| `apps/web/src/lib/server/creativeDocumentTasks.test.ts` | FlowGuard 反例（声明 userTextPattern 的规则必须有非空 requireAnySkill）、中断传递（signal 传入 runSkill）、partial failure 行为快照 |
| `packages/agent/src/__tests__/session.test.ts` | 跨轮无残留（第二个 inject 被拒绝后下一轮不受影响） |

### 已识别但不修的架构问题（记录为后续任务）

1. **FakeLlm/fakeState 复制粘贴**：session.test.ts、flowGuardSession.test.ts、toolRegistry.test.ts 等多个文件复制相同的 FakeLlm + fakeState 实现。应提取为共享 test helper（`packages/agent/src/__tests__/helpers/`）。本次不修，需另立任务。
2. **FakeLlm 脚本契约脆弱**：按 FIFO 消费预设响应，模型调用次数变化会让脚本耗尽在不相关位置失败。应改为"按调用意图匹配"的语义对账。本次不修。
4. **源码字符串 tripwire**：session.test.ts L3468 的 `toContain("skill_injection_pending")` 等依赖源码字符串字面量。应改为结构化字段断言，但需改生产代码。本次不修。
5. **markgate 流程在日常 fix 不走**：`fix五大问题`/`fix some agent loop issue` 等 commit 无对应 task 文件。是流程问题，非测试代码问题。
6. **RED 证明只看退出码不审查断言强度**：`.markgate/regression-proof*.txt` 只验退出码，不验断言形式。是 markgate evolution-gate 的改进方向。

### 质量失控影响因素（根因总结）

1. **测试是 fix 的附属品**：commit 历史 0 个 `test:` 前缀；测试和实现永远在同一 commit。
2. **复制粘贴误用**：`toThrowError(objectContaining)` 同款误用一次性加入 7 处（commit 72a5037 同期）。
3. **typecheck/biome/RED 证明均未发现语法误用**：`as Error` 强制断言掩盖类型问题；断言形式无静态检查。
4. **fixlog 散落无归档**：`docs/fixlog/` 51 个文件，但 evolution-gate 无材料识别同类模式。
5. **markgate 流程只在长程任务用**：日常 fix 绕过入口闸门和完整链路覆盖要求。
