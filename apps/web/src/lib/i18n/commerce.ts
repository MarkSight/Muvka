import type { Locale } from "./dictionaries";

/**
 * Trilingual strings for the unified API-connection settings, billing and
 * catalog UI (D-003/D-005). Keys live outside the main dictionary so the
 * commerce surfaces ship their own consistent en/zh/ja sets.
 */
export const COMMERCE_STRINGS = {
  apiConnections: { en: "API Connections", zh: "API 连接", ja: "API 接続" },
  connectionsHint: {
    en: "Personal connections run on your own key and never cost platform credits. Official connections bill platform credits per use.",
    zh: "个人连接使用你自己的密钥，不消耗平台积分；官方连接按用量扣除平台积分。",
    ja: "個人接続は自分のキーで動作しプラットフォームクレジットを消費しません。公式接続は利用量に応じてクレジットを消費します。",
  },
  scopeSystem: { en: "Official", zh: "官方", ja: "公式" },
  scopePersonal: { en: "Personal", zh: "个人", ja: "個人" },
  scopeLabel: { en: "Scope", zh: "管理范围", ja: "管理範囲" },
  savedSecret: { en: "saved", zh: "已保存", ja: "保存済み" },
  clear: { en: "Clear", zh: "清除", ja: "クリア" },
  discoverModels: { en: "Fetch models", zh: "拉取模型", ja: "モデル取得" },
  discoverFailed: { en: "Discovery failed", zh: "发现失败", ja: "モデル取得に失敗" },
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
  setDefault: { en: "Set default", zh: "设为默认", ja: "デフォルトに設定" },
  isDefault: { en: "Default", zh: "默认", ja: "デフォルト" },
  unpriced: { en: "Unpriced", zh: "未定价", ja: "価格未設定" },
  personalNoCharge: { en: "No platform charge", zh: "不扣平台积分", ja: "クレジット消費なし" },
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
  planCredits: { en: "credits / month", zh: "积分 / 月", ja: "クレジット / 月" },
  ledgerTitle: { en: "Credit ledger", zh: "积分账本", ja: "クレジット台帳" },
  ledgerReserve: { en: "Reserved", zh: "预占", ja: "予約" },
  ledgerSettle: { en: "Settled", zh: "结算", ja: "精算" },
  ledgerRelease: { en: "Released", zh: "释放", ja: "解放" },
  ledgerUncertain: { en: "Needs review", zh: "待核对", ja: "要確認" },
  ledgerAdjustment: { en: "Adjustment", zh: "调整", ja: "調整" },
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
  configVersion: { en: "Config version", zh: "配置版本", ja: "設定バージョン" },
  versionConflict: {
    en: "Configuration was updated elsewhere — reload and re-apply your draft.",
    zh: "配置已被他人更新，请刷新后重新提交草稿（草稿已保留）。",
    ja: "設定が他で更新されました。草稿を保持して再読込してください。",
  },
  reconcileTitle: { en: "Needs review", zh: "待核对请求", ja: "確認待ちリクエスト" },
  reconcile: { en: "Settle / release", zh: "结算或释放", ja: "精算/解放" },
  creditsUnit: { en: "credits", zh: "积分", ja: "クレジット" },
} as const;

export type CommerceKey = keyof typeof COMMERCE_STRINGS;

export function commerceText(locale: Locale, key: CommerceKey): string {
  return COMMERCE_STRINGS[key][locale];
}
