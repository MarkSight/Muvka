import { URL as NodeUrl } from "node:url";

// jsdom 30 replaces the process-global URL constructor. Under Node 25 its
// constructor resolves a file:// import.meta.url base against the document
// origin, turning repository paths into http://localhost URLs. Source and
// migration contract tests must retain Node's file-URL semantics.
Object.defineProperty(globalThis, "URL", {
  configurable: true,
  writable: true,
  value: NodeUrl,
});
