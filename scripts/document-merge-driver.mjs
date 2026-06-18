#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";

import { isManagedDocumentPath, mergeDocuments } from "./document-merge.mjs";

const [, , basePath, currentPath, submittedPath, repositoryPath] = process.argv;

if (!basePath || !currentPath || !submittedPath || !repositoryPath) {
  throw new Error("Usage: document-merge-driver <base> <current> <submitted> <repository-path>");
}
if (!isManagedDocumentPath(repositoryPath)) {
  throw new Error(`Document merge path is out of scope: ${repositoryPath}`);
}

const [base, main, submitted] = await Promise.all([
  readFile(basePath, "utf8"),
  readFile(currentPath, "utf8"),
  readFile(submittedPath, "utf8"),
]);

await writeFile(
  currentPath,
  mergeDocuments({ path: repositoryPath, base, main, submitted }),
  "utf8",
);
