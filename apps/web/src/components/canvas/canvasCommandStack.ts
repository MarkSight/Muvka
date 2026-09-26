/**
 * 画布本地状态（位置、视口、选中）的有界撤销栈，以及把布局写入与检查点绑定的串行保存器。
 *
 * 定位：只管画布本地可逆状态，业务行不进这个栈；写库失败的状态不得变成「可撤销的事实」。
 * 不变量：
 *   1. 容量 `limit` 默认 80（调用方传 `CANVAS_HISTORY_LIMIT`），超出丢弃最旧的命令；
 *   2. 克隆函数必须作为普通函数调用，不能以实例方法的形态调用：`structuredClone` 是 WebIDL 操作，
 *      换成别的接收者时浏览器抛 `TypeError: Illegal invocation`（Node 不做这个检查，所以单测全绿
 *      也照样会在浏览器挂载时崩）；`canvasCommandStack.test.ts` 用源码断言锁住这一点；
 *   3. 记录与撤销/重做都返回克隆，调用方改返回值不会污染历史。
 * 时序：`record` 先截断游标之后的重做分支；`mergeKey` 相同的相邻命令合并成一条，让一次拖拽只算一步撤销。
 * 影响面：画布的位置/视口/选中（`InfiniteCanvas.tsx` 的 `CanvasLocalState`）与布局保存都经它，
 *   改合并语义或容量会同时改变撤销粒度与保存检查点。
 */

/** 一条可逆命令；`before`/`after` 都是整份状态快照，不是增量。 */
export interface CanvasCommand<T> {
  /** 变更前的整份本地状态快照（不是 diff）。 */
  before: T;
  /** 变更后的整份本地状态快照。 */
  after: T;
  /** 相同值的相邻命令合并为一条；不传则每条命令各自占一步。 */
  mergeKey?: string;
}

/** 已接受的一次持久化状态与当时的历史；`rejectPending` 会回到这里。 */
export interface CanvasCheckpoint<T> {
  state: T;
  commands: CanvasCommand<T>[];
  cursor: number;
}

/**
 * 有界撤销栈：记录整份状态快照，支持合并、撤销/重做与检查点回滚。
 *
 * 持久化接受一个检查点；保存被拒时恢复到上一个已接受的检查点及其历史，
 * 这样失败的写入不会变成可撤销的「事实」。
 */
export class CanvasCommandStack<T> {
  private commands: CanvasCommand<T>[] = [];
  private cursor = 0;
  private checkpoint: CanvasCheckpoint<T>;

  /**
   * 始终以普通函数调用，绝不作为本实例的方法调用。
   * `structuredClone` 是挂在全局对象上的 WebIDL 操作：接收者不是全局对象时浏览器抛
   * `TypeError: Illegal invocation`。Node 没有这个检查，所以按方法调用的写法能通过全部单测，
   * 却会在真实浏览器里让画布页挂载失败。
   */
  private readonly cloneState: (state: T) => T;

  /**
   * @param initial 初始状态，构造时就克隆一份
   * @param limit 历史条数上限，必须是正整数，否则抛 `RangeError`
   * @param clone 克隆实现，默认 `structuredClone`；测试可注入以模拟浏览器的接收者检查
   */
  constructor(
    initial: T,
    private readonly limit = 80,
    clone: (state: T) => T = structuredClone,
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("Canvas history limit must be a positive integer");
    }
    this.cloneState = (state) => clone(state);
    this.checkpoint = { state: clone(initial), commands: [], cursor: 0 };
  }

  get canUndo() {
    return this.cursor > 0;
  }

  get canRedo() {
    return this.cursor < this.commands.length;
  }

  /** 清空历史并把 `state` 作为新的初始/已接受状态（项目或剧集切换时用）。 */
  reset(state: T) {
    this.commands = [];
    this.cursor = 0;
    this.checkpoint = { state: this.cloneState(state), commands: [], cursor: 0 };
  }

  /**
   * 记录一步变更并返回克隆后的新状态；调用方应当以返回值作为当前状态。
   *
   * 游标之后的重做分支会被丢弃（新分支覆盖旧分支）。`mergeKey` 与上一条相同时
   * 只更新上一条的 `after`，不再压栈。
   */
  record(command: CanvasCommand<T>): T {
    const nextCommand = {
      ...command,
      before: this.cloneState(command.before),
      after: this.cloneState(command.after),
    };
    this.commands = this.commands.slice(0, this.cursor);
    const previous = this.commands.at(-1);
    if (nextCommand.mergeKey && previous?.mergeKey === nextCommand.mergeKey) {
      previous.after = nextCommand.after;
    } else {
      this.commands.push(nextCommand);
      if (this.commands.length > this.limit) this.commands.shift();
    }
    this.cursor = this.commands.length;
    return this.cloneState(nextCommand.after);
  }

  /** 回退一步；没有可回退的命令时返回 null（调用方据此忽略这次按键）。 */
  undo(): T | null {
    if (!this.canUndo) return null;
    this.cursor -= 1;
    const state = this.commands[this.cursor]?.before;
    return state == null ? null : this.cloneState(state);
  }

  /** 前进一步；没有可重做的命令时返回 null。 */
  redo(): T | null {
    if (!this.canRedo) return null;
    const state = this.commands[this.cursor]?.after ?? null;
    this.cursor += 1;
    return state == null ? null : this.cloneState(state);
  }

  /** 把 `state` 记为已接受状态（服务端确认写入后调用），同时快照当前历史。 */
  acceptCheckpoint(state: T) {
    this.checkpoint = this.createCheckpoint(state);
  }

  /** 取当前状态与历史的深拷贝，交给持久化队列；之后本地继续改不影响它。 */
  createCheckpoint(state: T): CanvasCheckpoint<T> {
    return {
      state: this.cloneState(state),
      commands: this.commands.map((command) => ({
        ...command,
        before: this.cloneState(command.before),
        after: this.cloneState(command.after),
      })),
      cursor: this.cursor,
    };
  }

  /** 把一份候选检查点提升为已接受状态（写入成功后调用）；同样深拷贝，防止后续改动污染。 */
  acceptCheckpointCandidate(checkpoint: CanvasCheckpoint<T>) {
    this.checkpoint = {
      state: this.cloneState(checkpoint.state),
      commands: checkpoint.commands.map((command) => ({
        ...command,
        before: this.cloneState(command.before),
        after: this.cloneState(command.after),
      })),
      cursor: checkpoint.cursor,
    };
  }

  /** 丢弃未确认的本地改动：历史与游标回到上一个已接受的检查点，并返回那时的状态。 */
  rejectPending(): T {
    this.commands = this.checkpoint.commands.map((command) => ({
      ...command,
      before: this.cloneState(command.before),
      after: this.cloneState(command.after),
    }));
    this.cursor = this.checkpoint.cursor;
    return this.cloneState(this.checkpoint.state);
  }
}

/**
 * 串行化布局写入，并把每次写入与产生它的本地历史检查点绑定。
 *
 * 写入排队执行，先失败的旧写入不能回滚排队在后、更新的输入：只有最新一次失败会被
 * `onReject` 处理（用序号判断），更早的失败只吞掉异常。
 */
export class CanvasCheckpointSaver<T> {
  /** 写入链尾；新任务追加在它后面，保证同一时刻只有一个保存在飞。 */
  private tail: Promise<void> = Promise.resolve();
  /** 已请求的写入序号，用来识别「失败的是不是最新一次」。 */
  private latestRequested = 0;

  /**
   * @param stack 本地历史；成功后接受候选检查点，失败时回滚到上一个检查点
   * @param save 实际写入；抛错即视为失败
   * @param onReject 收到回滚后的状态，由调用方更新界面与提示
   * @param onAccept 写入成功且检查点已接受后的回调（如清除错误提示）
   */
  constructor(
    private readonly stack: CanvasCommandStack<T>,
    private readonly save: (state: T) => Promise<unknown>,
    private readonly onReject: (state: T) => void,
    private readonly onAccept?: () => void,
  ) {}

  /**
   * 排入一次写入，返回该次写入的 Promise；先快照检查点，再串到队尾执行。
   *
   * 失败且自己是最新请求时回滚并回调 `onReject`；不是最新请求就静默丢弃，
   * 避免旧失败把更新后的输入一起回滚。
   */
  enqueue(state: T) {
    const sequence = ++this.latestRequested;
    const candidate = this.stack.createCheckpoint(state);
    const run = async () => {
      try {
        await this.save(candidate.state);
        this.stack.acceptCheckpointCandidate(candidate);
        this.onAccept?.();
      } catch {
        if (sequence === this.latestRequested) {
          this.onReject(this.stack.rejectPending());
        }
      }
    };
    this.tail = this.tail.then(run, run);
    return this.tail;
  }
}
