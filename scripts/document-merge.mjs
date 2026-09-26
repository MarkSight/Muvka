/**
 * Markdown 的确定性三方合并：输入基线、main 侧、提交侧三份文本，输出无冲突标记的合并结果。
 *
 * 调用方：Git 合并驱动 `scripts/document-merge-driver.mjs`、启动器提交/rebase 流程
 * （`scripts/markartland.mjs` 的 `resolveDocumentPath()`）以及 `scripts/document-merge.test.mjs`。
 * 只处理托管路径（`CHANGELOG.md` 与 `docs/**` 下的 `.md`），见 {@link isManagedDocumentPath}。
 * 不变量：
 *   1. 确定性：同一组输入必得同一结果；对结果再合并一次不变（幂等，有测试覆盖）。
 *   2. 输出不含冲突标记，代码围栏成对，且以恰好一个换行结尾。
 *   3. 两侧独立新增的内容都保留；基线里两侧都保留的条目才留下（任一侧删除即视为删除）。
 * 边界：只做结构化拼接，不做语义判断——同一处两侧改成不同内容时按顺序并列，而不是二选一。
 * 设计来源：docs/designs/2026-06-18-deterministic-document-merge-design.md。
 */

const CONFLICT_MARKER = /^(<<<<<<<|=======|>>>>>>>)(?:\s|$)/m;

/** 统一换行为 `\n`：比较与输出全程按 LF，CRLF/CR 输入先归一，避免身份比较被行尾噪声干扰。 */
function lf(value = "") {
  return value.replace(/\r\n?/g, "\n");
}

/**
 * 判断仓库内逻辑路径是否属于自动合并范围：`CHANGELOG.md` 或 `docs/` 下的 `.md`。
 *
 * 入参是逻辑路径（仓库相对），不是宿主文件系统路径。Git 会给含特殊字符的路径加单引号，
 * 这里先剥掉；绝对路径、含 `..` 的路径、含 shell 元字符的路径一律拒绝，
 * 防止把合并结果写到仓库之外。
 */
export function isManagedDocumentPath(path) {
  const normalized = path.replaceAll("\\", "/").replace(/^(?:'(.+)')$/, "$1");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").includes("..") ||
    /[;|&$`<>\"'\r\n]/.test(normalized)
  )
    return false;
  return normalized === "CHANGELOG.md" || /^docs\/.+\.md$/i.test(normalized);
}

/**
 * 生成用于比较的内容身份：LF 归一、连续空白折叠成一个空格、去首尾、转小写（en-US）。
 * 只用于判断「是不是同一内容」，不用于输出；`null`/`undefined` 按空串处理。
 */
export function normalizeIdentity(value) {
  return lf(value).replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
}

/** 两个值的内容身份是否相同（忽略行尾、空白与大小写差异）。 */
function same(left, right) {
  return normalizeIdentity(left ?? "") === normalizeIdentity(right ?? "");
}

/**
 * 合并单个标量（字段值、表格单元格、整段文本）。
 *
 * 一侧未改就取另一侧；两侧都改了按 `separator` 顺序拼接（main 在前）。
 * `null`/`undefined` 表示该侧删掉了这一项：另一侧也没改则删掉，另一侧改了则保留改动
 * （改优先于删）。`separator` 由调用方给：表格用 `<br>`，段落用空行。
 */
function scalar(base, main, submitted, separator = " ") {
  if (same(main, submitted)) return main ?? "";
  if (same(main, base)) return submitted ?? "";
  if (same(submitted, base)) return main ?? "";
  if (main == null) return submitted === base ? "" : (submitted ?? "");
  if (submitted == null) return main === base ? "" : (main ?? "");
  return `${main.trim()}${separator}${submitted.trim()}`;
}

/**
 * 判断块类型：`code`、`list`、`table`、`quote`、`html`、`paragraph`。
 * 类型只决定用哪种合并策略；表格要求第二行是分隔行，否则按段落处理。
 */
function blockType(raw) {
  const value = raw.trimStart();
  if (/^(```|~~~)/.test(value)) return "code";
  if (/^(?:[-+*]|\d+[.)])\s+/.test(value)) return "list";
  const lines = value.split("\n");
  if (lines.length > 1 && lines[0].includes("|") && /^\s*\|?(?:\s*:?-+:?\s*\|)+/.test(lines[1])) {
    return "table";
  }
  if (/^>/.test(value)) return "quote";
  if (/^</.test(value)) return "html";
  return "paragraph";
}

/**
 * 把一段正文切成块：空行分块，代码围栏内的空行不切；围栏用同种字符且不短于起始围栏才算闭合。
 * 返回 `{ type, raw }` 列表，`raw` 只去掉尾部空白，保留块内原始排版。空正文返回空数组。
 */
function parseBlocks(body) {
  const lines = lf(body)
    .replace(/^\n+|\n+$/g, "")
    .split("\n");
  if (lines.length === 1 && lines[0] === "") return [];
  const blocks = [];
  let current = [];
  let fence = null;
  const flush = () => {
    if (!current.length) return;
    const raw = current.join("\n").trimEnd();
    blocks.push({ type: blockType(raw), raw });
    current = [];
  };
  for (const line of lines) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      current.push(line);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
        fence = null;
        flush();
      }
      continue;
    }
    if (marker) {
      flush();
      fence = marker[1];
      current.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * 按 ATX 标题（`#`～`######`）把文档切成节，并解析每节的块。
 *
 * 首个标题之前的内容归到一个 `__preamble__` 节；节的身份键是归一化后的标题文本，
 * 合并时靠它对齐两侧的同名节。
 */
function parseSections(text) {
  const sections = [];
  let current = { heading: "", level: 0, body: [] };
  for (const line of lf(text).split("\n")) {
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (match) {
      if (current.heading || current.body.some((item) => item.trim())) sections.push(current);
      current = { heading: line.trimEnd(), level: match[1].length, body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.heading || current.body.some((item) => item.trim())) sections.push(current);
  return sections.map((section) => ({
    ...section,
    key: section.heading
      ? normalizeIdentity(section.heading.replace(/^#+\s*/, ""))
      : "__preamble__",
    blocks: parseBlocks(section.body.join("\n")),
  }));
}

/**
 * 把一段列表文本切成条目：以 `-`/`+`/`*`/`1.`/`1)` 开头的行另起一条，缩进续行归到上一条目。
 * 条目保留原始多行文本，便于原样写回。
 */
function parseList(raw) {
  const items = [];
  let current = [];
  for (const line of raw.split("\n")) {
    if (/^(?:\s*)(?:[-+*]|\d+[.)])\s+/.test(line)) {
      if (current.length) items.push(current.join("\n"));
      current = [line];
    } else if (current.length) {
      current.push(line);
    }
  }
  if (current.length) items.push(current.join("\n"));
  return items;
}

/**
 * 按顺序合并两个列表，用内容身份去重：先保留 `primary` 的全部条目，再追加 `secondary` 里身份
 * 未出现过的条目。身份相同时保留先出现的写法。
 */
function orderedUnion(primary, secondary) {
  const result = [...primary];
  const identities = new Set(primary.map(normalizeIdentity));
  for (const item of secondary) {
    const identity = normalizeIdentity(item);
    if (!identities.has(identity)) {
      result.push(item);
      identities.add(identity);
    }
  }
  return result;
}

/**
 * 合并列表：两侧新增的条目都保留（main 在前、提交侧在后），基线里被任一侧删除的条目丢弃。
 * 返回条目的原始文本，用换行连接。
 */
function mergeList(base, main, submitted) {
  const baseItems = parseList(base);
  const mainItems = parseList(main);
  const submittedItems = parseList(submitted);
  const retained = orderedUnion(mainItems, submittedItems).filter((item) => {
    const baseItem = baseItems.find((candidate) => same(candidate, item));
    if (!baseItem) return true;
    const deletedByMain = !mainItems.some((candidate) => same(candidate, baseItem));
    const deletedBySubmitted = !submittedItems.some((candidate) => same(candidate, baseItem));
    return !deletedByMain && !deletedBySubmitted;
  });
  return retained.join("\n");
}

/** 把表格文本拆成单元格二维数组：去掉行首尾的分隔竖线，每个单元格去首尾空白；不补齐列数。 */
function tableRows(raw) {
  return raw.split("\n").map((line) =>
    line
      .replace(/^\s*\||\|\s*$/g, "")
      .split("|")
      .map((cell) => cell.trim()),
  );
}

/** 把单元格二维数组渲染回 `| a | b |` 形式的表格文本（行内竖线在解析时已拆开，这里不再转义）。 */
function renderTable(rows) {
  return rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
}

/**
 * 合并表格：行键取第一列，列数取三侧出现过的最大列数；同一格两侧都改了用 `<br>` 并列。
 * 只有一侧有的行直接保留（行键集合来自 main 与提交侧的并集）。
 */
function mergeTable(base, main, submitted) {
  const baseRows = tableRows(base);
  const mainRows = tableRows(main);
  const submittedRows = tableRows(submitted);
  const width = Math.max(...[...baseRows, ...mainRows, ...submittedRows].map((row) => row.length));
  const result = [];
  const keys = orderedUnion(
    mainRows.map((row) => row[0]),
    submittedRows.map((row) => row[0]),
  );
  for (const key of keys) {
    const b = baseRows.find((row) => same(row[0], key));
    const m = mainRows.find((row) => same(row[0], key));
    const s = submittedRows.find((row) => same(row[0], key));
    if (!m && !s) continue;
    const row = [];
    for (let index = 0; index < width; index += 1) {
      row.push(scalar(b?.[index], m?.[index], s?.[index], "<br>"));
    }
    result.push(row);
  }
  return renderTable(result);
}

/** 按中英文句末标点（`.!?。！？`）把文本切成句子，供段落级合并做身份比较。 */
function splitSentences(raw) {
  return raw
    .trim()
    .split(/(?<=[.!?。！？])\s+/)
    .filter(Boolean);
}

/**
 * 合并段落：任一侧改成多行时不再按句拆分，直接用空行顺序拼接两侧文本；
 * 否则按句子合并——两侧新增的句子保留，基线里已有的句子只有两侧都还在才保留。
 */
function mergeParagraph(base, main, submitted) {
  if (main.includes("\n") || submitted.includes("\n")) return scalar(base, main, submitted, "\n\n");
  const merged = orderedUnion(splitSentences(main), splitSentences(submitted));
  const baseSentences = splitSentences(base);
  return merged
    .filter((sentence) => {
      const existed = baseSentences.some((candidate) => same(candidate, sentence));
      if (!existed) return true;
      return (
        splitSentences(main).some((candidate) => same(candidate, sentence)) &&
        splitSentences(submitted).some((candidate) => same(candidate, sentence))
      );
    })
    .join(" ");
}

/**
 * 合并一对块。
 *
 * 基线不存在（两侧同时新增）时按顺序追加；一侧等于基线就取另一侧；两侧都删返回 `null`。
 * 两侧都改且类型一致时按类型选策略（列表、表格、段落/引用），类型不一致或为代码块等
 * 无法局部合并的块，标记为 `opaque` 后顺序拼接。
 */
function mergeBlock(base, main, submitted) {
  if (!base)
    return same(main.raw, submitted.raw)
      ? main
      : { ...main, raw: `${main.raw}\n\n${submitted.raw}` };
  if (same(main?.raw, submitted?.raw)) return main ?? submitted;
  if (same(main?.raw, base.raw)) return submitted;
  if (same(submitted?.raw, base.raw)) return main;
  if (!main) return same(submitted?.raw, base.raw) ? null : submitted;
  if (!submitted) return same(main?.raw, base.raw) ? null : main;
  const type = main.type === submitted.type ? main.type : "opaque";
  if (type === "list") return { type, raw: mergeList(base.raw, main.raw, submitted.raw) };
  if (type === "table") return { type, raw: mergeTable(base.raw, main.raw, submitted.raw) };
  if (type === "paragraph" || type === "quote") {
    return { type, raw: mergeParagraph(base.raw, main.raw, submitted.raw) };
  }
  return { type, raw: `${main.raw}\n\n${submitted.raw}` };
}

/**
 * 合并一个节的块序列。
 *
 * 三侧全是列表时并成一份列表（保留列表项级合并）；三侧块数相同时按位置逐块合并；
 * 否则以 main 的块为骨架，追加上提交侧独有、且没有被 main 删掉的块。
 */
function mergeBlockLists(base, main, submitted) {
  const combined = [...base, ...main, ...submitted];
  if (combined.length && combined.every((block) => block.type === "list")) {
    return [
      {
        type: "list",
        raw: mergeList(
          base.map((block) => block.raw).join("\n"),
          main.map((block) => block.raw).join("\n"),
          submitted.map((block) => block.raw).join("\n"),
        ),
      },
    ];
  }
  if (main.length === base.length && submitted.length === base.length) {
    return base
      .map((block, index) => mergeBlock(block, main[index], submitted[index]))
      .filter(Boolean);
  }
  const result = [...main];
  const identities = new Set(main.map((block) => normalizeIdentity(block.raw)));
  for (const block of submitted) {
    const identity = normalizeIdentity(block.raw);
    if (identities.has(identity)) continue;
    const baseMatch = base.find((candidate) => same(candidate.raw, block.raw));
    if (baseMatch && !main.some((candidate) => same(candidate.raw, baseMatch.raw))) continue;
    result.push(block);
    identities.add(identity);
  }
  return result;
}

/** 建「节键 → 节」的 Map；同名标题后出现的覆盖先出现的，只影响查找，不决定输出顺序。 */
function sectionMap(sections) {
  const map = new Map();
  for (const section of sections) map.set(section.key, section);
  return map;
}

/**
 * 合并三个版本的节序列：以 main 的节顺序为骨架，再追加提交侧独有的节。
 * 某一侧没有该节时直接取另一侧的整节（整节新增或删除不做块级合并）；返回节对象列表。
 */
function mergeSections(baseSections, mainSections, submittedSections) {
  const baseByKey = sectionMap(baseSections);
  const mainByKey = sectionMap(mainSections);
  const submittedByKey = sectionMap(submittedSections);
  const keys = orderedUnion(
    mainSections.map((section) => section.key),
    submittedSections.map((section) => section.key),
  );
  return keys.map((key) => {
    const base = baseByKey.get(key);
    const main = mainByKey.get(key);
    const submitted = submittedByKey.get(key);
    if (!main) return submitted;
    if (!submitted) return main;
    return {
      ...main,
      blocks: mergeBlockLists(base?.blocks ?? [], main.blocks, submitted.blocks),
    };
  });
}

/** 渲染成最终文本：节内块与块、节与节之间空一行，去掉尾部多余空行后补一个换行。 */
function renderSections(sections) {
  return `${sections
    .map((section) =>
      [section.heading, section.blocks.map((block) => block.raw).join("\n\n")]
        .filter(Boolean)
        .join("\n\n"),
    )
    .filter(Boolean)
    .join("\n\n")
    .trimEnd()}\n`;
}

/**
 * 校验合并结果能否提交：路径必须在托管范围内、结果不含冲突标记、代码围栏成对。
 * 任一不满足抛错；通过返回 `true`。`mergeDocuments` 内部也会调用，也可单独校验既有文本。
 */
export function validateMergedDocument(text, path) {
  if (!isManagedDocumentPath(path)) throw new Error(`Document merge path is out of scope: ${path}`);
  if (CONFLICT_MARKER.test(text))
    throw new Error(`Merged document still contains conflict markers: ${path}`);
  const fences = lf(text)
    .split("\n")
    .filter((line) => /^\s*(`{3,}|~{3,})/.test(line));
  if (fences.length % 2 !== 0) throw new Error(`Merged document has an unclosed fence: ${path}`);
  return true;
}

/**
 * 合并入口：解析三份文本、按节与块合并、渲染后校验，返回结果字符串。
 *
 * `path` 是仓库内逻辑路径，只用于范围检查与报错；纯函数，不读写文件。
 * 路径不在托管范围、或结果含冲突标记、围栏不成对时抛错。
 */
export function mergeDocuments({ path, base = "", main = "", submitted = "" }) {
  if (!isManagedDocumentPath(path)) throw new Error(`Document merge path is out of scope: ${path}`);
  const merged = renderSections(
    mergeSections(parseSections(base), parseSections(main), parseSections(submitted)),
  );
  validateMergedDocument(merged, path);
  return merged;
}
