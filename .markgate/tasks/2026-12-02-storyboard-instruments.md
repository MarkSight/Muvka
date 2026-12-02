记录标识：2026-12-02-storyboard-instruments

# 制作台分镜取景窗和操作台

任务形态：开发

## 入口闸门

上一轮紧凑分镜已验收。用户希望左侧预览、右侧操作从通栏矩形上独立出来，有更清楚的科幻层次。基线为 compact-storyboard 的 after 实拍，湖岸卡片在 1440 宽的桌面实测高 183.625 像素，390 手机宽时高 401.5 像素。真实路径为项目制作 → 分镜 → 查看、放大预览与执行镜头工具 → 展开版本或批注。全窗背景和播放设置仍由项目壳持有。

## 决策记录

| 任务 | 内容与整文件写入权 | 负责人 |
| --- | --- | --- |
| shot-instrument-markup-1202 | 仅 production/page.tsx 和 production/productionStoryboardGenerate.test.tsx。给左侧独立绘制层和五个右侧功能键增加定位结构，按真实控件顺序重排主图像键到第一位。 | DSH 当前项目新会话 |
| shot-instrument-review-1202 | 只读研究已有桌面、手机实拍与实际控件，找出会把三个区域重新连成大框的地方以及窄屏、状态与焦点风险，提出可实测判据。 | Claude 当前项目新会话，缺少原生入口时转 DSH 新会话 |
| shot-instrument-shell-1202 | Codex 负责 productionWorkbench.css、产品规范、交付记录、独立浏览器验收与最终集成。 | 组长 |

项目路径 D:\3.开发\Muvka。本轮仅改分镜。轮廓和材质局限在绘制层；媒体像素、全窗场景、其他制作阶段和工作流由原 owner 提供。

DSH 原生会话 775e383d-f0c9-4177-a37b-c4231599981e 收回 markup 最终正文及 22 项目标测试。独立审查使用 DSH 会话 b9385569-3b5b-45c7-b06f-058f9634c9a0；Claude 原生 tools/list 确认 claude_create 存在，但本次创建返回 claude_project_bootstrap_session_required。两个新会话均有本次任务标记、项目路径和 native_turn_ended。只读审查确认原本通栏的底色与描边是主要原因，并要求验证键盘正反序、双状态、热区四角和窄屏文案。

## 开发说明

契约词：data-shot-tool
owner：apps/web/src/app/p/[projectId]/production/page.tsx
检索命令：rg -l --fixed-strings data-shot-tool apps/web/src
命中文件数：3（apps/web/src/app/p/[projectId]/production/page.tsx，apps/web/src/app/p/[projectId]/production/productionWorkbench.css，apps/web/src/app/p/[projectId]/production/productionStoryboardGenerate.test.tsx）

契约词：production-monitor-frame
owner：apps/web/src/app/p/[projectId]/production/productionWorkbench.css
检索命令：rg -l --fixed-strings production-monitor-frame apps/web/src
命中文件数：4（apps/web/src/app/p/[projectId]/production/page.tsx，apps/web/src/app/p/[projectId]/production/productionWorkbench.css，apps/web/src/app/p/[projectId]/production/productionStoryboardGenerate.test.tsx，apps/web/src/app/productionFlow.e2e.test.tsx）

改动范围（目录/文件清单）：.gitignore,CHANGELOG.md,apps/web/src/app/p/[projectId]/production/page.tsx,apps/web/src/app/p/[projectId]/production/productionStoryboardGenerate.test.tsx,apps/web/src/app/p/[projectId]/production/productionWorkbench.css,apps/web/src/app/productionFlow.e2e.test.tsx,docs/design-rules/DESIGN.md

| 约定 | 预期结果 |
| --- | --- |
| L1 | 左侧有独立包边和嵌入的原画，右侧工具有属于自身的底板、两行按键和明确的图像主键。中间镜号与文字用较轻的底色，区域间有可见空隙。普通镜头的整张卡不再画通栏闭合外框。 |
| L2 | 仅够功能使用的装饰；角线与按键不会覆盖预览、聚焦框、指针命中区与文字。浅色、深色、选中和失败均能读懂，媒体无滤镜。 |
| L3 | 延用紧凑排列，参考桌面高度不超过 195 像素、图下余量不超过 22 像素、390 宽的手机卡高度与上一版接近。六种宽度检查跨列、滚动、长提示词、批注、候选、键盘及触控。 |
| L4 | 深色全窗图层 17%、浅色 9%，普通设置实际播放，减少动态时静止。既有编辑、重绘、生成、配音、候选采纳继续经原接口。 |

首轮真实宽度检查确认 768 像素平板有足够空间保留三个区域，而把操作跨栏会额外撑高。L1 与 L3 补充为桌面及这档平板均把操作保留在右边，中间窄幅使用限宽操作台，手机则给完整点按宽度。手机竖图补偿包边所占空间，横图、暗色背景不改。

组长在现有 productionFlow.e2e.test.tsx 的生成分镜与出图之间补一段真实布局断言。分镜像素和主键跨两行只有浏览器能验证，同一正向流程复用现有隔离剧集。

records check 首次检查指出本轮与历次的本地截图尚未被 Git 忽略。按 artifact-layout 的文件归属在根 .gitignore 加入四个本地执行目录，使截图留在磁盘供对照，任务记录仍可单独纳入版本控制。

## 设计符合性对照

设计条目 | 实现位置 | 覆盖测试
L1 分体取景窗与主键 | apps/web/src/app/p/[projectId]/production/productionWorkbench.css:.production-monitor-frame | apps/web/src/app/productionFlow.e2e.test.tsx::the shot preview and two-row image key have independent surfaces
L2 真实状态与独立焦点 | apps/web/src/app/p/[projectId]/production/productionWorkbench.css:.production-shot-card[data-failed] | apps/web/src/app/p/[projectId]/production/productionStoryboardGenerate.test.tsx::derives the card accents from actual selection and failure
L3 窄屏可点击的上下两行 | apps/web/src/app/p/[projectId]/production/productionWorkbench.css:@container production-desk (max-width: 42rem) | apps/web/src/app/productionFlow.e2e.test.tsx::the shot preview and two-row image key have independent surfaces
L4 既有操作与全窗背景 | apps/web/src/app/p/[projectId]/production/page.tsx:data-shot-tool="image" | apps/web/src/app/productionFlow.e2e.test.tsx::a creator can finish one episode using only Next and its candidate picker

## 测试层级与反向回归

正式前端构建 7bswCLtJV7hxjFk-kNJ3K 通过，31 个相关测试文件中的 404 项用例全部通过。独立浏览器在实际制作页完成 26 组检查，控制台错误 0 条。整集端到端流程通过，生成使用固定的模型输出，候选采纳、读写和成片播放走应用原有入口。

同一张湖岸分镜在 1440 宽的桌面从 183.625 像素变为 182.8125 像素，预览下方到卡片边缘为 19 像素。768 宽的平板从 285 像素变为 226.390625 像素，操作面板保留在右边。390 与 320 宽的手机均为 401.5 像素，与各自基线相同。已检查六种宽度、四组断点两侧、五种画幅、长文本、浅深主题、三种语言，以及减少动态时的静帧。低亮场景仍使用原有资源和深色 17%、浅色 9% 的透明度。

点击主键的两端均只开一个确认框，键盘顺序与屏幕一致，触屏按钮四角都能命中。编辑、配音、版本采纳、批注、弹出原图和返回焦点都已验证。生成中只禁用图像主键，选中与失败可以同时辨认。

## 内部自检

状态：DONE

对照页见 [.markgate/logs/2026-12-02-storyboard-instruments/index.html](../logs/2026-12-02-storyboard-instruments/index.html)，可切换同镜头的卡片、整页、平板和手机前后实拍。对应测量记录为同目录的 after-measurements.json。浏览器使用隔离的测试项目，验收过程中没有写入用户项目。
