import { readFileSync } from "node:fs";
/**
 * 「新抛的码必须登记」守卫：按声明的码位扫源码，用户可见的码必须在诊断码白话表里。
 *
 * 背景：`diagnosticCodeText.ts` 的 `DIAGNOSTIC_ENTRIES` 是码 → 三语白话的唯一出口；没登记的码
 * 在界面上只会显示通用「生成失败」。这个测试把「谁再抛一个新码」从靠自觉变成机械红灯。
 *
 * 扫描面是**声明式**的，不做全仓 snake_case 扫描：`apps/web/src/lib/server` 非测试文件里有 140+ 处
 * `throw new Error("<code>")`，分布在 20+ 个文件，全量扫描既装不进白名单、也判断不了可见性。
 * 因此每个码位显式声明 `{文件, 正则, 可见性}`，并断言每个声明位都能扫到东西——文件改名或写法变化
 * 会让守卫静默失效，这条断言就是防它。
 *
 * 被本测试按源码文本扫描的文件：`creativeDocumentTasks.ts`、`skillRouting/resolver.ts`、
 * `skeletonGeneration.ts`、`app/api/projects/[projectId]/creative-documents/generate/route.ts`、
 * `app/api/projects/[projectId]/clip-plan/rows/generate/route.ts`，以及模型执行、异步作业、同步图片、
 * 导出结果、计费执行状态、来源锁与配音 worker 的下列声明码位。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_CODES, diagnosticCodeText } from "../client/diagnosticCodeText";

/** 码出现在用户界面（任务失败原因 / 提交失败提示）还是只作工具返回值回给模型。 */
type CodeVisibility = "user" | "tool";

/** 一个被扫描的码位：文件 + 取值正则（第一个捕获组是码）+ 可见性。 */
interface CodePosition {
  file: string;
  label: string;
  pattern: RegExp;
  visibility: CodeVisibility;
}

/**
 * 声明的码位清单。新增码位必须同时想清楚可见性：
 * `user` 位的码一律要登记白话；`tool` 位允许豁免，但豁免必须带理由与证据（见白名单）。
 */
const CODE_POSITIONS: readonly CodePosition[] = [
  {
    file: "./outboundPolicy.ts",
    label: "出站代理失败码（OutboundProxyErrorCode 的逐行字面量）",
    pattern: /^\s+\| "([a-z][a-z0-9_]*)"/gm,
    visibility: "user",
  },
  {
    file: "./projectArchive/importErrors.ts",
    label: "项目包导入 / 克隆失败码（ProjectImportErrorCode 的逐行字面量）",
    pattern: /^\s+\| "([a-z][a-z0-9_]*)"/gm,
    visibility: "user",
  },
  {
    file: "./imageTaskRecovery.ts",
    label: "图片本地结果待恢复异常",
    pattern: /new Error\(\s*`(image_result_pending):/g,
    visibility: "user",
  },
  {
    file: "../../../../../packages/agent/src/llmExecution.ts",
    label: "模型执行错误类型的逐行字面量",
    pattern: /^\s+\| "([a-z][a-z0-9_]*)";?\s*$/gm,
    visibility: "user",
  },
  {
    file: "../../../../../packages/providers/src/asyncJob.ts",
    label: "异步提交与轮询异常的稳定码",
    pattern: /readonly code = "([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "../../../../../packages/providers/src/openaiImage.ts",
    label: "同步图片异常的稳定码",
    pattern: /readonly code = "([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "./deliveryExportTarget.ts",
    label: "导出结果准入异常",
    pattern: /new ExportTargetError\(\s*"([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "./commerce.ts",
    label: "计费执行状态异常",
    pattern: /throw new Error\("(billing_request_[a-z_]+)"\)/g,
    visibility: "user",
  },
  {
    file: "./dataObjects/narrativeCommands.ts",
    label: "来源内容锁的任务失败异常",
    pattern: /throw new Error\("(skeleton_source_locked)"\)/g,
    visibility: "user",
  },
  {
    file: "./workers.ts",
    label: "逐句配音时长读取失败",
    pattern: /new (?:\w*Error)\(\s*"(tts_line_duration_unreadable)"/g,
    visibility: "user",
  },
  {
    file: "./workers.ts",
    label: "内嵌图片数据校验失败",
    pattern: /throw new Error\(\s*"(image_inline_invalid)"/g,
    visibility: "user",
  },
  {
    file: "./creativeDocumentTasks.ts",
    label: "创作文档命令层的 CreativeDocumentTaskError 字面量",
    pattern: /new CreativeDocumentTaskError\(\s*"([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "./skillRouting/resolver.ts",
    label: "技能路由 fail-closed 的 SkillRouteError 字面量",
    pattern: /new SkillRouteError\(\s*"([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "./skeletonGeneration.ts",
    label: "骨架分段硬失败的 throw new Error 字面量",
    pattern: /throw new Error\(\s*"([a-z][a-z0-9_]*)"\s*\)/g,
    visibility: "user",
  },
  {
    file: "./skeletonGeneration.ts",
    label: "骨架分段读取工具（stateOverride.read）的返回值",
    pattern: /\{ error: "([a-z][a-z0-9_]*)"/g,
    visibility: "tool",
  },
  {
    file: "../../app/api/projects/[projectId]/creative-documents/generate/route.ts",
    label: "创作文档入队路由的静态错误体",
    pattern: /\{ error: "([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "../../app/api/projects/[projectId]/clip-plan/rows/generate/route.ts",
    label: "片段配方入队路由的静态错误体",
    pattern: /\{ error: "([a-z][a-z0-9_]*)"/g,
    visibility: "user",
  },
  {
    file: "../../app/api/projects/[projectId]/clone/route.ts",
    label: "项目克隆路由的静态错误体",
    pattern: /\{ error: "(project_not_ready)"/g,
    visibility: "user",
  },
];

/** 一条豁免：码 + 为什么它不是用户可见的 + 证据位置。三者缺一即判红。 */
interface UnmappedExemption {
  code: string;
  reason: string;
  evidence: string;
}

/**
 * 允许不登记白话的码。只允许「码不进用户界面」这一种理由，且必须给出可核对的证据位置；
 * 「以后再登记」不是理由——真要以后再登记，得先在 `docs/designs/_map.md` 债务台账立行。
 */
const UNMAPPED_ALLOWLIST: readonly UnmappedExemption[] = [
  {
    code: "skeleton_read_range_invalid",
    reason: "分段读取范围非法，作为工具结果回给模型让它改参数重读，不构成任务失败原因。",
    evidence: "skeletonGeneration.ts:571 的 stateOverride.read（返回点 :581/:596/:630）",
  },
  {
    code: "skeleton_stage_read_out_of_scope",
    reason: "越界读当前阶段之外的段落，作为工具结果回给模型纠正读取范围，不构成任务失败原因。",
    evidence: "skeletonGeneration.ts:571 的 stateOverride.read（返回点 :637）",
  },
  {
    code: "skeleton_stage_already_closed",
    reason: "该段已提交，作为工具结果回给模型让它停止重复提交，不构成任务失败原因。",
    evidence: "skeletonGeneration.ts:571 的 stateOverride.read（返回点 :640）",
  },
  {
    code: "skeleton_planning_output_too_large",
    reason: "规划输出过大，作为工具结果回给模型要求拆分，不构成任务失败原因。",
    evidence: "skeletonGeneration.ts:571 的 stateOverride.read（返回点 :662）",
  },
  {
    code: "skeleton_episode_output_invalid",
    reason: "分集输出格式校验失败，作为工具结果回给模型要求修正，不构成任务失败原因。",
    evidence: "skeletonGeneration.ts:571 的 stateOverride.read（返回点 :703）",
  },
];

/** 拖延措辞：白名单里出现即说明这条豁免不是「不用户可见」，而是「还没做」。 */
const STALLING_WORDS = ["以后", "暂不", "暂时", "待办", "延后", "TODO", "later", "for now"];

/** 扫一个码位，返回命中的码与行号。 */
function scanPosition(position: CodePosition): Array<{ code: string; line: number }> {
  const source = readFileSync(new URL(position.file, import.meta.url), "utf8");
  const found: Array<{ code: string; line: number }> = [];
  for (const match of source.matchAll(position.pattern)) {
    const code = match[1];
    if (!code || match.index === undefined) continue;
    found.push({ code, line: source.slice(0, match.index).split("\n").length });
  }
  return found;
}

/** 全部码位的扫描结果，按可见性分组。 */
function scanAll(): {
  userVisible: Array<{ code: string; where: string }>;
  toolOnly: Array<{ code: string; where: string }>;
} {
  const userVisible: Array<{ code: string; where: string }> = [];
  const toolOnly: Array<{ code: string; where: string }> = [];
  for (const position of CODE_POSITIONS) {
    for (const hit of scanPosition(position)) {
      const entry = { code: hit.code, where: `${position.file}:${hit.line}（${position.label}）` };
      if (position.visibility === "user") userVisible.push(entry);
      else toolOnly.push(entry);
    }
  }
  return { userVisible, toolOnly };
}

describe("诊断码登记守卫（新抛的码必须登记）", () => {
  it("每个声明的码位都能扫到候选码（防止文件改名或写法变化让守卫静默失效）", () => {
    for (const position of CODE_POSITIONS) {
      expect(
        scanPosition(position).length,
        `码位扫不到任何码，说明文件或写法已经变了：${position.label}（${position.file}）`,
      ).toBeGreaterThan(0);
    }
  });

  it("用户可见码位上的每个码都登记了白话", () => {
    const { userVisible } = scanAll();
    const missing = userVisible.filter((hit) => !DIAGNOSTIC_CODES.includes(hit.code));
    expect(
      missing.map((hit) => `${hit.code} @ ${hit.where}`),
      "这些码会出现在界面上却没有白话词条：补 DIAGNOSTIC_ENTRIES 与三语字典，或把它改成工具返回值",
    ).toEqual([]);
  });

  it("工具返回值码位上的码要么登记、要么带理由与证据进白名单", () => {
    const { toolOnly } = scanAll();
    const allowlisted = new Set(UNMAPPED_ALLOWLIST.map((entry) => entry.code));
    const unexplained = toolOnly.filter(
      (hit) => !DIAGNOSTIC_CODES.includes(hit.code) && !allowlisted.has(hit.code),
    );
    expect(
      unexplained.map((hit) => `${hit.code} @ ${hit.where}`),
      "这些码既没登记也没豁免理由",
    ).toEqual([]);
  });

  it("白名单不得豁免用户可见的码（同一个码不许给半套）", () => {
    const { userVisible } = scanAll();
    const visible = new Set(userVisible.map((hit) => hit.code));
    const bad = UNMAPPED_ALLOWLIST.filter((entry) => visible.has(entry.code)).map(
      (entry) => entry.code,
    );
    expect(bad, "这些码在用户可见码位上出现过，不能靠白名单豁免").toEqual([]);
  });

  it("白名单每条都要有理由与证据，且不得是拖延措辞", () => {
    for (const entry of UNMAPPED_ALLOWLIST) {
      expect(entry.reason.trim(), `${entry.code} 缺理由`).not.toBe("");
      expect(entry.evidence.trim(), `${entry.code} 缺证据`).not.toBe("");
      for (const word of STALLING_WORDS) {
        expect(entry.reason.includes(word), `${entry.code} 的理由是拖延措辞（${word}）`).toBe(
          false,
        );
      }
    }
  });

  it("白名单不得留下已经不存在的死条目", () => {
    const { userVisible, toolOnly } = scanAll();
    const scanned = new Set([...userVisible, ...toolOnly].map((hit) => hit.code));
    const dead = UNMAPPED_ALLOWLIST.filter((entry) => !scanned.has(entry.code)).map(
      (entry) => entry.code,
    );
    expect(dead, "这些白名单条目在源码里已经扫不到了，删掉它们").toEqual([]);
  });

  it("新登记的码在三种语言下都有白话，且不是通用兜底句", () => {
    const { userVisible } = scanAll();
    const scanned = [...new Set(userVisible.map((hit) => hit.code))];
    expect(scanned.length, "扫描面一个码都没扫到").toBeGreaterThan(0);
    for (const locale of ["en", "zh", "ja"] as const) {
      const t = DICTIONARIES[locale];
      for (const code of scanned) {
        const text = diagnosticCodeText(code, t);
        expect(text, `${code} 在 ${locale} 下没有白话`).not.toBe(t.mediaGenerationFailed);
        expect(text, `${code} 在 ${locale} 下露出了原始码`).not.toContain(code);
      }
    }
  });
});
