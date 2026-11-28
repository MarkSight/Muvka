记录标识：2026-11-28-image-prompt-profile
任务形态：修复 bug

## 入口闸门

保住已有模型的选择、可见范围和能力声明。分镜表的图片生成及工作助手的重试都应能用有效的目标模型，缺少真实依赖的任务仍应报告相应错误。

完整链路涉及分镜表发起生成、关联资产补图、任务快照、提示词目标模型解析、执行及工作助手重试。先只读核对现场任务和有效模型，再用隔离环境复现。

## 分工

当前项目为 `D:\3.开发\Muvka`，基线为 `0fd2e558`。项目中已有的制作页改动属于另一项工作。

| 任务 ID | 负责人 | 写入边界与交付 |
| --- | --- | --- |
| MUV-1128-PROFILE-DSH | DSH | 只读，核查生成和重试如何选择模型，给出已存在的测试入口和保留行为。 |
| MUV-1128-PROFILE-CLAUDE | Claude Desktop | 只读，核查模型目录、ComfyUI 工作流及自定义模型的能力识别约定。 |
| MUV-1128-PROFILE-MAIN | Codex | 独占修复实现、回归测试和本次记录，负责现场比对、复现和集成验收。 |

DSH 在当前项目创建了会话 `8cb138e4-82c7-4b68-8646-53c9f94efe76`，两次同任务投递均报告新会话模型路由已变，未收到原生回合。Claude Desktop 报告 `claude_native_create_unavailable`，未创建会话。两项只读支线受阻，组长继续独立的现场核查与实现。

## 开发说明

只读核对本机任务表。00:19:44 的三条资产任务都指向 Studio 文生图，00:20:07 的分镜任务分别指向单图与双图合成。默认图像模型和这些任务都带有工作流编号，绑定的工作流状态为 ready。任务执行时先写提示词，该步骤只识别旧的 comfyui-image 和 comfyui-video 工作流引用，还忽略了分镜路由已选好的合成模型。生成能力接口也按整串查找声明。

修复从已有媒体派发解析器出发。明确区分写提示词的文本模型和最终出图的图片模型，保持独立提示词入口的项目默认值，以及禁用、未知或类型不符时的失败语义。

改动范围（本任务文件）：apps/web/src/lib/server/modelRef.ts,apps/web/src/lib/server/workers.ts,apps/web/src/lib/server/promptGeneration.ts,apps/web/src/lib/server/promptGeneration.test.ts,apps/web/src/app/api/projects/[projectId]/generation-capabilities/route.ts,apps/web/src/app/api/projects/[projectId]/generation-capabilities/route.test.ts,apps/web/src/lib/server/imageRefineCapability.ts,apps/web/src/lib/server/imageModelReferenceLimit.test.ts,apps/web/src/lib/server/workerImageContinuity.test.ts,docs/fixlog/2026-11-28-Studio工作流提示词解析.md,CHANGELOG.md,.markgate/tasks/2026-11-28-image-prompt-profile.md,.markgate/regressions/2026-11-28-image-prompt-profile/proof.md

契约词：parseMediaModelRef
owner：apps/web/src/lib/server/modelRef.ts
检索命令：grep -rnl parseMediaModelRef apps/web/src
命中文件数：5

## 测试层级

改前基线在 web 工作区运行 promptGeneration、taskRetry、workerImageContinuity、imageModelReferenceLimit、imageRefineCapability、generation-capabilities 和 storyboards/generate 七个现有测试文件，111 个断言用例通过。新增用例预计改前在 Studio 默认图像、视频及能力预览处失败。改后资产和分镜应得到各自目标模型的提示词；重试的分镜继续使用原任务的合成工作流。

实际：旧代码下新建资产与重试分镜的任务行都记录相同的 `prompt_target_profile_missing`。修复后两个任务均为 `succeeded`，分别用已选的模型撰写提示词，再提交原工作流，一次任务产生一个候选。文本模型和 ComfyUI 响应由测试提供，数据库、队列、选档及候选写入均执行实际代码。独立默认、禁用、未知、类型错误、个人模型和旧的通用视频引用均有覆盖。

## 设计符合性对照

| 用户操作 | 代码行为 | 验收 |
| --- | --- | --- |
| 素材补图与分镜出图 | 区分写词模型、出图模型和工作流编号 | 新建资产与重试分镜测试均成功 |
| 只生成或预览提示词 | 沿用项目默认值并校验可见的模型声明 | 四类真实失败绑定的依赖清单均闭合 |
| 工作助手重试 | 图片任务沿用原模型，重试一次只提交一次 | 原任务模型与合成工作流一致 |
| 连接停用或选错类别 | 仍报告目标能力缺失 | 错误分支回归通过 |

## 决策记录

保留用户已登记的工作流及历史结果。修复本地运行版本，真实项目使用只读核查，占用模型或 GPU 的重新出图由工作助手的重试按钮触发。

## 反向回归对冲

改前七个现有相关测试文件通过 111 个用例，退出码 0。改后连同新增测试和相邻的页面、审核、请求冻结测试共 11 个文件、137 个用例通过，退出码 0。八个定向用例在撤下修复时七项失败，恢复时全部通过，连续三轮均退出 0。类型检查和 Next 生产构建均退出 0。

## 逐文件审查

apps/web/src/lib/server/modelRef.ts | PASS | 按首个分隔符识别提供方，只对 ComfyUI 的具名工作流提取编号。

apps/web/src/lib/server/workers.ts | PASS | 媒体解析保存工作流编号，图片执行器把任务模型交给标准提示词服务。

apps/web/src/lib/server/promptGeneration.ts | PASS | 生成与事务内复查使用同一组模型选择，并保留模型类别和连接启用检查。

apps/web/src/lib/server/promptGeneration.test.ts | PASS | 用实际的 Studio 引用校验图片与视频能力，同时覆盖失效选择。

apps/web/src/app/api/projects/[projectId]/generation-capabilities/route.ts | PASS | 只读能力接口复用引用解析，继续支持预览可见模型。

apps/web/src/app/api/projects/[projectId]/generation-capabilities/route.test.ts | PASS | 验证带编号的默认图像工作流正确返回负面提示词能力。

apps/web/src/lib/server/imageRefineCapability.ts | PASS | 按引用中的提供方与模型名核对精修的实际目标。

apps/web/src/lib/server/imageModelReferenceLimit.test.ts | PASS | 显式个人连接的模型名含冒号时依然完整匹配。

apps/web/src/lib/server/workerImageContinuity.test.ts | PASS | 在隔离数据库中验证新建、旧任务重试、模型选档、单次派发及候选落库。

docs/fixlog/2026-11-28-Studio工作流提示词解析.md | PASS | 复盘的现场数字、失败阶段和验证边界与运行结果一致。

CHANGELOG.md | PASS | 只在原有日期条目之前增加当日修复说明。

.markgate/regressions/2026-11-28-image-prompt-profile/proof.md | PASS | 同一测试命令的改前与改后退出码分别为 1 和 0。

## 内部自检

状态：DONE

真实项目按失败目标和模型去重的 26 组检查均通过，其中包含分镜表的全部 22 个镜头。生产构建已切换至 4520 端口，通过身份校验，新静态资源与登录页均返回 HTTP 200。工作流结论依据代码审查的部分为自评，测试、构建、现场计数和 HTTP 状态均有实际运行结果。
