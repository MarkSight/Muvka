/** 兼容预览转码参数：只验参数构造（D-1118）；参数交给 ffmpeg 的真实转码由 worker 节点覆盖。 */
import { describe, expect, it } from "vitest";
import { buildCompatPreviewArgs } from "./ffmpeg";

/** 取某个 flag 后面紧跟的值。 */
function valueAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe("buildCompatPreviewArgs", () => {
  it("视频：8 位 4:2:0 通用编码、保持分辨率与帧率、奇数宽高取偶、元数据前置", () => {
    const args = buildCompatPreviewArgs({ kind: "video", input: "in.mov", output: "out.mp4.part" });
    expect(valueAfter(args, "-i")).toBe("in.mov");
    expect(valueAfter(args, "-c:v")).toBe("libx264");
    expect(valueAfter(args, "-pix_fmt")).toBe("yuv420p");
    expect(valueAfter(args, "-vf")).toBe("scale=trunc(iw/2)*2:trunc(ih/2)*2");
    expect(valueAfter(args, "-ac")).toBe("2");
    expect(valueAfter(args, "-c:a")).toBe("aac");
    expect(valueAfter(args, "-movflags")).toBe("+faststart");
    expect(valueAfter(args, "-f")).toBe("mp4");
    expect(args).not.toContain("-r");
    expect(args).not.toContain("-s");
    expect(args[args.length - 1]).toBe("out.mp4.part");
  });

  it("视频：音轨可缺省，不因没有音频而失败", () => {
    const args = buildCompatPreviewArgs({ kind: "video", input: "in.mkv", output: "o.part" });
    expect(args).toContain("0:a:0?");
  });

  it("图片：输出 png，单帧", () => {
    const args = buildCompatPreviewArgs({ kind: "image", input: "in.tiff", output: "o.part" });
    expect(valueAfter(args, "-c:v")).toBe("png");
    expect(valueAfter(args, "-frames:v")).toBe("1");
    expect(valueAfter(args, "-f")).toBe("image2");
    expect(args).not.toContain("-c:a");
  });

  it("音频：丢视频流，通用有损编码，双声道", () => {
    const args = buildCompatPreviewArgs({ kind: "audio", input: "in.wav", output: "o.part" });
    expect(args).toContain("-vn");
    expect(valueAfter(args, "-c:a")).toBe("aac");
    expect(valueAfter(args, "-ac")).toBe("2");
    expect(valueAfter(args, "-f")).toBe("ipod");
    expect(args).not.toContain("-c:v");
  });

  it("所有形态都带 -y（输出是临时名，重试需要幂等覆盖）且不含 shell 元字符拼接", () => {
    for (const kind of ["video", "image", "audio"] as const) {
      const args = buildCompatPreviewArgs({ kind, input: "a b.mp4", output: "c d.part" });
      expect(args).toContain("-y");
      expect(args).toContain("a b.mp4");
    }
  });
});
