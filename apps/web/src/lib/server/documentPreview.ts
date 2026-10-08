/**
 * 工具参数的只读正文预览：按增量扫描 JSON 路径，只产出正文字符串，不执行、不校验或保存工具。
 * 解析器保留跨片字符串/转义状态，每个输入字符只扫描一次；最终文档仍由提交 schema 裁决。
 */
type Frame = {
  path: (string | number)[];
  array: boolean;
  index: number;
  key?: string;
  expectingKey: boolean;
};

export function createDocumentPreviewDecoder(episodes: boolean, onDelta: (delta: string) => void) {
  const frames: Frame[] = [];
  let string: { key: boolean; selected: boolean; value: string } | null = null;
  let escaped = false;
  let unicode: string | null = null;
  let highSurrogate = "";
  let fields = 0;
  let output = "";
  function path() {
    const parent = frames.at(-1);
    return parent ? [...parent.path, parent.array ? parent.index : (parent.key ?? "")] : [];
  }
  function selected(value: (string | number)[]) {
    return episodes
      ? value.length === 5 &&
          value[0] === "data" &&
          value[1] === "structured" &&
          value[2] === "episodes" &&
          typeof value[3] === "number" &&
          value[4] === "content"
      : value.length === 2 && value[0] === "data" && value[1] === "content";
  }
  function unit(value: string) {
    if (!string) return;
    if (string.key) {
      string.value += value;
      return;
    }
    if (!string.selected) return;
    if (highSurrogate) {
      output += highSurrogate;
      highSurrogate = "";
    }
    const code = value.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdbff) highSurrogate = value;
    else output += value;
  }
  return {
    feed(delta: string) {
      output = "";
      for (const character of delta) {
        if (string) {
          if (unicode !== null) {
            unicode += character;
            if (unicode.length === 4) {
              unit(String.fromCharCode(Number.parseInt(unicode, 16)));
              unicode = null;
            }
          } else if (escaped) {
            escaped = false;
            if (character === "u") unicode = "";
            else
              unit(
                ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" } as Record<string, string>)[
                  character
                ] ?? character,
              );
          } else if (character === "\\") escaped = true;
          else if (character === '"') {
            const parent = frames.at(-1);
            if (string.key && parent) {
              parent.key = string.value;
              parent.expectingKey = false;
            }
            if (highSurrogate) {
              output += highSurrogate;
              highSurrogate = "";
            }
            string = null;
          } else unit(character);
          continue;
        }
        const parent = frames.at(-1);
        if (character === '"') {
          const isKey = Boolean(parent && !parent.array && parent.expectingKey);
          const isSelected = !isKey && selected(path());
          if (isSelected && fields++ > 0) output += "\n\n";
          string = { key: isKey, selected: isSelected, value: "" };
        } else if (character === "{" || character === "[")
          frames.push({
            path: path(),
            array: character === "[",
            index: 0,
            expectingKey: character === "{",
          });
        else if (character === "}" || character === "]") frames.pop();
        else if (character === "," && parent) {
          if (parent.array) parent.index++;
          else parent.expectingKey = true;
        }
      }
      if (output) onDelta(output);
    },
  };
}
