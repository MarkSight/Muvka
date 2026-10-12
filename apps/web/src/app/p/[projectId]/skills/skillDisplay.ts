/**
 * 技能展示词表：把内置技能、技能包与执行方式映射成 zh / ja 的可读名称与描述。
 *
 * 数据通道：`/api/skills` 的技能元数据 → `skills/page.tsx` → 这里的查表函数；`en` 一律用服务端原文，
 * 不经过本地词表。文案维护在本文件，不在 `lib/i18n/dictionaries` 里。
 *
 * 不变量：
 *   1. 键是随包发布的内置 id，展示名可以改，id 不能改——改了会让 zh / ja 掉回原文；
 *   2. 查不到就逐函数回退：描述回退服务端的 `description`，技能标题与包名回退 id 自身。
 */

import type { Locale } from "../../../../lib/i18n/dictionaries";

const ZH_DESCRIPTIONS: Record<string, string> = {
  "adaptation-strategy": "生成改编策略工作区：删减/合并、冲突强化、节奏与时长控制。",
  "agent-production-planning": "制作阶段编排：判断下一步应执行哪个制作工作区任务。",
  "agent-production-supervision": "制作阶段质检：审查计划、分镜和资产产出。",
  "agent-script-planning": "剧本阶段编排：判断下一步应执行哪个剧本工作区任务及其指令。",
  "agent-script-supervision": "剧本阶段质检：按质量规则审查骨架、策略和剧本输出。",
  "asset-extraction": "从剧本中提取角色、场景、道具和音频需求，写入资产中心并生成可用提示词。",
  "chapter-event-extraction":
    "从小说章节提取结构化事件：角色、核心事件、主线相关度、信息密度、时长、情绪和改编价值。",
  "comfy-workflow-adaptation":
    "检查上传的 ComfyUI API 工作流，并说明系统应如何驱动它：输入、能力和美术风格族。",
  "derive-assets": "基于基础资产创建服装、受伤、昼夜、损坏等衍生版本以保持连续性。",
  "director-plan": "生成拍摄计划工作区：导演执行方案、场景拆解和镜头策略。",
  "generate-assets": "批量排队生成已提取资产的图片，并保持风格一致的提示词。",
  "genre-comedy-humor": "喜剧幽默类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-coming-of-age": "青春成长类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-family-warmth": "家庭温情类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-historical-epic": "历史史诗类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-horror-supernatural": "恐怖灵异类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-hot-blooded-action": "热血动作类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-mystery-thriller": "悬疑惊悚类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-psychological-drama": "心理剧情类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-scifi-post-apocalypse": "科幻末世类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-sweet-romance-novel": "甜宠言情类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-urban-workplace-drama": "都市职场类型手册：改编策略、叙事节奏和导演叙事规则。",
  "genre-xianxia-fantasy": "仙侠玄幻类型手册：改编策略、叙事节奏和导演叙事规则。",
  "novel-adaptation": "在不需要完整事件流水线时，将短文或小说片段直接改编为漫剧剧本。",
  "novel-chapter-outline": "把故事设定拆成分章大纲：章节标题、关键节拍、伏笔埋设/回收和清晰主线。",
  "novel-chapter-writing":
    "依据故事设定、本章大纲和连续记忆写作单章正文，保持连续性且不违背既定设定。",
  "novel-story-bible":
    "根据创意和选项生成完整故事设定：题材、核心设定、主题、世界观、背景、力量体系、势力、人物、冲突、主线和人物弧光。",
  "original-script": "根据用户前提创作原创漫剧剧本，不依赖源小说。",
  "script-content": "依据故事骨架和改编策略，按集写出可拍摄的最终漫剧剧本。",
  "story-skeleton":
    "基于章节事件表生成故事骨架工作区：故事核心、人物小传、三幕结构、分集拆分、钩子兑现和反转表。",
  "storyboard-gen": "根据拍摄计划的场景列表生成分镜行。",
  "storyboard-panel": "为分镜关键帧图片撰写视觉提示词并排队生成。",
  "storyboard-prompt-techniques": "分镜关键帧生成的高级视觉提示词技法。",
  "storyboard-table-techniques": "分镜表的高级镜头拆解技法。",
  "storyboard-table": "把场景拆成镜头级分镜行，并填入结构化视频描述。",
  "style-2-d-90s-japanese-anime":
    "2D 90 年代日漫导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-2-d-chinese-guofeng": "2D 国风导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-2-d-flat-design": "2D 扁平风导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-2-d-mature-urban-romance":
    "2D 成熟都市言情导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-3-d-anime-render":
    "3D 动漫渲染导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-3-d-chinese-traditional":
    "3D 中式传统导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-3-d-clay-stopmotion":
    "3D 黏土定格导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-3-d-guofeng-cyber":
    "3D 国风赛博导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-control": "定义或调整项目导演风格，并在提示词和工作区中执行风格锁定。",
  "style-realpeople-ancient-chinese":
    "真人古装中国风导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-realpeople-modern-city":
    "真人现代都市导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "style-realpeople-urban-modern":
    "真人都市写实导演美术包：美学、角色/场景/道具/分镜提示词模板和导演规则。",
  "video-prompt": "根据结构化视频描述生成模型专用视频提示词，并按轨道排队生成视频。",
  "voice-binding": "依据姓名、性别、年龄、性格、身份和描述，将角色资产匹配到音色库里的音色。",
};

const JA_DESCRIPTIONS: Record<string, string> = {
  "adaptation-strategy":
    "脚色戦略ワークスペースを作成します（削除/統合、対立強化、テンポ、尺管理）。",
  "agent-production-planning":
    "制作段階の進行管理：次に実行する制作ワークスペース手順を判断します。",
  "agent-production-supervision":
    "制作段階の品質確認：計画、絵コンテ、アセット出力をレビューします。",
  "agent-script-planning":
    "脚本段階の進行管理：次に実行する脚本ワークスペース手順と指示を判断します。",
  "agent-script-supervision":
    "脚本段階の品質確認：骨格、戦略、脚本出力を品質ルールに照らしてレビューします。",
  "asset-extraction":
    "脚本からキャラクター、シーン、小道具、音声要件を抽出し、生成用プロンプト付きでアセットセンターへ登録します。",
  "chapter-event-extraction":
    "小説章から構造化イベントを抽出します：登場人物、核心事件、筋との関連度、情報密度、尺、感情、脚色価値。",
  "comfy-workflow-adaptation":
    "アップロードされた ComfyUI API ワークフローを検査し、入力、機能、美術スタイル系統を含めて駆動方法を説明します。",
  "derive-assets": "基礎アセットから衣装、負傷、昼夜、破損などの派生版を作成し、連続性を保ちます。",
  "director-plan": "撮影計画ワークスペースを作成します：演出実行計画、シーン分解、ショット戦略。",
  "generate-assets":
    "抽出済みアセットの画像生成を一括キュー投入し、スタイル一貫のプロンプトを使用します。",
  "genre-comedy-humor": "コメディ/ユーモアのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-coming-of-age": "青春成長のジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-family-warmth": "家族の温もりのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-historical-epic": "歴史叙事詩のジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-horror-supernatural": "ホラー/超自然のジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-hot-blooded-action": "熱血アクションのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-mystery-thriller":
    "ミステリー/スリラーのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-psychological-drama": "心理ドラマのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-scifi-post-apocalypse":
    "SF ポストアポカリプスのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-sweet-romance-novel": "甘いロマンスのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-urban-workplace-drama":
    "都市職場ドラマのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "genre-xianxia-fantasy": "仙侠ファンタジーのジャンル手引き：脚色戦略、物語テンポ、演出ルール。",
  "novel-adaptation":
    "完全なイベント工程が不要な場合に、短文や小説抜粋を直接コミックドラマ脚本へ脚色します。",
  "novel-chapter-outline":
    "ストーリーバイブルを章ごとのアウトラインへ展開します：タイトル、要点、伏線の設置/回収、明確な主線。",
  "novel-chapter-writing":
    "ストーリーバイブル、本章アウトライン、継続メモリに基づいて一章を書き、連続性と既定設定を守ります。",
  "novel-story-bible":
    "種となるアイデアとオプションから、ジャンル、前提、テーマ、世界観、背景、力の体系、勢力、人物、対立、主線、人物アークを含む完全な設定資料を生成します。",
  "original-script": "原作小説なしで、ユーザーの前提からオリジナルのコミックドラマ脚本を書きます。",
  "script-content":
    "骨格と脚色戦略から、エピソードごとの撮影可能な最終コミックドラマ脚本を書きます。",
  "story-skeleton":
    "章イベント表から物語骨格ワークスペースを作成します：核心、人物略歴、三幕構成、話数分割、フック回収、反転表。",
  "storyboard-gen": "撮影計画のシーンリストから絵コンテ行を生成します。",
  "storyboard-panel": "絵コンテのキーフレーム画像用プロンプトを書き、生成をキュー投入します。",
  "storyboard-prompt-techniques": "絵コンテのキーフレーム生成向け高度な視覚プロンプト技法。",
  "storyboard-table-techniques": "絵コンテ表向けの高度なショット分解技法。",
  "storyboard-table":
    "シーンをショット単位の絵コンテ行へ分解し、構造化された動画説明を記入します。",
  "style-2-d-90s-japanese-anime":
    "2D 90年代日本アニメの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-2-d-chinese-guofeng":
    "2D 中国風の演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-2-d-flat-design":
    "2D フラットデザインの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-2-d-mature-urban-romance":
    "2D 大人の都市ロマンスの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-3-d-anime-render":
    "3D アニメレンダーの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-3-d-chinese-traditional":
    "3D 中国伝統の演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-3-d-clay-stopmotion":
    "3D クレイストップモーションの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-3-d-guofeng-cyber":
    "3D 中国風サイバーの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-control":
    "プロジェクトの演出スタイルを定義または調整し、プロンプトとワークスペース全体でスタイル固定を徹底します。",
  "style-realpeople-ancient-chinese":
    "実写古代中国風の演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-realpeople-modern-city":
    "実写モダンシティの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "style-realpeople-urban-modern":
    "実写都市モダンの演出美術パック：美学、キャラクター/シーン/小道具/絵コンテのプロンプトテンプレート、演出ルール。",
  "video-prompt":
    "構造化動画説明からモデル別動画プロンプトを生成し、トラック単位で動画生成をキュー投入します。",
  "voice-binding":
    "名前、性別、年齢、性格、身份、説明に基づき、キャラクターアセットをボイスライブラリのボイスへ対応付けます。",
};

/**
 * 取技能的本地化描述。
 *
 * `zh` / `ja` 先在词表里查 `name`，查不到就用服务端给的 `fallback`（技能自己 frontmatter 里的描述）；
 * `en` 直接返回 `fallback`。
 */
export function skillDescription(name: string, locale: Locale, fallback: string): string {
  if (locale === "zh") return ZH_DESCRIPTIONS[name] ?? fallback;
  if (locale === "ja") return JA_DESCRIPTIONS[name] ?? fallback;
  return fallback;
}

/**
 * 取执行方式的展示标签。
 *
 * 只有 `subagent` 与其他值两条分支：`inject` 以及将来新增的未知取值都显示成注入上下文，
 * `en` 直接返回原始 code。
 */
export function skillExecutionLabel(execution: string, locale: Locale): string {
  if (locale === "zh") return execution === "subagent" ? "子智能体" : "注入上下文";
  if (locale === "ja") return execution === "subagent" ? "サブエージェント" : "コンテキスト注入";
  return execution;
}

/** 内置包的 id 保持稳定，只有展示名可以改。 */
const PACKAGE_LABELS: Record<string, Record<Locale, string>> = {
  "art-skills": { en: "Visual styles", zh: "美术风格", ja: "美術スタイル" },
  "creative-techniques": { en: "Creative techniques", zh: "创作技法", ja: "創作技法" },
  "engine-conventions": { en: "Engine conventions", zh: "引擎规范", ja: "エンジン規約" },
  execution: { en: "Execution", zh: "执行能力", ja: "実行機能" },
  "media-knowledge": { en: "Media knowledge", zh: "媒体知识", ja: "メディア知識" },
  "novel-skills": { en: "Novel writing", zh: "小说创作", ja: "小説執筆" },
  "story-skills": { en: "Storytelling", zh: "故事创作", ja: "物語制作" },
};

/** 包 id（技能目录名）→ 展示名；不在表里的自定义包原样显示 id。 */
export function skillPackageLabel(id: string, locale: Locale): string {
  return PACKAGE_LABELS[id]?.[locale] ?? id;
}

const SKILL_TITLES: Record<string, Record<Locale, string>> = {
  "adaptation-strategy": { en: "Adaptation Strategy", zh: "改编策略", ja: "脚色方針" },
  "agent-production-planning": {
    en: "Production Planning Agent",
    zh: "制作规划智能体",
    ja: "制作計画エージェント",
  },
  "agent-production-supervision": {
    en: "Production QC Agent",
    zh: "制作质检智能体",
    ja: "制作品質管理エージェント",
  },
  "agent-script-planning": {
    en: "Script Planning Agent",
    zh: "剧本规划智能体",
    ja: "脚本計画エージェント",
  },
  "agent-script-supervision": {
    en: "Script QC Agent",
    zh: "剧本质检智能体",
    ja: "脚本品質管理エージェント",
  },
  "asset-extraction": { en: "Asset Extraction", zh: "资产提取", ja: "アセット抽出" },
  "chapter-event-extraction": {
    en: "Chapter Event Extraction",
    zh: "章节事件提取",
    ja: "章イベント抽出",
  },
  "comfy-workflow-adaptation": {
    en: "ComfyUI Workflow Adapter",
    zh: "ComfyUI 工作流适配",
    ja: "ComfyUI ワークフロー適応",
  },
  "derive-assets": { en: "Derive Assets", zh: "衍生资产", ja: "派生アセット" },
  "director-plan": { en: "Director Plan", zh: "拍摄计划", ja: "撮影計画" },
  "generate-assets": { en: "Generate Assets", zh: "生成资产", ja: "アセット生成" },
  "genre-comedy-humor": {
    en: "Genre: Comedy & Humor",
    zh: "类型：喜剧幽默",
    ja: "ジャンル：コメディ",
  },
  "genre-coming-of-age": {
    en: "Genre: Coming of Age",
    zh: "类型：青春成长",
    ja: "ジャンル：青春成長",
  },
  "genre-family-warmth": {
    en: "Genre: Family Warmth",
    zh: "类型：家庭温情",
    ja: "ジャンル：家族の温もり",
  },
  "genre-historical-epic": {
    en: "Genre: Historical Epic",
    zh: "类型：历史史诗",
    ja: "ジャンル：歴史叙事詩",
  },
  "genre-horror-supernatural": {
    en: "Genre: Horror & Supernatural",
    zh: "类型：恐怖灵异",
    ja: "ジャンル：ホラー・怪異",
  },
  "genre-hot-blooded-action": {
    en: "Genre: Hot-Blooded Action",
    zh: "类型：热血动作",
    ja: "ジャンル：熱血アクション",
  },
  "genre-mystery-thriller": {
    en: "Genre: Mystery & Thriller",
    zh: "类型：悬疑惊悚",
    ja: "ジャンル：サスペンス",
  },
  "genre-psychological-drama": {
    en: "Genre: Psychological Drama",
    zh: "类型：心理剧情",
    ja: "ジャンル：心理ドラマ",
  },
  "genre-scifi-post-apocalypse": {
    en: "Genre: Sci-Fi Apocalypse",
    zh: "类型：科幻末世",
    ja: "ジャンル：SF終末",
  },
  "genre-sweet-romance-novel": {
    en: "Genre: Sweet Romance",
    zh: "类型：甜宠言情",
    ja: "ジャンル：スイートロマンス",
  },
  "genre-urban-workplace-drama": {
    en: "Genre: Urban Workplace",
    zh: "类型：都市职场",
    ja: "ジャンル：都市職場ドラマ",
  },
  "genre-xianxia-fantasy": {
    en: "Genre: Xianxia Fantasy",
    zh: "类型：仙侠玄幻",
    ja: "ジャンル：仙侠ファンタジー",
  },
  "novel-adaptation": { en: "Novel Adaptation", zh: "小说直接改编", ja: "小説直接脚色" },
  "novel-chapter-outline": {
    en: "Novel Chapter Outline",
    zh: "分章大纲",
    ja: "章構成アウトライン",
  },
  "novel-chapter-writing": { en: "Novel Chapter Writing", zh: "章节正文写作", ja: "章本文執筆" },
  "novel-story-bible": { en: "Story Bible", zh: "故事设定库", ja: "ストーリー設定集" },
  "original-script": { en: "Original Script", zh: "原创剧本", ja: "オリジナル脚本" },
  "script-content": { en: "Script Content", zh: "剧本正文", ja: "脚本本文" },
  "story-skeleton": { en: "Story Skeleton", zh: "故事骨架", ja: "ストーリー骨子" },
  "storyboard-gen": { en: "Storyboard Gen", zh: "分镜生成", ja: "絵コンテ生成" },
  "storyboard-panel": { en: "Storyboard Panel", zh: "分镜绘制", ja: "絵コンテ作画" },
  "storyboard-prompt-techniques": {
    en: "Storyboard Prompt Techniques",
    zh: "分镜提示词技巧",
    ja: "絵コンテプロンプト技法",
  },
  "storyboard-table-techniques": {
    en: "Storyboard Table Techniques",
    zh: "分镜表镜头技巧",
    ja: "絵コンテ表技法",
  },
  "storyboard-table": { en: "Storyboard Table", zh: "分镜表拆解", ja: "絵コンテ表" },
  "style-2-d-90s-japanese-anime": {
    en: "Style: 90s Japanese Anime",
    zh: "风格：90年代日漫",
    ja: "スタイル：90年代日アニ",
  },
  "style-2-d-chinese-guofeng": {
    en: "Style: Chinese Guofeng",
    zh: "风格：2D 国风",
    ja: "スタイル：2D 中国風",
  },
  "style-2-d-flat-design": {
    en: "Style: Flat Design",
    zh: "风格：2D 扁平",
    ja: "スタイル：2D フラット",
  },
  "style-2-d-mature-urban-romance": {
    en: "Style: Mature Romance",
    zh: "风格：2D 成熟言情",
    ja: "スタイル：2D 大人ロマンス",
  },
  "style-3-d-anime-render": {
    en: "Style: 3D Anime Render",
    zh: "风格：3D 动漫渲染",
    ja: "スタイル：3D アニメリスペクト",
  },
  "style-3-d-chinese-traditional": {
    en: "Style: 3D Traditional",
    zh: "风格：3D 中式传统",
    ja: "スタイル：3D 中国伝統",
  },
  "style-3-d-clay-stopmotion": {
    en: "Style: Clay Stop-Motion",
    zh: "风格：3D 黏土定格",
    ja: "スタイル：3D クレイアニメ",
  },
  "style-3-d-guofeng-cyber": {
    en: "Style: Guofeng Cyber",
    zh: "风格：3D 国风赛博",
    ja: "スタイル：3D サイバー中国風",
  },
  "style-control": { en: "Style Control", zh: "导演风格控制", ja: "スタイル統制" },
  "style-realpeople-ancient-chinese": {
    en: "Style: Ancient Chinese Live",
    zh: "风格：真人古装国风",
    ja: "スタイル：実写古代中国風",
  },
  "style-realpeople-modern-city": {
    en: "Style: Modern City Live",
    zh: "风格：真人现代都市",
    ja: "スタイル：実写現代都市",
  },
  "style-realpeople-urban-modern": {
    en: "Style: Urban Modern Live",
    zh: "风格：真人都市摩登",
    ja: "スタイル：実写アーバン",
  },
  "video-prompt": { en: "Video Prompt", zh: "视频提示词", ja: "動画プロンプト" },
  "voice-binding": { en: "Voice Binding", zh: "音色绑定", ja: "ボイスバインド" },
};

/** 技能名 → 展示标题；自定义技能不在表里，回退成技能名本身。 */
export function skillItemTitle(name: string, locale: Locale): string {
  return SKILL_TITLES[name]?.[locale] ?? name;
}

/**
 * 技能行的主标题与次级 id：标题与 id 相同（自定义技能回退成技能名）时 id 为 null，避免同一串文字显示两遍；
 * 节点缺 id 时同样不显示次级 id。
 */
export function skillRowLabels(
  name: string,
  id: string,
  locale: Locale,
): { title: string; id: string | null } {
  const title = skillItemTitle(name, locale);
  return { title, id: id && id !== title ? id : null };
}
