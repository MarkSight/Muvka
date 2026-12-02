# 幕咔项目工作台按钮与卡片重设计

记录标识：2026-12-02-project-controls

任务形态：开发

## 入口闸门

仓库 D:\3.开发\Muvka，12 月 2 日项目布局版为基线。用户要求操作区一眼可辨的科幻风格，整页科幻背景继续低亮半透明。当前实拍与上轮相册位于 .markgate/logs/2026-12-02-project-workspaces。已有流程和真实媒体需正常使用。

## 需求、设计与默认选择

| 约定 | 可见要求和验收方式 |
| --- | --- |
| C1 | 操作面使用深海蓝玻璃底、冰青信号线、几何切角和短而明确的边角刻线。深浅主题均可辨。只在操作面和当前对象给强调。全窗背景仍为深色 0.17、浅色 0.09，两档保留动态开关、减少动态和指针穿透。 |
| C2 | 项目主操作使用实心冰青，次操作使用带边的深色按键，选择用实线定位，删除与危险用危险语义。hover、按压、键盘和禁用可区分，触屏命中区可用。真实图像/视频保持中性且不加滤镜。 |
| C3 | 制作的阶段键、镜头卡、片段卡和操作架；资产目录、详情、声音；审片和宣发批量面板均有对应操作的形态。保留既有步骤顺序、生成、试听、选择、导出与键盘操作。 |
| C4 | 写作、任务、技能、画布、分支、拉片、助手、简介及计划沿用同一个控件表达。重点卡、按钮和嵌入操作可区分；无意义装饰文字不进入 UI。 |
| C5 | 与同一个隔离项目上一版截图直接对照。检查计算样式和真实按键、背景切换、桌面/手机、浅色/减少动态、正常运行入口。 |

主题接口由组长提供在项目壳作用域。局部样式可使用 --desk-panel、--desk-inset、--desk-line、--desk-hairline、--desk-signal、--desk-selected、--desk-action、--desk-on-action、--desk-text、--desk-muted。沿用媒体/状态语义 token。CSS 角线用边框或单独伪元素，不遮挡媒体和焦点。以已有底层按钮类为共享入口，页面自身只补特定操作。

## 分工、路径与写入权

| 任务 | 桌面 / 写入边界 | 状态 |
| --- | --- | --- |
| orbit-shots-1202 | DSH 新聊天。production/page.tsx、production/productionWorkbench.css 及仅有必要的制作专属契约测试。组件 ProductionStep.tsx/StoryboardShotEditor.tsx/ProductionPagination.tsx 如需贴合操作可编辑，ProductionRunWorkspace/ProductionWorkspace 属组长。 | 已收原生最终回复并集成 |
| orbit-library-1202 | DSH 新聊天。assets/assetLibrary.css、sound-library/soundLibrary.css、assets/page.tsx、components/sound/SoundLibraryPanel.tsx 和所属必要的测试。 | 已收原生最终回复并集成 |
| orbit-screening-1202 | DSH 新聊天。delivery/deliveryWorkbench.css、promo_batch/promoBatchWorkbench.css、delivery/page.tsx、promo_batch/page.tsx、components/delivery/AssemblyCell.tsx 及所属必要的测试。 | 已收原生最终回复并集成 |
| orbit-review-1202 | 当前项目下独立 DSH 新聊天。按用户更新后的桌面分工，从缺少项目初始化的 Claude 转到 DSH。只读检查控件、媒体和移动端。 | 已收原生审查回复并验收 |
| orbit-skin-1202 | Codex。项目壳主题、公共按钮卡片、写作/助手等其余界面、主题和设计规范、编译与验收。 | 已完成 |

DSH 四号桥已核对项目路径并原生投递。镜头聊天 60d5ed7c-264f-49c7-8853-8cf2213b9054，素材声音聊天 d4b297fc-ea0a-4eed-8079-d120bde721d0，审片批次聊天 52b27aae-4bea-4517-a256-b1d8ee1df1fe。Claude 原生 tools/list 确有 claude_create，本项目执行后返回 claude_project_bootstrap_session_required，未创建 Claude 聊天。用户更新路由后，DSH 原生新建只读审查会话 df508ec6-5c0d-41f1-ad1d-a5450bf76516 并投递 orbit-review-1202。

## 开发说明

已逐一核对四个 DSH 新会话的本次最终正文，原生状态均为 native_turn_ended。制作支线覆盖 6 / 8 个阶段与镜头状态，9 个文件 128 个测试通过。素材声音支线覆盖当前素材、批选与试听，13 个文件 148 个测试通过。审片与批次支线覆盖质检、导出、选中批次及页签键盘行为，7 个文件 106 个测试通过。只读审查由同项目第四个独立 DSH 新聊天完成。

审查指出分镜预览外侧焦点被裁切、播放与静音热区重叠，当前阶段与下一步共用亮底，试听键悬停层级变化和手机索引键偏小。集成时把焦点画到画框内侧、为舞台播放器各控件设置独立槽位、将当前步骤改成定位线、给声音键单独处理悬停，并扩大手机导航入口。随后在正常启动器下验证。

早期集成检查发现专属面板部分圆角和字重超出仓库设计刻度，以及两处测试查询使用了无效的 ByRoleOptions.exact。已在实现与查询处修正，守卫的预算和阈值沿用既有基线。预览放大键与候选确认勾均已按键盘和深浅主题调整。

使用当前工作区和现有真实入口。独立验收在 .tmp 下的数据副本中进行；共享槽位不调用新的模型生成。该任务不需要提交、发布或改动用户的实际项目数据。

项目壳引入 projectControls.css，深浅主题操作色通道位于 tokens.css。公共按键、输入槽、方向提示、任务状态灯及候选采纳框均有实体控件或状态来源；助手建议仍将文本送到输入框。先在旧版产物上采集实测控件的旧颜色、形状和真实输入行为（controls-before.json），再从正式产物重复检验。独立样例使用相同湖岸素材。

## 决策记录

采用冰青主操作、蓝灰工具键与精细定位角线。亮边仅在操作与选择相关区域出现。主要动作的切角画在背景伪元素，保留真实按钮完整的键盘焦点与鼠标区域。定向测试锁定深浅主题主要文字与操作底色至少 4.5:1。

改动范围（目录/文件清单）：apps/web/src/app/p/[projectId]/assets/assetLibrary.css,apps/web/src/app/p/[projectId]/assets/page.tsx,apps/web/src/app/p/[projectId]/assets/visualConsistencyAssets.test.ts,apps/web/src/app/p/[projectId]/delivery/deliveryWorkbench.css,apps/web/src/app/p/[projectId]/delivery/page.tsx,apps/web/src/app/p/[projectId]/layout.tsx,apps/web/src/app/p/[projectId]/production/page.tsx,apps/web/src/app/p/[projectId]/production/productionStoryboardGenerate.test.tsx,apps/web/src/app/p/[projectId]/production/productionWorkbench.css,apps/web/src/app/p/[projectId]/projectControls.css,apps/web/src/app/p/[projectId]/promo_batch/page.tsx,apps/web/src/app/p/[projectId]/promo_batch/promoBatchWorkbench.css,apps/web/src/app/p/[projectId]/skills/page.tsx,apps/web/src/app/p/[projectId]/sound-library/soundLibrary.css,apps/web/src/app/p/[projectId]/tasks/page.tsx,apps/web/src/app/themeTokens.test.ts,apps/web/src/app/tokens.css,apps/web/src/components/MediaCandidateStrip.tsx,apps/web/src/components/MediaPreview.tsx,apps/web/src/components/StateChip.tsx,apps/web/src/components/agent/AgentConversation.tsx,apps/web/src/components/delivery/AssemblyCell.tsx,apps/web/src/components/production/ProductionStep.tsx,apps/web/src/components/queue/QueueTaskCard.tsx,apps/web/src/components/sound/SoundLibrary.dom.test.tsx,apps/web/src/components/sound/SoundLibraryPanel.tsx,apps/web/src/components/workflow/CommandPalette.tsx,apps/web/src/components/workflow/WorkspaceSupport.tsx,docs/design-rules/DESIGN.md

## 设计符合性对照

| 约定 | 实际验证 |
| --- | --- |
| C1 | 同一窗口的轨道空间站背景覆盖 1440 × 900 或 390 × 844。深色不透明度为 17%，浅色为 9%。背景不接收点击，减少动态时使用静帧，普通模式实际播放。 |
| C2 | 同一真实按钮逐项测了禁用、可用、悬停、按下、键盘焦点、减少动态及强制颜色。实际勾选镜头时，卡片出现定位边线；已采纳候选显示冰青边和对比清晰的勾选。删除按钮的危险色在悬停后仍可辨。 |
| C3 | 漫剧六步、广告八步、素材选择和声音试听均从页面实际执行。批次可以通过键盘切换，审片可以跳到质检与导出。已在手机视口真实播放、切换静音和暂停样例影片，两个键的四个角分别命中自己。 |
| C4 | 小说章节、剧本正文、任务、技能、画布、拉片、宣发和助手已逐页实拍。点击助手建议确实填入输入框，工作室快捷面板和账户设置可打开与退出。 |
| C5 | 正常启动器在两份隔离数据上启动当前版本。21 种页面／状态在桌面和手机均无页面横向溢出。独立湖岸镜头补充了同一集的前后对照；control、navigation 和 media 证据独立于截图。 |

## 测试层级与反向回归

- 139 个组件与契约测试文件通过，1305 项通过，1 项仓库条件跳过。
- 原有 15 个首页与整集浏览器用例通过，包含选镜头、采纳视频候选和实际播放。
- 正常启动器的项目库到工作室入口、桌面与手机的 21 组操作、真实背景、颜色与媒体使用分别记录在 verification.json、navigation.json、controls-after.json、media-controls.json。
- 修复了实拍中复现的 CSS 优先级问题，分镜全画面预览键聚焦时现在为 3px 内嵌实线且偏移 -4px；手机播放、静音各 44 × 44 像素。真实触屏模拟分别点按各键边缘验证功能。
- 清理已损坏的可再生 Webpack 缓存后重新构建，正常启动器复用新产物。原图和视觉对照在 index.html。

## 内部自检

状态：DONE
四个 DSH 原生新会话的回复已在本轮核对；独立审查的两个主要交互问题和三个细节已修正。源码、真实操作和实拍覆盖上述 C1–C5。仅在隔离项目样例中制作成片和执行测试。
