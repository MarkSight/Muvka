/**
 * 断网用例（D-603 / D-608）：把全局请求函数与套接字连接替换成抛错的桩，对每种格式的夹具跑一遍抽取，
 * 断言桩零调用。与依赖政策第 5 条的源码检查互补：源码检查管「不写」，这里管「实际没发」。
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPdf } from "./__fixtures__/documents/pdfFixture";
import { buildZip } from "./__fixtures__/documents/zipFixture";
import { extractDocumentText } from "./documentText";

const encoder = new TextEncoder();
const calls: string[] = [];

function trap(label: string) {
  return () => {
    calls.push(label);
    throw new Error(`network call attempted: ${label}`);
  };
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const fixtures: Array<{ name: string; fileName: string; bytes: () => Uint8Array }> = [
  { name: "text", fileName: "a.txt", bytes: () => encoder.encode("first\n\nsecond") },
  { name: "markdown", fileName: "a.md", bytes: () => encoder.encode("# Title\n\nbody") },
  {
    name: "docx",
    fileName: "a.docx",
    bytes: () =>
      buildZip([
        { name: "[Content_Types].xml", data: "<Types/>" },
        {
          name: "word/document.xml",
          data: `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "http://127.0.0.1:9/evil">]><w:document ${W}><w:body><w:p><w:r><w:t>hello &x;</w:t></w:r></w:p></w:body></w:document>`,
        },
      ]),
  },
  {
    name: "epub",
    fileName: "a.epub",
    bytes: () =>
      buildZip([
        { name: "mimetype", data: "application/epub+zip" },
        {
          name: "META-INF/container.xml",
          data: '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>',
        },
        {
          name: "c.opf",
          data: '<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
        },
        {
          name: "a.xhtml",
          data: '<html><body><p>remote <img src="http://127.0.0.1:9/x.png"/> text</p></body></html>',
        },
      ]),
  },
  {
    name: "pdf",
    fileName: "a.pdf",
    bytes: () => buildPdf({ pages: [[{ text: "offline pdf text content" }]] }),
  },
];

describe("extractDocumentText network isolation", () => {
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("fetch", trap("fetch"));
    vi.stubGlobal("XMLHttpRequest", trap("XMLHttpRequest"));
    vi.stubGlobal("WebSocket", trap("WebSocket"));
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(trap("net.Socket.connect"));
    vi.spyOn(net, "connect").mockImplementation(trap("net.connect"));
    vi.spyOn(http, "request").mockImplementation(trap("http.request"));
    vi.spyOn(https, "request").mockImplementation(trap("https.request"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("extracting every fixture format makes zero network calls", async () => {
    for (const fixture of fixtures) {
      const result = await extractDocumentText({
        bytes: fixture.bytes(),
        fileName: fixture.fileName,
      });
      expect(result.text.length, fixture.name).toBeGreaterThan(0);
    }
    expect(calls).toEqual([]);
  });
});
