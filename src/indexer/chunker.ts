import fs from "fs";
import path from "path";
import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import traverseModule, { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  isGoLike,
  isJavaLike,
  isJsTsLike,
  isPythonLike,
} from "./languageSupport";

// @babel/traverse ships as CommonJS; under esModuleInterop the callable lives on
// `.default` in some setups and on the module object in others. Normalize it.
const traverse: typeof traverseModule =
  (traverseModule as any).default ?? traverseModule;

export type ChunkKind = "function" | "class" | "module";

export interface CodeChunk {
  /** Stable-ish id: `relPath#name@start-end`. */
  id: string;
  /** File the chunk came from, relative to repo root (POSIX slashes). */
  relPath: string;
  /** Function/class name, or "<module>" for leftover top-level code. */
  name: string;
  kind: ChunkKind;
  startLine: number;
  endLine: number;
  lineCount: number;
  /** Whether the declaration is exported. */
  exported: boolean;
  /** The raw source text of the chunk (including any leading comment block). */
  code: string;
}

/** Anything we can meaningfully bundle: how big before we flag it as huge. */
const LARGE_CHUNK_LINES = 150;
const GENERIC_TARGET_LINES = 80;
const GENERIC_MAX_LINES = 120;

interface StructuralChunkDef {
  name: string;
  kind: ChunkKind;
  startLine: number;
  endLine: number;
  exported?: boolean;
}

function pluginsFor(relPath: string): ParserPlugin[] {
  const ext = path.extname(relPath).toLowerCase();
  const base: ParserPlugin[] = ["decorators-legacy", "classProperties"];
  if (ext === ".ts") return ["typescript", ...base];
  if (ext === ".tsx") return ["typescript", "jsx", ...base];
  // .js/.jsx/.mjs/.cjs — enable jsx, no TS (avoids `<T>` assertion ambiguity)
  return ["jsx", ...base];
}

function isExportWrapper(node: t.Node | null | undefined): boolean {
  return (
    !!node &&
    (t.isExportNamedDeclaration(node) || t.isExportDefaultDeclaration(node))
  );
}

/** The node whose source range we should slice: unwrap to the `export` keyword. */
function outermostNode(pathObj: NodePath): t.Node {
  const parent = pathObj.parent;
  return isExportWrapper(parent) ? parent : pathObj.node;
}

/** Earliest offset for a node, extended backward to include leading comments. */
function startOffset(node: t.Node): number {
  const comments = node.leadingComments;
  if (comments && comments.length && typeof comments[0].start === "number") {
    return Math.min(node.start ?? 0, comments[0].start!);
  }
  return node.start ?? 0;
}

function chunkJsTsCode(code: string, relPath: string): CodeChunk[] {
  const ast = parse(code, {
    sourceType: "unambiguous",
    plugins: pluginsFor(relPath),
    errorRecovery: true,
    ranges: true,
    attachComment: true,
  });

  const chunks: CodeChunk[] = [];
  // Offset ranges already claimed by a function/class chunk, so the leftover
  // module chunk can exclude them.
  const claimed: Array<[number, number]> = [];

  const push = (
    name: string,
    kind: ChunkKind,
    node: t.Node,
    exported: boolean
  ): void => {
    const start = startOffset(node);
    const end = node.end ?? start;
    const startLine = node.loc?.start.line ?? 0;
    const endLine = node.loc?.end.line ?? startLine;
    claimed.push([node.start ?? start, end]);
    chunks.push({
      id: `${relPath}#${name}@${startLine}-${endLine}`,
      relPath,
      name,
      kind,
      startLine,
      endLine,
      lineCount: endLine - startLine + 1,
      exported,
      code: code.slice(start, end),
    });
  };

  const funcName = (fn: t.Function): string | null => {
    if ((t.isFunctionDeclaration(fn) || t.isFunctionExpression(fn)) && fn.id) {
      return fn.id.name;
    }
    return null;
  };

  const keyName = (key: t.Node): string => {
    if (t.isIdentifier(key)) return key.name;
    if (t.isStringLiteral(key)) return key.value;
    if (t.isNumericLiteral(key)) return String(key.value);
    return "<computed>";
  };

  const isFunctionish = (node: t.Node | null | undefined): boolean =>
    t.isArrowFunctionExpression(node) || t.isFunctionExpression(node);

  // A call like `asyncHandler(async () => {})` whose purpose is to wrap a fn.
  const callWrapsFunction = (call: t.CallExpression): boolean =>
    call.arguments.some((arg) => isFunctionish(arg as t.Node));

  // Extract each function-bearing property of a top-level object literal as its
  // own `Owner.method` chunk. Returns whether anything was extracted.
  const extractObjectMethods = (owner: string, obj: t.ObjectExpression): boolean => {
    let any = false;
    for (const prop of obj.properties) {
      if (t.isObjectMethod(prop)) {
        push(`${owner}.${keyName(prop.key)}`, "function", prop, false);
        any = true;
      } else if (t.isObjectProperty(prop)) {
        const val = prop.value as t.Node;
        const isHandler =
          isFunctionish(val) ||
          (t.isCallExpression(val) && callWrapsFunction(val));
        if (isHandler) {
          push(`${owner}.${keyName(prop.key)}`, "function", prop, false);
          any = true;
        }
      }
    }
    return any;
  };

  traverse(ast, {
    FunctionDeclaration(pathObj) {
      const node = outermostNode(pathObj);
      const name =
        pathObj.node.id?.name ??
        (t.isExportDefaultDeclaration(pathObj.parent) ? "default" : "<anonymous>");
      push(name, "function", node, isExportWrapper(pathObj.parent));
      pathObj.skip(); // don't descend — nested functions stay part of this chunk
    },

    ClassDeclaration(pathObj) {
      const node = outermostNode(pathObj);
      const name =
        pathObj.node.id?.name ??
        (t.isExportDefaultDeclaration(pathObj.parent) ? "default" : "<anonymous>");
      push(name, "class", node, isExportWrapper(pathObj.parent));
      pathObj.skip();
    },

    // Top-level `const` bindings: plain functions, call-wrapped handlers
    // (`const x = asyncHandler(fn)`), and object literals whose properties are
    // handlers (`const Ctrl = { login: asyncHandler(async () => {}) }`).
    VariableDeclaration(pathObj) {
      // Only top-level (directly in Program, optionally under an export wrapper).
      const parent = pathObj.parent;
      const grand = pathObj.parentPath?.parent;
      const topLevel =
        t.isProgram(parent) || (isExportWrapper(parent) && t.isProgram(grand));
      if (!topLevel) return;

      const exported = isExportWrapper(parent);
      let extractedAny = false;

      for (const d of pathObj.node.declarations) {
        if (!t.isIdentifier(d.id)) continue;
        const name = d.id.name;
        const init = d.init;

        if (t.isArrowFunctionExpression(init) || t.isFunctionExpression(init)) {
          push(name, "function", d, exported);
          extractedAny = true;
        } else if (t.isCallExpression(init) && callWrapsFunction(init)) {
          // e.g. `const login = asyncHandler(async (req, res) => {})`
          push(name, "function", d, exported);
          extractedAny = true;
        } else if (t.isObjectExpression(init)) {
          extractedAny = extractObjectMethods(name, init) || extractedAny;
        }
      }

      if (extractedAny) {
        // Claim the whole statement so its scaffolding isn't re-emitted as
        // leftover module code, then stop descending.
        claimed.push([pathObj.node.start ?? 0, pathObj.node.end ?? 0]);
        pathObj.skip();
      }
    },

    // CommonJS: `module.exports = function () {}` / `exports.foo = () => {}`
    AssignmentExpression(pathObj) {
      if (!t.isExpressionStatement(pathObj.parent)) return;
      if (!t.isProgram(pathObj.parentPath?.parent)) return;
      const { left, right } = pathObj.node;
      if (!t.isArrowFunctionExpression(right) && !t.isFunctionExpression(right)) {
        return;
      }
      let name = funcName(right) ?? "<anonymous>";
      if (t.isMemberExpression(left) && t.isIdentifier(left.property)) {
        name = left.property.name;
      } else if (t.isIdentifier(left)) {
        name = left.name;
      }
      push(name, "function", pathObj.parent, false); // the ExpressionStatement
      pathObj.skip();
    },
  });

  // Build the leftover "module" chunk from top-level statements not claimed.
  const body = ast.program.body;
  const isClaimed = (node: t.Node): boolean => {
    const s = node.start ?? -1;
    const e = node.end ?? -1;
    return claimed.some(([cs, ce]) => s >= cs && e <= ce);
  };
  const leftover = body.filter((n) => !isClaimed(n));
  const hasNonImport = leftover.some((n) => !t.isImportDeclaration(n));

  // Emit a module chunk when there's real top-level code left, or when the file
  // produced no function/class chunks at all (so the file is still represented).
  if (leftover.length && (hasNonImport || chunks.length === 0)) {
    // Concatenate each leftover statement individually — they may be
    // non-contiguous (imports at top, `module.exports` at bottom), so a single
    // start→end slice would wrongly re-include the claimed code between them.
    const text = leftover
      .map((n) => code.slice(startOffset(n), n.end ?? startOffset(n)))
      .join("\n");
    if (text.trim().length > 0) {
      const startLine = leftover[0].loc?.start.line ?? 1;
      const endLine = leftover[leftover.length - 1].loc?.end.line ?? startLine;
      chunks.push({
        id: `${relPath}#<module>@${startLine}-${endLine}`,
        relPath,
        name: "<module>",
        kind: "module",
        startLine,
        endLine,
        lineCount: text.split("\n").length, // actual lines (may be non-contiguous)
        exported: false,
        code: text,
      });
    }
  }

  chunks.sort((a, b) => a.startLine - b.startLine);
  return chunks;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count++;
  return count;
}

function normalizeLines(code: string): string[] {
  return code.replace(/\r\n/g, "\n").split("\n");
}

function trimBlankEdges(startLine: number, endLine: number, lines: string[]): [number, number] {
  let start = startLine;
  let end = endLine;
  while (start <= end && (lines[start - 1] ?? "").trim() === "") start++;
  while (end >= start && (lines[end - 1] ?? "").trim() === "") end--;
  return [start, end];
}

function makeNamedChunk(
  relPath: string,
  name: string,
  kind: ChunkKind,
  startLine: number,
  endLine: number,
  lines: string[],
  exported = false
): CodeChunk | null {
  const [start, end] = trimBlankEdges(startLine, endLine, lines);
  if (start > end) return null;
  const code = lines.slice(start - 1, end).join("\n").trimEnd();
  if (!code.trim()) return null;
  return {
    id: `${relPath}#${name}@${start}-${end}`,
    relPath,
    name,
    kind,
    startLine: start,
    endLine: end,
    lineCount: end - start + 1,
    exported,
    code,
  };
}

function previousDecoratorStart(lines: string[], lineNumber: number): number {
  let start = lineNumber;
  for (let i = lineNumber - 1; i >= 1; i--) {
    const trimmed = (lines[i - 1] ?? "").trim();
    if (trimmed === "") break;
    if (/^@/.test(trimmed)) {
      start = i;
      continue;
    }
    break;
  }
  return start;
}

function lineHasIndentedContent(line: string): boolean {
  return line.trim() !== "" && countLeadingSpaces(line) > 0;
}

function chunkGenericLines(
  lines: string[],
  relPath: string,
  startLineOffset = 1,
  startIndex = 1
): CodeChunk[] {
  const chunks: CodeChunk[] = [];
  let start = 0;
  let chunkIndex = startIndex;

  while (start < lines.length) {
    while (start < lines.length && lines[start].trim() === "") start++;
    if (start >= lines.length) break;

    let end = Math.min(lines.length - 1, start + GENERIC_TARGET_LINES - 1);
    const maxEnd = Math.min(lines.length - 1, start + GENERIC_MAX_LINES - 1);

    for (let i = end; i <= maxEnd; i++) {
      if (isNaturalBoundary(lines[i], lines[i + 1])) {
        end = i;
        break;
      }
      end = i;
    }

    while (end > start && lines[end].trim() === "") end--;
    const chunk = makeChunk(
      relPath,
      startLineOffset + start,
      startLineOffset + end,
      lines.slice(start, end + 1),
      chunkIndex++
    );
    if (chunk.code.trim()) chunks.push(chunk);
    start = end + 1;
  }

  if (chunks.length === 0) {
    return [
      makeChunk(
        relPath,
        startLineOffset,
        Math.max(startLineOffset, startLineOffset + lines.length - 1),
        lines,
        startIndex
      ),
    ].filter((chunk) => chunk.code.trim().length > 0);
  }

  return chunks;
}

function isNaturalBoundary(line: string, nextLine?: string): boolean {
  const trimmed = line.trim();
  const nextTrimmed = nextLine?.trim() ?? "";
  if (trimmed === "") return true;
  if (/^#{1,6}\s/.test(trimmed)) return true;
  if (/^(\/\/|\/\*|\*|#|--|;|<!--)/.test(trimmed)) return true;
  if (/^[\]\)\}]+[;,]?$/.test(trimmed)) return true;
  if (nextTrimmed === "") return true;

  const indent = countLeadingSpaces(line);
  const nextIndent = nextLine ? countLeadingSpaces(nextLine) : 0;
  return nextIndent < indent;
}

function makeChunk(
  relPath: string,
  startLine: number,
  endLine: number,
  lines: string[],
  index: number
): CodeChunk {
  const code = lines.join("\n").trimEnd();
  return {
    id: `${relPath}#<module:${index}>@${startLine}-${endLine}`,
    relPath,
    name: "<module>",
    kind: "module",
    startLine,
    endLine,
    lineCount: endLine - startLine + 1,
    exported: false,
    code,
  };
}

function chunkGenericText(code: string, relPath: string): CodeChunk[] {
  return chunkGenericLines(normalizeLines(code), relPath);
}

function buildStructuralChunks(
  code: string,
  relPath: string,
  defs: StructuralChunkDef[]
): CodeChunk[] {
  const lines = normalizeLines(code);
  const chunks: CodeChunk[] = [];
  const claimed = new Array(lines.length).fill(false);

  for (const def of defs.sort((a, b) => a.startLine - b.startLine)) {
    const chunk = makeNamedChunk(
      relPath,
      def.name,
      def.kind,
      def.startLine,
      def.endLine,
      lines,
      def.exported ?? false
    );
    if (!chunk) continue;
    chunks.push(chunk);
    for (let i = chunk.startLine; i <= chunk.endLine; i++) claimed[i - 1] = true;
  }

  let moduleIndex = 1;
  let segmentStart = -1;
  for (let i = 0; i <= lines.length; i++) {
    const claimedLine = i < lines.length ? claimed[i] : true;
    if (!claimedLine && segmentStart === -1) {
      segmentStart = i;
      continue;
    }
    if (claimedLine && segmentStart !== -1) {
      const segmentLines = lines.slice(segmentStart, i);
      const moduleChunks = chunkGenericLines(
        segmentLines,
        relPath,
        segmentStart + 1,
        moduleIndex
      );
      chunks.push(...moduleChunks);
      moduleIndex += moduleChunks.length;
      segmentStart = -1;
    }
  }

  chunks.sort((a, b) => a.startLine - b.startLine);
  return chunks.length > 0 ? chunks : chunkGenericText(code, relPath);
}

function collectPythonDefs(lines: string[]): StructuralChunkDef[] {
  const defs: StructuralChunkDef[] = [];
  const classStack: Array<{ indent: number; name: string; endLine: number }> = [];
  const decls: Array<{ startLine: number; name: string; kind: ChunkKind; indent: number }> = [];

  for (let lineNumber = 1; lineNumber <= lines.length; lineNumber++) {
    const raw = lines[lineNumber - 1] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = countLeadingSpaces(raw);
    const match = raw.match(/^(\s*)(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (!match) continue;
    const keyword = match[2];
    const name = match[3];
    const kind: ChunkKind = keyword === "class" ? "class" : "function";
    decls.push({ startLine: lineNumber, name, kind, indent });
  }

  for (let i = 0; i < decls.length; i++) {
    const decl = decls[i];
    let endLine = lines.length;
    for (let j = i + 1; j < decls.length; j++) {
      if (decls[j].indent <= decl.indent) {
        endLine = decls[j].startLine - 1;
        break;
      }
    }
    while (endLine > decl.startLine && (lines[endLine - 1] ?? "").trim() === "") endLine--;

    while (classStack.length && decl.startLine > classStack[classStack.length - 1].endLine) {
      classStack.pop();
    }

    const owner =
      decl.kind === "function" && decl.indent > 0 && classStack.length
        ? classStack[classStack.length - 1].name
        : null;
    const name = owner ? `${owner}.${decl.name}` : decl.name;
    defs.push({
      name,
      kind: decl.kind,
      startLine: previousDecoratorStart(lines, decl.startLine),
      endLine,
    });

    if (decl.kind === "class") {
      classStack.push({ indent: decl.indent, name: decl.name, endLine });
    }
  }

  return defs;
}

function findGoBlockEnd(lines: string[], startLine: number): number {
  let depth = 0;
  let sawBrace = false;
  let inBlockComment = false;

  for (let lineNumber = startLine; lineNumber <= lines.length; lineNumber++) {
    const raw = lines[lineNumber - 1] ?? "";
    let inString: '"' | "'" | "`" | null = null;

    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inString) {
        if (ch === inString && raw[i - 1] !== "\\") inString = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        inString = ch;
        continue;
      }
      if (ch === "{") {
        depth++;
        sawBrace = true;
      } else if (ch === "}") {
        depth--;
        if (sawBrace && depth <= 0) return lineNumber;
      }
    }

    if (!sawBrace && raw.trim().endsWith(")")) return lineNumber;
  }

  return lines.length;
}

function collectGoDefs(lines: string[]): StructuralChunkDef[] {
  const defs: StructuralChunkDef[] = [];

  for (let lineNumber = 1; lineNumber <= lines.length; lineNumber++) {
    const raw = lines[lineNumber - 1] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//")) continue;

    const funcMatch = trimmed.match(
      /^func\s*(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
    );
    if (funcMatch) {
      defs.push({
        name: funcMatch[1],
        kind: "function",
        startLine: lineNumber,
        endLine: findGoBlockEnd(lines, lineNumber),
      });
      continue;
    }

    const typeMatch = trimmed.match(
      /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/
    );
    if (typeMatch) {
      defs.push({
        name: typeMatch[1],
        kind: "class",
        startLine: lineNumber,
        endLine: findGoBlockEnd(lines, lineNumber),
      });
    }
  }

  return defs;
}

function collectJavaDefs(lines: string[]): StructuralChunkDef[] {
  const defs: StructuralChunkDef[] = [];
  const classStack: Array<{ name: string; bodyDepth: number }> = [];
  let braceDepth = 0;

  for (let lineNumber = 1; lineNumber <= lines.length; lineNumber++) {
    const raw = lines[lineNumber - 1] ?? "";
    const trimmed = raw.trim();
    const currentDepth = braceDepth;

    const classMatch = trimmed.match(
      /^(?:public|protected|private|abstract|final|static|\s)*\b(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b/
    );
    if (classMatch && currentDepth <= 1) {
      const endLine = findGoBlockEnd(lines, lineNumber);
      defs.push({
        name: classMatch[2],
        kind: "class",
        startLine: lineNumber,
        endLine,
      });
      classStack.push({ name: classMatch[2], bodyDepth: currentDepth + 1 });
    } else if (
      classStack.length &&
      currentDepth === classStack[classStack.length - 1].bodyDepth &&
      /\)\s*(?:throws\s+[^{]+)?\s*\{?\s*$/.test(trimmed) &&
      !/^(if|for|while|switch|catch|do|try|synchronized)\b/.test(trimmed)
    ) {
      const methodMatch = trimmed.match(
        /([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{}()]*\)\s*(?:throws\s+[^{]+)?\s*\{?\s*$/
      );
      if (methodMatch) {
        const methodName = methodMatch[1];
        if (!["if", "for", "while", "switch", "catch", "return", "new"].includes(methodName)) {
          defs.push({
            name: `${classStack[classStack.length - 1].name}.${methodName}`,
            kind: "function",
            startLine: lineNumber,
            endLine: findGoBlockEnd(lines, lineNumber),
          });
        }
      }
    }

    for (const ch of raw) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth--;
    }

    while (classStack.length && braceDepth < classStack[classStack.length - 1].bodyDepth) {
      classStack.pop();
    }
  }

  return defs;
}

function chunkPythonCode(code: string, relPath: string): CodeChunk[] {
  return buildStructuralChunks(code, relPath, collectPythonDefs(normalizeLines(code)));
}

function chunkGoCode(code: string, relPath: string): CodeChunk[] {
  return buildStructuralChunks(code, relPath, collectGoDefs(normalizeLines(code)));
}

function chunkJavaCode(code: string, relPath: string): CodeChunk[] {
  return buildStructuralChunks(code, relPath, collectJavaDefs(normalizeLines(code)));
}

/**
 * Parse one file into chunks. JS/TS files keep AST-based function/class/module
 * extraction; everything else falls back to bounded text chunks so common
 * languages, manifests, and docs can still be indexed effectively.
 */
export function chunkCode(code: string, relPath: string): CodeChunk[] {
  if (isJsTsLike(relPath)) return chunkJsTsCode(code, relPath);
  if (isPythonLike(relPath)) return chunkPythonCode(code, relPath);
  if (isGoLike(relPath)) return chunkGoCode(code, relPath);
  if (isJavaLike(relPath)) return chunkJavaCode(code, relPath);
  return chunkGenericText(code, relPath);
}

/** Read a file from disk and chunk it. `relPath` defaults to the basename. */
export function chunkFile(absPath: string, relPath?: string): CodeChunk[] {
  const code = fs.readFileSync(absPath, "utf8");
  return chunkCode(code, relPath ?? path.basename(absPath));
}

// --- Manual test runner: `npx tsx src/indexer/chunker.ts <file> [--code] ------
if (require.main === module) {
  const target = process.argv[2];
  const showCode = process.argv.includes("--code");
  if (!target) {
    console.error("usage: tsx src/indexer/chunker.ts <file> [--code]");
    process.exit(1);
  }
  const chunks = chunkFile(path.resolve(target), target);
  console.log(`\n${chunks.length} chunks in ${target}\n`);
  for (const c of chunks) {
    const flag = c.lineCount > LARGE_CHUNK_LINES ? "  ⚠ LARGE" : "";
    const exp = c.exported ? "export " : "";
    console.log(
      `[${c.kind}] ${exp}${c.name}  (lines ${c.startLine}-${c.endLine}, ${c.lineCount} loc)${flag}`
    );
    if (showCode) {
      console.log("----------------------------------------");
      console.log(c.code);
      console.log("----------------------------------------\n");
    }
  }
}
