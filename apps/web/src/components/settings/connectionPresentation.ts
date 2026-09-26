import type { Dict } from "@/lib/i18n/dictionaries";

/**
 * 把连接配置行与一次测试结果翻成界面要显示的四项文本状态。
 *
 * `testedState` 是刚刚测出来的状态，优先于配置里记的历史值——用户点完 测试连接 要立刻看到新结论，
 * 而不是等查询刷新。两者都没有时给「未测试」，所以 `configuration` 与 `test` 不会互相暗示：
 * 配了密钥但没测过，仍然显示未测试。
 */
export function connectionPresentation(
  config: { enabled: boolean; setKeys: string[]; lastTestOk: boolean | null } | undefined,
  testedState: string | undefined,
  t: Dict,
) {
  const test =
    testedState ??
    (config?.lastTestOk === true
      ? "connected"
      : config?.lastTestOk === false
        ? "disconnected"
        : "unknown");
  return {
    // 前三项是要显示的文案；`connected` 给调用方做条件渲染，不要拿文案做判断。
    configuration: config && config.setKeys.length > 0 ? t.uiConnectionConfigured : t.notConfigured,
    enabled: config?.enabled ? t.enabled : t.uiConnectionDisabled,
    test:
      test === "connected"
        ? t.connected
        : test === "disconnected"
          ? t.disconnected
          : t.uiConnectionNotTested,
    connected: test === "connected",
  };
}
