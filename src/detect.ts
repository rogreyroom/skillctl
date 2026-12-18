import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { isSafeSkillSegment } from "./paths.js";
import type { DetectionMatch, LibraryIndex } from "./types.js";

export interface PackageBundledSkill {
  name: string;
  packageName: string;
  sourcePath: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".agents",
  ".claude",
  ".cursor",
  ".next",
  ".nuxt",
  ".output",
  "dist",
  "build",
]);

function extractPackageDeps(pkg: Record<string, unknown>, target: Set<string>): void {
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const group = pkg[field];
    if (group && typeof group === "object") {
      for (const dep of Object.keys(group as Record<string, unknown>)) {
        target.add(dep);
      }
    }
  }
}

async function expandWorkspacePattern(
  baseDir: string,
  segments: string[],
  out: Set<string>,
  depth = 0,
): Promise<void> {
  if (depth > 3) return;
  if (segments.length === 0) {
    try {
      const stat = await fs.stat(baseDir);
      if (stat.isDirectory()) {
        out.add(path.resolve(baseDir));
      }
    } catch {
      // ignore missing path
    }
    return;
  }

  const [head, ...rest] = segments;
  if (!head || head === ".") {
    await expandWorkspacePattern(baseDir, rest, out, depth);
    return;
  }
  if (head === "..") {
    return;
  }

  if (head === "**") {
    // Match zero levels and one/two nested levels
    await expandWorkspacePattern(baseDir, rest, out, depth + 1);
    let entries;
    try {
      entries = await fs.readdir(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const nextDir = path.join(baseDir, entry.name);
      await expandWorkspacePattern(nextDir, rest, out, depth + 1);
      await expandWorkspacePattern(nextDir, segments, out, depth + 1);
    }
    return;
  }

  if (!head.includes("*")) {
    await expandWorkspacePattern(path.join(baseDir, head), rest, out, depth + 1);
    return;
  }

  let entries;
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    if (fileMatchesPattern(entry.name, head)) {
      await expandWorkspacePattern(
        path.join(baseDir, entry.name),
        rest,
        out,
        depth + 1,
      );
    }
  }
}

/**
 * Discover monorepo workspace directories from pnpm-workspace.yaml and
 * package.json#workspaces (array or { packages: [...] }).
 */
export async function discoverWorkspaceDirs(
  projectDir: string,
): Promise<string[]> {
  const rootDir = path.resolve(projectDir);
  const rawPatterns: string[] = [];

  // 1. pnpm-workspace.yaml
  try {
    const raw = await fs.readFile(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "utf8",
    );
    const parsed = YAML.parse(raw) as { packages?: unknown } | null;
    if (parsed && Array.isArray(parsed.packages)) {
      for (const item of parsed.packages) {
        if (typeof item === "string" && item.trim()) {
          rawPatterns.push(item.trim());
        }
      }
    }
  } catch {
    // no pnpm-workspace.yaml or unreadable
  }

  // 2. package.json#workspaces
  const pkg = await readJsonSafe(path.join(rootDir, "package.json"));
  if (pkg?.workspaces) {
    const ws = pkg.workspaces;
    const list = Array.isArray(ws)
      ? ws
      : typeof ws === "object" &&
          ws !== null &&
          Array.isArray((ws as { packages?: unknown }).packages)
        ? (ws as { packages: unknown[] }).packages
        : [];
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        rawPatterns.push(item.trim());
      }
    }
  }

  if (rawPatterns.length === 0) return [];

  const included = new Set<string>();
  const excluded = new Set<string>();

  for (const rawPattern of rawPatterns) {
    const isNegated = rawPattern.startsWith("!");
    const cleaned = (isNegated ? rawPattern.slice(1) : rawPattern)
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!cleaned) continue;
    const segments = cleaned.split("/").filter(Boolean);
    await expandWorkspacePattern(
      rootDir,
      segments,
      isNegated ? excluded : included,
    );
  }

  const results: string[] = [];
  for (const dir of included) {
    if (dir === rootDir) continue;
    if (!dir.startsWith(rootDir + path.sep)) continue;
    if (excluded.has(dir)) continue;
    results.push(dir);
  }

  return results.sort();
}

export async function discoverPackageSkills(
  projectDir: string,
): Promise<PackageBundledSkill[]> {
  const workspaceDirs = await discoverWorkspaceDirs(projectDir);
  const dirsToCheck = [projectDir, ...workspaceDirs];
  const found = new Map<string, PackageBundledSkill>();

  for (const dir of dirsToCheck) {
    const pkg = await readJsonSafe(path.join(dir, "package.json"));
    if (!pkg) continue;

    const depNames = new Set<string>();
    extractPackageDeps(pkg, depNames);

    const nodeModulesRoots = [
      path.join(dir, "node_modules"),
      ...(dir !== projectDir ? [path.join(projectDir, "node_modules")] : []),
    ];

    for (const dep of [...depNames].sort()) {
      for (const nodeModulesDir of nodeModulesRoots) {
        const pkgRoot = path.join(nodeModulesDir, ...dep.split("/"));
        const candidateRoots = [
          path.join(pkgRoot, "skills"),
          path.join(pkgRoot, ".agents", "skills"),
        ];

        for (const root of candidateRoots) {
          let entries;
          try {
            entries = await fs.readdir(root, { withFileTypes: true });
          } catch {
            continue;
          }

          for (const entry of entries) {
            if (!isSafeSkillSegment(entry.name)) continue;
            const skillDir = path.join(root, entry.name);
            try {
              const stat = await fs.stat(skillDir);
              if (!stat.isDirectory()) continue;
              await fs.access(path.join(skillDir, "SKILL.md"));
            } catch {
              continue;
            }
            if (!found.has(entry.name)) {
              found.set(entry.name, {
                name: entry.name,
                packageName: dep,
                sourcePath: skillDir,
              });
            }
          }
        }
      }
    }
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface ProjectFacts {
  deps: Set<string>;
  files: Set<string>;
  workspaces: string[];
}

async function readJsonSafe(
  filePath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function scanSingleDirFacts(
  dir: string,
  deps: Set<string>,
  files: Set<string>,
): Promise<void> {
  const localFiles = new Set<string>();
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      files.add(entry.name);
      localFiles.add(entry.name);
    }
  } catch {
    return;
  }

  // package.json dependencies
  const pkg = await readJsonSafe(path.join(dir, "package.json"));
  if (pkg) {
    extractPackageDeps(pkg, deps);
  }

  // composer.json dependencies (PHP / Laravel)
  const composer = await readJsonSafe(path.join(dir, "composer.json"));
  if (composer) {
    for (const field of ["require", "require-dev"]) {
      const group = composer[field];
      if (group && typeof group === "object") {
        for (const dep of Object.keys(group as Record<string, unknown>)) {
          deps.add(dep);
        }
      }
    }
  }

  // pyproject.toml (best-effort package name extraction)
  if (localFiles.has("pyproject.toml")) {
    try {
      const raw = await fs.readFile(path.join(dir, "pyproject.toml"), "utf8");
      const matches = raw.matchAll(/["']([a-zA-Z0-9_.-]+)(?:[><=!~;[\s"'])/g);
      for (const m of matches) {
        if (m[1]) deps.add(m[1].toLowerCase());
      }
    } catch {
      // ignore
    }
  }

  // Cargo.toml (best-effort crate name extraction)
  if (localFiles.has("Cargo.toml")) {
    try {
      const raw = await fs.readFile(path.join(dir, "Cargo.toml"), "utf8");
      let inDeps = false;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
          inDeps = /dependencies\]/i.test(trimmed);
          continue;
        }
        if (inDeps && trimmed && !trimmed.startsWith("#")) {
          const eq = trimmed.indexOf("=");
          if (eq > 0) {
            deps.add(trimmed.slice(0, eq).trim());
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // go.mod (Go module dependencies)
  if (localFiles.has("go.mod")) {
    try {
      const raw = await fs.readFile(path.join(dir, "go.mod"), "utf8");
      let inRequireBlock = false;
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.replace(/\/\/.*$/, "").trim();
        if (!trimmed) continue;
        if (/^require\s*\($/.test(trimmed)) {
          inRequireBlock = true;
          continue;
        }
        if (inRequireBlock && trimmed === ")") {
          inRequireBlock = false;
          continue;
        }
        if (inRequireBlock) {
          const mod = trimmed.split(/\s+/)[0];
          if (mod) deps.add(mod);
        } else if (trimmed.startsWith("require ")) {
          const mod = trimmed.slice("require ".length).trim().split(/\s+/)[0];
          if (mod && mod !== "(") deps.add(mod);
        }
      }
    } catch {
      // ignore
    }
  }

  // Gemfile (Ruby / Rails gems)
  if (localFiles.has("Gemfile")) {
    try {
      const raw = await fs.readFile(path.join(dir, "Gemfile"), "utf8");
      const matches = raw.matchAll(/^\s*gem\s+["']([a-zA-Z0-9_.-]+)["']/gm);
      for (const m of matches) {
        if (m[1]) deps.add(m[1]);
      }
    } catch {
      // ignore
    }
  }

  // pubspec.yaml (Flutter / Dart packages)
  if (localFiles.has("pubspec.yaml")) {
    try {
      const raw = await fs.readFile(path.join(dir, "pubspec.yaml"), "utf8");
      const parsed = YAML.parse(raw) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object") {
        for (const field of ["dependencies", "dev_dependencies"]) {
          const group = parsed[field];
          if (group && typeof group === "object" && !Array.isArray(group)) {
            for (const dep of Object.keys(group as Record<string, unknown>)) {
              deps.add(dep);
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Package.swift (Swift Package Manager dependencies)
  if (localFiles.has("Package.swift")) {
    try {
      const raw = await fs.readFile(path.join(dir, "Package.swift"), "utf8");
      const urlMatches = raw.matchAll(
        /\.package\s*\([^)]*url:\s*"[^"]*\/([A-Za-z0-9_.-]+?)(?:\.git)?"/g,
      );
      for (const m of urlMatches) {
        if (m[1]) deps.add(m[1]);
      }
    } catch {
      // ignore
    }
  }
}

export async function scanProjectFacts(
  projectDir: string,
): Promise<ProjectFacts> {
  const deps = new Set<string>();
  const files = new Set<string>();

  await scanSingleDirFacts(projectDir, deps, files);
  const workspaces = await discoverWorkspaceDirs(projectDir);
  for (const wsDir of workspaces) {
    await scanSingleDirFacts(wsDir, deps, files);
  }

  return { deps, files, workspaces };
}

function fileMatchesPattern(fileName: string, pattern: string): boolean {
  if (!pattern.includes("*")) {
    return fileName === pattern;
  }
  // Linear-time wildcard matcher (ReDoS-safe even on patterns with multiple `*`)
  let fi = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (fi < fileName.length) {
    if (pi < pattern.length && pattern[pi] === fileName[fi]) {
      fi++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = fi;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      fi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi++;
  }
  return pi === pattern.length;
}

async function projectHasFilePattern(
  searchDirs: string[],
  topLevelFiles: Set<string>,
  pattern: string,
): Promise<string | null> {
  // Nested path like .github/workflows or src/app.vue
  if (pattern.includes("/")) {
    for (const dir of searchDirs) {
      try {
        await fs.access(path.join(dir, pattern));
        return pattern;
      } catch {
        continue;
      }
    }
    return null;
  }

  for (const file of topLevelFiles) {
    if (fileMatchesPattern(file, pattern)) {
      return file;
    }
  }
  return null;
}

export async function detectProjectSkills(
  projectDir: string,
  index: LibraryIndex,
  availableSkillNames: Set<string>,
): Promise<DetectionMatch[]> {
  const facts = await scanProjectFacts(projectDir);
  const searchDirs = [projectDir, ...facts.workspaces];
  const matches: DetectionMatch[] = [];

  for (const [skillName, entry] of Object.entries(index.skills)) {
    if (!availableSkillNames.has(skillName)) continue;
    const rule = entry.match;
    if (!rule) continue;

    const reasons: string[] = [];

    for (const dep of rule.deps ?? []) {
      if (facts.deps.has(dep)) {
        reasons.push(`dep "${dep}"`);
      }
    }

    for (const filePattern of rule.files ?? []) {
      const matched = await projectHasFilePattern(
        searchDirs,
        facts.files,
        filePattern,
      );
      if (matched) {
        reasons.push(`file "${matched}"`);
      }
    }

    if (reasons.length > 0) {
      matches.push({ skill: skillName, reasons });
    }
  }

  return matches.sort((a, b) => a.skill.localeCompare(b.skill));
}
