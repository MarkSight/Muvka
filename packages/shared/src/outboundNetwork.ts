/**
 * 出站网络设置的共享契约：持久化形状、给客户端的视图、保存请求及其校验。
 *
 * 管理员只能改「线路」（直连 / 系统代理 / 自定义代理与直连规则），不能放宽出站放行范围。
 * 密码永远不出现在视图里：库里只存密钥引用，视图只回掩码与「是否已设置」。
 * 只放 schema 与纯函数，不读写 settings，也不碰密钥文件。
 */
import { z } from "zod";

/** `settings` 表里存放出站网络设置的键。 */
export const OUTBOUND_NETWORK_SETTING_KEY = "outbound_network";

/** 视图里代替密码的掩码，与 provider 凭证的掩码同值。 */
export const OUTBOUND_PASSWORD_MASK = "•••";

/** 直连规则最多条数。 */
export const OUTBOUND_BYPASS_MAX_RULES = 64;

/** 单条直连规则的最大长度，单位字符（与域名长度上限一致）。 */
export const OUTBOUND_BYPASS_RULE_MAX_LENGTH = 253;

/** 代理密码最大长度，单位字符。 */
const OUTBOUND_PASSWORD_MAX_LENGTH = 512;

/** 线路选择：直连、跟随系统代理、管理员自定义代理。 */
export const OutboundModeSchema = z.enum(["direct", "system", "custom"]);

/** 远程素材的线路：经代理，或直连并固定已验证地址。 */
export const OutboundRemoteMediaSchema = z.enum(["proxy", "direct_pinned"]);

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:.]+$/;
const HOSTNAME_LABEL = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/i;

/** 是否是 IPv4 点分十进制（每段 0～255）。 */
function isIpv4(text: string): boolean {
  return IPV4.test(text) && text.split(".").every((part) => Number(part) <= 255);
}

/** 是否像 IPv6 字面量：只含十六进制、冒号与点，且至少两个冒号；不做完整语法证明。 */
function isIpv6Literal(text: string): boolean {
  return IPV6.test(text) && (text.match(/:/g) ?? []).length >= 2;
}

/** 是否是合法主机名：每个标签字母数字加下划线与连字符，总长不超过 253。 */
function isHostname(text: string): boolean {
  if (text.length === 0 || text.length > OUTBOUND_BYPASS_RULE_MAX_LENGTH) return false;
  // 末段全是数字的多半是写坏的 IPv4（如 999.1.1.1），不当主机名放行。
  if (/^\d+$/.test(text.slice(text.lastIndexOf(".") + 1))) return false;
  return text
    .split(".")
    .every((label) => label.length > 0 && label.length <= 63 && HOSTNAME_LABEL.test(label));
}

/**
 * 直连规则语法是否合法（空行视为无规则，由调用方忽略，不在这里判定）。
 *
 * 接受：精确主机名、`.example.com` 或 `*.example.com`（后缀）、IPv4 / IPv6 字面量、
 * CIDR（`10.0.0.0/8`、`fd00::/8`）、`<local>`（单标签）。大小写不敏感，首尾空白被忽略。
 */
export function isValidBypassRule(text: string): boolean {
  const rule = text.trim();
  if (rule.length === 0 || rule.length > OUTBOUND_BYPASS_RULE_MAX_LENGTH) return false;
  if (rule.toLowerCase() === "<local>") return true;
  const slash = rule.indexOf("/");
  if (slash >= 0) {
    const address = rule.slice(0, slash);
    const prefix = rule.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefix)) return false;
    if (isIpv4(address)) return Number(prefix) <= 32;
    return isIpv6Literal(address) && Number(prefix) <= 128;
  }
  if (isIpv4(rule) || isIpv6Literal(rule)) return true;
  const suffix = rule.startsWith("*.")
    ? rule.slice(2)
    : rule.startsWith(".")
      ? rule.slice(1)
      : rule;
  return isHostname(suffix);
}

/** 自定义代理主机：主机名或不带方括号的 IP 字面量，不得带 userinfo、协议、路径、端口或空白。 */
function isProxyHost(host: string): boolean {
  if (host.length === 0 || host.length > OUTBOUND_BYPASS_RULE_MAX_LENGTH) return false;
  if (/[\s@/\\?#[\]]/.test(host) || host.includes("://")) return false;
  if (host.includes(":")) return isIpv6Literal(host);
  return isIpv4(host) || isHostname(host);
}

/** 自定义代理的端点（不含密码）。 */
const customEndpointShape = {
  /** 到代理这一跳的协议；不支持 SOCKS。 */
  scheme: z.enum(["http", "https"]),
  host: z.string().refine(isProxyHost, "outbound_proxy_host_invalid"),
  port: z.number().int().min(1).max(65535),
  /** 空串表示不认证；不得含冒号（会破坏 Basic 凭证拆分）与 CR / LF。 */
  username: z
    .string()
    .max(256)
    .refine((value) => !/[:\r\n]/.test(value), "outbound_proxy_username_invalid"),
};

/** `settings.outbound_network` 的持久化形状；只记录管理员的选择，不记录系统探测结果。 */
export const OutboundNetworkStoredSchema = z
  .object({
    version: z.literal(1),
    mode: OutboundModeSchema,
    /** 切到别的模式时保留，切回来不用重填；只有显式清除才删。 */
    custom: z
      .object({
        ...customEndpointShape,
        /** `secret://network/outbound-proxy%2Fpassword/<revision>`；null = 没有密码。 */
        passwordRef: z.string().nullable(),
      })
      .strict()
      .nullable(),
    bypass: z.array(z.string().max(OUTBOUND_BYPASS_RULE_MAX_LENGTH)).max(OUTBOUND_BYPASS_MAX_RULES),
    remoteMedia: OutboundRemoteMediaSchema,
    /** 每次保存加 1，乐观并发用。 */
    revision: z.number().int().nonnegative(),
    updatedAt: z.number().int(),
    updatedBy: z.string(),
  })
  .strict();

/** 持久化形状类型。 */
export type OutboundNetworkStored = z.infer<typeof OutboundNetworkStoredSchema>;

/** 给客户端的视图：密码只回掩码与是否已设置。 */
export const OutboundNetworkViewSchema = z
  .object({
    mode: OutboundModeSchema,
    custom: z
      .object({
        ...customEndpointShape,
        passwordSet: z.boolean(),
        /** 已设置时恒为掩码，否则空串。 */
        password: z.union([z.literal(OUTBOUND_PASSWORD_MASK), z.literal("")]),
      })
      .strict()
      .nullable(),
    bypass: z.array(z.string()),
    remoteMedia: OutboundRemoteMediaSchema,
    revision: z.number().int().nonnegative(),
    configError: z.literal("outbound_network_config_invalid").optional(),
  })
  .strict();

/** 视图类型。 */
export type OutboundNetworkView = z.infer<typeof OutboundNetworkViewSchema>;

/** 保存请求里的自定义代理：`password` 缺省、空串或掩码表示保留已存密码。 */
const customInputSchema = z
  .object({
    ...customEndpointShape,
    password: z
      .string()
      .max(OUTBOUND_PASSWORD_MAX_LENGTH)
      .refine((value) => !/[\r\n]/.test(value), "outbound_proxy_password_invalid")
      .optional(),
  })
  .strict();

/** 草稿（保存请求去掉 `expectedRevision`）的字段，连接测试也用它。 */
const draftShape = {
  mode: OutboundModeSchema,
  custom: customInputSchema.nullable(),
  /** 显式清除已存密码，优先于 `password`。 */
  clearPassword: z.boolean().optional(),
  bypass: z.array(z.string()).max(OUTBOUND_BYPASS_MAX_RULES),
  remoteMedia: OutboundRemoteMediaSchema,
};

/** 跨字段检查：自定义模式必须有代理；直连规则逐行校验并按下标报错（空行忽略）。 */
function checkDraft(
  draft: { mode: string; custom: unknown; bypass: readonly string[] },
  context: z.RefinementCtx,
): void {
  if (draft.mode === "custom" && draft.custom === null) {
    context.addIssue({ code: "custom", message: "outbound_custom_required", path: ["custom"] });
  }
  draft.bypass.forEach((line, index) => {
    if (line.trim().length === 0) return;
    if (!isValidBypassRule(line)) {
      context.addIssue({
        code: "custom",
        message: "outbound_bypass_rule_invalid",
        path: ["bypass", index],
      });
    }
  });
}

/** 出站网络设置草稿：连接测试用，不带 `expectedRevision`。 */
export const OutboundNetworkDraftSchema = z.object(draftShape).strict().superRefine(checkDraft);

/** 保存请求：`expectedRevision` 对应行不存在或损坏时为 0。 */
export const OutboundNetworkSaveSchema = z
  .object({ expectedRevision: z.number().int().nonnegative(), ...draftShape })
  .strict()
  .superRefine(checkDraft);

/** 保存请求类型。 */
export type OutboundNetworkSave = z.infer<typeof OutboundNetworkSaveSchema>;
