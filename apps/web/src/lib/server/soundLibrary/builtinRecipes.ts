/**
 * 内置程序化音效配方（D-412）：纯数据 + 渲染参数构建。仓库不提交任何音频字节，
 * 字节由用户机器上的 ffmpeg 按配方渲染，渲染后走 D-414 测量 / 规范化 / 入库校验。
 *
 * 数据通道：本文件的 {@link BUILTIN_SOUND_RECIPES} → {@link buildBuiltinSoundArgs} → `runFfmpeg` →
 * 原始 wav → `soundMeasure` / `soundNormalize` → `soundAssetQa` → 素材库条目（`source=procedural`）。
 *
 * 保真度（`fidelity`）：`synthetic` 是电子 / 机械稳态声，合成本身就是正解（手机提示、风扇、灯管嗡鸣）；
 * `approx` 是对有机拟音的程序化近似（纸张、门、杯、布料、呼吸、脚步、雨、风、人群……，U-S2 裁决：
 * 缺失即不出改为合成一份「近似」素材，可被用户上传素材覆盖）。听感由人工听审（`listening_review`）定夺。
 *
 * 配方写法：`graph` 是 `-filter_complex` 文本，所有信号源都是滤镜内的 `anoisesrc`（带 seed）与
 * `aevalsrc`（确定性表达式），没有 `-i` 输入；以 `[raw]` 收尾。`{d}` 是渲染总时长（秒）。
 * 事件类声音 = 种子噪声 × 事件包络（`amultiply`），事件时刻由配方 `seed` 经 mulberry32 生成，
 * 所以同一配方版本在同一 ffmpeg 构建下可复现；跨 ffmpeg 版本是否逐字节一致未核实，故幂等键用 `(id, version)`。
 * 可循环配方多渲染一段 {@link LOOP_CROSSFADE_MS}，再把尾巴淡出叠到开头，使「尾 → 头」无接缝。
 *
 * 不得模仿任何厂商的标志性提示音；电话音用公开的通用频率（DTMF、425 Hz 忙音）。
 */

export type BuiltinSoundLayer = "ambient" | "sfx" | "music";

export interface BuiltinSoundRecipe {
  /** 稳定 id，形如 `<category>.<name>`；跨版本不变。 */
  id: string;
  /** 配方版本；改动声音就升版本，旧条目保留（被冻结的交付仍可复现）。 */
  version: number;
  layer: BuiltinSoundLayer;
  /** D-415 分类 id。 */
  category: string;
  tags: string[];
  /** 字典键（`soundRecipe.<name>`），UI 批登记三语文案。 */
  titleKey: string;
  durationMs: number;
  loopable: boolean;
  sampleRateHz: 48000;
  channels: 1 | 2;
  /** 噪声 / 事件时刻的随机种子。 */
  seed: number;
  fidelity: "synthetic" | "approx";
  /** 接缝交叉淡化曲线：噪声主导用 `qsin`（等功率），纯音主导用 `tri`（线性，相关信号幅度恒定）。 */
  loopCurve: "qsin" | "tri";
  /** 渲染增益 dB：把原始输出的采样峰值压到约 -6 dBFS，避免 16-bit 渲染削波；之后由规范化定最终电平。 */
  gainDb: number;
  /** `-filter_complex` 文本，以 `[raw]` 收尾，`{d}` 为渲染总时长（秒）。 */
  graph: string;
}

/** 可循环配方尾 → 头的交叉淡化时长，ms。 */
export const LOOP_CROSSFADE_MS = 1500;

const SR = 48000;

/** 确定性伪随机（mulberry32），返回 [0,1)。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const num = (value: number): string => Number(value.toFixed(5)).toString();

/** 事件：时刻 t（秒）、指数衰减率 k（1/s）、幅度 a、起音速率 atk（越大越尖）。 */
interface Ev {
  t: number;
  k: number;
  a?: number;
  atk?: number;
}

/** 事件包络表达式：每个事件 = 起音 × 指数衰减；`max(0,·)` 防止未到时刻时 exp 溢出成 NaN。 */
function env(events: Ev[]): string {
  return events
    .map((e) => {
      const u = `max(0,t-${num(e.t)})`;
      return `${num(e.a ?? 1)}*gte(t,${num(e.t)})*min(1,${u}*${e.atk ?? 1500})*exp(-${u}*${num(e.k)})`;
    })
    .join("+");
}

/** 事件音调表达式：每个事件一段衰减正弦（可带频率下扫）。 */
function toneEvents(
  events: Array<{ t: number; hz: number; k: number; a?: number; sweep?: number }>,
): string {
  return events
    .map((e) => {
      const u = `max(0,t-${num(e.t)})`;
      const phase = `2*PI*(${num(e.hz)}*${u}${e.sweep ? `+${num(e.sweep)}*${u}*${u}` : ""})`;
      return `${num(e.a ?? 1)}*gte(t,${num(e.t)})*min(1,${u}*2000)*exp(-${u}*${num(e.k)})*sin(${phase})`;
    })
    .join("+");
}

const noise = (color: "white" | "pink" | "brown", seed: number, label: string, amp = 0.8) =>
  `anoisesrc=c=${color}:a=${amp}:s=${seed}:r=${SR}:d={d}[${label}]`;

const evalSrc = (expr: string, label: string) => `aevalsrc='${expr}':s=${SR}:d={d}[${label}]`;

/** 带通：中心 f、宽度（Hz）。 */
const band = (f: number, w: number) => `bandpass=f=${f}:width_type=h:w=${w}`;

/** 慢随机幅度（纸张 / 布料 / 刮擦的「沙沙」颗粒感）：低通白噪声放大后与信号相乘。 */
const crinkle = (seed: number, label: string, lowHz = 70) =>
  `${noise("white", seed, `${label}_w`, 1)};[${label}_w]lowpass=f=${lowHz},volume=26dB[${label}]`;

/** 等间隔 + 抖动的事件时刻。 */
function times(rand: () => number, start: number, step: number, count: number, jitter: number) {
  // 首个事件不加抖动且最早 5 ms 起：音效首部静音要 ≤ 30 ms（D-414，对点准确）
  return Array.from({ length: count }, (_, i) =>
    Math.max(0.005, start + i * step + (i === 0 ? 0 : (rand() - 0.5) * jitter)),
  );
}

/** 立体声：左右用不同种子各渲染一份再 join。 */
function stereo(build: (suffix: "L" | "R", seedOffset: number) => string): string {
  return `${build("L", 0)};${build("R", 977)};[rawL][rawR]join=inputs=2:channel_layout=stereo[raw]`;
}

type RecipeInit = Omit<
  BuiltinSoundRecipe,
  "version" | "sampleRateHz" | "loopCurve" | "gainDb" | "channels" | "fidelity"
> &
  Partial<Pick<BuiltinSoundRecipe, "loopCurve" | "gainDb" | "channels" | "fidelity">>;

/**
 * 各配方的渲染增益 dB（实测原始输出采样峰值后按「峰值 ≈ -6 dBFS」反推），未登记者取 -12 起步。
 * 改配方声音后需重测并更新。
 */
const RENDER_GAIN_DB: Record<string, number> = {
  "amb.room_tone.studio_large": 9,
  "amb.room_tone.basement": 8,
  "amb.room_tone.small_office": 8.5,
  "amb.room_tone.meeting_room": 9,
  "amb.room_tone.hotel_corridor": 9,
  "amb.room_tone.server_room": 7,
  "amb.construction_piling.distant": 2,
  "amb.fan_hum.pc_fan": -4.5,
  "amb.hvac_aircon.vent": -2,
  "amb.fluorescent_hum.tube": -3.5,
  "amb.city_traffic.distant": -3,
  "amb.rain_thunder.window": -21.5,
  "amb.rain_thunder.drip": 1.5,
  "amb.rain_thunder.thunder_muffled": -21,
  "amb.rain_thunder.thunder_crack": -21.5,
  "amb.wind.night": 3.5,
  "amb.wind.railing_whistle": 16,
  "amb.elevator.cabin": -4.5,
  "amb.car_interior.cruise": -8.5,
  "amb.crowd_press.murmur": 2,
  "sfx.phone_ui.vibrate": -5.5,
  "sfx.phone_ui.sms_alert": -6.5,
  "sfx.phone_ui.send_success": -6,
  "sfx.phone_ui.dial": -6,
  "sfx.phone_ui.busy_tone": -4,
  "sfx.phone_ui.hangup": -6,
  "sfx.phone_ui.camera_shutter": -2,
  "sfx.keyboard_mouse.keyboard_typing": -4.5,
  "sfx.keyboard_mouse.mouse_click": 3,
  "sfx.footsteps.hard_floor": -7,
  "sfx.footsteps.high_heel": -5,
  "sfx.footsteps.leather_shoe": -4.5,
  "sfx.footsteps.carpet": -3,
  "sfx.paper.flip": -13,
  "sfx.paper.slide": -12.5,
  "sfx.paper.slap": -12,
  "sfx.door.creak": -4.5,
  "sfx.door.close": -7.5,
  "sfx.door.drawer": -4.5,
  "sfx.chair_furniture.chair_scrape": -4.5,
  "sfx.chair_furniture.table_slap": -8,
  "sfx.pen_marker.pen_scratch": -21.5,
  "sfx.pen_marker.board_eraser": -1.5,
  "sfx.cup_bottle.cup_set_down": -13.5,
  "sfx.cup_bottle.water_drop": 0.5,
  "sfx.cloth_zip.zipper": 3.5,
  "sfx.cloth_zip.cloth_rustle": -1.5,
  "sfx.body_breath.heavy_breath": -3,
  "sfx.body_breath.cough_swallow": -3.5,
  "music.tension_low.drone": -9.5,
  "music.suspense.drone": -7,
  "music.cold_calm.drone": -9,
  "music.resolve.drone": -11,
  "music.release.drone": -10.5,
  "music.hook_sting.impact": -5.5,
};

const recipe = (init: RecipeInit): BuiltinSoundRecipe => ({
  version: 1,
  sampleRateHz: 48000,
  loopCurve: "qsin",
  gainDb: RENDER_GAIN_DB[init.id] ?? -12,
  channels: 1,
  fidelity: "synthetic",
  ...init,
});

const AMB = 24_000;

// ── 环境床 ─────────────────────────────────────────────────────────────────────

/** 房间底噪：粉噪低通 + 早期反射 + 可选低频嗡声，6 种空间用截止频率与回声延迟区分。 */
function roomTone(
  name: string,
  seed: number,
  spec: { lowpass: number; echo: string; hum?: number; humLevel?: number },
): BuiltinSoundRecipe {
  return recipe({
    id: `amb.room_tone.${name}`,
    layer: "ambient",
    category: "amb.room_tone",
    tags: ["room_tone", name],
    titleKey: `soundRecipe.room_tone_${name}`,
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed,
    fidelity: "approx",
    graph: stereo((suffix, offset) => {
      const hz = spec.hum;
      const humSrc = hz
        ? `;${evalSrc(`${num(spec.humLevel ?? 0.03)}*sin(2*PI*${hz}*t+${suffix === "L" ? 0 : 1.3})`, `h${suffix}`)}`
        : "";
      const mix = hz
        ? `[b${suffix}][h${suffix}]amix=inputs=2:normalize=0:duration=longest[raw${suffix}]`
        : `[b${suffix}]anull[raw${suffix}]`;
      return `${noise("pink", seed + offset, `n${suffix}`, 0.5)};[n${suffix}]highpass=f=50,lowpass=f=${spec.lowpass},aecho=0.85:0.7:${spec.echo}[b${suffix}]${humSrc};${mix}`;
    }),
  });
}

/** 打桩：低频衰减正弦 + 噪声瞬态，周期 1.2 s（整除时长以便无缝循环），逐次抖动幅度，隔窗低通。 */
function pilingRecipe(): BuiltinSoundRecipe {
  const rand = prng(31);
  // 周期 1.2 s 恰好整除 24 s：第 20 次落点（24.4 s）与第 0 次（0.4 s）同幅同形，接缝处交叉淡化后幅度恒定
  const amps = Array.from({ length: 20 }, () => 0.75 + rand() * 0.25);
  const hits = Array.from({ length: 21 }, (_, i) => ({
    t: 0.4 + i * 1.2,
    a: amps[i % 20] ?? 1,
  }));
  const thump = toneEvents(hits.map((h) => ({ t: h.t, hz: 52, k: 9, a: h.a, sweep: -12 })));
  const crack = env(hits.map((h) => ({ t: h.t, k: 55, a: h.a })));
  return recipe({
    id: "amb.construction_piling.distant",
    layer: "ambient",
    category: "amb.construction_piling",
    tags: ["piling", "construction", "distant"],
    titleKey: "soundRecipe.piling_distant",
    durationMs: AMB,
    loopable: true,
    seed: 31,
    fidelity: "approx",
    loopCurve: "tri",
    graph: [
      evalSrc(thump, "th"),
      noise("brown", 31, "nz", 1),
      evalSrc(crack, "ce"),
      "[nz][ce]amultiply,lowpass=f=700[cr]",
      // 远处工地的底噪：落点间隙不是数字静音，也让接缝两侧窗口电平一致
      noise("brown", 33, "fl", 1),
      "[fl]lowpass=f=160,volume=-26dB[floor]",
      "[th][cr]amix=inputs=2:weights=1 0.6:normalize=0,lowpass=f=520,aecho=0.7:0.5:210|470:0.35|0.18[hits]",
      "[hits][floor]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
  });
}

function humRecipe(
  id: string,
  name: string,
  partials: Array<[hz: number, amp: number]>,
  opts: { noiseAmp: number; noiseBand: [number, number]; flutter?: number; seed: number },
): BuiltinSoundRecipe {
  const tones = partials.map(([hz, a]) => `${num(a)}*sin(2*PI*${hz}*t)`).join("+");
  const flutter = opts.flutter ? `*(1+0.03*sin(2*PI*${opts.flutter}*t))` : "";
  return recipe({
    id,
    layer: "ambient",
    category: id.split(".").slice(0, 2).join("."),
    tags: [name],
    titleKey: `soundRecipe.${name}`,
    durationMs: AMB,
    loopable: true,
    seed: opts.seed,
    loopCurve: "tri",
    graph: [
      evalSrc(`(${tones})${flutter}`, "t"),
      noise("pink", opts.seed, "n", opts.noiseAmp),
      `[n]${band(opts.noiseBand[0], opts.noiseBand[1])}[nb]`,
      "[t][nb]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
  });
}

function hvacRecipe(): BuiltinSoundRecipe {
  return recipe({
    id: "amb.hvac_aircon.vent",
    layer: "ambient",
    category: "amb.hvac_aircon",
    tags: ["hvac", "aircon", "vent"],
    titleKey: "soundRecipe.hvac_vent",
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed: 41,
    fidelity: "approx",
    graph: stereo(
      (s, o) =>
        `${noise("brown", 41 + o, `a${s}`, 1)};${noise("pink", 43 + o, `b${s}`, 0.4)};` +
        `[a${s}]lowpass=f=1100,highpass=f=90[a2${s}];[b${s}]highpass=f=2500,lowpass=f=7000,volume=-14dB[b2${s}];` +
        `[a2${s}][b2${s}]amix=inputs=2:normalize=0:duration=longest,tremolo=f=0.125:d=0.12[raw${s}]`,
    ),
  });
}

function cityRecipe(): BuiltinSoundRecipe {
  const swells = [3.5, 9.0, 14.5, 19.0].map((t, i) => ({ t, a: 0.6 + i * 0.1 }));
  const swellEnv = swells.map((s) => `${num(s.a)}*exp(-pow((t-${num(s.t)})/1.1,2))`).join("+");
  return recipe({
    id: "amb.city_traffic.distant",
    layer: "ambient",
    category: "amb.city_traffic",
    tags: ["traffic", "distant", "window"],
    titleKey: "soundRecipe.city_traffic_distant",
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed: 53,
    fidelity: "approx",
    graph: stereo(
      (s, o) =>
        `${noise("brown", 53 + o, `a${s}`, 1)};${noise("pink", 59 + o, `p${s}`, 0.6)};${evalSrc(swellEnv, `e${s}`)};` +
        `[a${s}]lowpass=f=420,tremolo=f=0.25:d=0.3[a2${s}];` +
        `[p${s}][e${s}]amultiply,${band(900, 700)},volume=-6dB[p2${s}];` +
        `[a2${s}][p2${s}]amix=inputs=2:normalize=0:duration=longest[raw${s}]`,
    ),
  });
}

function rainRecipe(
  name: string,
  seed: number,
  extra?: { thunderAt: number; muffled: boolean },
): BuiltinSoundRecipe {
  const thunder = extra
    ? extra.muffled
      ? // 闷雷：低频棕噪长隆隆，缓起缓落
        `1.0*exp(-pow((t-${extra.thunderAt})/1.6,2))*(0.6+0.4*sin(2*PI*3.1*t))`
      : // 炸雷：先一声尖锐裂响再长隆隆
        `${env([{ t: extra.thunderAt, k: 9, a: 1.4 }])}+0.6*exp(-pow((t-${extra.thunderAt + 0.5})/1.4,2))`
    : null;
  return recipe({
    id: `amb.rain_thunder.${name}`,
    layer: "ambient",
    category: "amb.rain_thunder",
    tags: ["rain", name, ...(extra ? ["thunder"] : [])],
    titleKey: `soundRecipe.rain_${name}`,
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed,
    fidelity: "approx",
    graph: stereo((s, o) => {
      const parts = [
        `${noise("pink", seed + o, `r${s}`, 0.7)}`,
        `${noise("white", seed + 7 + o, `w${s}`, 0.4)}`,
        noise("white", seed + 13 + o, `dn${s}`, 1),
        // 雨点颗粒：带限噪声乘慢随机幅度，比逐滴事件省表达式长度（逐滴写法 120 个事件会让 ffmpeg 初始化滤镜失败）
        crinkle(seed + 17 + o, `dc${s}`, 250),
        `[r${s}]highpass=f=900,lowpass=f=9000[r2${s}]`,
        `[w${s}]highpass=f=6000,volume=-18dB[w2${s}]`,
        `[dn${s}][dc${s}]amultiply,${band(2800, 1800)},volume=6dB[d2${s}]`,
      ];
      let mix = `[r2${s}][w2${s}][d2${s}]amix=inputs=3:normalize=0:duration=longest`;
      if (thunder) {
        parts.push(
          noise("brown", seed + 21 + o, `t${s}`, 1),
          evalSrc(thunder, `te${s}`),
          `[t${s}][te${s}]amultiply,lowpass=f=${extra?.muffled ? 180 : 420},volume=10dB[t2${s}]`,
        );
        mix = `[r2${s}][w2${s}][d2${s}][t2${s}]amix=inputs=4:normalize=0:duration=longest`;
      }
      return `${parts.join(";")};${mix}[raw${s}]`;
    }),
  });
}

/** 水滴：安静房间里不规则的滴水（共振正弦上扫 + 轻回声）。 */
function dripRecipe(): BuiltinSoundRecipe {
  const rand = prng(67);
  const drops = [1.7, 4.9, 6.2, 10.4, 13.1, 14.0, 18.3, 21.2].map((t) => ({
    t: t + (rand() - 0.5) * 0.3,
    hz: 900 + rand() * 500,
    k: 45,
    a: 0.5 + rand() * 0.5,
    sweep: 2200,
  }));
  return recipe({
    id: "amb.rain_thunder.drip",
    layer: "ambient",
    category: "amb.rain_thunder",
    tags: ["drip", "water"],
    titleKey: "soundRecipe.drip",
    durationMs: AMB,
    loopable: true,
    seed: 67,
    fidelity: "approx",
    graph: [
      evalSrc(toneEvents(drops), "d"),
      noise("pink", 67, "n", 0.2),
      "[n]lowpass=f=500,volume=-12dB[nb]",
      "[d][nb]amix=inputs=2:normalize=0:duration=longest,aecho=0.8:0.6:140|290:0.4|0.25[raw]",
    ].join(";"),
  });
}

function windRecipe(
  name: string,
  seed: number,
  spec: { f: number; w: number; lfo: number; d: number; whistle?: boolean },
) {
  return recipe({
    id: `amb.wind.${name}`,
    layer: "ambient",
    category: "amb.wind",
    tags: ["wind", name],
    titleKey: `soundRecipe.wind_${name}`,
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed,
    fidelity: "approx",
    graph: stereo(
      (s, o) =>
        `${noise("pink", seed + o, `a${s}`, 0.9)};` +
        `[a${s}]${band(spec.f, spec.w)},tremolo=f=${spec.lfo}:d=${spec.d}${spec.whistle ? `,volume=-3dB[raw${s}]` : `[raw${s}]`}`,
    ),
  });
}

function elevatorRecipe(): BuiltinSoundRecipe {
  return recipe({
    id: "amb.elevator.cabin",
    layer: "ambient",
    category: "amb.elevator",
    tags: ["elevator", "cabin"],
    titleKey: "soundRecipe.elevator_cabin",
    durationMs: AMB,
    loopable: true,
    seed: 71,
    fidelity: "approx",
    loopCurve: "tri",
    graph: [
      evalSrc("0.5*sin(2*PI*62*t)+0.25*sin(2*PI*124*t)+0.1*sin(2*PI*186*t)", "t"),
      noise("brown", 71, "n", 1),
      "[n]lowpass=f=300[nb]",
      "[t][nb]amix=inputs=2:weights=1 0.35:normalize=0:duration=longest,tremolo=f=0.5:d=0.08[raw]",
    ].join(";"),
  });
}

function carRecipe(): BuiltinSoundRecipe {
  return recipe({
    id: "amb.car_interior.cruise",
    layer: "ambient",
    category: "amb.car_interior",
    tags: ["car", "interior", "cruise"],
    titleKey: "soundRecipe.car_cruise",
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed: 79,
    fidelity: "approx",
    graph: stereo(
      (s, o) =>
        `${noise("brown", 79 + o, `a${s}`, 1)};${noise("pink", 83 + o, `p${s}`, 0.4)};` +
        `${evalSrc("0.35*sin(2*PI*45*t)+0.2*sin(2*PI*90*t)*(1+0.3*cos(2*PI*0.25*t))", `e${s}`)};` +
        `[a${s}]lowpass=f=240[a2${s}];[p${s}]lowpass=f=900,highpass=f=200,volume=-12dB[p2${s}];` +
        `[a2${s}][p2${s}][e${s}]amix=inputs=3:normalize=0:duration=longest[raw${s}]`,
    ),
  });
}

function crowdRecipe(): BuiltinSoundRecipe {
  const rand = prng(89);
  const shutters = times(rand, 6, 0.28, 14, 0.12).map((t) => ({
    t,
    k: 260,
    a: 0.7 + rand() * 0.3,
  }));
  return recipe({
    id: "amb.crowd_press.murmur",
    layer: "ambient",
    category: "amb.crowd_press",
    tags: ["crowd", "press", "shutter"],
    titleKey: "soundRecipe.crowd_press",
    durationMs: AMB,
    loopable: true,
    channels: 2,
    seed: 89,
    fidelity: "approx",
    graph: stereo(
      (s, o) =>
        // 三层不同「音节」节奏的带限噪声叠成人声嘈杂；节奏频率取 n/24 Hz 以便整段循环
        `${noise("pink", 89 + o, `a${s}`, 0.8)};${noise("pink", 97 + o, `b${s}`, 0.8)};${noise("pink", 101 + o, `c${s}`, 0.8)};${noise("white", 103 + o, `k${s}`, 1)};${evalSrc(env(shutters), `ke${s}`)};` +
        `[a${s}]${band(450, 500)},tremolo=f=4.25:d=0.8[a2${s}];` +
        `[b${s}]${band(900, 900)},tremolo=f=3.75:d=0.8,volume=-3dB[b2${s}];` +
        `[c${s}]${band(1800, 1200)},tremolo=f=5.0:d=0.8,volume=-9dB[c2${s}];` +
        `[k${s}][ke${s}]amultiply,highpass=f=1800,lowpass=f=7000,volume=-4dB[k2${s}];` +
        `[a2${s}][b2${s}][c2${s}][k2${s}]amix=inputs=4:normalize=0:duration=longest[raw${s}]`,
    ),
  });
}

// ── 音效 ───────────────────────────────────────────────────────────────────────

function sfx(
  id: string,
  name: string,
  durationMs: number,
  graph: string,
  opts: { seed: number; fidelity: "synthetic" | "approx"; tags?: string[] },
): BuiltinSoundRecipe {
  const category = id.split(".").slice(0, 2).join(".");
  return recipe({
    id,
    layer: "sfx",
    category,
    tags: [name, ...(opts.tags ?? [])],
    titleKey: `soundRecipe.${name}`,
    durationMs,
    loopable: false,
    seed: opts.seed,
    fidelity: opts.fidelity,
    graph,
  });
}

function keyboardRecipe(): BuiltinSoundRecipe {
  const rand = prng(107);
  const keys = times(rand, 0.01, 0.14, 24, 0.06).map((t) => ({
    t,
    k: 230 + rand() * 80,
    a: 0.5 + rand() * 0.5,
  }));
  return sfx(
    "sfx.keyboard_mouse.keyboard_typing",
    "keyboard_typing",
    3600,
    [
      noise("white", 107, "n", 1),
      evalSrc(env(keys), "e"),
      evalSrc(toneEvents(keys.map((e) => ({ t: e.t, hz: 160, k: 120, a: e.a * 0.5 }))), "th"),
      `[n][e]amultiply,${band(2600, 3200)}[c]`,
      "[c][th]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 107, fidelity: "approx", tags: ["typing"] },
  );
}

function mouseClickRecipe(): BuiltinSoundRecipe {
  const clicks = [
    { t: 0.01, k: 700, a: 1 },
    { t: 0.05, k: 500, a: 0.5 },
    { t: 0.62, k: 700, a: 1 },
    { t: 0.67, k: 500, a: 0.5 },
  ];
  return sfx(
    "sfx.keyboard_mouse.mouse_click",
    "mouse_click",
    1000,
    [
      noise("white", 109, "n", 1),
      evalSrc(env(clicks), "e"),
      `[n][e]amultiply,${band(3200, 2400)}[raw]`,
    ].join(";"),
    { seed: 109, fidelity: "approx" },
  );
}

function footstepsRecipe(
  name: string,
  seed: number,
  spec: {
    noiseBand: [number, number];
    noiseK: number;
    thumpHz: number;
    thumpK: number;
    thumpAmp: number;
    tick?: { hz: number; k: number };
    step: number;
  },
): BuiltinSoundRecipe {
  const rand = prng(seed);
  const steps = times(rand, 0.01, spec.step, 6, 0.04).map((t) => ({ t, a: 0.75 + rand() * 0.25 }));
  const parts = [
    noise("white", seed, "n", 1),
    evalSrc(env(steps.map((s) => ({ t: s.t, k: spec.noiseK, a: s.a }))), "e"),
    evalSrc(
      toneEvents(
        steps.map((s) => ({
          t: s.t,
          hz: spec.thumpHz,
          k: spec.thumpK,
          a: s.a * spec.thumpAmp,
          sweep: -spec.thumpHz * 0.4,
        })),
      ),
      "th",
    ),
    `[n][e]amultiply,${band(spec.noiseBand[0], spec.noiseBand[1])}[c]`,
  ];
  let mix = "[c][th]amix=inputs=2:normalize=0:duration=longest[raw]";
  if (spec.tick) {
    parts.push(
      evalSrc(
        toneEvents(
          steps.map((s) => ({
            t: s.t,
            hz: spec.tick?.hz ?? 0,
            k: spec.tick?.k ?? 0,
            a: s.a * 0.5,
          })),
        ),
        "tk",
      ),
    );
    mix = "[c][th][tk]amix=inputs=3:normalize=0:duration=longest[raw]";
  }
  return sfx(`sfx.footsteps.${name}`, `footsteps_${name}`, 3600, `${parts.join(";")};${mix}`, {
    seed,
    fidelity: "approx",
    tags: [name],
  });
}

/** 纸张类：带通噪声 × 事件包络 × 慢随机颗粒（crinkle），模拟纸面摩擦与折痕。 */
function paperRecipe(
  name: string,
  seed: number,
  durationMs: number,
  events: Ev[],
  band_: [number, number],
) {
  return sfx(
    `sfx.paper.${name}`,
    `paper_${name}`,
    durationMs,
    [
      noise("white", seed, "n", 1),
      evalSrc(env(events), "e"),
      crinkle(seed + 5, "cr", 90),
      `[n][e]amultiply[ne];[ne][cr]amultiply,${band(band_[0], band_[1])},volume=6dB[raw]`,
    ].join(";"),
    { seed, fidelity: "approx" },
  );
}

function doorCreakRecipe(): BuiltinSoundRecipe {
  const wobble = "(1+0.25*sin(2*PI*7*t))";
  const body = `0.5*exp(-pow((t-0.8)/0.55,2))*${wobble}*(sin(2*PI*(210*t+110*t*t))+0.5*sin(2*PI*(420*t+220*t*t)))`;
  return sfx(
    "sfx.door.creak",
    "door_creak",
    1700,
    [
      evalSrc(body, "c"),
      noise("white", 113, "n", 1),
      evalSrc("0.25*exp(-pow((t-0.8)/0.5,2))", "e"),
      `[n][e]amultiply,${band(900, 700)}[f]`,
      "[c][f]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 113, fidelity: "approx", tags: ["creak"] },
  );
}

function doorCloseRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.door.close",
    "door_close",
    1300,
    [
      evalSrc(toneEvents([{ t: 0.01, hz: 78, k: 14, a: 1, sweep: -30 }]), "th"),
      noise("brown", 117, "n", 1),
      evalSrc(env([{ t: 0.01, k: 30, a: 1 }]), "e"),
      "[n][e]amultiply,lowpass=f=900[b]",
      noise("white", 119, "ln", 1),
      evalSrc(
        env([
          { t: 0.18, k: 500, a: 0.8 },
          { t: 0.22, k: 600, a: 0.5 },
        ]),
        "le",
      ),
      `[ln][le]amultiply,${band(2400, 2000)}[latch]`,
      "[th][b][latch]amix=inputs=3:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 117, fidelity: "approx", tags: ["close", "latch"] },
  );
}

function drawerRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.door.drawer",
    "drawer_slide",
    1100,
    [
      noise("white", 123, "n", 1),
      evalSrc("0.7*exp(-pow((t-0.35)/0.28,2))", "e"),
      crinkle(127, "cr", 120),
      `[n][e]amultiply[ne];[ne][cr]amultiply,${band(700, 900)},volume=4dB[sl]`,
      evalSrc(toneEvents([{ t: 0.78, hz: 110, k: 40, a: 0.8 }]), "kn"),
      noise("white", 129, "kn2", 1),
      evalSrc(env([{ t: 0.78, k: 120, a: 0.6 }]), "ke"),
      `[kn2][ke]amultiply,${band(1100, 900)}[kk]`,
      "[sl][kn][kk]amix=inputs=3:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 123, fidelity: "approx", tags: ["drawer"] },
  );
}

function chairScrapeRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.chair_furniture.chair_scrape",
    "chair_scrape",
    1100,
    [
      noise("pink", 131, "n", 1),
      evalSrc("0.8*exp(-pow((t-0.4)/0.3,2))*(0.7+0.3*sin(2*PI*13*t))", "e"),
      crinkle(133, "cr", 150),
      `[n][e]amultiply[ne];[ne][cr]amultiply,${band(550, 700)},volume=4dB[sc]`,
      evalSrc(toneEvents([{ t: 0.82, hz: 95, k: 25, a: 0.9, sweep: -25 }]), "th"),
      "[sc][th]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 131, fidelity: "approx", tags: ["scrape"] },
  );
}

function tableSlapRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.chair_furniture.table_slap",
    "table_slap",
    800,
    [
      evalSrc(toneEvents([{ t: 0.01, hz: 130, k: 28, a: 1, sweep: -45 }]), "th"),
      noise("white", 137, "n", 1),
      evalSrc(env([{ t: 0.01, k: 90, a: 1 }]), "e"),
      `[n][e]amultiply,${band(1000, 1600)}[sn]`,
      "[th][sn]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 137, fidelity: "approx", tags: ["slap", "table"] },
  );
}

function penScratchRecipe(): BuiltinSoundRecipe {
  const strokes = [0.0, 0.34, 0.62, 0.97, 1.24, 1.52].map(
    (t, i) => `exp(-pow((t-${num(t + 0.03)})/0.07,2))*${num(0.6 + (i % 3) * 0.2)}`,
  );
  return sfx(
    "sfx.pen_marker.pen_scratch",
    "pen_scratch",
    2000,
    [
      noise("white", 139, "n", 1),
      evalSrc(strokes.join("+"), "e"),
      crinkle(141, "cr", 200),
      "[n][e]amultiply[ne];[ne][cr]amultiply,highpass=f=2800,lowpass=f=9000,volume=6dB[raw]",
    ].join(";"),
    { seed: 139, fidelity: "approx", tags: ["pen"] },
  );
}

function eraserRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.pen_marker.board_eraser",
    "board_eraser",
    1700,
    [
      noise("pink", 143, "n", 1),
      evalSrc("0.9*exp(-pow((t-0.85)/0.6,2))*(0.6+0.4*abs(sin(2*PI*2.2*t)))", "e"),
      crinkle(145, "cr", 100),
      `[n][e]amultiply[ne];[ne][cr]amultiply,${band(2000, 2600)},volume=6dB[raw]`,
    ].join(";"),
    { seed: 143, fidelity: "approx", tags: ["eraser", "whiteboard"] },
  );
}

function cupSetDownRecipe(): BuiltinSoundRecipe {
  const partials = [2850, 4350, 6280].map((hz, i) => ({
    t: 0.01,
    hz,
    k: 38 + i * 30,
    a: 1 - i * 0.25,
  }));
  return sfx(
    "sfx.cup_bottle.cup_set_down",
    "cup_set_down",
    1300,
    [
      evalSrc(toneEvents(partials), "r"),
      noise("white", 147, "n", 1),
      evalSrc(env([{ t: 0.01, k: 400, a: 1 }]), "e"),
      `[n][e]amultiply,${band(3500, 3000)}[c]`,
      evalSrc(toneEvents([{ t: 0.01, hz: 180, k: 60, a: 0.6 }]), "th"),
      "[r][c][th]amix=inputs=3:normalize=0:duration=longest[raw]",
    ].join(";"),
    { seed: 147, fidelity: "approx", tags: ["cup", "ceramic"] },
  );
}

function waterDropRecipe(): BuiltinSoundRecipe {
  const drops = [0.01, 0.75, 1.25].map((t, i) => ({
    t,
    hz: 1000 + i * 180,
    k: 55,
    a: 1 - i * 0.15,
    sweep: 2600,
  }));
  return sfx(
    "sfx.cup_bottle.water_drop",
    "water_drop",
    1800,
    [evalSrc(toneEvents(drops), "d"), "[d]aecho=0.8:0.6:90|200:0.35|0.2[raw]"].join(";"),
    { seed: 149, fidelity: "approx", tags: ["water", "drop"] },
  );
}

function zipRecipe(): BuiltinSoundRecipe {
  const rand = prng(151);
  const teeth = Array.from({ length: 34 }, (_, i) => ({
    t: 0.01 + i * 0.026 + (rand() - 0.5) * 0.004,
    k: 700,
    a: 0.7 + rand() * 0.3,
  }));
  return sfx(
    "sfx.cloth_zip.zipper",
    "zipper",
    1200,
    [
      noise("white", 151, "n", 1),
      evalSrc(env(teeth), "e"),
      `[n][e]amultiply,${band(3600, 3200)}[raw]`,
    ].join(";"),
    { seed: 151, fidelity: "approx", tags: ["zip"] },
  );
}

function clothRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.cloth_zip.cloth_rustle",
    "cloth_rustle",
    1500,
    [
      noise("pink", 153, "n", 1),
      evalSrc("0.9*exp(-pow((t-0.35)/0.22,2))+0.7*exp(-pow((t-0.95)/0.28,2))", "e"),
      crinkle(155, "cr", 60),
      `[n][e]amultiply[ne];[ne][cr]amultiply,${band(1100, 2200)},volume=6dB[raw]`,
    ].join(";"),
    { seed: 153, fidelity: "approx", tags: ["cloth"] },
  );
}

function breathRecipe(): BuiltinSoundRecipe {
  const bump = (t0: number, len: number, a: number) =>
    `${num(a)}*gte(t,${num(t0)})*lt(t,${num(t0 + len)})*pow(abs(sin(PI*(t-${num(t0)})/${num(len)})),1.3)`;
  return sfx(
    "sfx.body_breath.heavy_breath",
    "heavy_breath",
    4200,
    [
      noise("pink", 157, "n", 1),
      evalSrc(`${bump(0.0, 1.0, 0.8)}+${bump(1.3, 1.5, 1)}+${bump(2.95, 0.95, 0.8)}`, "e"),
      `[n][e]amultiply,${band(900, 1400)},volume=4dB[b1]`,
      "[b1]equalizer=f=550:t=h:w=300:g=6,equalizer=f=1600:t=h:w=500:g=4[raw]",
    ].join(";"),
    { seed: 157, fidelity: "approx", tags: ["breath"] },
  );
}

function coughRecipe(): BuiltinSoundRecipe {
  return sfx(
    "sfx.body_breath.cough_swallow",
    "cough_swallow",
    2200,
    [
      noise("pink", 159, "n", 1),
      evalSrc(
        env([
          { t: 0.01, k: 22, a: 1 },
          { t: 0.3, k: 25, a: 0.8 },
          { t: 0.55, k: 28, a: 0.6 },
        ]),
        "e",
      ),
      `[n][e]amultiply,${band(1100, 1700)}[c]`,
      evalSrc(toneEvents([{ t: 1.55, hz: 220, k: 18, a: 0.7, sweep: -90 }]), "g"),
      "[c][g]amix=inputs=2:normalize=0:duration=longest,equalizer=f=700:t=h:w=400:g=5[raw]",
    ].join(";"),
    { seed: 159, fidelity: "approx", tags: ["cough", "swallow"] },
  );
}

// ── 手机提示（电子音，合成即正解；只用通用频率，不模仿任何厂商提示音）──────────────

function phoneRecipes(): BuiltinSoundRecipe[] {
  const vib = (a: number, b: number) => `gte(t,${a})*lt(t,${b})`;
  const vibrate = recipeSfxPhone(
    "vibrate",
    800,
    [
      evalSrc(
        `(${vib(0, 0.25)}+${vib(0.4, 0.65)})*(0.6*sin(2*PI*165*t)+0.4*sin(2*PI*330*t))*(0.6+0.4*sin(2*PI*28*t))`,
        "v",
      ),
      noise("white", 161, "n", 1),
      evalSrc(`(${vib(0, 0.25)}+${vib(0.4, 0.65)})*(0.5+0.5*sin(2*PI*28*t))`, "e"),
      `[n][e]amultiply,${band(900, 800)},volume=-8dB[r]`,
      "[v][r]amix=inputs=2:normalize=0:duration=longest,lowpass=f=1200[raw]",
    ].join(";"),
    "approx",
  );
  const tone = (t: number, hz: number, k: number, a = 1) => toneEvents([{ t, hz, k, a }]);
  const sms = recipeSfxPhone(
    "sms_alert",
    700,
    evalSrc(`${tone(0.005, 1318.5, 14)}+${tone(0.15, 1760, 12)}`, "raw"),
    "synthetic",
  );
  const sendOk = recipeSfxPhone(
    "send_success",
    600,
    evalSrc(
      `${toneEvents([{ t: 0.005, hz: 620, k: 16, sweep: 2400 }])}+${tone(0.18, 1568, 15, 0.7)}`,
      "raw",
    ),
    "synthetic",
  );
  const dtmf: Array<[number, number]> = [
    [770, 1209],
    [852, 1336],
    [697, 1477],
    [941, 1336],
    [770, 1336],
    [852, 1209],
  ];
  const dial = recipeSfxPhone(
    "dial",
    1200,
    evalSrc(
      dtmf
        .map(([lo, hi], i) => {
          const t0 = 0.005 + i * 0.18;
          return `gte(t,${num(t0)})*lt(t,${num(t0 + 0.1)})*0.5*(sin(2*PI*${lo}*t)+sin(2*PI*${hi}*t))`;
        })
        .join("+"),
      "raw",
    ),
    "synthetic",
  );
  const busy = recipeSfxPhone(
    "busy_tone",
    2100,
    evalSrc(
      [0, 0.7, 1.4].map((t0) => `gte(t,${t0})*lt(t,${t0 + 0.35})*0.8*sin(2*PI*425*t)`).join("+"),
      "raw",
    ),
    "synthetic",
  );
  const hangup = recipeSfxPhone(
    "hangup",
    600,
    evalSrc(`${tone(0.005, 480, 16)}+${tone(0.18, 380, 14, 0.8)}`, "raw"),
    "synthetic",
  );
  const shutter = recipeSfxPhone(
    "camera_shutter",
    500,
    [
      noise("white", 163, "n", 1),
      evalSrc(
        env([
          { t: 0.01, k: 380, a: 1 },
          { t: 0.09, k: 300, a: 0.8 },
        ]),
        "e",
      ),
      `[n][e]amultiply,${band(3000, 3600)}[c]`,
      evalSrc(
        toneEvents([
          { t: 0.01, hz: 1900, k: 90, a: 0.4 },
          { t: 0.09, hz: 1500, k: 90, a: 0.3 },
        ]),
        "t",
      ),
      "[c][t]amix=inputs=2:normalize=0:duration=longest[raw]",
    ].join(";"),
    "approx",
  );
  return [vibrate, sms, sendOk, dial, busy, hangup, shutter];
}

function recipeSfxPhone(
  name: string,
  durationMs: number,
  graph: string,
  fidelity: "synthetic" | "approx",
): BuiltinSoundRecipe {
  return sfx(`sfx.phone_ui.${name}`, `phone_${name}`, durationMs, graph, {
    seed: 160 + durationMs,
    fidelity,
    tags: ["phone", name],
  });
}

// ── 配乐 drone / 脉冲 / 铺底（只做氛围铺底，不是旋律性配乐）───────────────────────

const MUSIC = 40_000;

function musicRecipe(
  name: string,
  seed: number,
  expr: string,
  post: string,
  extra?: { noiseLow?: number },
): BuiltinSoundRecipe {
  const parts = [evalSrc(expr, "t")];
  let mix = `[t]${post}[raw]`;
  if (extra?.noiseLow) {
    parts.push(noise("brown", seed, "n", 1), `[n]lowpass=f=${extra.noiseLow},volume=-10dB[nb]`);
    mix = `[t][nb]amix=inputs=2:normalize=0:duration=longest,${post}[raw]`;
  }
  return recipe({
    id: `music.${name}.drone`,
    layer: "music",
    category: `music.${name}`,
    tags: ["drone", name],
    titleKey: `soundRecipe.music_${name}`,
    durationMs: MUSIC,
    loopable: true,
    seed,
    loopCurve: "tri",
    graph: `${parts.join(";")};${mix}`,
  });
}

function musicRecipes(): BuiltinSoundRecipe[] {
  const swell = (f: number, depth: number) => `(1+${depth}*cos(2*PI*${f}*t))`;
  // 频率均取 n/40 Hz 的整数倍周期，整段正好循环
  const tensionLow = musicRecipe(
    "tension_low",
    201,
    `(0.5*sin(2*PI*55*t)+0.3*sin(2*PI*58*t)+0.25*sin(2*PI*82.5*t)+0.1*sin(2*PI*110*t))*${swell(0.1, 0.3)}`,
    "lowpass=f=500",
    { noiseLow: 160 },
  );
  // 周期脉冲用 mod 一项表达，而不是逐拍 84 个事件（逐拍写法每个采样求 84 项，渲染 40 s 要 30 s 以上）
  const beat = (hz: number) => {
    const u = "mod(t-0.1,0.5)";
    return `gte(t,0.1)*min(1,${u}*2000)*exp(-${u}*7)*sin(2*PI*(${hz}*${u}-8*${u}*${u}))`;
  };
  const suspense = musicRecipe(
    "suspense",
    203,
    `0.9*(${beat(48)})+0.04*sin(2*PI*1760*t)*(1+cos(2*PI*0.25*t))+0.035*sin(2*PI*1865*t)*(1+cos(2*PI*0.25*t))`,
    "lowpass=f=4000",
    { noiseLow: 120 },
  );
  const coldCalm = musicRecipe(
    "cold_calm",
    205,
    `(0.4*sin(2*PI*110*t)+0.3*sin(2*PI*110.2*t)+0.3*sin(2*PI*165*t)+0.2*sin(2*PI*220*t)+0.1*sin(2*PI*330*t))*${swell(0.05, 0.25)}`,
    "lowpass=f=1500",
  );
  const resolve = musicRecipe(
    "resolve",
    207,
    `(0.4*sin(2*PI*110*t)+0.3*sin(2*PI*138.575*t)+0.3*sin(2*PI*165*t)+0.25*sin(2*PI*220*t))*${swell(0.05, 0.2)}*(1+0.25*cos(2*PI*2*t))`,
    "lowpass=f=2000",
  );
  const release = musicRecipe(
    "release",
    209,
    `(0.4*sin(2*PI*98*t)+0.3*sin(2*PI*98.2*t)+0.3*sin(2*PI*147*t)+0.25*sin(2*PI*196*t)+0.15*sin(2*PI*246.5*t))*${swell(0.025, 0.3)}`,
    "lowpass=f=1800",
  );
  const sting = recipe({
    id: "music.hook_sting.impact",
    layer: "music",
    category: "music.hook_sting",
    tags: ["sting", "hook"],
    titleKey: "soundRecipe.music_hook_sting",
    durationMs: 3200,
    loopable: false,
    seed: 211,
    fidelity: "approx",
    graph: [
      evalSrc(
        `${toneEvents([{ t: 0.02, hz: 62, k: 1.3, a: 1, sweep: -8 }])}+${toneEvents([
          { t: 0.02, hz: 220, k: 1.8, a: 0.35 },
          { t: 0.02, hz: 233, k: 1.8, a: 0.35 },
          { t: 0.02, hz: 311, k: 2.2, a: 0.25 },
        ])}`,
        "t",
      ),
      noise("brown", 211, "n", 1),
      evalSrc(env([{ t: 0.02, k: 7, a: 1 }]), "e"),
      "[n][e]amultiply,lowpass=f=600[nb]",
      "[t][nb]amix=inputs=2:normalize=0:duration=longest,aecho=0.8:0.6:180|420:0.4|0.25[raw]",
    ].join(";"),
  });
  return [tensionLow, suspense, coldCalm, resolve, release, sting];
}

export const BUILTIN_SOUND_RECIPES: readonly BuiltinSoundRecipe[] = [
  // 房间底噪 6 种
  roomTone("studio_large", 11, {
    lowpass: 1200,
    echo: "70|140|230:0.4|0.3|0.2",
    hum: 50,
    humLevel: 0.01,
  }),
  roomTone("basement", 13, {
    lowpass: 700,
    echo: "90|210|380:0.5|0.4|0.3",
    hum: 50,
    humLevel: 0.03,
  }),
  roomTone("small_office", 17, {
    lowpass: 2500,
    echo: "25|50:0.25|0.15",
    hum: 100,
    humLevel: 0.015,
  }),
  roomTone("meeting_room", 19, { lowpass: 1800, echo: "40|85:0.3|0.2" }),
  roomTone("hotel_corridor", 23, {
    lowpass: 1500,
    echo: "120|250:0.35|0.25",
    hum: 60,
    humLevel: 0.012,
  }),
  roomTone("server_room", 29, { lowpass: 3500, echo: "20|45:0.2|0.12", hum: 120, humLevel: 0.05 }),
  pilingRecipe(),
  humRecipe(
    "amb.fan_hum.pc_fan",
    "fan_pc",
    [
      [118, 0.5],
      [236, 0.25],
      [354, 0.12],
    ],
    {
      noiseAmp: 0.5,
      noiseBand: [900, 1600],
      flutter: 6,
      seed: 37,
    },
  ),
  hvacRecipe(),
  humRecipe(
    "amb.fluorescent_hum.tube",
    "fluorescent_tube",
    [
      [100, 0.5],
      [200, 0.3],
      [300, 0.15],
      [500, 0.05],
    ],
    {
      noiseAmp: 0.15,
      noiseBand: [6000, 4000],
      seed: 47,
    },
  ),
  cityRecipe(),
  rainRecipe("window", 301),
  dripRecipe(),
  rainRecipe("thunder_muffled", 303, { thunderAt: 10, muffled: true }),
  rainRecipe("thunder_crack", 305, { thunderAt: 9.5, muffled: false }),
  windRecipe("night", 311, { f: 380, w: 500, lfo: 0.125, d: 0.6 }),
  windRecipe("railing_whistle", 313, { f: 1150, w: 160, lfo: 0.25, d: 0.8, whistle: true }),
  elevatorRecipe(),
  carRecipe(),
  crowdRecipe(),
  ...phoneRecipes(),
  keyboardRecipe(),
  mouseClickRecipe(),
  footstepsRecipe("hard_floor", 401, {
    noiseBand: [1300, 1800],
    noiseK: 70,
    thumpHz: 95,
    thumpK: 45,
    thumpAmp: 0.8,
    tick: { hz: 2600, k: 180 },
    step: 0.55,
  }),
  footstepsRecipe("high_heel", 403, {
    noiseBand: [3000, 3600],
    noiseK: 160,
    thumpHz: 140,
    thumpK: 60,
    thumpAmp: 0.3,
    tick: { hz: 2200, k: 70 },
    step: 0.5,
  }),
  footstepsRecipe("leather_shoe", 405, {
    noiseBand: [800, 1200],
    noiseK: 95,
    thumpHz: 110,
    thumpK: 50,
    thumpAmp: 0.7,
    step: 0.58,
  }),
  footstepsRecipe("carpet", 407, {
    noiseBand: [250, 500],
    noiseK: 40,
    thumpHz: 70,
    thumpK: 38,
    thumpAmp: 0.6,
    step: 0.6,
  }),
  paperRecipe(
    "flip",
    411,
    1400,
    [
      { t: 0.01, k: 11, a: 1, atk: 60 },
      { t: 0.5, k: 12, a: 0.8, atk: 60 },
      { t: 0.9, k: 10, a: 0.9, atk: 60 },
    ],
    [5200, 6500],
  ),
  paperRecipe("slide", 413, 1200, [{ t: 0.01, k: 3.2, a: 1, atk: 25 }], [3600, 5000]),
  paperRecipe(
    "slap",
    415,
    700,
    [
      { t: 0.01, k: 28, a: 1, atk: 600 },
      { t: 0.07, k: 12, a: 0.5, atk: 100 },
    ],
    [2000, 5000],
  ),
  doorCreakRecipe(),
  doorCloseRecipe(),
  drawerRecipe(),
  chairScrapeRecipe(),
  tableSlapRecipe(),
  penScratchRecipe(),
  eraserRecipe(),
  cupSetDownRecipe(),
  waterDropRecipe(),
  zipRecipe(),
  clothRecipe(),
  breathRecipe(),
  coughRecipe(),
  ...musicRecipes(),
];

/**
 * 编出渲染某条配方的 ffmpeg 参数数组（不含 `ffmpeg` 本身）。
 *
 * - `-filter_complex`：配方 graph（`{d}` 替换成渲染秒数）+ 渲染增益 + 收尾；
 * - 可循环：渲染 `duration + 接缝时长`，把 `[0, D)` 作为主体淡入、`[D, D+X)` 作为尾巴淡出叠到开头，
 *   `amix normalize=0 duration=longest` 求和——开头第一个采样等于原信号第 D 个采样，故循环无接缝；
 * - 不可循环：`atrim` 到配方时长；
 * - `-ac` / `-ar 48000` / `pcm_s16le`：输出统一规格；`-t` 兜底封顶时长。
 */
export function buildBuiltinSoundArgs(recipe: BuiltinSoundRecipe, outputPath: string): string[] {
  const durationSec = recipe.durationMs / 1000;
  const crossfadeSec = LOOP_CROSSFADE_MS / 1000;
  const renderSec = recipe.loopable ? durationSec + crossfadeSec : durationSec;
  const graph = recipe.graph.replaceAll("{d}", renderSec.toFixed(3));
  const gain = `[raw]volume=${recipe.gainDb.toFixed(2)}dB[lv]`;
  const tail = recipe.loopable
    ? [
        "[lv]asplit=2[r1][r2]",
        `[r1]atrim=start=0:end=${durationSec.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${crossfadeSec.toFixed(3)}:curve=${recipe.loopCurve}[head]`,
        `[r2]atrim=start=${durationSec.toFixed(3)}:end=${renderSec.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=out:st=0:d=${crossfadeSec.toFixed(3)}:curve=${recipe.loopCurve}[tail]`,
        "[head][tail]amix=inputs=2:normalize=0:duration=longest[out]",
      ].join(";")
    : `[lv]atrim=start=0:end=${durationSec.toFixed(3)},asetpts=PTS-STARTPTS[out]`;
  return [
    "-y",
    "-filter_complex",
    `${graph};${gain};${tail}`,
    "-map",
    "[out]",
    "-t",
    durationSec.toFixed(3),
    "-ac",
    String(recipe.channels),
    "-ar",
    String(recipe.sampleRateHz),
    "-c:a",
    "pcm_s16le",
    outputPath,
  ];
}
