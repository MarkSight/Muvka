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
  "voice-binding": "依据姓名、性别、年龄、性格、身份和描述，将角色资产匹配到 TTS 音色。",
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
    "名前、性別、年齢、性格、身份、説明に基づき、キャラクターアセットを TTS 音声へ対応付けます。",
};

export function skillDescription(name: string, locale: Locale, fallback: string): string {
  if (locale === "zh") return ZH_DESCRIPTIONS[name] ?? fallback;
  if (locale === "ja") return JA_DESCRIPTIONS[name] ?? fallback;
  return fallback;
}

export function skillExecutionLabel(execution: string, locale: Locale): string {
  if (locale === "zh") return execution === "subagent" ? "子智能体" : "注入上下文";
  if (locale === "ja") return execution === "subagent" ? "サブエージェント" : "コンテキスト注入";
  return execution;
}
