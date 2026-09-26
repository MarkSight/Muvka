"use client";

import React, { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Read-only markdown rendering with the app's dark styling. GFM is enabled
 * because workspace documents lean on tables (storyboard table, shooting
 * plan) and task lists. Styling is mapped per element instead of a global
 * typography plugin so it stays consistent with the existing panels.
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
