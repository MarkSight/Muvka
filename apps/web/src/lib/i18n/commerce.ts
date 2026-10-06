/**
 * 商业化与 API 连接面板的独立 i18n 字典：设置页的连接、计费、账本与用户管理共用一份三语表。
 *
 * 数据通道：`commerceText(locale, key)` → 各设置 section；`COMMERCE_STRINGS` 也被
 * `SettingsSections.test.tsx` 逐键检查三语齐全。
 * 边界：只放商业与连接面板的文案，通用文案在 `dictionaries.ts`；键集拆开是为了让这几个面板
 * 自成一套一致的 en/zh/ja，不与主字典混放。
 * 不变量：
 *   1. 每个键必须齐 en/zh/ja 且非空，`commerceText` 直接按 locale 取值，没有回退链；
 *   2. 带 `{…}` 的键由调用方自己替换占位符，不经过 `interpolateMessage`；
 *   3. 字典里跟数值搭配的单位是积分（`creditsUnit`）；货币价格（套餐月费）由组件自己格式化，
 *      不在本字典里。
 */

import type { Locale } from "./dictionaries";

/**
 * 字典本体；键按界面分区排列：连接与模型、账户与订阅、账本、用户管理、套餐编辑器。
 *
 * `as const` 让键与取值都成为字面量类型，`CommerceKey` 由它推导。
 */
export const COMMERCE_STRINGS = {
  apiConnections: { en: "API Connections", zh: "API 连接", ja: "API 接続" },
  /** 密钥已保存的替换标记；服务端不回传明文，只回这个标记。 */
  savedSecret: { en: "saved", zh: "已保存", ja: "保存済み" },
  clear: { en: "Clear", zh: "清除", ja: "クリア" },
  discoverModels: { en: "Fetch models", zh: "拉取模型", ja: "モデル取得" },
  /** 连接探测三态：无法判定 / 通过 / 未通过。 */
  stateUnknown: { en: "Unknown", zh: "未知", ja: "不明" },
  stateConnected: { en: "Connected", zh: "已连接", ja: "接続済み" },
  stateDisconnected: { en: "Disconnected", zh: "已断开", ja: "切断" },
  saveFirstHint: {
    en: "Save your changes before testing.",
    zh: "请先保存修改再测试。",
    ja: "テストの前に変更を保存してください。",
  },
  missingRequiredInputs: {
    en: "Missing required inputs",
    zh: "缺少必填项",
    ja: "必須項目が未入力です",
  },
  invalidInput: { en: "Invalid input", zh: "输入无效", ja: "入力が無効です" },
  /** 全局默认模型绑定：设置为默认的动作 / 已经是默认的状态。 */
  setDefault: { en: "Set default", zh: "设为默认", ja: "デフォルトに設定" },
  isDefault: { en: "Default", zh: "默认", ja: "デフォルト" },
  /** 模型没有配置单价时的标签；与 `personalNoCharge` 区分：后者是个人凭证不扣平台积分。 */
  unpriced: { en: "Unpriced", zh: "未定价", ja: "価格未設定" },
  personalNoCharge: { en: "No platform charge", zh: "不扣平台积分", ja: "クレジット消費なし" },
  /** 单价文案；`{unit}` 由调用方替换成 `SERVICE_UNITS` 里的单位名，不经过插值器。 */
  creditsPerUnit: {
    en: "credits/{unit}",
    zh: "积分/{unit}",
    ja: "クレジット/{unit}",
  },
  accountSection: { en: "Account & Plan", zh: "账户与订阅", ja: "アカウントとプラン" },
  commerceSection: { en: "Commerce", zh: "商业计费", ja: "課金" },
  currentBalance: { en: "Balance", zh: "余额", ja: "残高" },
  currentTier: { en: "Plan", zh: "当前套餐", ja: "現在のプラン" },
  expiresAt: { en: "Expires", zh: "到期时间", ja: "有効期限" },
  neverExpires: { en: "Never", zh: "永不", ja: "無期限" },
  planPrices: { en: "Monthly plans", zh: "月度套餐", ja: "月額プラン" },
  /** 套餐额度单位：积分 / 月。 */
  planCredits: { en: "credits / month", zh: "积分 / 月", ja: "クレジット / 月" },
  /** 价格与额度均为 0 的占位套餐卡：配置保留，只在展示上标为未开放。 */
  planUnavailable: { en: "Not available yet", zh: "未开放", ja: "未提供" },
  ledgerTitle: { en: "Credit ledger", zh: "积分账本", ja: "クレジット台帳" },
  /** 账本一条记录都没有时的空态。 */
  ledgerEmpty: {
    en: "No ledger entries yet.",
    zh: "暂无账本记录。",
    ja: "台帳の記録はまだありません。",
  },
  /** 凭证类型标签；与账本行的 `kind` 一一对应：预占、结算、释放、待核对、管理员调账。 */
  ledgerReserve: { en: "Reserved", zh: "预占", ja: "予約" },
  ledgerSettle: { en: "Settled", zh: "结算", ja: "精算" },
  ledgerRelease: { en: "Released", zh: "释放", ja: "解放" },
  ledgerUncertain: { en: "Needs review", zh: "待核对", ja: "要確認" },
  ledgerAdjustment: { en: "Adjustment", zh: "调整", ja: "調整" },
  /** 在线支付未接入的说明：当前积分只由管理员调整发放。 */
  paymentReservedNote: {
    en: "Online payment is not wired up yet — credits are granted by admins only.",
    zh: "在线支付尚未接入，积分仅由管理员调整发放。",
    ja: "オンライン決済は未実装です。クレジットは管理者のみ付与できます。",
  },
  usersTitle: { en: "Users", zh: "用户管理", ja: "ユーザー" },
  addUser: { en: "Add user", zh: "添加用户", ja: "ユーザー追加" },
  adjustTitle: { en: "Adjust account", zh: "账户调整", ja: "アカウント調整" },
  reasonRequired: { en: "Reason (required)", zh: "原因（必填）", ja: "理由（必須）" },
  targetBalance: { en: "Target balance", zh: "目标余额", ja: "目標残高" },
  fillPlanQuota: {
    en: "Fill one month of plan quota",
    zh: "填入一个月套餐额度",
    ja: "1ヶ月分のプラン枠を入力",
  },
  willWrite: { en: "This save will write", zh: "本次保存将写入", ja: "保存内容" },
  planEditor: { en: "Plans & tariffs", zh: "套餐与费率", ja: "プランと料金" },
  /** 计费配置版本号；保存时要求恰好 +1，用于检测并发覆盖。 */
  configVersion: { en: "Config version", zh: "配置版本", ja: "設定バージョン" },
  /** 版本冲突提示；草稿保留在客户端，用户刷新后需要重新提交。 */
  versionConflict: {
    en: "Configuration was updated elsewhere — reload and re-apply your draft.",
    zh: "配置已被他人更新，请刷新后重新提交草稿（草稿已保留）。",
    ja: "設定が他で更新されました。草稿を保持して再読込してください。",
  },
  reconcileTitle: { en: "Needs review", zh: "待核对请求", ja: "確認待ちリクエスト" },
  reconcile: { en: "Settle / release", zh: "结算或释放", ja: "精算/解放" },
  /** 积分单位后缀，跟在数字后面用（例如目标余额输入框）。 */
  creditsUnit: { en: "credits", zh: "积分", ja: "クレジット" },
} as const;

/** `COMMERCE_STRINGS` 的键集合；新增键时三语必须同时补齐，由 `SettingsSections.test.tsx` 保证。 */
export type CommerceKey = keyof typeof COMMERCE_STRINGS;

/**
 * 取一条商业面板文案。
 *
 * 直接按 `locale` 索引，没有回退链——三语齐全由字典结构与测试保证，缺键在编译期就会被挡。
 * 返回值可能仍带 `{…}` 占位符，替换由调用方负责。纯查表，无副作用。
 */
export function commerceText(locale: Locale, key: CommerceKey): string {
  return COMMERCE_STRINGS[key][locale];
}
