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
  "action-choreography-techniques":
    "动作武打与玄幻斗法拆镜技法：「蓄力前摇 → 交锋瞬态 → 受击余波」三拍短镜、招式轨迹守恒与物理打击感外化。",
  "adaptation-strategy": "生成改编策略工作区：删减/合并、冲突强化、节奏与时长控制。",
  "agent-production-planning": "制作阶段编排：判断下一步应执行哪个制作工作区任务。",
  "agent-production-supervision": "制作阶段质检：审查计划、分镜和资产产出。",
  "agent-script-planning": "剧本阶段编排：判断下一步应执行哪个剧本工作区任务及其指令。",
  "agent-script-supervision": "剧本阶段质检：按质量规则审查骨架、策略和剧本输出。",
  "art-skills": "美术视觉风格包合集：定义色彩体系、线条质感、资产三视图与分镜风格锚点。",
  "asset-extraction": "从剧本中提取角色、场景、道具和音频需求，写入资产中心并生成可用提示词。",
  "audio-skills": "角色音色设计、情感 TTS 配音指导与物理环境拟音技法合集。",
  "chapter-event-extraction":
    "从小说章节提取结构化事件：角色、核心事件、主线相关度、信息密度、时长、情绪和改编价值。",
  "character-sheet-consistency":
    "角色三视图与跨集防崩脸技法：正交素体设定板规范、全剧卡司防撞脸反差矩阵、6:3:1 配色锚点与衍生资产「锁骨换皮」写法。",
  "cinematic-staging-montage":
    "电影级场面调度与蒙太奇剪辑技法：Walter Murch 切镜六优先级、视线焦点追踪、纵深三层调度与物理声桥转场。",
  "comfy-workflow-adaptation":
    "检查上传的 ComfyUI API 工作流，并说明系统应如何驱动它：输入、能力和美术风格族。",
  "comic-motion-directing":
    "动态漫与漫剧分格演出技法：「主静辅动」防崩坏张力法则、漫画修辞物理化转写、局部切格连击与拍二顿挫节奏。",
  "continuity-audit-checklist":
    "跨场跨集穿帮与连续性深度核查：左右手道具追踪、湿身/伤势异常重置、正反打视线斜率翻转与时空环境四方对账。",
  "derive-assets": "基于基础资产创建服装、受伤、昼夜、损坏等衍生版本以保持连续性。",
  "dialogue-subtext-polish":
    "影视对白去网文化与潜台词打磨技法：砍断说明书长句、内心独白（OS）动作外化、潜台词交锋与角色语言指纹。",
  "diegetic-sound-foley-design":
    "环境声场与动作拟音分层技法：amb.* 持续底噪延续、sfx.* 动作触发点 atSec 对齐、空间阻隔透视与「抽空静默」设计。",
  "director-camera-archetypes":
    "六大导演镜头流派调度模板：悬疑压迫、框中框克制、空镜物哀、武侠借力、阶层高低几何、虚实匹配切及运镜预算。",
  "director-plan": "生成拍摄计划工作区：导演执行方案、场景拆解和镜头策略。",
  execution: "核心工作流执行与质检智能体技能包合集。",
  "first-last-keyframe-techniques":
    "首尾帧插值双端取态与形变预算技法：起幅/落幅配对取态、单镜旋转与景别跨度上限、遮挡擦除与跨镜接力。",
  "generate-assets": "批量排队生成已提取资产的图片，并保持风格一致的提示词。",
  "generation-prompting": "多模态图像与视频模型专属导演提示词写法合集。",
  "image-gen-usage": "通用图片生成提示词规范：资产设定图、分镜关键帧、批量一致性与画质保护。",
  "kling-prompting":
    "可灵 Kling 3.0 / 2.6 导演式视频提示词写法：物理运镜与主体运动解耦、多角色防串台与首尾帧过渡引导。",
  "minimax-h3": "MiniMax H3（云端与本地）视频提示词写法：Base 三段与 Reference 六段音画同出结构。",
  "novel-skills": "小说大纲、设定库、章节写作与事件提取技能包合集。",
  "production-skills":
    "导演场面调度、三维机位几何、竖屏构图、角色场景一致性、视频轨编组与场记核查技法合集。",
  "qwen-image-prompting":
    "Qwen-Image 2.1 本地工作流图像提示词写法：指令式单/双参考融合、环境受光对齐与精确空间几何排布。",
  "scenario-workflows": "多业务场景（短剧、课程、广告、游戏宣发）专属策划与脚本工作流合集。",
  "scene-environment-mastering":
    "场景多视角母版与空间锚点技法：绝对空舞台铁律、正反打纵深地标预埋与角度/时段/天候/战损四类衍生场景几何锁定。",
  "seedance-prompting":
    "即梦 Seedance 2.0 / 2.5 视频提示词写法：镜头分段简报、多模态图/视频/音频参考与 edit/extend 续写规范。",
  "seedream-image-prompting":
    "即梦 / 豆包 Seedream 5.0 与 4.x 图像提示词写法：自然中文长句构图、最多 10 图多参考职责融合与画质锐度锁定。",
  "short-drama-hook-pacing":
    "微短剧四级卡点与爽感节奏技法：开局生死钩、30 秒微反转、单集断章钩、商业付费大卡点与废戏脱水四刀。",
  "spatial-blocking-geometry":
    "三维舞台走位与三角机位几何技法：米级舞台坐标换算、九宫格与朝向角映射、Master/OTS/CU 机位群与合法过轴。",
  "story-skills": "题材类型改编策略、微短剧卡点节奏与对白打磨技法合集。",
  "vertical-drama-framing":
    "9:16 竖屏微短剧构图与黄金钩子技法：字幕安全区避让、纵向纵深叠景、前 3 秒开场钩子、爽点三连切与集尾卡点。",
  "video-gen-prompting": "通用视频生成提示词写法：主体、动作、场景、空间、摄影机与声音五面规范。",
  "video-track-assembly-pacing":
    "视频轨分轨编组与成片节奏技法：15 秒多参模式「五拆四合」边界、对口型镜头单轨保护与整集快慢呼吸曲线。",
  "vidu-q3-prompting":
    "生数 Vidu Q3 视频提示词写法：多图参考角色零漂移锁定、漫剧微表情口型控制与 dialogue/sfx 原生音频分工。",
  "voice-acting-tts-directing":
    "角色音色设计与情感配音指导技法：四维音色画像、同剧防撞音法则、情感语速气口估算与对口型镜头安全规范。",
  "wan-video-prompting":
    "通义万相 Wan 2.1 / 2.2 视频提示词写法：中文高权重主体前置、单一主导运镜与衣袂流体物理动态。",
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
  "action-choreography-techniques":
    "アクション・仙侠バトル分解技法：予備動作→衝突瞬間→被弾余波の3拍分割、軌道ベクトル保存、物理効果音設計。",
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
  "art-skills": "ビジュアルスタイルパック集：配色、線画質感、三面図、絵コンテのスタイル規則。",
  "asset-extraction":
    "脚本からキャラクター、シーン、小道具、音声要件を抽出し、生成用プロンプト付きでアセットセンターへ登録します。",
  "audio-skills": "キャラクター声質設計、感情TTS演技指導、物理フォーリー音響設計のスキル集。",
  "chapter-event-extraction":
    "小説章から構造化イベントを抽出します：登場人物、核心事件、筋との関連度、情報密度、尺、感情、脚色価値。",
  "character-sheet-consistency":
    "キャラ三面図＆一貫性維持技法：素体ポーズ設計、キャスト間のシルエット対比、6:3:1配色固定、派生衣装の顔立ち維持。",
  "cinematic-staging-montage":
    "映画的ステージング＆モンタージュ技法：Walter Murch 編集6原則、視線誘導、奥行き3層配置、物理サウンドブリッジ。",
  "comfy-workflow-adaptation":
    "アップロードされた ComfyUI API ワークフローを検査し、入力、機能、美術スタイル系統を含めて駆動方法を説明します。",
  "comic-motion-directing":
    "モーションコミック＆アニメ演出技法：決めポーズ＋微細モーション、漫画表現の撮影可能化、コマ割り連打。",
  "continuity-audit-checklist":
    "スクリプター連続性監査：持ち手・小道具の追跡、濡れ・負傷の異常リセット防止、視線軸反転チェック。",
  "derive-assets": "基礎アセットから衣装、負傷、昼夜、破損などの派生版を作成し、連続性を保ちます。",
  "dialogue-subtext-polish":
    "映像セリフ推敲＆サブテキスト技法：説明過多な長文の分割、心の声（OS）の動作化、キャラ別の口調設計。",
  "diegetic-sound-foley-design":
    "環境音＆フォーリー2層設計：amb.* 環境ノイズ継続、sfx.* 動作音 atSec 同期、空間遮蔽感と無音演出。",
  "director-camera-archetypes":
    "6大監督カメラ演出流派テンプレート：サスペンス圧迫、フレーム内抑制、空カット情緒、武侠アクション、階層幾何、マッチカット。",
  "director-plan": "撮影計画ワークスペースを作成します：演出実行計画、シーン分解、ショット戦略。",
  execution: "制作・脚本ワークフローの実行および品質管理スキル集。",
  "first-last-keyframe-techniques":
    "始点・終点キーフレーム補間技法：開始・終了ポーズ設計、変形安全バジェット、遮蔽ワイプ、ショット間リレー。",
  "generate-assets":
    "抽出済みアセットの画像生成を一括キュー投入し、スタイル一貫のプロンプトを使用します。",
  "generation-prompting": "画像・動画モデル別の演出プロンプト記述スキル集。",
  "image-gen-usage": "汎用画像生成プロンプト規約：アセット図、キーフレーム、一貫性維持と画質保護。",
  "kling-prompting":
    "Kling 3.0 / 2.6 演出プロンプト技法：カメラ移動と被写体動作の分離、複数キャラ制御、始終フレーム補間誘導。",
  "minimax-h3": "MiniMax H3 動画プロンプト技法：Base 3段・Reference 6段の映像音声一体構造。",
  "novel-skills": "小説構成、設定資料、章執筆、イベント抽出スキル集。",
  "production-skills":
    "演出ステージング、3Dブロッキング幾何、縦型構図、アセット一貫性、トラック編成、連続性監査技法集。",
  "qwen-image-prompting":
    "Qwen-Image 2.1 ローカルワークフロー画像プロンプト技法：単・複参照合成、光源整合、精密な空間配置。",
  "scenario-workflows":
    "シナリオ別（短編ドラマ、講座、広告、ゲーム宣伝）企画・脚本ワークフロー集。",
  "scene-environment-mastering":
    "シーンマスター＆空間アンカー技法：無人ステージ原則、切り返し奥行きランドマーク、角度・時間帯・天候派生の幾何固定。",
  "seedance-prompting":
    "Seedance 2.0 / 2.5 動画プロンプト技法：ショット分割、マルチモーダル参照、edit/extend 継続指示。",
  "seedream-image-prompting":
    "Seedream 5.0 / 4.x 画像プロンプト技法：自然な長文構図、最大10枚の複数参照統合、シャープな質感維持。",
  "short-drama-hook-pacing":
    "ショートドラマ4段階フック＆テンポ技法：冒頭3秒フック、30秒反転、話末引き、課金クリフハンガーと冗長場面の圧縮。",
  "spatial-blocking-geometry":
    "3Dステージ配置＆トライアングルカメラ幾何：メートル座標換算、9分割グリッド整合、Master/OTS/CU配置と軸越え規則。",
  "story-skills": "ジャンル別の脚色方針・ショートドラマ構成・セリフ推敲ルール集。",
  "vertical-drama-framing":
    "9:16 縦型ショートドラマ構図＆フック技法：字幕安全領域、縦奥行き重層配置、冒頭3秒フック、山場3連カット。",
  "video-gen-prompting":
    "汎用動画プロンプト技法：被写体、動作、場面、空間、カメラ、音声の5要素設計。",
  "video-track-assembly-pacing":
    "動画トラック分割・編成技法：15秒マルチ参照の分割・結合境界、リップシンク保護、1話全体の緩急設計。",
  "vidu-q3-prompting":
    "Vidu Q3 動画プロンプト技法：複数参照画像の同一性維持、アニメ表情・リップシンク制御、dialogue/sfx 音声分担。",
  "voice-acting-tts-directing":
    "キャラ声質設計＆TTS演技指導：4次元声質プロファイル、声被り防止、感情別の話速・ブレスと口パク尺管理。",
  "wan-video-prompting":
    "Wan 2.1 / 2.2 動画プロンプト技法：重要被写体の前方配置、単一主導カメラワーク、衣装・流体の物理表現。",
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
  "audio-skills": { en: "Audio & voice directing", zh: "配音与声效技法", ja: "音声・効果音技法" },
  execution: { en: "Execution", zh: "执行能力", ja: "実行機能" },
  "generation-prompting": { en: "Generation prompting", zh: "生成提示词", ja: "生成プロンプト" },
  "novel-skills": { en: "Novel writing", zh: "小说创作", ja: "小説執筆" },
  "production-skills": {
    en: "Directing & storyboarding",
    zh: "导演与分镜技法",
    ja: "演出・絵コンテ技法",
  },
  "scenario-policies": { en: "Scenario policies", zh: "场景生产策略", ja: "シナリオ制作ポリシー" },
  "scenario-workflows": {
    en: "Scenario workflows",
    zh: "场景工作流",
    ja: "シナリオワークフロー",
  },
  "story-skills": { en: "Storytelling", zh: "故事创作", ja: "物語制作" },
};

/** 包 id（技能目录名）→ 展示名；不在表里的自定义包原样显示 id。 */
export function skillPackageLabel(id: string, locale: Locale): string {
  return PACKAGE_LABELS[id]?.[locale] ?? id;
}

const SKILL_TITLES: Record<string, Record<Locale, string>> = {
  "action-choreography-techniques": {
    en: "Action & Fight Choreography",
    zh: "动作武打三拍拆镜",
    ja: "アクション三拍分解",
  },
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
  "art-skills": { en: "Visual Styles", zh: "美术风格总览", ja: "美術スタイル一覧" },
  "asset-extraction": { en: "Asset Extraction", zh: "资产提取", ja: "アセット抽出" },
  "audio-skills": {
    en: "Audio & Voice Skills",
    zh: "配音与声效技法总览",
    ja: "音声・効果音技法一覧",
  },
  "chapter-event-extraction": {
    en: "Chapter Event Extraction",
    zh: "章节事件提取",
    ja: "章イベント抽出",
  },
  "character-sheet-consistency": {
    en: "Character Sheet & Consistency",
    zh: "角色三视图与防崩脸",
    ja: "キャラ三面図・一貫性",
  },
  "cinematic-staging-montage": {
    en: "Cinematic Staging & Montage",
    zh: "电影场面调度与蒙太奇",
    ja: "映画的演出・モンタージュ",
  },
  "comfy-workflow-adaptation": {
    en: "ComfyUI Workflow Adapter",
    zh: "ComfyUI 工作流适配",
    ja: "ComfyUI ワークフロー適応",
  },
  "comic-motion-directing": {
    en: "Motion-Comic & Anime Directing",
    zh: "动态漫与漫剧分格演出",
    ja: "モーションコミック演出",
  },
  "continuity-audit-checklist": {
    en: "Continuity Audit Checklist",
    zh: "跨场跨集防穿帮核查",
    ja: "連続性・不整合チェック",
  },
  "derive-assets": { en: "Derive Assets", zh: "衍生资产", ja: "派生アセット" },
  "dialogue-subtext-polish": {
    en: "Dialogue & Subtext Polish",
    zh: "影视对白与潜台词打磨",
    ja: "映像セリフ・潜台詞推敲",
  },
  "diegetic-sound-foley-design": {
    en: "Diegetic Sound & Foley Design",
    zh: "环境声场与动作拟音",
    ja: "環境音・フォーリー設計",
  },
  "director-camera-archetypes": {
    en: "Director Camera Archetypes",
    zh: "导演镜头流派模板",
    ja: "監督カメラ演出流派",
  },
  "director-plan": { en: "Director Plan", zh: "拍摄计划", ja: "撮影計画" },
  execution: { en: "Execution Overview", zh: "执行能力总览", ja: "実行機能一覧" },
  "first-last-keyframe-techniques": {
    en: "First-Last Keyframe Techniques",
    zh: "首尾帧双端取态与预算",
    ja: "始終キーフレーム技法",
  },
  "generate-assets": { en: "Generate Assets", zh: "生成资产", ja: "アセット生成" },
  "generation-prompting": {
    en: "Generation Prompting",
    zh: "生成提示词总览",
    ja: "生成プロンプト一覧",
  },
  "image-gen-usage": {
    en: "Image Generation Prompting",
    zh: "通用图像提示词规范",
    ja: "画像生成プロンプト規約",
  },
  "kling-prompting": {
    en: "Kling Video Directing Prompts",
    zh: "可灵 Kling 导演提示词",
    ja: "Kling 演出プロンプト",
  },
  "minimax-h3": {
    en: "MiniMax H3 Video Prompting",
    zh: "MiniMax H3 视频提示词",
    ja: "MiniMax H3 プロンプト",
  },
  "novel-skills": { en: "Novel Writing", zh: "小说创作总览", ja: "小説執筆一覧" },
  "production-skills": {
    en: "Directing & Storyboard Skills",
    zh: "导演与分镜技法总览",
    ja: "演出・絵コンテ技法一覧",
  },
  "qwen-image-prompting": {
    en: "Qwen-Image 2.1 Studio Prompting",
    zh: "Qwen-Image 本地图像提示词",
    ja: "Qwen-Image 画像プロンプト",
  },
  "scenario-workflows": {
    en: "Scenario Workflows",
    zh: "场景工作流总览",
    ja: "シナリオワークフロー一覧",
  },
  "scene-environment-mastering": {
    en: "Scene Mastering & Spatial Anchors",
    zh: "场景多视角母版与锚点",
    ja: "シーンマスター・空間固定",
  },
  "seedance-prompting": {
    en: "Seedance 2.0 / 2.5 Prompting",
    zh: "即梦 Seedance 视频提示词",
    ja: "Seedance 動画プロンプト",
  },
  "seedream-image-prompting": {
    en: "Seedream 5.0 / 4.x Image Prompting",
    zh: "即梦 Seedream 图像提示词",
    ja: "Seedream 画像プロンプト",
  },
  "short-drama-hook-pacing": {
    en: "Short-Drama Hook & Pacing",
    zh: "微短剧四级卡点与节奏",
    ja: "ショートドラマ構成・フック",
  },
  "spatial-blocking-geometry": {
    en: "Spatial Blocking & Camera Geometry",
    zh: "三维走位与三角机位几何",
    ja: "3D立ち位置・カメラ幾何",
  },
  "story-skills": { en: "Storytelling", zh: "故事创作总览", ja: "物語制作一覧" },
  "vertical-drama-framing": {
    en: "9:16 Vertical Drama Framing",
    zh: "竖屏短剧构图与黄金钩子",
    ja: "9:16縦型ドラマ構図・フック",
  },
  "video-gen-prompting": {
    en: "Universal Video Prompting",
    zh: "通用视频提示词规范",
    ja: "汎用動画プロンプト規約",
  },
  "video-track-assembly-pacing": {
    en: "Video Track Assembly & Pacing",
    zh: "视频轨分轨编组与节奏",
    ja: "動画トラック編成・緩急",
  },
  "vidu-q3-prompting": {
    en: "Vidu Q3 Multimodal Prompting",
    zh: "生数 Vidu Q3 漫剧提示词",
    ja: "Vidu Q3 動画プロンプト",
  },
  "voice-acting-tts-directing": {
    en: "Voice Acting & TTS Directing",
    zh: "角色音色与情感配音指导",
    ja: "声質設計・TTS演技指導",
  },
  "wan-video-prompting": {
    en: "Wan Video Motion Prompting",
    zh: "通义万相 Wan 视频提示词",
    ja: "Wan 動画プロンプト",
  },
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
