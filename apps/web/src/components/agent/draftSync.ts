/**
 * 每个会话的草稿（未发送的输入）同步逻辑。
 *
 * 它替换掉的 bug 是：草稿按会话存了，但键变化（切会话、开新会话）时旧 effect 会把上一个会话
 * 的输入存到新键下，而新会话自己的草稿永远读不回来——看起来就是切一次会话没发出去的字就没了。
 *
 * 规则：
 *  - 键变了：输入框必须显示新会话的草稿（存过就显示，没存过就清空），绝不把旧输入带过去。
 *  - 键没变：把当前输入存起来，输入为空则删掉键。
 *
 * 本函数是纯函数，唯一的副作用由调用方执行。
 */
/** 调用方要执行的单个草稿动作；`none` 表示什么都不用做。 */
export type DraftAction =
  | { type: "restore"; value: string }
  | { type: "save"; value: string }
  | { type: "clear" }
  | { type: "none" };

/**
 * 算出这一轮渲染该对草稿做什么。
 *
 * 前置：`keyChanged` 由调用方把当前键与上一次的键比较得出；`saved` 是当前键在 localStorage
 * 里的值（键不存在就是 null）。返回 `restore` 时调用方必须直接覆盖输入框内容，不能先保存。
 */
export function draftSync(params: {
  /** 本次的键与上一轮不同时为 true */
  keyChanged: boolean;
  /** 当前键在 localStorage 里的值，没有则为 null */
  saved: string | null;
  /** 输入框此刻的值 */
  input: string;
}): DraftAction {
  if (params.keyChanged) {
    // 切了会话：显示新会话自己的草稿，而不是上一个会话留下的输入；存过空串也算草稿，
    // 照常回 restore("") 把残留清掉。
    const value = params.saved ?? "";
    if (value === params.input) return { type: "none" };
    return { type: "restore", value };
  }
  if (params.input) return { type: "save", value: params.input };
  return { type: "clear" };
}
