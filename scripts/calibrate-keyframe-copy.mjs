/**
 * 首帧「设定板复制品」检测（D-219）的阈值校准脚本。
 *
 * 进程角色：独立 CLI，仅开发者本地使用；不接入门禁、不入库夹具。
 * 用法：`node scripts/calibrate-keyframe-copy.mjs <manifest.json> [--thresholds '{"referenceHammingMax":12}']`
 * manifest 形如：
 *   { "references": [{ "id": "linwan", "file": "diag/linwan_sheet.png" }],
 *     "samples": [{ "file": "diag/sb1.png", "label": "bad", "references": ["linwan"] },
 *                 { "file": "r9/out/x.png", "label": "good" }] }
 * 文件路径相对 manifest 所在目录；`references` 缺省时用全部参考板；`label` 取 "bad" / "good"。
 * 输出：每张样本的各项指标与判定、混淆矩阵（D-219 验收线：坏图全检出，合格图误报不超过 1 张）。
 * 解码：用 sharp 缩成灰度像素（仅此脚本使用；`sharp` 是传递依赖，没装就报错退出，不新增依赖）。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const [, , manifestArg, ...rest] = process.argv;
if (!manifestArg) {
  console.error(
    "Usage: node scripts/calibrate-keyframe-copy.mjs <manifest.json> [--thresholds <json>]",
  );
  process.exit(1);
}

let sharp;
try {
  sharp = require("sharp");
} catch {
  console.error("找不到 sharp：先在仓库根执行 pnpm install。");
  process.exit(1);
}

const thresholdsIndex = rest.indexOf("--thresholds");
const thresholds = thresholdsIndex >= 0 ? JSON.parse(rest[thresholdsIndex + 1] ?? "{}") : {};
const { detectKeyframeCopy } = await import(
  pathToFileURL(resolve(here, "../apps/web/src/lib/server/keyframeCopyDetection.ts")).href
);

const manifestPath = resolve(manifestArg);
const baseDir = dirname(manifestPath);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

/** 解码成灰度像素；最长边缩到 256，足够指标计算，也避免大图拖慢脚本。 */
async function decodeGray(file) {
  const { data, info } = await sharp(resolve(baseDir, file))
    .resize({ width: 256, height: 256, fit: "inside", withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data) };
}

const references = [];
for (const ref of manifest.references ?? []) {
  references.push({ id: ref.id, image: await decodeGray(ref.file) });
}

const confusion = { badDetected: 0, badMissed: 0, goodFalseAlarm: 0, goodClear: 0 };
const missed = [];
const falseAlarms = [];
for (const sample of manifest.samples ?? []) {
  const image = await decodeGray(sample.file);
  const refs = sample.references
    ? references.filter((r) => sample.references.includes(r.id))
    : references;
  const result = detectKeyframeCopy(image, refs, thresholds);
  const layout = result.metrics.layout;
  const best = result.metrics.references.find((r) => r.referenceId === result.referenceId);
  const suspected = result.verdict === "copy_suspected";
  if (sample.label === "bad") {
    if (suspected) confusion.badDetected++;
    else {
      confusion.badMissed++;
      missed.push(sample.file);
    }
  } else if (sample.label === "good") {
    if (suspected) {
      confusion.goodFalseAlarm++;
      falseAlarms.push(sample.file);
    } else confusion.goodClear++;
  }
  console.log(
    [
      sample.label ?? "unlabeled",
      result.verdict,
      sample.file,
      `M1=${layout?.hit ? 1 : 0}(edges=${layout?.boundaries.map((b) => b.toFixed(2)).join("/") ?? "-"},aspectDiff=${layout?.middleAspectRelDiff?.toFixed(2) ?? "-"})`,
      `M2=${best?.referenceCopied ? 1 : 0}(ham=${best?.minHamming ?? "-"},ssim=${best?.maxSsim?.toFixed(2) ?? "-"},ncc=${best?.maxNcc?.toFixed(2) ?? "-"})`,
      `M3=${best?.turnaroundCopied ? 1 : 0}(hits=${best?.panelHits ?? 0}/${best?.panelCount ?? 0},ncc=[${best?.panelNcc.map((n) => n.toFixed(2)).join(",") ?? ""}])`,
      `ref=${result.referenceId ?? "-"}`,
    ].join("  "),
  );
}
console.log("\n混淆矩阵", confusion);
if (missed.length) console.log("漏报:", missed.join(", "));
if (falseAlarms.length) console.log("误报:", falseAlarms.join(", "));
const pass = confusion.badMissed === 0 && confusion.goodFalseAlarm <= 1;
console.log(pass ? "达到 D-219 验收线" : "未达到 D-219 验收线（坏图须全检出，合格图误报 ≤ 1）");
process.exitCode = pass ? 0 : 2;
