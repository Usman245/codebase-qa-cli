import test from "node:test";
import assert from "node:assert/strict";
import { chunkCode } from "./chunker";

test("chunkCode keeps AST chunking for JS/TS files", () => {
  const source = `
export function greet(name) {
  return "hi " + name;
}

export class Greeter {
  say() {
    return greet("team");
  }
}

const version = "1.0.0";
`.trim();

  const chunks = chunkCode(source, "src/app.ts");

  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "greet"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "class" && chunk.name === "Greeter"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "module"), true);
});

test("chunkCode falls back to bounded generic chunks for unsupported languages", () => {
  const lines: string[] = ["# build notes", ""];
  for (let i = 1; i <= 170; i++) {
    lines.push(`task_${i} do`);
    lines.push(`  step "${i}"`);
    if (i % 10 === 0) lines.push("");
  }

  const chunks = chunkCode(lines.join("\n"), "scripts/tasks.rb");

  assert.ok(chunks.length >= 2, "expected multiple chunks for long Python source");
  assert.ok(chunks.every((chunk) => chunk.kind === "module"));
  assert.equal(chunks[0]?.startLine, 1);
  assert.ok(chunks.every((chunk) => chunk.lineCount <= 120));
  assert.ok(chunks.every((chunk) => chunk.code.trim().length > 0));
});

test("chunkCode extracts Python classes and functions", () => {
  const source = `
import os

@decorator
def top_level():
    return 1

class Worker:
    def run(self):
        return top_level()
`.trim();

  const chunks = chunkCode(source, "app/worker.py");

  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "top_level"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "class" && chunk.name === "Worker"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "Worker.run"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "module"), true);
});

test("chunkCode extracts Go types and funcs", () => {
  const source = `
package main

import "fmt"

type Server struct {
    port int
}

func (s *Server) Start() {
    fmt.Println(s.port)
}

func helper() int {
    return 1
}
`.trim();

  const chunks = chunkCode(source, "main.go");

  assert.equal(chunks.some((chunk) => chunk.kind === "class" && chunk.name === "Server"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "Start"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "helper"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "module"), true);
});

test("chunkCode extracts Java classes and methods", () => {
  const source = `
package demo;

public class Greeter {
    public String greet(String name) {
        return "Hi " + name;
    }
}
`.trim();

  const chunks = chunkCode(source, "src/Greeter.java");

  assert.equal(chunks.some((chunk) => chunk.kind === "class" && chunk.name === "Greeter"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "function" && chunk.name === "Greeter.greet"), true);
  assert.equal(chunks.some((chunk) => chunk.kind === "module"), true);
});

test("chunkCode handles docs and keeps line ranges stable", () => {
  const doc = [
    "# Overview",
    "",
    "This tool indexes repos.",
    "",
    "## Supported files",
    "",
    "- Python",
    "- Go",
    "- Java",
  ].join("\n");

  const chunks = chunkCode(doc, "README.md");

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.startLine, 1);
  assert.equal(chunks[0]?.endLine, 9);
  assert.match(chunks[0]?.id ?? "", /README\.md#<module:1>@1-9/);
});
