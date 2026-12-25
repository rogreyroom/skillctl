import crypto from "node:crypto";
import fsSync from "node:fs";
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
  const envHome = process.env.SKILLCTL_HOME?.trim();
  return envHome ? path.resolve(envHome) : os.homedir();
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") {
    return getHomeDir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(getHomeDir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

/**
 * Normalize a filesystem path for cross-platform equality and containment checks:
 * strips Windows extended-length prefixes (`\\?\` and `\\?\UNC\`), resolves, removes
 * trailing separators (except filesystem roots), and lowercases on win32.
 */
export function normalizePathForCompare(p: string): string {
  let cleaned = p;
  if (process.platform === "win32") {
    if (/^\\\\\?\\UNC\\/i.test(cleaned)) {
      cleaned = "\\\\" + cleaned.slice(8);
    } else if (cleaned.startsWith("\\\\?\\")) {
      cleaned = cleaned.slice(4);
    }
  }
  let resolved = path.resolve(cleaned);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && resolved.endsWith(path.sep)) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function pathsEqual(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

export function isPathInside(child: string, parent: string): boolean {
  const normChild = normalizePathForCompare(child);
  const normParent = normalizePathForCompare(parent);
  if (normChild === normParent) return false;
  const prefix = normParent.endsWith(path.sep) ? normParent : normParent + path.sep;
  return normChild.startsWith(prefix);
}

export function realpathSyncCanonical(targetPath: string): string {
  if (fsSync.realpathSync.native) {
    try {
      return fsSync.realpathSync.native(targetPath);
    } catch {
      // Fall back to JS realpathSync on virtual/mapped drives where
      // GetFinalPathNameByHandleW may fail even when the path exists.
    }
  }
  return fsSync.realpathSync(targetPath);
}

export async function resolvePathThroughExistingAncestor(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const missingParts: string[] = [];
  while (true) {
    try {
      const real = await fs.realpath(current);
      return missingParts.length > 0 ? path.join(real, ...missingParts.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      missingParts.push(path.basename(current));
      current = parent;
    }
  }
}

export function resolvePathThroughExistingAncestorSync(targetPath: string): string {
  let current = path.resolve(targetPath);
  const missingParts: string[] = [];
  while (true) {
    try {
      const real = realpathSyncCanonical(current);
      return missingParts.length > 0 ? path.join(real, ...missingParts.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      missingParts.push(path.basename(current));
      current = parent;
    }
  }
}

export function isHomeDirectory(dirPath: string): boolean {
  const homeDir = getHomeDir();
  if (pathsEqual(dirPath, homeDir)) return true;
  const realTarget = resolvePathThroughExistingAncestorSync(dirPath);
  const realHome = resolvePathThroughExistingAncestorSync(homeDir);
  return pathsEqual(realTarget, realHome);
}

/**
 * Write UTF-8 text atomically via a unique sibling temporary file + rename so
 * crashes or concurrent runs cannot truncate config, index, or manifest files.
 * Refuses symlink destinations by default; pass `{ followSymlinks: true }` only
 * for trusted user dotfiles (`config.json`, `index.yaml`). Preserves existing
 * file permissions (e.g. `0o600`).
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  options?: { followSymlinks?: boolean; mode?: number },
): Promise<void> {
  const followSymlinks = options?.followSymlinks === true;
  let targetPath = path.resolve(filePath);
  let existingMode: number | undefined;
  try {
    const lstat = await fs.lstat(targetPath);
    if (lstat.isSymbolicLink()) {
      if (!followSymlinks) {
        throw new Error(`Refusing to write through symlink "${filePath}".`);
      }
      try {
        targetPath = await fs.realpath(targetPath);
      } catch {
        // Broken symlink: write to the raw link target if resolvable, else fall back to targetPath
        const linkDest = await fs.readlink(targetPath);
        targetPath = path.resolve(path.dirname(targetPath), linkDest);
      }
    }
    try {
      const targetStat = await fs.stat(targetPath);
      if (targetStat.isFile()) {
        existingMode = targetStat.mode & 0o777;
      }
    } catch {
      // target does not exist yet
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const fileMode = existingMode ?? options?.mode;
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.skillctl-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    await fs.writeFile(tmpPath, content, {
      encoding: "utf8",
      ...(fileMode !== undefined ? { mode: fileMode } : {}),
    });
    if (fileMode !== undefined && process.platform !== "win32") {
      await fs.chmod(tmpPath, fileMode).catch(() => {});
    }
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

const SENSITIVE_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "private_token",
  "api_key",
  "apikey",
  "password",
  "secret",
  "auth",
  "sig",
]);

function redactParsedUrl(u: URL): boolean {
  let changed = false;
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    changed = true;
  }
  for (const key of [...u.searchParams.keys()]) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      u.searchParams.set(key, "REDACTED");
      changed = true;
    }
  }
  return changed;
}

/**
 * Strip embedded userinfo credentials (e.g. `https://user:token@github.com/...`)
 * and sensitive query parameters (`?token=...`) from URLs before persisting or logging them.
 */
export function redactUrlCredentials(input: string): string {
  const trimmed = input.trim();
  try {
    const u = new URL(trimmed);
    return redactParsedUrl(u) ? u.toString() : trimmed;
  } catch {
    // Redact inline URLs inside arbitrary error/log strings, handling `@` inside passwords
    return input.replace(/\b(?:https?|git|ssh):\/\/[^\s"'<>]+/gi, (match) => {
      try {
        const u = new URL(match);
        return redactParsedUrl(u) ? u.toString() : match;
      } catch {
        return match.replace(/^((?:https?|git|ssh):\/\/)(?:[^\s/@?#]|@(?=[^/\s?#]*@))+@/i, "$1");
      }
    });
  }
}

export function getConfigDir(): string {
  const envCfg = process.env.SKILLCTL_CONFIG_DIR?.trim();
  return envCfg ? expandHome(envCfg) : path.join(getHomeDir(), ".config", "skillctl");
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), "config.json");
}

export function getTempSkillsRootDir(): string {
  return path.join(getConfigDir(), "temp");
}

export function getBackupsRootDir(): string {
  return path.join(getConfigDir(), "backups");
}

export function getSkillBackupsDir(skillName: string): string {
  return resolveSafeChildPath(getBackupsRootDir(), skillName);
}

export function getProjectTempSkillsDir(projectDir: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(normalizePathForCompare(projectDir))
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

export function getGlobalCodexSkillsDir(): string {
  return path.join(getHomeDir(), ".codex", "skills");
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

const UNSAFE_NAME_RE = /[/\\\0:<>"|?*]|\.\.|[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*\.|$)/i;
const FORBIDDEN_SEGMENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeSkillSegment(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (FORBIDDEN_SEGMENT_KEYS.has(name)) return false;
  if (name.startsWith(".") || name.endsWith(".") || name.endsWith(" ")) {
    return false;
  }
  if (UNSAFE_NAME_RE.test(name)) return false;
  if (WINDOWS_RESERVED_NAME_RE.test(name)) return false;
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
  if (!isPathInside(resolvedChild, resolvedBase)) {
    throw new Error(`Unsafe skill path "${childName}": resolves outside "${resolvedBase}".`);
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
  let current = startDir;
  let nearestGitRoot: string | null = null;

  while (true) {
    const isHome = isHomeDirectory(current);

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

/**
 * Resolve a monorepo workspace directory safely inside the enclosing project root.
 * Rejects absolute paths, path traversal (`..`), `.git`, NUL bytes, non-existent
 * directories, and symlinked directories escaping the project root.
 */
export async function resolveWorkspaceProjectDir(
  explicitDir: string | undefined,
  workspaceRelPath: string,
  cwd: string = process.cwd(),
): Promise<{ rootDir: string; workspaceDir: string; workspaceRel: string }> {
  const rootDir = await resolveProjectDir(explicitDir, cwd);
  const cleaned = workspaceRelPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

  if (
    !cleaned ||
    path.isAbsolute(cleaned) ||
    cleaned.startsWith("/") ||
    /^[a-zA-Z]:/.test(cleaned)
  ) {
    throw new Error(
      `Invalid --workspace path "${workspaceRelPath}": must be a relative path inside the repository.`,
    );
  }
  const RESERVED_WORKSPACE_SEGMENTS = new Set([".", "..", ".git", ".agents", ".claude", ".cursor"]);
  const segments = cleaned.split("/").filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((seg) => {
      const lowerTrimmed = seg.toLowerCase().replace(/[. ]+$/, "");
      return (
        RESERVED_WORKSPACE_SEGMENTS.has(seg.toLowerCase()) ||
        RESERVED_WORKSPACE_SEGMENTS.has(lowerTrimmed) ||
        seg.endsWith(".") ||
        seg.endsWith(" ") ||
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f]/.test(seg)
      );
    })
  ) {
    throw new Error(
      `Invalid --workspace path "${workspaceRelPath}": traversal segments, control characters, and reserved agent/git directories are not allowed.`,
    );
  }

  const normalizedRel = segments.join("/");
  const candidate = path.resolve(rootDir, normalizedRel);
  if (!isPathInside(candidate, rootDir)) {
    throw new Error(
      `Invalid --workspace path "${workspaceRelPath}": resolves outside project root.`,
    );
  }

  // Verify no intermediate segment or leaf is a symlink escaping rootDir
  let current = rootDir;
  for (const seg of segments) {
    current = path.join(current, seg);
    let st;
    try {
      st = await fs.lstat(current);
    } catch {
      throw new Error(`Workspace directory "${normalizedRel}" does not exist under "${rootDir}".`);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(
        `Workspace path "${normalizedRel}" must be a real directory (symlinks and files are not allowed).`,
      );
    }
  }

  const [realRoot, realWs] = await Promise.all([fs.realpath(rootDir), fs.realpath(candidate)]);
  if (!isPathInside(realWs, realRoot)) {
    throw new Error(`Workspace path "${normalizedRel}" resolves outside project root.`);
  }

  return { rootDir, workspaceDir: candidate, workspaceRel: normalizedRel };
}
