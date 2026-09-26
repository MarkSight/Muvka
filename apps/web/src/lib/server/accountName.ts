/**
 * 账号名的统一归一：登录/注册匹配 `users` 行与登录限流的计数 key 必须用同一个口径，
 * 否则同一账号会在两处算成两个字符串。
 *
 * NFKC 折叠全角与兼容字符，再去首尾空白、转小写；不做长度与字符集校验（那是 zod 的事）。
 */
export function normalizedAccountName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}
