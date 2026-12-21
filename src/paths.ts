import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function getHomeDir(): string {
  return process.env.SKILLCTL_HOME || os.homedir();
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") {
    return getHomeDir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(getHomeDir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

export function getConfigDir(): string {
  return (
    process.env.SKILLCTL_CONFIG_DIR ||
    path.join(getHomeDir(), ".config", "skillctl")
  );
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), "config.json");
}

export function getTempSkillsRootDir(): string {
  return path.join(getConfigDir(), "temp");
}

export function getProjectTempSkillsDir(projectDir: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(path.resolve(projectDir))
    .digest("hex")
    .slice(0, 12);
  return path.join(getTempSkillsRootDir(), hash);
}

export function getDefaultLibraryPath(): string {
  return path.join(getHomeDir(), "dotfiles", "agent-skills");
}

export function getGlobalAgentsSkillsDir(): string {
  return path.join(getHomeDir(), ".agents", "skills");
}

export function getGlobalClaudeSkillsDir(): string {
  return path.join(getHomeDir(), ".claude", "skills");
}

export function getGlobalAntigravitySkillsDir(): string {
  return path.join(getHomeDir(), ".gemini", "config", "skills");
}

export function getGlobalCursorSkillsDir(): string {
  return path.join(getHomeDir(), ".cursor", "skills");
}

export function getRaycastSkillsDir(): string {
  return path.join(getHomeDir(), ".config", "raycast", "skills");
}

export function getProjectAgentsSkillsDir(projectDir: string): string {
  return path.join(projectDir, ".agents", "skills");
}

export function getProjectClaudeSkillsDir(projectDir: string): string {
  return path.join(projectDir, ".claude", "skills");
}

export function getProjectCursorSkillsDir(projectDir: string): string {
  return path.join(projectDir, ".cursor", "skills");
}

export function getProjectManifestPath(projectDir: string): string {
  return path.join(projectDir, ".skillctl.json");
}

export function getProjectLocalManifestPath(projectDir: string): string {
  return path.join(projectDir, ".skillctl.local.json");
}

export function getLibrarySkillsDir(libraryPath: string): string {
  return path.join(expandHome(libraryPath), "skills");
}

export function getDefaultPrivateLibraryPath(libraryPath: string): string {
  return path.join(path.dirname(expandHome(libraryPath)), "private-skills");
}

export function getPrivateLibraryPath(config: {
  libraryPath: string;
  privateLibraryPath?: string;
}): string {
  return config.privateLibraryPath
    ? expandHome(config.privateLibraryPath)
    : getDefaultPrivateLibraryPath(config.libraryPath);
}

export function getLibraryIndexPath(libraryPath: string): string {
  return path.join(expandHome(libraryPath), "index.yaml");
}

const UNSAFE_NAME_RE = /[/\\\0]|\.\.|[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

export function isSafeSkillSegment(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (name.startsWith(".")) return false;
  if (UNSAFE_NAME_RE.test(name)) return false;
  return path.basename(name) === name;
}

export function resolveSafeChildPath(baseDir: string, childName: string): string {
  if (!isSafeSkillSegment(childName)) {
    throw new Error(
      `Unsafe skill name "${childName}": path separators, "..", or leading dots are not allowed.`,
    );
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedChild = path.resolve(resolvedBase, childName);
  if (!resolvedChild.startsWith(resolvedBase + path.sep)) {
    throw new Error(
      `Unsafe skill path "${childName}": resolves outside "${resolvedBase}".`,
    );
  }
  return resolvedChild;
}

/**
 * Resolve the target project directory for project-scoped commands.
 * - If `explicitDir` is given, returns `path.resolve(explicitDir)`.
 * - Otherwise walks upward from `cwd` (stopping at `getHomeDir()` or filesystem root):
 *   1. Returns the nearest directory containing `.skillctl.json` or `.skillctl.local.json`.
 *   2. Otherwise returns the nearest directory containing `.git` (excluding `getHomeDir()` itself).
 *   3. Otherwise falls back to `cwd`.
 */
export async function resolveProjectDir(
  explicitDir?: string,
  cwd: string = process.cwd(),
): Promise<string> {
  if (explicitDir) {
    return path.resolve(explicitDir);
  }

  const startDir = path.resolve(cwd);
  const homeDir = path.resolve(getHomeDir());
  let current = startDir;
  let nearestGitRoot: string | null = null;

  while (true) {
    const isHome = current === homeDir;

    if (
      (await exists(getProjectManifestPath(current))) ||
      (await exists(getProjectLocalManifestPath(current)))
    ) {
      return current;
    }

    if (!isHome && !nearestGitRoot && (await exists(path.join(current, ".git")))) {
      nearestGitRoot = current;
    }

    const parent = path.dirname(current);
    if (isHome || parent === current) {
      break;
    }
    current = parent;
  }

  return nearestGitRoot ?? startDir;
}
