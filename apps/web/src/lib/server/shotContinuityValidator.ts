/**
 * 镜头序列连续性校验：按 episode/sceneNo/order 顺序比较相邻镜头的结构化连续性状态与 blocking，
 * 产出确定性、可本地化的问题列表。
 *
 * 数据通道：分镜行的 `videoDesc.continuityState` 与 `blocking`（都由 `StoryboardRowInput` 的写入方
 * 落库）→ 本模块 → `continuityAudit` 的审计 finding → 分集准入 gate（`continuityGenerationAdmission`）。
 *
 * 校验项的来源是 `docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md` 的 D-006（结构化镜头状态）
 * 与 D-007（镜头序列状态机）：天气/时段不得无因跳变；服装、伤势、持有物和位置跨镜头保持，除非
 * `continuityState.allowedChanges` 对相应字段给出了非空理由；180 度轴线与 actor 朝向冲突产出
 * deterministic issue；旧镜头缺结构化状态标 `unverifiable`，不伪造 pass。
 *
 * 失败返回的形状：`{ status, issues }`。`status` 取所有 issue 里最重的 severity（权重见 `STATUS_WEIGHT`），
 * `issues` 每条带 severity、稳定 code、当前镜头 id、前镜头 id（没有则 null）、字段路径（没有则 null）
 * 和一句英文 message（供日志/调试；界面用 `continuityStateIssue_<code>` 的本地化文案）。
 *
 * 不变量：
 *   1. 纯函数：不写库、不排队、不校验项目归属，调用方负责传入已按项目过滤的行。
 *   2. 输出只由输入决定：排序键里的 `id` 兜底保证同一组镜头得到同一份 issue 列表。
 *   3. 被 `apps/web/src/lib/i18n/dictionaries.test.ts` 按源码文本扫描：该测试用
 *      `export type <名> =…;` 正则截取 `ShotContinuityIssueCode` 的字面量，再要求各语言字典存在
 *      `continuityStateIssue_*` key。联合体内不得出现 ASCII 引号或分号；新增一个 code 必须同时补字典。
 */
import {
  type ShotCharacterContinuityState,
  StoryboardBlockingSchema,
  isEmptyBlocking,
  readShotContinuityState,
} from "@markartland/shared";

/** 一次序列校验的输入：一行分镜的排序键 + 待校验的连续性事实。 */
export interface ShotContinuityValidationInput {
  /** 分镜行 id，参与排序兜底，也是 issue 的 `storyboardId`。 */
  id: string;
  /** 集号，从 1 开始；跨集不比较。 */
  episode: number;
  /** 集内场号；场次变化即重置前镜头，不比较状态与 blocking。 */
  sceneNo: number;
  /** 场次内镜序，从 0 开始，决定比较顺序。 */
  order: number;
  /** 镜头视频描述，本模块只读其中的 `continuityState` 字段。 */
  videoDesc: Record<string, unknown>;
  /** 未信任的 blocking JSON：可能是空对象、旧数据或格式错误，由 `populatedBlocking` 分类。 */
  blocking: unknown;
}

/**
 * 问题严重度：`blocked` 是确定性冲突（`block_deterministic` 下不可绕过），`warning` 是可确认项，
 * `unverifiable` 是缺证据的旧数据。三者都不是 pass。
 */
export type ShotContinuityIssueSeverity = "blocked" | "warning" | "unverifiable";

/**
 * 稳定问题码，界面按 `continuityStateIssue_<code>` 取本地化文案，审计侧写进 finding 的
 * `details.shotIssueCode`。取值只增不改。
 */
export type ShotContinuityIssueCode =
  | "ambiguous_order"
  | "continuity_state_unverifiable"
  | "predecessor_mismatch"
  | "time_of_day_jump"
  | "weather_jump"
  | "costume_jump"
  | "injury_jump"
  | "held_props_jump"
  | "blocking_unverifiable"
  | "blocking_position_jump"
  | "blocking_facing_jump"
  | "blocking_facing_conflict"
  | "camera_axis_cross";

/** 一条校验问题：定位信息 + 稳定码 + 人类可读 message。 */
export interface ShotContinuityIssue {
  severity: ShotContinuityIssueSeverity;
  code: ShotContinuityIssueCode;
  /** 出问题的镜头行 id。 */
  storyboardId: string;
  /** 作为对照的前镜头 id；首镜、order 冲突或没有前镜头时为 null。 */
  predecessorStoryboardId: string | null;
  /** 出问题的字段路径（如 `characters.hero.costume`、`blocking.camera.axis`）；无字段时为 null。 */
  field: string | null;
  /** 英文说明，供日志与调试；界面展示用 `continuityStateIssue_<code>` 的本地化文案。 */
  message: string;
}

/** 一次序列校验的结果；`issues` 按排序后的镜头顺序、每条内部的发现顺序排列。 */
export interface ShotContinuityValidation {
  status: "pass" | ShotContinuityIssueSeverity;
  issues: ShotContinuityIssue[];
}

type AvailableState = Extract<
  ReturnType<typeof readShotContinuityState>,
  { status: "available" }
>["value"];
type PopulatedBlocking = Exclude<
  ReturnType<typeof StoryboardBlockingSchema.parse>,
  Record<string, never>
>;

/**
 * 严重度权重，数值越大越重。`unverifiable` 排在 `warning` 之上：缺证据不能被一条警告盖过去，
 * 但两者都轻于硬阻断 `blocked`。
 */
const STATUS_WEIGHT: Record<ShotContinuityValidation["status"], number> = {
  pass: 0,
  warning: 1,
  unverifiable: 2,
  blocked: 3,
};

/** 取所有 issue 里最重的 severity；没有 issue 即 `pass`。 */
function statusOf(issues: readonly ShotContinuityIssue[]): ShotContinuityValidation["status"] {
  return issues.reduce<ShotContinuityValidation["status"]>(
    (status, issue) =>
      STATUS_WEIGHT[issue.severity] > STATUS_WEIGHT[status] ? issue.severity : status,
    "pass",
  );
}

/** 组装一条问题；`predecessor` 为 null 时前镜头 id 记 null，调用方不必再判空。 */
function issue(
  severity: ShotContinuityIssueSeverity,
  code: ShotContinuityIssueCode,
  current: ShotContinuityValidationInput,
  predecessor: ShotContinuityValidationInput | null,
  field: string | null,
  message: string,
): ShotContinuityIssue {
  return {
    severity,
    code,
    storyboardId: current.id,
    predecessorStoryboardId: predecessor?.id ?? null,
    field,
    message,
  };
}

/** 按角色资产 id 建索引；后续比较只看双方都出现过的角色。 */
function characterById(state: AvailableState): Map<string, ShotCharacterContinuityState> {
  return new Map(state.characters.map((character) => [character.characterAssetId, character]));
}

/** 集合相等（各自去重排序后逐位比较）；持有物只看有哪些，不看声明顺序。 */
function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 服装比较 `assetId` 与 `description` 两项：换图或改描述都算变化。 */
function sameCostume(
  left: ShotCharacterContinuityState["costume"],
  right: ShotCharacterContinuityState["costume"],
): boolean {
  return left.assetId === right.assetId && left.description === right.description;
}

/** `allowedChanges` 里是否有该字段的声明且理由非空；空理由不算声明。 */
function allowed(state: AvailableState, field: string): boolean {
  return state.allowedChanges.some(
    (change) => change.field === field && change.reason.trim().length > 0,
  );
}

/** 两个朝向的夹角，单位度，取值 [0, 180]；360 度环绕按短弧算。 */
function angularDelta(left: number, right: number): number {
  const raw = Math.abs(left - right) % 360;
  return Math.min(raw, 360 - raw);
}

/**
 * 解析 blocking：格式不合法返回 `"invalid"`，合法的空 blocking 返回 `null`，正常返回 populated。
 * 三种结果分开是为了让调用方区分「数据坏了」与「本来就没填」——前者报 warning，后者不报。
 */
function populatedBlocking(input: unknown): PopulatedBlocking | null | "invalid" {
  const parsed = StoryboardBlockingSchema.safeParse(input);
  if (!parsed.success) return "invalid";
  if (isEmptyBlocking(parsed.data)) return null;
  return parsed.data as PopulatedBlocking;
}

/**
 * 比较相邻两个镜头的连续性状态，产出 `blocked` 级问题：时段、天气，以及双方都出现的角色的服装、
 * 伤势、持有物。只在 `current`（后一镜，即声明允许变化的镜头）里查 `allowedChanges`。
 */
function compareState(
  predecessorShot: ShotContinuityValidationInput,
  predecessor: AvailableState,
  currentShot: ShotContinuityValidationInput,
  current: AvailableState,
): ShotContinuityIssue[] {
  const issues: ShotContinuityIssue[] = [];
  /** 字段变了且后一镜没有为该字段声明理由，才算问题。 */
  const blockedChange = (code: ShotContinuityIssueCode, field: string, label: string) => {
    if (!allowed(current, field)) {
      issues.push(
        issue(
          "blocked",
          code,
          currentShot,
          predecessorShot,
          field,
          `${label} changed without a declared allowedChanges reason`,
        ),
      );
    }
  };

  if (predecessor.timeOfDay !== current.timeOfDay) {
    blockedChange("time_of_day_jump", "timeOfDay", "time of day");
  }
  if (predecessor.weather !== current.weather) {
    blockedChange("weather_jump", "weather", "weather");
  }

  const previousCharacters = characterById(predecessor);
  const currentCharacters = characterById(current);
  for (const characterId of [...previousCharacters.keys()].sort()) {
    const previous = previousCharacters.get(characterId);
    if (!previous) continue;
    const next = currentCharacters.get(characterId);
    if (!next) continue;
    const prefix = `characters.${characterId}`;
    if (!sameCostume(previous.costume, next.costume)) {
      blockedChange("costume_jump", `${prefix}.costume`, `character ${characterId} costume`);
    }
    if (previous.injury !== next.injury) {
      blockedChange("injury_jump", `${prefix}.injury`, `character ${characterId} injury`);
    }
    if (!sameStringSet(previous.heldPropAssetIds, next.heldPropAssetIds)) {
      blockedChange(
        "held_props_jump",
        `${prefix}.heldPropAssetIds`,
        `character ${characterId} held props`,
      );
    }
  }
  return issues;
}

/**
 * 比较相邻两个镜头的 blocking：actor 位置、actor 朝向和相机轴线。
 *
 * 只有一侧有 blocking（或任一侧格式错误）时报 `blocking_unverifiable` 的 warning，不给 pass；
 * 两侧都空则表示这一段没有空间信息可校验。朝向变化的判码阈值见函数内注释。
 */
function compareBlocking(
  predecessorShot: ShotContinuityValidationInput,
  currentShot: ShotContinuityValidationInput,
  currentState: AvailableState,
): ShotContinuityIssue[] {
  const previous = populatedBlocking(predecessorShot.blocking);
  const current = populatedBlocking(currentShot.blocking);
  // 坏数据与缺失都算「无法验证」，不当作通过。
  if (
    previous === "invalid" ||
    current === "invalid" ||
    (previous === null) !== (current === null)
  ) {
    return [
      issue(
        "warning",
        "blocking_unverifiable",
        currentShot,
        predecessorShot,
        "blocking",
        "blocking is invalid or absent on only one side of the transition",
      ),
    ];
  }
  if (previous === null || current === null) return [];

  const issues: ShotContinuityIssue[] = [];
  // 没有 assetId 的 actor 标记（纯站位）无法跨镜头对应，跳过。
  const previousActors = new Map(
    previous.actors
      .filter((actor) => actor.assetId !== null)
      .map((actor) => [actor.assetId as string, actor]),
  );
  const currentActors = new Map(
    current.actors
      .filter((actor) => actor.assetId !== null)
      .map((actor) => [actor.assetId as string, actor]),
  );
  const cameraDelta = angularDelta(previous.camera.facingDeg, current.camera.facingDeg);

  for (const actorId of [...previousActors.keys()].sort()) {
    const before = previousActors.get(actorId);
    if (!before) continue;
    const after = currentActors.get(actorId);
    if (!after) continue;
    const positionField = `blocking.actors.${actorId}.position`;
    if ((before.x !== after.x || before.y !== after.y) && !allowed(currentState, positionField)) {
      issues.push(
        issue(
          "blocked",
          "blocking_position_jump",
          currentShot,
          predecessorShot,
          positionField,
          `actor ${actorId} position changed without a declared reason`,
        ),
      );
    }
    const facingField = `blocking.actors.${actorId}.facing`;
    const facingDelta = angularDelta(before.facingDeg, after.facingDeg);
    if (facingDelta > 0 && !allowed(currentState, facingField)) {
      issues.push(
        issue(
          "blocked",
          // 朝向大改（≥135 度）而相机轴线几乎没动（<45 度），是演员在轴线两侧来回跳的信号，
          // 用更明确的码告诉用户这是朝向冲突而不是普通跳变。
          facingDelta >= 135 && cameraDelta < 45
            ? "blocking_facing_conflict"
            : "blocking_facing_jump",
          currentShot,
          predecessorShot,
          facingField,
          `actor ${actorId} facing changed ${facingDelta}° without a declared reason`,
        ),
      );
    }
  }
  // 相机朝向变化 ≥135 度即越过 180 度轴线；要跨轴必须显式声明 `blocking.camera.axis` 的理由。
  if (cameraDelta >= 135 && !allowed(currentState, "blocking.camera.axis")) {
    issues.push(
      issue(
        "blocked",
        "camera_axis_cross",
        currentShot,
        predecessorShot,
        "blocking.camera.axis",
        `camera axis crossed ${cameraDelta}° without a declared reason`,
      ),
    );
  }
  return issues;
}

/**
 * 按 episode/sceneNo/order 顺序校验一整段镜头序列（调用方通常传同一集的全部分镜）。
 *
 * 排序键末尾用 `id` 兜底，保证同组输入得到同一顺序；同一 (episode, sceneNo, order) 出现多行时报
 * `ambiguous_order`（blocked），并把后出现的那条继续交给后面的比较。场次边界重置前镜头：
 * 跨 sceneNo 不比状态，也不比 blocking。
 *
 * 状态不是 `available`（缺失 / 旧空值 / 格式错误 / 版本不支持）的镜头报 `unverifiable`，它的状态和
 * blocking 都不参与与邻镜的比较，但会占位成为下一镜头的前镜头；前镜头状态不可读时同样跳过比较。
 * `predecessor_mismatch` 只报 warning：声明的前镜头与序列前镜头不一致时，序列顺序仍是权威。
 */
export function validateShotContinuitySequence(
  shots: readonly ShotContinuityValidationInput[],
): ShotContinuityValidation {
  const ordered = [...shots].sort(
    (left, right) =>
      left.episode - right.episode ||
      left.sceneNo - right.sceneNo ||
      left.order - right.order ||
      left.id.localeCompare(right.id),
  );
  const issues: ShotContinuityIssue[] = [];
  /** 每个场次各自记住前一镜头，场次边界天然重置。 */
  const predecessorByScene = new Map<string, ShotContinuityValidationInput>();
  /** order 冲突跟踪：同一 (集, 场, 序) 只认第一个所有者。 */
  const orderOwner = new Map<string, string>();

  for (const current of ordered) {
    const orderKey = `${current.episode}:${current.sceneNo}:${current.order}`;
    const existingOwner = orderOwner.get(orderKey);
    if (existingOwner !== undefined) {
      issues.push(
        issue(
          "blocked",
          "ambiguous_order",
          current,
          null,
          "order",
          `shot order collides with ${existingOwner}`,
        ),
      );
    } else {
      orderOwner.set(orderKey, current.id);
    }

    const sceneKey = `${current.episode}:${current.sceneNo}`;
    const predecessorShot = predecessorByScene.get(sceneKey) ?? null;
    const currentState = readShotContinuityState(current.videoDesc.continuityState);
    if (currentState.status !== "available") {
      issues.push(
        issue(
          "unverifiable",
          "continuity_state_unverifiable",
          current,
          predecessorShot,
          "continuityState",
          `continuity state is ${currentState.reason}`,
        ),
      );
      // 状态不可读也要占位成前镜头：序列位置比状态可信。
      predecessorByScene.set(sceneKey, current);
      continue;
    }

    if (predecessorShot !== null) {
      if (
        currentState.value.predecessorStoryboardId !== null &&
        currentState.value.predecessorStoryboardId !== predecessorShot.id
      ) {
        issues.push(
          issue(
            "warning",
            "predecessor_mismatch",
            current,
            predecessorShot,
            "predecessorStoryboardId",
            `declared predecessor ${currentState.value.predecessorStoryboardId} does not match sequence predecessor ${predecessorShot.id}`,
          ),
        );
      }
      const predecessorState = readShotContinuityState(predecessorShot.videoDesc.continuityState);
      if (predecessorState.status === "available") {
        issues.push(
          ...compareState(predecessorShot, predecessorState.value, current, currentState.value),
          ...compareBlocking(predecessorShot, current, currentState.value),
        );
      }
    }
    predecessorByScene.set(sceneKey, current);
  }

  return { status: statusOf(issues), issues };
}
