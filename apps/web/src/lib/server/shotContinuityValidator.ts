import {
  type ShotCharacterContinuityState,
  StoryboardBlockingSchema,
  isEmptyBlocking,
  readShotContinuityState,
} from "@markartland/shared";

export interface ShotContinuityValidationInput {
  id: string;
  episode: number;
  sceneNo: number;
  order: number;
  videoDesc: Record<string, unknown>;
  blocking: unknown;
}

export type ShotContinuityIssueSeverity = "blocked" | "warning" | "unverifiable";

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

export interface ShotContinuityIssue {
  severity: ShotContinuityIssueSeverity;
  code: ShotContinuityIssueCode;
  storyboardId: string;
  predecessorStoryboardId: string | null;
  field: string | null;
  message: string;
}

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

const STATUS_WEIGHT: Record<ShotContinuityValidation["status"], number> = {
  pass: 0,
  warning: 1,
  unverifiable: 2,
  blocked: 3,
};

function statusOf(issues: readonly ShotContinuityIssue[]): ShotContinuityValidation["status"] {
  return issues.reduce<ShotContinuityValidation["status"]>(
    (status, issue) =>
      STATUS_WEIGHT[issue.severity] > STATUS_WEIGHT[status] ? issue.severity : status,
    "pass",
  );
}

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

function characterById(state: AvailableState): Map<string, ShotCharacterContinuityState> {
  return new Map(state.characters.map((character) => [character.characterAssetId, character]));
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameCostume(
  left: ShotCharacterContinuityState["costume"],
  right: ShotCharacterContinuityState["costume"],
): boolean {
  return left.assetId === right.assetId && left.description === right.description;
}

function allowed(state: AvailableState, field: string): boolean {
  return state.allowedChanges.some(
    (change) => change.field === field && change.reason.trim().length > 0,
  );
}

function angularDelta(left: number, right: number): number {
  const raw = Math.abs(left - right) % 360;
  return Math.min(raw, 360 - raw);
}

function populatedBlocking(input: unknown): PopulatedBlocking | null | "invalid" {
  const parsed = StoryboardBlockingSchema.safeParse(input);
  if (!parsed.success) return "invalid";
  if (isEmptyBlocking(parsed.data)) return null;
  return parsed.data as PopulatedBlocking;
}

function compareState(
  predecessorShot: ShotContinuityValidationInput,
  predecessor: AvailableState,
  currentShot: ShotContinuityValidationInput,
  current: AvailableState,
): ShotContinuityIssue[] {
  const issues: ShotContinuityIssue[] = [];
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

function compareBlocking(
  predecessorShot: ShotContinuityValidationInput,
  currentShot: ShotContinuityValidationInput,
  currentState: AvailableState,
): ShotContinuityIssue[] {
  const previous = populatedBlocking(predecessorShot.blocking);
  const current = populatedBlocking(currentShot.blocking);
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
 * Validate shot-to-shot continuity in deterministic episode/scene/order order.
 * Scene boundaries reset state; legacy/malformed state remains explicitly
 * unverifiable and is never coerced into a pass.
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
  const predecessorByScene = new Map<string, ShotContinuityValidationInput>();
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
