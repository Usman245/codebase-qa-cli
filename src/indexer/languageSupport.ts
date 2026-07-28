import path from "path";

export const JS_TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

export const COMMON_CODE_EXTENSIONS = [
  ...JS_TS_EXTENSIONS,
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".php",
  ".rb",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".cxx",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".html",
  ".css",
  ".scss",
  ".sass",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".md",
] as const;

export const COMMON_SOURCE_FILENAMES = [
  "dockerfile",
  ".env",
  ".env.example",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "makefile",
  "jenkinsfile",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "requirements.txt",
  "pyproject.toml",
  "poetry.lock",
  "pipfile",
  "pipfile.lock",
  "go.mod",
  "go.sum",
  "cargo.toml",
  "cargo.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gemfile",
  "gemfile.lock",
  "composer.json",
  "composer.lock",
  "podfile",
  "podfile.lock",
] as const;

export const DEFAULT_SOURCE_EXTENSIONS = [...COMMON_CODE_EXTENSIONS];
export const DEFAULT_SOURCE_FILENAMES = [...COMMON_SOURCE_FILENAMES];

export function normalizeExtensions(exts: string[]): string[] {
  return exts.map((e) => {
    const lower = e.toLowerCase();
    return lower.startsWith(".") ? lower : `.${lower}`;
  });
}

export function normalizeFilenames(names: string[]): string[] {
  return names.map((name) => name.toLowerCase());
}

export function isJsTsLike(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase();
  return JS_TS_EXTENSIONS.includes(ext as (typeof JS_TS_EXTENSIONS)[number]);
}

export function isPythonLike(relPath: string): boolean {
  return path.extname(relPath).toLowerCase() === ".py";
}

export function isGoLike(relPath: string): boolean {
  return path.extname(relPath).toLowerCase() === ".go";
}

export function isJavaLike(relPath: string): boolean {
  return path.extname(relPath).toLowerCase() === ".java";
}

export function matchesIndexedFile(
  relPath: string,
  extensions: readonly string[],
  exactFilenames: readonly string[]
): boolean {
  const base = path.basename(relPath).toLowerCase();
  const ext = path.extname(base).toLowerCase();
  return exactFilenames.includes(base) || (ext !== "" && extensions.includes(ext));
}
