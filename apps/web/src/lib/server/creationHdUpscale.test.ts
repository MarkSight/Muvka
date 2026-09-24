import { describe, expect, it } from "vitest";
import { LOCAL_UPSCALED_TIERS, upscaleArgs } from "./creationHdUpscale";

describe("local 2K upscale", () => {
  it("only the 2K tier goes through the upscale step", () => {
    expect([...LOCAL_UPSCALED_TIERS]).toEqual(["2K"]);
  });

  it("scales the short edge to the tier and keeps audio untouched", () => {
    const args = upscaleArgs("in.mp4", "out.mp4", 1440);
    const filter = args[args.indexOf("-vf") + 1] ?? "";
    expect(filter).toContain("if(gt(iw,ih),-2,1440)");
    expect(filter).toContain("if(gt(iw,ih),1440,-2)");
    expect(filter).toContain("flags=lanczos");
    expect(args.slice(args.indexOf("-c:a"), args.indexOf("-c:a") + 2)).toEqual(["-c:a", "copy"]);
    expect(args.at(-1)).toBe("out.mp4");
  });
});
