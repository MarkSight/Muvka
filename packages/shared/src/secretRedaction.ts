/**
 * 凭证值级脱敏的唯一实现，providers 与 web 共用。
 *
 * 字段名脱敏（`SECRET_FIELD`）在审计 owner 里，这里只处理「值」：已知的秘密值出现在任意文本、
 * URL 查询串或 userinfo 里时一律替换。纯函数，不读环境、不写日志。
 */

/** 脱敏后的占位文本。 */
const REDACTED = "[redacted]";

/** 短于此长度的秘密值不替换：太短的串在普通文本里会被误伤（单位：字符）。 */
const MIN_SECRET_LENGTH = 4;

/** 名称匹配则整个值视为敏感的查询参数。 */
const SENSITIVE_QUERY_NAME = /key|token|secret|signature|auth|credential/i;

/** 文本里的 URL 候选：到空白、引号或括号为止。 */
const URL_IN_TEXT = /https?:\/\/[^\s"'<>)\]]+/gi;

/**
 * 去掉 URL 的 userinfo，并把敏感查询参数的值换成占位。
 *
 * 不用 `URL` 解析再序列化：那会改写大小写、补斜杠，诊断里看到的就不是原请求地址了。
 * 无法解析的字符串同样处理，不抛错。
 */
export function redactUrl(url: string): string {
  const withoutUserinfo = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]*@/i, "$1");
  const queryStart = withoutUserinfo.indexOf("?");
  if (queryStart < 0) return withoutUserinfo;
  const fragmentStart = withoutUserinfo.indexOf("#", queryStart);
  const queryEnd = fragmentStart < 0 ? withoutUserinfo.length : fragmentStart;
  const query = withoutUserinfo
    .slice(queryStart + 1, queryEnd)
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals < 0) return pair;
      const name = pair.slice(0, equals);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name);
      } catch {
        // 名称里有非法百分号编码时按原文判断。
      }
      return SENSITIVE_QUERY_NAME.test(decoded) ? `${name}=${REDACTED}` : pair;
    })
    .join("&");
  return `${withoutUserinfo.slice(0, queryStart + 1)}${query}${withoutUserinfo.slice(queryEnd)}`;
}

/**
 * 先对文本里的 URL 做 {@link redactUrl}，再替换长度不小于 4 的秘密值及其编码形式。
 *
 * 秘密值按长度从长到短替换，避免短值先把长值切碎后留下尾巴。
 */
export function redactSecretValues(text: string, secrets: readonly string[]): string {
  const ordered = [
    ...new Set(
      secrets
        .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
        .flatMap((secret) => [secret, encodeURIComponent(secret)]),
    ),
  ].sort((left, right) => right.length - left.length);
  let out = text.replace(URL_IN_TEXT, (url) => redactUrl(url));
  for (const secret of ordered) out = out.split(secret).join(REDACTED);
  return out;
}
