import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { scanFiles } from "./scanFiles";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codebase-qa-scan-"));
}

function writeFile(root: string, relPath: string, contents = ""): void {
  const absPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, contents);
}

test("scanFiles includes common languages and package manifests", () => {
  const root = makeTempRepo();
  try {
    writeFile(root, "src/main.py", "print('hi')\n");
    writeFile(root, "cmd/server.go", "package main\n");
    writeFile(root, "docs/readme.md", "# docs\n");
    writeFile(root, "Dockerfile", "FROM node:20\n");
    writeFile(root, ".env", "FOO=bar\n");
    writeFile(root, "package.json", '{ "name": "demo" }\n');
    writeFile(root, "Cargo.toml", "[package]\nname = 'demo'\n");
    writeFile(root, "notes.txt", "skip me\n");

    const relPaths = scanFiles(root).map((file) => file.relPath);

    assert.deepEqual(new Set(relPaths), new Set([
      ".env",
      "Cargo.toml",
      "Dockerfile",
      "cmd/server.go",
      "docs/readme.md",
      "package.json",
      "src/main.py",
    ]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanFiles still respects gitignore and default junk ignores", () => {
  const root = makeTempRepo();
  try {
    writeFile(root, ".gitignore", "ignored.py\n");
    writeFile(root, "ignored.py", "print('nope')\n");
    writeFile(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
    writeFile(root, "app/main.ts", "export const ok = true;\n");

    const relPaths = scanFiles(root).map((file) => file.relPath);
    assert.deepEqual(relPaths, ["app/main.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
