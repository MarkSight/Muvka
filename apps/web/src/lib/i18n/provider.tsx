"use client";

/**
 * 界面语言的 React 上下文：`I18nProvider` 持有当前 `locale`，通过 `useI18n()` 把整份字典交给组件。
 *
 * 数据通道：`lib/i18n/dictionaries.ts` 的 `DICTIONARIES[locale]` → `I18nContext` → 各客户端组件的
 * `useI18n().t`。语言偏好只存在 `localStorage` 的 `mal_locale` 键里，设置页的 `GeneralSection` 也只调
 * 本模块的 `setLocale`，不自己读写存储。
 *
 * 同构与首帧：首屏固定渲染英文——初始 state 写死 `en`，挂载后的 effect 才读 `localStorage` 切换。
 * 服务端读不到 `localStorage`，若在渲染期取值，服务端 HTML 与客户端首帧就会不一致（hydration 报错），
 * 所以宁可在保存了中/日文时闪一次英文；写 `<html lang>` 的 effect 在 hydration 之后才跑，不会触发
 * 属性不一致告警。
 *
 * 边界：只管客户端界面语言。服务端渲染与页面元数据不经过本模块，字典也没有服务端消费者；最外层错误
 * 边界 `app/global-error.tsx` 在 Provider 之外，自己写死英文。主题偏好属于另一个上下文
 * （`lib/theme/provider`）。
 */

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { DICTIONARIES, type Dict, type Locale } from "./dictionaries";

interface I18nValue {
  /** 当前界面语言；只会被 `setLocale` 改。 */
  locale: Locale;
  /** 当前语言的整份字典，取值是 `DICTIONARIES[locale]`，按 `t.xxx` 直接用。 */
  t: Dict;
  /** 切换语言并写入 `localStorage`；不校验取值，调用方只应传 `LOCALES` 里的值。 */
  setLocale: (locale: Locale) => void;
}

/**
 * `Locale` → `<html lang>` 的 BCP 47 取值：中文必须标成 `zh-CN`，读屏器才会按普通话发音。
 *
 * 被 `provider.test.ts` 逐项锁定，改动等于改文档语言语义。
 */
export const HTML_LANG_BY_LOCALE: Record<Locale, string> = {
  en: "en",
  zh: "zh-CN",
  ja: "ja",
};

/**
 * 默认上下文：英文 + 空实现的 `setLocale`。
 *
 * 这样在 Provider 外调用 `useI18n` 不抛错（测试与错误边界能照常渲染），代价是语言切换静默失效。
 */
const I18nContext = createContext<I18nValue>({
  locale: "en",
  t: DICTIONARIES.en,
  setLocale: () => {},
});

/**
 * 语言 Provider：挂载时读一次本地保存的语言，并把当前语言同步到 `<html lang>`。
 *
 * 全站只由 `components/AppProviders.tsx` 挂一份，本身不渲染 DOM。保存值只在读取时校验
 * （`DICTIONARIES[saved]` 过滤掉不认识的 locale），所以脏的存储值会被忽略而不是让界面炸掉。
 */
export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>("en");

  useEffect(() => {
    const saved = window.localStorage.getItem("mal_locale") as Locale | null;
    if (saved && DICTIONARIES[saved]) setLocaleState(saved);
  }, []);

  useEffect(() => {
    document.documentElement.lang = HTML_LANG_BY_LOCALE[locale];
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    window.localStorage.setItem("mal_locale", next);
  }, []);

  return (
    <I18nContext.Provider value={{ locale, t: DICTIONARIES[locale], setLocale }}>
      {children}
    </I18nContext.Provider>
  );
}

/**
 * 取当前语言的字典与切换入口。
 *
 * 必须在 `I18nProvider` 内使用；不在 Provider 内时返回默认上下文（英文、切换无效），不抛错。
 */
export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
