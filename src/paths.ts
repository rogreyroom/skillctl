import os from "node:os";
import path from "node:path";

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

const UNSAFE_NAME_RE = /[/\\\0]|\.\./;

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
