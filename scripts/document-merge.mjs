const CONFLICT_MARKER = /^(<<<<<<<|=======|>>>>>>>)(?:\s|$)/m;

function lf(value = "") {
  return value.replace(/\r\n?/g, "\n");
}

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

export function normalizeIdentity(value) {
  return lf(value).replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
}

function same(left, right) {
  return normalizeIdentity(left ?? "") === normalizeIdentity(right ?? "");
}

function scalar(base, main, submitted, separator = " ") {
  if (same(main, submitted)) return main ?? "";
  if (same(main, base)) return submitted ?? "";
  if (same(submitted, base)) return main ?? "";
  if (main == null) return submitted === base ? "" : (submitted ?? "");
  if (submitted == null) return main === base ? "" : (main ?? "");
  return `${main.trim()}${separator}${submitted.trim()}`;
}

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

function tableRows(raw) {
  return raw.split("\n").map((line) =>
    line
      .replace(/^\s*\||\|\s*$/g, "")
      .split("|")
      .map((cell) => cell.trim()),
  );
}

function renderTable(rows) {
  return rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
}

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

function splitSentences(raw) {
  return raw
    .trim()
    .split(/(?<=[.!?。！？])\s+/)
    .filter(Boolean);
}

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

function sectionMap(sections) {
  const map = new Map();
  for (const section of sections) map.set(section.key, section);
  return map;
}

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

export function mergeDocuments({ path, base = "", main = "", submitted = "" }) {
  if (!isManagedDocumentPath(path)) throw new Error(`Document merge path is out of scope: ${path}`);
  const merged = renderSections(
    mergeSections(parseSections(base), parseSections(main), parseSections(submitted)),
  );
  validateMergedDocument(merged, path);
  return merged;
}
