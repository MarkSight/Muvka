"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";

interface ChatMessage {
  role: "user" | "assistant" | "error";
  text: string;
}

export default function AgentPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  const send = useMutation({
    mutationFn: (message: string) =>
      api<{ reply: string }>(`/api/projects/${projectId}/agent`, {
        method: "POST",
        json: { message },
      }),
    onSuccess: (data) => {
      setMessages((prev) => [...prev, { role: "assistant", text: data.reply }]);
      scrollDown();
    },
    onError: (err) => {
      setMessages((prev) => [...prev, { role: "error", text: err.message }]);
      scrollDown();
    },
  });

  function scrollDown() {
    setTimeout(() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }), 50);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const message = input.trim();
    if (!message || send.isPending) return;
    setMessages((prev) => [...prev, { role: "user", text: message }]);
    setInput("");
    send.mutate(message);
    scrollDown();
  }

  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col space-y-3">
      <h1 className="text-lg font-semibold text-white">{t.agent}</h1>
      <div ref={scrollRef} className="panel flex-1 space-y-3 overflow-y-auto p-4">
        {messages.map((message, i) => (
          <div
            key={`${i}-${message.role}`}
            className={`max-w-[80%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${
              message.role === "user"
                ? "ml-auto bg-accent/30 text-white"
                : message.role === "error"
                  ? "bg-red-950 text-red-300"
                  : "bg-zinc-800 text-zinc-200"
            }`}
          >
            {message.text}
          </div>
        ))}
        {send.isPending && <p className="text-xs text-zinc-500">{t.generating}</p>}
        {messages.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
      </div>
      <form onSubmit={submit} className="flex gap-2">
        <input
          className="input flex-1"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="…"
        />
        <button type="submit" className="btn" disabled={send.isPending}>
          {t.send}
        </button>
      </form>
    </div>
  );
}
