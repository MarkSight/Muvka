import { describe, expect, it } from "vitest";
import {
  PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX,
  readProductionImageModel,
  saveProductionImageModel,
} from "./productionImageModel";

/** 行为等价 localStorage 的内存替身；`failing` 模拟配额满 / 隐私模式的写入抛错。 */
function fakeStorage(options: { failing?: boolean } = {}) {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.failing) throw new Error("quota exceeded");
      map.set(key, value);
    },
    removeItem: (key: string) => {
      if (options.failing) throw new Error("quota exceeded");
      map.delete(key);
    },
  } as unknown as Storage;
  return { storage, map };
}

describe("资产清单图像模型选择存储", () => {
  it("保存后再读得到同一个 ref，键带项目 id", () => {
    const { storage, map } = fakeStorage();
    saveProductionImageModel(storage, "project-1", "my-provider::my-image-model");

    expect(map.get(`${PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX}project-1`)).toBe(
      "my-provider::my-image-model",
    );
    expect(readProductionImageModel(storage, "project-1")).toBe("my-provider::my-image-model");
  });

  it("选择按项目隔离：读写互不串项目", () => {
    const { storage } = fakeStorage();
    saveProductionImageModel(storage, "project-1", "a::model-a");
    saveProductionImageModel(storage, "project-2", "b::model-b");

    expect(readProductionImageModel(storage, "project-1")).toBe("a::model-a");
    expect(readProductionImageModel(storage, "project-2")).toBe("b::model-b");
  });

  it("保存 null（恢复默认）删除整个键，再读为 null", () => {
    const { storage, map } = fakeStorage();
    saveProductionImageModel(storage, "project-1", "a::model-a");
    saveProductionImageModel(storage, "project-1", null);

    expect(map.has(`${PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX}project-1`)).toBe(false);
    expect(readProductionImageModel(storage, "project-1")).toBeNull();
  });

  it("没有选择过时读为 null", () => {
    expect(readProductionImageModel(fakeStorage().storage, "project-1")).toBeNull();
  });

  it("坏数据（空串）与 storage 不可用都按未选择处理，不抛错", () => {
    const { storage, map } = fakeStorage();
    map.set(`${PRODUCTION_IMAGE_MODEL_STORAGE_PREFIX}project-1`, "   ");

    expect(readProductionImageModel(storage, "project-1")).toBeNull();
    expect(readProductionImageModel(undefined, "project-1")).toBeNull();
  });

  it("SSR（无 storage）下保存是空操作", () => {
    expect(() => saveProductionImageModel(undefined, "project-1", "a::model-a")).not.toThrow();
  });

  it("写入抛错（配额满 / 隐私模式）不向上传播，当次内存态不受影响", () => {
    const { storage } = fakeStorage({ failing: true });

    expect(() => saveProductionImageModel(storage, "project-1", "a::model-a")).not.toThrow();
  });
});
