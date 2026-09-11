import type { Dict } from "@/lib/i18n/dictionaries";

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
