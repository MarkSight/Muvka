import type { LlmStreamHandlers } from "./types.js";

/** 文本工具协议只镜像 write_project_state 的 data 参数；协议/其他参数不进入可见正文。 */
export function createDsmlPreviewStream(handlers: LlmStreamHandlers) {
  let pending = "";
  let state: "invoke" | "parameter" | "body" = "invoke";
  let id = "";
  let sequence = 0;
  const end = "</｜｜DSML｜｜parameter>";
  return {
    feed(delta: string) {
      pending += delta;
      for (;;) {
        if (state === "invoke") {
          const match = /<｜｜DSML｜｜invoke\s+name="write_project_state">/.exec(pending);
          if (!match) {
            pending = pending.slice(-160);
            return;
          }
          pending = pending.slice(match.index + match[0].length);
          state = "parameter";
        } else if (state === "parameter") {
          const match = /<｜｜DSML｜｜parameter\s+name="data"(?:\s+string="false")?>/.exec(pending);
          const closed = pending.indexOf("</｜｜DSML｜｜invoke>");
          if (closed >= 0 && (!match || closed < match.index)) {
            pending = pending.slice(closed + "</｜｜DSML｜｜invoke>".length);
            state = "invoke";
            continue;
          }
          if (!match) {
            pending = pending.slice(-160);
            return;
          }
          pending = pending.slice(match.index + match[0].length);
          id = `preview-dsml-${sequence++}`;
          handlers.onToolInputStart?.({ id, name: "write_project_state" });
          handlers.onToolInputDelta?.({ id, delta: '{"data":' });
          state = "body";
        } else {
          const stop = pending.indexOf(end);
          const length = stop >= 0 ? stop : Math.max(0, pending.length - end.length + 1);
          if (length) handlers.onToolInputDelta?.({ id, delta: pending.slice(0, length) });
          pending = pending.slice(length);
          if (stop < 0) return;
          handlers.onToolInputDelta?.({ id, delta: "}" });
          pending = pending.slice(end.length);
          state = "invoke";
        }
      }
    },
  };
}
