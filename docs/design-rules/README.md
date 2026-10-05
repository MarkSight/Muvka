# 设计规则

这里存放 MarkArtLand 必须遵守的视觉、交互、内容与跨端设计规范。

## 使用规则

- 新增或修改界面、组件、布局、样式、动效或 UI 文案前，必须先读取相关设计规范。
- 产品目标与能力边界放在 [`../product-rules/`](../product-rules/README.md)，代码架构与工程实现约束放在 [`../dev-rules/`](../dev-rules/README.md)，不混入本目录。
- 能由设计 token、组件原语、lint 或测试保证的规则，必须同步落实到代码和自动检查（`tokens.css`、`designSystemDiscipline.test.ts`、`themeTokens.test.ts`、`ui-evidence-check`），不能只依赖阅读文档。

## 当前规范

- [`DESIGN.md`](DESIGN.md)：权威视觉规范正本 v2（2026-10-05 起生效，D-001～D-042）：中性看片台与设计原则、Dark 优先双模式、颜色 token 三层（含降饱和状态色组）、字体与字号白名单及角色表、间距与控件尺寸、页面模板、组件 key-value 规格、深度与动效、媒体系统（比例 / 画框 / 叠加层 / 播放控制 / 状态呈现 / 时间线）、图标、移动端、可访问性、主题系统、登记品牌面与豁免、守卫、文案与语气、交互约定、迁移状态。章节号与 D 编号是稳定标识，v2 不重编号。
- [`design-governance.md`](design-governance.md)：治理合同：管道 vs 记账、真相源边界、棘轮基线与改值路径、双模式交付门槛与视觉证据合同、任务风险分类、迁移台账。视觉规则本身以 `DESIGN.md` 为准，流程判断以治理合同为准。

配套设计文档（不是规则，只做引用）：[媒体预览布局契约](../designs/2026-09-22-media-preview-layout-contract.md)、[结果视觉系统](../reference/RESULT_VISUAL_SYSTEM_DESIGN.md)、[创作首页重设计](../designs/20260912-creation-home-vidu-redesign.md)、[2026-09-25 视觉一致性改造记录](../designs/2026-09-25-视觉规范.md)、[2026-10-05 统一 UI 视觉规范（v2 审核决定点与批复记录）](../designs/2026-10-05-统一UI视觉规范.md)。

## 规则变更

改数值走「改 `tokens.css` → 同 PR 更新守卫 / 基线 / `DESIGN.md` → 任务记录写明依据」；改规则先在 `DESIGN.md` 登记再使用；两者都在 `CHANGELOG.md` 声明。
