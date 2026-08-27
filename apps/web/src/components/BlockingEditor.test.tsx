import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { BLOCKING_MAX_ACTORS } from "@markartland/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BlockingEditor,
  addActor,
  clampActorPosition,
  defaultBlocking,
  moveActor,
} from "./BlockingEditor";

function actorAt(id: string, x: number, y: number) {
  return { id, assetId: null, label: id, x, y, facingDeg: 0 };
}

describe("D-010 拖放改坐标 (moveActor)", () => {
  it("updates only the dragged actor's coordinates, leaving others and the rest of blocking untouched", () => {
    const blocking = { ...defaultBlocking(), actors: [actorAt("a", 0, 0), actorAt("b", 1, 1)] };
    const moved = moveActor(blocking, "a", { x: 2, y: -3 });
    expect(moved.actors.find((actor) => actor.id === "a")).toMatchObject({ x: 2, y: -3 });
    expect(moved.actors.find((actor) => actor.id === "b")).toMatchObject({ x: 1, y: 1 });
    expect(blocking.actors.find((actor) => actor.id === "a")).toMatchObject({ x: 0, y: 0 }); // no mutation
  });
});

describe("D-010 越界被夹取 (clampActorPosition)", () => {
  it("clamps a position outside the stage to its edge, origin at stage center", () => {
    const stage = { widthM: 10, depthM: 8 };
    expect(clampActorPosition({ x: 100, y: -100 }, stage)).toEqual({ x: 5, y: -4 });
    expect(clampActorPosition({ x: -3, y: 2 }, stage)).toEqual({ x: -3, y: 2 });
  });

  it("moveActor clamps the dragged-to position instead of accepting an out-of-bounds drop", () => {
    const blocking = {
      ...defaultBlocking(),
      stage: { widthM: 10, depthM: 8 },
      actors: [actorAt("a", 0, 0)],
    };
    const moved = moveActor(blocking, "a", { x: 999, y: -999 });
    expect(moved.actors[0]).toMatchObject({ x: 5, y: -4 });
  });
});

describe("D-010 超过角色上限时新增被拒 (addActor)", () => {
  it("accepts up to BLOCKING_MAX_ACTORS and rejects the one after", () => {
    let blocking = defaultBlocking();
    for (let i = 0; i < BLOCKING_MAX_ACTORS; i++) {
      const result = addActor(blocking, actorAt(`actor_${i}`, 0, 0));
      expect(result.ok).toBe(true);
      if (result.ok) blocking = result.blocking;
    }
    expect(blocking.actors).toHaveLength(BLOCKING_MAX_ACTORS);
    const rejected = addActor(blocking, actorAt("overflow", 0, 0));
    expect(rejected).toEqual({ ok: false, reason: "actor_limit_reached" });
    // rejection must not silently truncate — actor count is unchanged
    expect(blocking.actors).toHaveLength(BLOCKING_MAX_ACTORS);
  });
});

describe("D-010 BlockingEditor 渲染 (文案取自字典 DICTIONARIES.en，F03-003 接入)", () => {
  const en = DICTIONARIES.en;

  it("shows an empty state with an add-blocking action when value is {}", () => {
    const html = renderToStaticMarkup(<BlockingEditor value={{}} onChange={() => {}} />);
    expect(html).toContain(en.blockingAdd);
  });

  it("renders the stage, one marker per actor, and the actor count against the cap", () => {
    const blocking = { ...defaultBlocking(), actors: [actorAt("a", 0, 0), actorAt("b", 1, 1)] };
    const html = renderToStaticMarkup(<BlockingEditor value={blocking} onChange={() => {}} />);
    expect(html).toContain(en.blockingStageAria);
    expect(html).toContain(
      en.blockingActorsCount.replace("{count}", "2").replace("{max}", String(BLOCKING_MAX_ACTORS)),
    );
    expect((html.match(/Blocking actor:/g) ?? []).length).toBe(2);
  });
});
