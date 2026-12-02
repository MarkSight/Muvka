/**
 * 根布局：全站唯一的 `<html>`/`<body>`，也是唯一引入 `globals.css` 的地方，所有页面都套在
 * `AppProviders` 里。
 *
 * 读请求头里的 `x-nonce`（由 `apps/web/src/middleware.ts` 下发）让整棵路由树进入动态渲染：
 * nonce 必须与本次请求返回的 HTML 和框架脚本一致，静态化的页面配不上。
 * `<head>` 里的内联脚本在首次绘制前套用本地保存的主题，避免亮暗闪一下；它改的是 `<html>` 的
 * class 与属性，所以 `<html>` 上要开 `suppressHydrationWarning`。
 * 动画：本文件不含动画。
 */

import type { Metadata } from "next";
import { headers } from "next/headers";
import "./globals.css";
import "./studio.css";
import "./stageWorkspaces.css";
import { AppProviders } from "@/components/AppProviders";

/** 站点级默认 metadata，各段可以声明自己的覆盖。 */
export const metadata: Metadata = {
  title: "Muvka",
  description: "Local, cache-first AI comic-drama creation workspace",
};

/**
 * 根布局。
 *
 * `async` 只为读请求头取 CSP nonce，代价是本路由树不能静态化——这个取舍写在文件头里。
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // 读请求头会把整棵路由树拉进动态渲染。这是必需的：middleware 按请求下发的 CSP nonce
  // 必须与本次请求返回的 HTML 和框架脚本一致。
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/* 首次绘制前套用已保存的主题，避免亮暗闪一下。存储键 `mal_theme` 只认 system/light/dark，
            其它值（含首次访问）按暗色处理；system 再经 `prefers-color-scheme` 解析。脚本同时写
            `<html>` 的 class、`data-theme`（`mal-dark`/`mal-light`）和 `colorScheme`，三者必须一起
            改，读主题的样式与滚动条都认它们。整段包在 try 里：存储不可用（如隐私模式）时静默保持
            默认暗色，不阻断页面。 */}
        {/*
          `suppressHydrationWarning` 是为 nonce 加的，与脚本体无关：脚本被解析后浏览器会把
          nonce 属性清空，客户端 React 读到空串、与服务端渲染的值不一致，于是每次页面加载都报
          一个无法修补的 mismatch。`<html>` 上的那一个盖不住嵌套元素的属性。
        */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var m=localStorage.getItem('mal_theme');if(m!=='system'&&m!=='light'&&m!=='dark')m='dark';var t=m;if(m==='system'){var mq=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');t=mq&&mq.matches?'dark':'light';}var r=document.documentElement;r.classList.toggle('dark',t==='dark');r.classList.toggle('light',t==='light');r.setAttribute('data-theme',t==='dark'?'mal-dark':'mal-light');r.style.colorScheme=t;}catch(e){}})();`,
          }}
        />
      </head>
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
