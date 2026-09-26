"use client";

/**
 * markdown 只读渲染器：全站生成文档（工作区文档、剧本文档、Agent 回答等）的统一排版出口。
 *
 * UI owner：生成内容的排版与元素级样式；内容从哪来、要不要订阅流都由调用方决定，本组件只渲染 `content`。
 * 数据通道：`content` prop（纯字符串）；`data-streaming` 等透传属性直接落到最外层 div。
 * 不变量：被 `apps/web/src/app/resultVisualSystem.test.ts` 按源码文本扫描——必须保留
 * `markdown-view result-content` 与 `compact-table result-structured` 这两个类名。
 * 安全：链接按协议白名单放行（http/https/mailto），其余协议与解析失败的链接渲染成纯文本，
 * 外链一律 `target="_blank"` + `rel="noreferrer"`。
 * 响应式：外层 `overflow-x-hidden`，宽表格与代码块各自内部横向滚动，无断点分支；无动画。
 */
import React, { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * 把 markdown 渲染成带主题样式的只读内容。
 *
 * 开启 GFM：工作区文档依赖表格（分镜表、拍摄计划）与任务列表。样式按元素逐个映射而不是用排版插件，
 * 以便与既有面板保持一致。`memo` 包裹，流式文本高频更新时只有内容变化才重渲染。
 * h1～h3 会生成 `id`（标题文本转小写、空白换 `-`），供 `MarkdownEditor` 的目录跳转定位；
 * 这个转换规则与 `MarkdownEditor.tsx` 里的目录生成必须保持一致，否则跳转失效。
 */
export const MarkdownView = memo(function MarkdownView({
  content,
  ...rest
}: { content: string; "data-streaming"?: boolean }) {
  return (
    <div
      className="markdown-view result-content space-y-3 text-sm leading-relaxed break-words overflow-x-hidden"
      {...rest}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => {
            const id =
              typeof children === "string"
                ? children.toLowerCase().replace(/\s+/g, "-")
                : undefined;
            return (
              <h1
                id={id}
                className="border-b border-edge pb-1 text-lg font-semibold text-white scroll-mt-4"
              >
                {children}
              </h1>
            );
          },
          h2: ({ children }) => {
            const id =
              typeof children === "string"
                ? children.toLowerCase().replace(/\s+/g, "-")
                : undefined;
            return (
              <h2 id={id} className="mt-4 text-base font-semibold text-white scroll-mt-4">
                {children}
              </h2>
            );
          },
          h3: ({ children }) => {
            const id =
              typeof children === "string"
                ? children.toLowerCase().replace(/\s+/g, "-")
                : undefined;
            return (
              <h3 id={id} className="mt-3 text-sm font-semibold text-white scroll-mt-4">
                {children}
              </h3>
            );
          },
          h4: ({ children }) => (
            <h4 className="mt-2 text-sm font-medium text-zinc-100">{children}</h4>
          ),
          p: ({ children }) => <p className="text-zinc-200">{children}</p>,
          ul: ({ children }) => (
            <ul className="list-disc space-y-1 pl-5 text-zinc-200">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal space-y-1 pl-5 text-zinc-200">{children}</ol>
          ),
          li: ({ children }) => <li className="marker:text-zinc-500">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-accent/60 pl-3 text-zinc-400">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="border-edge" />,
          a: ({ href, children }) => {
            if (href) {
              try {
                // 相对链接没有可用的 base，`new URL` 会抛错，按「不渲染成链接」处理。
                const url = new URL(href);
                const allowed = ["http:", "https:", "mailto:"];
                if (!allowed.includes(url.protocol))
                  return <span className="text-zinc-400">{children}</span>;
              } catch {
                return <span className="text-zinc-400">{children}</span>;
              }
            }
            return (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="text-accent underline underline-offset-2"
              >
                {children}
              </a>
            );
          },
          strong: ({ children }) => (
            <strong className="font-semibold text-white">{children}</strong>
          ),
          code: ({ className, children }) =>
            className?.includes("language-") ? (
              <code className="block overflow-x-auto rounded-xl bg-zinc-900 p-3 font-mono text-xs text-zinc-300">
                {children}
              </code>
            ) : (
              <code className="rounded-lg bg-zinc-800 px-1 py-0.5 font-mono text-12 text-zinc-300">
                {children}
              </code>
            ),
          pre: ({ children }) => <pre className="overflow-x-auto">{children}</pre>,
          table: ({ children }) => (
            <div className="overflow-x-auto">
              <table className="compact-table result-structured w-full border-collapse text-xs">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-zinc-800/70">{children}</thead>,
          th: ({ children }) => (
            <th className="border border-edge px-2 py-1.5 text-left font-medium text-zinc-100">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border border-edge px-2 py-1.5 align-top text-zinc-300">{children}</td>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
