/**
 * 改写写回的状态机：一个改写锚点（一段被改写的文本）从收到候选到落定只有这几种状态。
 *
 * 写回状态与失败回退：`idle` 是初始态；收到候选进 `staged`（同一锚点可多次 `stage`，每次换当前候选、
 * 历史保留最近 `REWRITE_CANDIDATE_HISTORY_MAX` 条）。`staged` 后的落定出口有三个：`accepted`（接受，
 * 写回文本）、`store_only`（只留档不落正文）、`discarded`（放弃，历史不删）。
 * 状态迁移本身不做校验（类里没有守卫），由调用方按这个顺序调用。
 * 没有当前候选且调用方也没传文本时，`accept`/`storeOnly` 不改状态直接返回原状态——不抛错、不产生半落定状态。
 * `accept` 会向撤销注册表登记一条命令；当前注册表是 G1 未落地前的桩（`inverse` 为空操作），
 * 因此 `undo()` 只保证可观察、不改编辑器文本。
 * 状态对象对外只读：`getState` 每次返回深拷贝的候选数组，外部改不动内部记录。
 * 契约与用例见 `rewriteWritebackState.test.ts`。
 * 纯状态模块：不依赖 React、不发请求、不碰 localStorage。
 */

/** 锚点的写回状态。`idle` 之后只有 `staged`，其它三个都是终态。 */
export type RewriteWritebackStatus = "idle" | "staged" | "accepted" | "store_only" | "discarded";

/** 每个锚点保留的候选条数上限（FIFO，超出丢最旧的）。 */
export const REWRITE_CANDIDATE_HISTORY_MAX = 10;

/** 一条改写候选。`createdAt` 是 epoch 毫秒，可省略，本模块不读它。 */
export interface RewriteCandidate {
  id: string;
  text: string;
  createdAt?: number;
}

/**
 * 一个锚点的写回快照。
 *
 * `acceptedText`/`storedText`/`discardedCandidateId` 在每次 `stage` 时清空，只反映最近一次落定；
 * `lastTransition` 记最后一次状态迁移，供外部观察（`status` 自身也是当前态）。
 */
export interface RewriteAnchorState {
  anchorId: string;
  status: RewriteWritebackStatus;
  candidates: RewriteCandidate[];
  currentCandidateId?: string;
  acceptedText?: string;
  storedText?: string;
  discardedCandidateId?: string;
  lastTransition?: RewriteWritebackStatus;
}

/** 可撤销命令。`inverse` 负责把状态撤回，`label` 供撤销入口展示。 */
export interface UndoableRewriteCommand {
  id: string;
  label: string;
  inverse: () => void;
}

/** 撤销注册表：`accept` 落定时登记一条命令，真正的撤销栈由实现方持有。 */
export interface UndoableCommandRegistry {
  register(command: UndoableRewriteCommand): void;
}

/** G1 撤销原语落地后替换本实现，调用点签名保持不变。 */
export const undoableCommandRegistry: UndoableCommandRegistry = {
  register(command) {
    if (typeof console !== "undefined") {
      console.debug("[rewrite-undo-stub]", command.id);
    }
  },
};

/** 拷贝快照的候选数组与候选对象，防止调用方通过返回值改到内部记录。 */
function cloneState(state: RewriteAnchorState): RewriteAnchorState {
  return {
    ...state,
    candidates: state.candidates.map((candidate) => ({ ...candidate })),
  };
}

/**
 * 单个改写锚点的状态机。同一锚点同时只有一个当前候选，历史按到达顺序保留。
 *
 * 该类不做持久化、不发请求；落定后的写回由调用方按 `acceptedText`/`storedText` 处理。
 */
export class RewriteAnchorController {
  private current: RewriteAnchorState;
  /** 自动生成候选 id 的自增序号；只在候选没带 id 时使用。 */
  private sequence = 0;
  private lastUndoCommand: UndoableRewriteCommand | undefined;

  /**
   * 建一个处于 `idle`、候选历史为空的控制器。
   *
   * `registry` 可注入，测试用它替换撤销注册表；生产默认用 `undoableCommandRegistry`。
   */
  constructor(
    anchorId: string,
    private readonly registry: UndoableCommandRegistry = undoableCommandRegistry,
  ) {
    this.current = {
      anchorId,
      status: "idle",
      candidates: [],
    };
  }

  /** `getState` 的别名，便于把控制器整体当只读状态源传给渲染层。 */
  get state(): RewriteAnchorState {
    return this.getState();
  }

  /** 返回当前快照的拷贝；调用方修改返回值不影响控制器内部。 */
  getState(): RewriteAnchorState {
    return cloneState(this.current);
  }

  /**
   * 收一条候选并把它设为当前候选。
   *
   * 传字符串时会自动生成候选 id。历史保留最近 `REWRITE_CANDIDATE_HISTORY_MAX` 条（FIFO）。
   * 每次 `stage` 都清空上一轮的 `acceptedText`/`storedText`/`discardedCandidateId`，让这些字段
   * 只描述最新一次落定；`status` 回到 `staged`，即上一轮的结果不再有效。
   */
  stage(candidate: RewriteCandidate | string): RewriteAnchorState {
    const normalized =
      typeof candidate === "string"
        ? { id: this.nextCandidateId(), text: candidate }
        : {
            ...candidate,
            id: candidate.id || this.nextCandidateId(),
          };
    const candidates = [...this.current.candidates, normalized].slice(
      -REWRITE_CANDIDATE_HISTORY_MAX,
    );
    this.current = {
      ...this.current,
      status: "staged",
      candidates,
      currentCandidateId: normalized.id,
      acceptedText: undefined,
      storedText: undefined,
      discardedCandidateId: undefined,
      lastTransition: "staged",
    };
    return this.getState();
  }

  /**
   * 接受当前候选（或调用方传入的编辑后文本），进入 `accepted` 并登记一条撤销命令。
   *
   * 文本取 `text` 参数优先，其次当前候选的文本；两者都没有时什么都不做，返回原状态。
   */
  accept(text?: string): RewriteAnchorState {
    const candidate = this.current.candidates.find(
      (entry) => entry.id === this.current.currentCandidateId,
    );
    const acceptedText = text ?? candidate?.text;
    if (acceptedText === undefined) return this.getState();

    const command: UndoableRewriteCommand = {
      id: `${this.current.anchorId}:accept:${candidate?.id ?? this.sequence++}`,
      label: "Accept rewrite",
      inverse: () => undefined,
    };
    this.registry.register(command);
    this.lastUndoCommand = command;
    this.current = {
      ...this.current,
      status: "accepted",
      acceptedText,
      lastTransition: "accepted",
    };
    return this.getState();
  }

  /**
   * 只存档不改正文：进入 `store_only`，`storedText` 供调用方留存。
   *
   * 与 `accept` 一样，没有可用的文本时不改状态；不登记撤销命令。
   */
  storeOnly(text?: string): RewriteAnchorState {
    const candidate = this.current.candidates.find(
      (entry) => entry.id === this.current.currentCandidateId,
    );
    const storedText = text ?? candidate?.text;
    if (storedText === undefined) return this.getState();

    this.current = {
      ...this.current,
      status: "store_only",
      storedText,
      lastTransition: "store_only",
    };
    return this.getState();
  }

  /**
   * 放弃当前候选：进入 `discarded` 并记下被放弃的候选 id。
   *
   * 只放弃当前这条，候选历史保留，用户仍能翻回去看或再选一条。
   */
  discard(): RewriteAnchorState {
    this.current = {
      ...this.current,
      status: "discarded",
      discardedCandidateId: this.current.currentCandidateId,
      lastTransition: "discarded",
    };
    return this.getState();
  }

  /** 触发上一条撤销命令。G1 桩的 `inverse` 是空操作，所以状态不会变，只保证可观察。 */
  undo(): RewriteAnchorState {
    this.lastUndoCommand?.inverse();
    return this.getState();
  }

  /** 生成形如 `<anchorId>:candidate:<n>` 的候选 id，同一控制器内自增不重复。 */
  private nextCandidateId(): string {
    this.sequence += 1;
    return `${this.current.anchorId}:candidate:${this.sequence}`;
  }
}

/**
 * 建一个锚点的写回控制器。
 *
 * `registry` 可注入，测试用它替换撤销注册表；默认用全局桩。
 */
export function createRewriteAnchorState(
  anchorId: string,
  registry: UndoableCommandRegistry = undoableCommandRegistry,
): RewriteAnchorController {
  return new RewriteAnchorController(anchorId, registry);
}
