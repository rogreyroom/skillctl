import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "./config.js";
import { discoverPackageSkills } from "./detect.js";
import {
  computeDirHash,
  copySkillDir,
  loadLibraryIndex,
  resolveSkillSourceDir,
} from "./library.js";
import {
  expandHome,
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectLocalManifestPath,
  getProjectTempSkillsDir,
  getRaycastSkillsDir,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  normalizePathForCompare,
  pathsEqual,
  resolvePathThroughExistingAncestor,
  resolveSafeChildPath,
  writeFileAtomic,
} from "./paths.js";
import type { AppConfig, GitIgnoreTarget, LibraryIndex, ProjectManifest } from "./types.js";

export { copySkillDir };

const GIT_EXCLUDE_START = "# >>> skillctl managed >>>";
const GIT_EXCLUDE_END = "# <<< skillctl managed <<<";
const PRIVATE_IGNORE_START = "# >>> skillctl private >>>";
const PRIVATE_IGNORE_END = "# <<< skillctl private <<<";

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export async function isSymlinkToLibrary(
  entryPath: string,
  librarySkillsDir: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(entryPath);
    if (!stat.isSymbolicLink()) return false;
    const rawTarget = await fs.readlink(entryPath);
    const resolvedTarget = path.resolve(path.dirname(entryPath), rawTarget);
    const resolvedLib = path.resolve(librarySkillsDir);
    if (pathsEqual(resolvedTarget, resolvedLib) || isPathInside(resolvedTarget, resolvedLib)) {
      return true;
    }
    const [canonTarget, canonLib] = await Promise.all([
      resolvePathThroughExistingAncestor(resolvedTarget),
      resolvePathThroughExistingAncestor(resolvedLib),
    ]);
    return pathsEqual(canonTarget, canonLib) || isPathInside(canonTarget, canonLib);
  } catch {
    return false;
  }
}

export async function ensureRealDirectory(dirPath: string): Promise<void> {
  try {
    const stat = await fs.lstat(dirPath);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `"${dirPath}" is currently a symlink. Remove or migrate it first so skillctl can manage individual skill links inside it.`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(`"${dirPath}" exists and is not a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await fs.mkdir(dirPath, { recursive: true });
      return;
    }
    throw err;
  }
}

export const DIR_SYMLINK_TYPE: "junction" | "dir" =
  process.platform === "win32" ? "junction" : "dir";

export async function ensureSymlink(
  targetPath: string,
  linkPath: string,
  options?: { replaceRealDir?: boolean },
): Promise<"created" | "updated" | "unchanged"> {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  const resolvedTarget = path.resolve(targetPath);

  try {
    const stat = await fs.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      const existing = await fs.readlink(linkPath);
      const resolvedExisting = path.resolve(path.dirname(linkPath), existing);
      if (pathsEqual(resolvedExisting, resolvedTarget)) {
        return "unchanged";
      }
      const nonce = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      const tmpLink = path.join(
        path.dirname(linkPath),
        `.${path.basename(linkPath)}.skillctl-link-${nonce}`,
      );
      await fs.symlink(resolvedTarget, tmpLink, DIR_SYMLINK_TYPE);
      try {
        await fs.rename(tmpLink, linkPath);
        return "updated";
      } catch (renameErr) {
        await fs.rm(tmpLink, { recursive: true, force: true }).catch(() => {});
        // Fallback for Windows junctions (or cross-type link replacement) where rename over existing link may fail.
        // Re-verify linkPath is still a symlink so a concurrent swap to a real directory is never deleted.
        const currentStat = await fs.lstat(linkPath).catch(() => null);
        if (!currentStat?.isSymbolicLink()) {
          throw renameErr;
        }
        const bakLink = path.join(
          path.dirname(linkPath),
          `.${path.basename(linkPath)}.skillctl-bak-${nonce}`,
        );
        await fs.rename(linkPath, bakLink);
        try {
          await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
        } catch (symErr) {
          await fs.rename(bakLink, linkPath).catch(() => {});
          throw symErr;
        }
        try {
          await fs.unlink(bakLink);
        } catch {
          if (process.platform === "win32") {
            await fs.rmdir(bakLink).catch(() => {});
          }
        }
        return "updated";
      }
    }

    if (!options?.replaceRealDir) {
      throw new Error(
        `Refusing to replace non-symlink entry at "${linkPath}". Back up or remove it first, or re-run with --force.`,
      );
    }

    const nonce = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const bakPath = path.join(
      path.dirname(linkPath),
      `.${path.basename(linkPath)}.skillctl-bak-${nonce}`,
    );
    await fs.rename(linkPath, bakPath);
    try {
      await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
    } catch (symErr) {
      await fs.rename(bakPath, linkPath).catch(() => {});
      throw symErr;
    }
    await fs.rm(bakPath, { recursive: true, force: true }).catch(() => {});
    return "updated";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
      return "created";
    }
    throw err;
  }
}

export interface SyncProjectOptions {
  gitIgnore?: GitIgnoreTarget;
  fromPackages?: boolean;
  /** Overwrite locally drifted --copy skills and replace non-symlink directories. */
  force?: boolean;
  /** Scoped set of skill names whose non-symlink directory may be replaced by a symlink (without clobbering unrelated drifted copies). */
  replaceRealDirSkills?: Set<string>;
}

export interface MissingPrivateSkill {
  name: string;
  source?: string;
}

export interface SyncResult {
  linked: string[];
  copied: string[];
  fromPackages?: string[];
  removed: string[];
  missing: string[];
  missingPrivate?: MissingPrivateSkill[];
  skippedGlobal?: string[];
  skippedDrifted?: string[];
}

async function cleanupStaleLibraryLinks(
  targetDir: string,
  libraryRoots: string | string[],
  keepNames: Set<string>,
): Promise<string[]> {
  const roots = Array.isArray(libraryRoots) ? libraryRoots : [libraryRoots];
  const removed: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(targetDir, { withFileTypes: true });
  } catch {
    return removed;
  }

  for (const entry of entries) {
    if (keepNames.has(entry.name)) continue;
    const fullPath = path.join(targetDir, entry.name);
    for (const root of roots) {
      if (await isSymlinkToLibrary(fullPath, root)) {
        await fs.unlink(fullPath);
        removed.push(entry.name);
        break;
      }
    }
  }
  return removed;
}

export async function cleanupDroppedGlobalTargets(
  targetDirs: string[],
  cleanupRoots: string[],
): Promise<string[]> {
  const removed = new Set<string>();
  for (const dir of targetDirs) {
    let st;
    try {
      st = await fs.lstat(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const stale = await cleanupStaleLibraryLinks(dir, cleanupRoots, new Set());
    for (const s of stale) removed.add(s);
  }
  return [...removed].sort();
}

export async function syncGlobal(
  config: AppConfig,
  index: LibraryIndex,
  extraCleanupRoots: string[] = [],
): Promise<SyncResult> {
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const targetSet = new Set<string>([path.resolve(getGlobalAgentsSkillsDir())]);
  if (config.agents.claude) {
    targetSet.add(path.resolve(getGlobalClaudeSkillsDir()));
  }
  if (config.agents.antigravity) {
    targetSet.add(path.resolve(getGlobalAntigravitySkillsDir()));
  }
  for (const extra of config.extraTargets?.global ?? []) {
    if (extra.trim()) {
      targetSet.add(path.resolve(expandHome(extra.trim())));
    }
  }
  const targets = [...targetSet];

  const desired = new Set(index.global);
  const linked = new Set<string>();
  const removed = new Set<string>();
  const missing = new Set<string>();

  for (const targetDir of targets) {
    await ensureRealDirectory(targetDir);

    for (const skillName of desired) {
      if (!isSafeSkillSegment(skillName)) continue;
      const resolved = await resolveSkillSourceDir(config, skillName);
      if (!resolved) {
        missing.add(skillName);
        continue;
      }
      await ensureSymlink(resolved.dir, resolveSafeChildPath(targetDir, skillName));
      linked.add(skillName);
    }

    const keepNames = new Set([...desired].filter((s) => !missing.has(s)));
    const extraSkillRoots = (config.extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib));
    const stale = await cleanupStaleLibraryLinks(
      targetDir,
      [librarySkillsDir, privateLibraryDir, ...extraSkillRoots, ...extraCleanupRoots],
      keepNames,
    );
    for (const s of stale) removed.add(s);
  }

  return {
    linked: [...linked].sort(),
    copied: [],
    removed: [...removed].sort(),
    missing: [...missing].sort(),
  };
}

export interface GitRepoInfo {
  isWorktree: boolean;
  gitDir: string;
  commonGitDir: string;
  mainWorktreeDir: string;
}

export async function resolveGitInfo(projectDir: string): Promise<GitRepoInfo | null> {
  const dotGit = path.join(projectDir, ".git");
  let stat;
  try {
    stat = await fs.stat(dotGit);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    return {
      isWorktree: false,
      gitDir: dotGit,
      commonGitDir: dotGit,
      mainWorktreeDir: path.resolve(projectDir),
    };
  }

  if (stat.isFile()) {
    try {
      const content = await fs.readFile(dotGit, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match?.[1]) return null;
      const gitDir = path.resolve(projectDir, match[1].trim());
      let commonGitDir = gitDir;
      try {
        const commondirRaw = await fs.readFile(path.join(gitDir, "commondir"), "utf8");
        if (commondirRaw.trim()) {
          commonGitDir = path.resolve(gitDir, commondirRaw.trim());
        }
      } catch {
        // Not a linked worktree or no commondir file
      }
      const mainWorktreeDir =
        path.basename(commonGitDir) === ".git"
          ? path.dirname(commonGitDir)
          : path.resolve(projectDir);
      return {
        isWorktree: !pathsEqual(commonGitDir, gitDir),
        gitDir,
        commonGitDir,
        mainWorktreeDir,
      };
    } catch {
      return null;
    }
  }

  return null;
}

function stripManagedLines(
  existing: string,
  startMarker: string,
  endMarker: string,
): { base: string; hadBlock: boolean } {
  const lines = existing.split(/\r?\n/);
  const startLineIdx = lines.findIndex((l) => l.trim() === startMarker);
  const endLineIdx =
    startLineIdx === -1
      ? -1
      : lines.findIndex((l, idx) => idx > startLineIdx && l.trim() === endMarker);
  if (startLineIdx === -1 || endLineIdx === -1) {
    return { base: existing, hadBlock: false };
  }
  const before = lines.slice(0, startLineIdx).join("\n").trimEnd();
  const after = lines
    .slice(endLineIdx + 1)
    .join("\n")
    .replace(/^\r?\n/, "");
  const base = [before, after].filter(Boolean).join("\n");
  return { base, hadBlock: true };
}

async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${path.resolve(filePath)}.skillctl-lock`;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fh = await fs.open(lockPath, "wx");
      await fh.writeFile(`${process.pid}\n`, "utf8").catch(() => {});
      await fh.close().catch(() => {});
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        break;
      }
      try {
        const st = await fs.lstat(lockPath);
        if (Date.now() - st.mtimeMs > 10_000) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      await fs.unlink(lockPath).catch(() => {});
    }
  }
}

async function writeManagedIgnoreFile(
  filePath: string,
  patterns: string[],
  createIfEmpty = false,
  startMarker = GIT_EXCLUDE_START,
  endMarker = GIT_EXCLUDE_END,
): Promise<boolean> {
  return withFileLock(filePath, async () => {
    let existing = "";
    let fileExisted = false;
    try {
      existing = await fs.readFile(filePath, "utf8");
      fileExisted = true;
    } catch {
      existing = "";
    }

    const uniquePatterns = [...new Set(patterns)].sort();
    if (!fileExisted && uniquePatterns.length === 0 && !createIfEmpty) {
      return false;
    }

    const { base: strippedBase, hadBlock } = stripManagedLines(existing, startMarker, endMarker);

    // Never rewrite an existing file (e.g. tracked .gitignore) when no managed block exists and no patterns are added
    if (fileExisted && !hadBlock && uniquePatterns.length === 0) {
      return false;
    }

    const base = hadBlock ? strippedBase : existing.trimEnd();

    let nextContent = base;
    if (uniquePatterns.length > 0) {
      const block = [startMarker, ...uniquePatterns, endMarker].join("\n");
      nextContent = base ? `${base}\n\n${block}\n` : `${block}\n`;
    } else if (nextContent && !nextContent.endsWith("\n")) {
      nextContent += "\n";
    }

    if (fileExisted && nextContent === existing) {
      return false;
    }

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeFileAtomic(filePath, nextContent);
    return true;
  });
}

/**
 * Walk upward from `dirPath` to find an enclosing git repository root (if any),
 * stopping at the home directory boundary so we never accidentally touch parent repos.
 */
export async function findEnclosingGitRepo(
  dirPath: string,
): Promise<{ repoRoot: string; relPath: string } | null> {
  const resolvedTarget = path.resolve(dirPath);
  let current = path.dirname(resolvedTarget);

  while (true) {
    const info = await resolveGitInfo(current);
    if (info) {
      const rel = path.relative(current, resolvedTarget).split(path.sep).join("/");
      if (rel && !rel.startsWith("..")) {
        return { repoRoot: current, relPath: rel };
      }
      return null;
    }
    if (isHomeDirectory(current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * If `privateLibraryPath` sits inside a git repo (e.g. ~/dotfiles/private-skills),
 * ensure its directory is ignored in that repo's .gitignore so private/paid skills
 * are never committed or pushed by accident.
 */
export async function ensurePrivateLibraryIgnored(
  privateLibraryPath: string,
): Promise<{ repoRoot: string; pattern: string } | null> {
  const enclosing = await findEnclosingGitRepo(privateLibraryPath);
  if (!enclosing) return null;
  const pattern = `${enclosing.relPath.replace(/\/+$/, "")}/`;
  const gitignorePath = path.join(enclosing.repoRoot, ".gitignore");
  await writeManagedIgnoreFile(
    gitignorePath,
    [pattern],
    true,
    PRIVATE_IGNORE_START,
    PRIVATE_IGNORE_END,
  );
  return { repoRoot: enclosing.repoRoot, pattern };
}

export async function isPrivateLibraryGitIgnored(privateLibraryPath: string): Promise<{
  insideGitRepo: boolean;
  repoRoot?: string;
  pattern?: string;
  ignored: boolean;
}> {
  const enclosing = await findEnclosingGitRepo(privateLibraryPath);
  if (!enclosing) {
    return { insideGitRepo: false, ignored: true };
  }
  const relClean = enclosing.relPath.replace(/\/+$/, "");
  const pattern = `${relClean}/`;
  const gitignorePath = path.join(enclosing.repoRoot, ".gitignore");
  try {
    const content = await fs.readFile(gitignorePath, "utf8");
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    const ignored = lines.some(
      (l) => l === pattern || l === relClean || l === `/${pattern}` || l === `/${relClean}`,
    );
    return {
      insideGitRepo: true,
      repoRoot: enclosing.repoRoot,
      pattern,
      ignored,
    };
  } catch {
    return {
      insideGitRepo: true,
      repoRoot: enclosing.repoRoot,
      pattern,
      ignored: false,
    };
  }
}

export async function syncGitExclude(projectDir: string, patterns: string[]): Promise<boolean> {
  const directGit = await resolveGitInfo(projectDir);
  if (directGit) {
    const excludePath = path.join(directGit.commonGitDir, "info", "exclude");
    // Scope the managed block per linked worktree so syncing worktree B does not
    // clobber worktree A's patterns in the shared commonGitDir/info/exclude.
    if (directGit.isWorktree) {
      const wtKey = crypto
        .createHash("sha256")
        .update(normalizePathForCompare(projectDir))
        .digest("hex")
        .slice(0, 8);
      return writeManagedIgnoreFile(
        excludePath,
        patterns,
        true,
        `# >>> skillctl managed (${wtKey}) >>>`,
        `# <<< skillctl managed (${wtKey}) <<<`,
      );
    }
    return writeManagedIgnoreFile(excludePath, patterns, true);
  }

  // Nested monorepo workspace fallback: write workspace-prefixed patterns into
  // the enclosing git repository's .git/info/exclude under a workspace-scoped marker.
  const enclosing = await findEnclosingGitRepo(projectDir);
  if (!enclosing) return false;
  const enclosingGitInfo = await resolveGitInfo(enclosing.repoRoot);
  if (!enclosingGitInfo) return false;
  const relWs = path
    .relative(enclosing.repoRoot, path.resolve(projectDir))
    .split(path.sep)
    .join("/");
  if (!relWs || relWs.startsWith("..")) return false;

  const excludePath = path.join(enclosingGitInfo.commonGitDir, "info", "exclude");
  const escapedRelWs = relWs.replace(/([\\*?[\]#!])/g, "\\$1");
  const prefixedPatterns = patterns.map((p) => `${escapedRelWs}/${p}`);
  const canonicalWs = await fs.realpath(projectDir).catch(() => path.resolve(projectDir));
  const wsKey = crypto
    .createHash("sha256")
    .update(normalizePathForCompare(canonicalWs))
    .digest("hex")
    .slice(0, 8);
  return writeManagedIgnoreFile(
    excludePath,
    prefixedPatterns,
    true,
    `# >>> skillctl managed (ws:${wsKey}) >>>`,
    `# <<< skillctl managed (ws:${wsKey}) <<<`,
  );
}

export async function syncGitIgnoreFile(projectDir: string, patterns: string[]): Promise<boolean> {
  const gitignorePath = path.join(projectDir, ".gitignore");
  return writeManagedIgnoreFile(gitignorePath, patterns, false);
}

export async function syncProject(
  projectDir: string,
  config: AppConfig,
  manifestOverride?: ProjectManifest,
  options?: SyncProjectOptions,
): Promise<SyncResult> {
  const loaded = await loadMergedProjectManifest(projectDir);
  const manifest: ProjectManifest = manifestOverride ?? loaded.merged ?? { skills: {} };

  const includePackages = Boolean(options?.fromPackages ?? manifest.includePackageSkills);
  if (!manifestOverride && !loaded.merged && !includePackages) {
    return { linked: [], copied: [], removed: [], missing: [] };
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  const libraryIndex = await loadLibraryIndex(config.libraryPath);
  const nodeModulesDir = path.join(projectDir, "node_modules");
  const useClaude = manifest.claude ?? config.agents.claude;

  const resolvedProjectDir = path.resolve(projectDir);
  const targets: Array<{ dir: string; relPrefix: string }> = [
    { dir: getProjectAgentsSkillsDir(projectDir), relPrefix: ".agents/skills" },
  ];
  const seenTargetDirs = new Set<string>([path.resolve(targets[0].dir)]);
  if (useClaude) {
    const claudeDir = getProjectClaudeSkillsDir(projectDir);
    if (!seenTargetDirs.has(path.resolve(claudeDir))) {
      seenTargetDirs.add(path.resolve(claudeDir));
      targets.push({
        dir: claudeDir,
        relPrefix: ".claude/skills",
      });
    }
  }
  for (const extraRel of config.extraTargets?.project ?? []) {
    const normalizedRel = normalizeProjectTargetPath(extraRel);
    if (!normalizedRel) continue;
    const resolvedExtra = path.resolve(resolvedProjectDir, normalizedRel);
    if (!resolvedExtra.startsWith(resolvedProjectDir + path.sep)) continue;
    if (seenTargetDirs.has(resolvedExtra)) continue;
    seenTargetDirs.add(resolvedExtra);
    targets.push({
      dir: resolvedExtra,
      relPrefix: normalizedRel,
    });
  }

  const desired = new Set(Object.keys(manifest.skills));
  const pkgSkills = includePackages ? await discoverPackageSkills(projectDir) : [];
  const pkgSkillNames = new Set(pkgSkills.map((p) => p.name));

  const linked = new Set<string>();
  const copied = new Set<string>();
  const fromPackages = new Set<string>();
  const removed = new Set<string>();
  const missing = new Set<string>();
  const skippedDrifted = new Set<string>();
  const missingPrivateMap = new Map<string, MissingPrivateSkill>();
  const skillIgnorePatterns: string[] = [];
  const localOnlyExcludePatterns: string[] = [];
  let sharedDirty = false;
  let localDirty = false;
  let overrideDirty = false;

  if (await pathExists(getProjectLocalManifestPath(projectDir))) {
    localOnlyExcludePatterns.push(".skillctl.local.json");
  }

  // Ensure every target directory exists before pre-flight copy drift checks
  for (const target of targets) {
    await ensureRealDirectory(target.dir);
  }

  // Pre-compute resolved sources and cross-target drift for copied skills so
  // editing ANY target protects ALL targets and never mutates baseline entry.hash.
  const copyPlans = new Map<
    string,
    {
      resolvedDir: string;
      libHash: string;
      drifted: boolean;
      targetHashes: Map<string, string>;
    }
  >();

  for (const [skillName, entry] of Object.entries(manifest.skills)) {
    if (!isSafeSkillSegment(skillName)) {
      throw new Error(`Refusing to sync unsafe skill name "${skillName}" from project manifest.`);
    }
    let resolved = await resolveSkillSourceDir(config, skillName);
    if (entry.temp) {
      const tempCandidate = resolveSafeChildPath(projectTempDir, skillName);
      try {
        if ((await fs.stat(tempCandidate)).isDirectory()) {
          resolved = { dir: tempCandidate, isPrivate: false };
        }
      } catch {
        // temp dir missing or broken
      }
    }
    const isPrivateSkill = Boolean(
      resolved?.isPrivate || entry.private || libraryIndex.skills[skillName]?.private,
    );
    if (!resolved) continue;
    if (isPrivateSkill && entry.mode === "copy") {
      throw new Error(
        `Refusing to copy private skill "${skillName}" into project repository. Private skills can only use symlink mode (--link or --private-ref).`,
      );
    }
    if (entry.mode !== "copy") continue;

    const libHash = await computeDirHash(resolved.dir);
    const targetHashes = new Map<string, string>();
    let drifted = false;

    if (!options?.force && entry.hash) {
      for (const target of targets) {
        const destPath = resolveSafeChildPath(target.dir, skillName);
        try {
          const destLstat = await fs.lstat(destPath);
          if (!destLstat.isSymbolicLink() && destLstat.isDirectory()) {
            const currentHash = await computeDirHash(destPath);
            targetHashes.set(target.dir, currentHash);
            if (currentHash !== libHash && currentHash !== entry.hash) {
              drifted = true;
            }
          }
        } catch {
          // dest missing -> not drifted
        }
      }
    }

    if (drifted) {
      skippedDrifted.add(skillName);
    }
    copyPlans.set(skillName, {
      resolvedDir: resolved.dir,
      libHash,
      drifted,
      targetHashes,
    });
  }

  for (const target of targets) {
    for (const [skillName, entry] of Object.entries(manifest.skills)) {
      if (!isSafeSkillSegment(skillName)) {
        throw new Error(`Refusing to sync unsafe skill name "${skillName}" from project manifest.`);
      }
      let resolved = await resolveSkillSourceDir(config, skillName);
      if (entry.temp) {
        const tempCandidate = resolveSafeChildPath(projectTempDir, skillName);
        try {
          if ((await fs.stat(tempCandidate)).isDirectory()) {
            resolved = { dir: tempCandidate, isPrivate: false };
          }
        } catch {
          // temp dir missing or broken
        }
      }
      const isPrivateSkill = Boolean(
        resolved?.isPrivate || entry.private || libraryIndex.skills[skillName]?.private,
      );

      if (!resolved) {
        if (isPrivateSkill) {
          missingPrivateMap.set(skillName, {
            name: skillName,
            source: entry.source ?? libraryIndex.skills[skillName]?.source,
          });
        } else {
          missing.add(skillName);
        }
        continue;
      }

      if (isPrivateSkill && entry.mode === "copy") {
        throw new Error(
          `Refusing to copy private skill "${skillName}" into project repository. Private skills can only use symlink mode (--link or --private-ref).`,
        );
      }

      const destPath = resolveSafeChildPath(target.dir, skillName);
      if (entry.mode === "copy") {
        const plan = copyPlans.get(skillName);
        if (!plan || plan.drifted) {
          continue;
        }
        const existingHash = plan.targetHashes.get(target.dir);
        if (!options?.force && existingHash === plan.libHash) {
          copied.add(skillName);
        } else {
          await copySkillDir(plan.resolvedDir, destPath);
          copied.add(skillName);
        }
      } else {
        await ensureSymlink(resolved.dir, destPath, {
          replaceRealDir: Boolean(options?.force || options?.replaceRealDirSkills?.has(skillName)),
        });
        linked.add(skillName);
        const relPattern = `${target.relPrefix}/${skillName}`;
        if (entry.temp) {
          // Never write ephemeral `try` skills into committed .gitignore
          localOnlyExcludePatterns.push(relPattern);
        } else {
          skillIgnorePatterns.push(relPattern);
        }
      }
    }

    // Link skills bundled inside installed node_modules packages (never overwriting repo/library skills)
    for (const pkgSkill of pkgSkills) {
      if (desired.has(pkgSkill.name)) continue;
      const destPath = resolveSafeChildPath(target.dir, pkgSkill.name);
      if (await pathExists(destPath)) {
        const isExistingPkgLink = await isSymlinkToLibrary(destPath, nodeModulesDir);
        if (!isExistingPkgLink) continue; // Keep hand-written repo skill untouched
      }
      await ensureSymlink(pkgSkill.sourcePath, destPath);
      fromPackages.add(pkgSkill.name);
      skillIgnorePatterns.push(`${target.relPrefix}/${pkgSkill.name}`);
    }

    const extraSkillRoots = (config.extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib));
    const staleLib = await cleanupStaleLibraryLinks(
      target.dir,
      [librarySkillsDir, privateLibraryDir, projectTempDir, ...extraSkillRoots],
      desired,
    );
    for (const s of staleLib) removed.add(s);

    // Always clean stale node_modules links, including when --from-packages is disabled
    const stalePkg = await cleanupStaleLibraryLinks(
      target.dir,
      nodeModulesDir,
      includePackages ? pkgSkillNames : new Set<string>(),
    );
    for (const s of stalePkg) removed.add(s);
  }

  const effectiveGitIgnore: GitIgnoreTarget =
    options?.gitIgnore ??
    manifest.gitIgnore ??
    (manifest.gitExclude === false ? "none" : "exclude");

  if (effectiveGitIgnore === "gitignore") {
    await syncGitIgnoreFile(projectDir, skillIgnorePatterns);
    await syncGitExclude(projectDir, localOnlyExcludePatterns);
  } else if (effectiveGitIgnore === "exclude") {
    await syncGitExclude(projectDir, [...localOnlyExcludePatterns, ...skillIgnorePatterns]);
    await syncGitIgnoreFile(projectDir, []);
  } else {
    // Keep personal .skillctl.local.json excluded unless gitExclude was explicitly disabled
    await syncGitExclude(projectDir, manifest.gitExclude === false ? [] : localOnlyExcludePatterns);
    await syncGitIgnoreFile(projectDir, []);
  }

  // Commit updated lock hashes/commits only after ALL targets succeeded without drift
  for (const [skillName, plan] of copyPlans) {
    if (plan.drifted) continue;
    const entry = manifest.skills[skillName];
    if (!entry) continue;
    const libCommit = libraryIndex.skills[skillName]?.commit;
    if (entry.hash !== plan.libHash || (libCommit && entry.commit !== libCommit)) {
      entry.hash = plan.libHash;
      if (libCommit) entry.commit = libCommit;
      if (manifestOverride) {
        overrideDirty = true;
      } else if (loaded.local?.skills[skillName]) {
        loaded.local.skills[skillName].hash = plan.libHash;
        if (libCommit) loaded.local.skills[skillName].commit = libCommit;
        localDirty = true;
      } else if (loaded.shared?.skills[skillName]) {
        loaded.shared.skills[skillName].hash = plan.libHash;
        if (libCommit) loaded.shared.skills[skillName].commit = libCommit;
        sharedDirty = true;
      }
    }
  }

  if (overrideDirty && manifestOverride) {
    await saveProjectManifest(projectDir, manifestOverride);
  }
  if (sharedDirty && loaded.shared) {
    await saveProjectManifest(projectDir, loaded.shared);
  }
  if (localDirty && loaded.local) {
    await saveProjectLocalManifest(projectDir, loaded.local);
  }

  const missingPrivate = [...missingPrivateMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  return {
    linked: [...linked].sort(),
    copied: [...copied].sort(),
    ...(fromPackages.size > 0 ? { fromPackages: [...fromPackages].sort() } : {}),
    removed: [...removed].sort(),
    missing: [...missing].sort(),
    ...(missingPrivate.length > 0 ? { missingPrivate } : {}),
    ...(skippedDrifted.size > 0 ? { skippedDrifted: [...skippedDrifted].sort() } : {}),
  };
}

export async function removeProjectSkillFiles(
  projectDir: string,
  skillName: string,
  includeClaude: boolean,
  extraProjectTargets: string[] = [],
): Promise<void> {
  if (!isSafeSkillSegment(skillName)) {
    throw new Error(`Refusing to remove unsafe skill name "${skillName}".`);
  }
  const resolvedProjectDir = path.resolve(projectDir);
  const dirs = [getProjectAgentsSkillsDir(projectDir)];
  if (includeClaude) dirs.push(getProjectClaudeSkillsDir(projectDir));
  for (const extraRel of extraProjectTargets) {
    const normalizedRel = normalizeProjectTargetPath(extraRel);
    if (!normalizedRel) continue;
    const resolvedExtra = path.resolve(resolvedProjectDir, normalizedRel);
    if (isPathInside(resolvedExtra, resolvedProjectDir)) {
      dirs.push(resolvedExtra);
    }
  }
  const realProjectDir = await fs.realpath(resolvedProjectDir).catch(() => resolvedProjectDir);
  for (const dir of dirs) {
    let dirStat;
    try {
      dirStat = await fs.lstat(dir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      continue;
    }
    if (!isPathInside(realDir, realProjectDir)) continue;
    const p = resolveSafeChildPath(dir, skillName);
    await fs.rm(p, { recursive: true, force: true });
  }
}

export async function syncRaycast(
  config: AppConfig,
  index: LibraryIndex,
  extraCleanupRoots: string[] = [],
): Promise<SyncResult> {
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const raycastDir = getRaycastSkillsDir();
  await ensureRealDirectory(raycastDir);

  const globalSet = new Set(index.global);
  const candidateSkills = new Set<string>(config.raycast.pinned);
  const tempSkillDirs = new Map<string, string>();
  const cleanupRoots = [librarySkillsDir, privateLibraryDir];

  if (config.raycast.activeProject) {
    const projectTempDir = getProjectTempSkillsDir(config.raycast.activeProject);
    cleanupRoots.push(projectTempDir);
    let merged: ProjectManifest | null = null;
    try {
      const loaded = await loadMergedProjectManifest(config.raycast.activeProject);
      merged = loaded.merged;
    } catch {
      // Never abort Raycast/global sync because an active project manifest is malformed
      merged = null;
    }
    if (merged) {
      for (const [skillName, entry] of Object.entries(merged.skills)) {
        candidateSkills.add(skillName);
        if (entry.temp && isSafeSkillSegment(skillName)) {
          const tempCandidate = resolveSafeChildPath(projectTempDir, skillName);
          try {
            if ((await fs.stat(tempCandidate)).isDirectory()) {
              tempSkillDirs.set(skillName, tempCandidate);
            }
          } catch {
            // temp skill missing on disk
          }
        }
      }
    }
  }

  const desired = new Set<string>();
  const skippedGlobal: string[] = [];
  for (const skill of candidateSkills) {
    if (globalSet.has(skill)) {
      skippedGlobal.push(skill);
    } else {
      desired.add(skill);
    }
  }

  const linked: string[] = [];
  const missing: string[] = [];

  for (const skillName of desired) {
    if (!isSafeSkillSegment(skillName)) continue;
    const tempDir = tempSkillDirs.get(skillName);
    const resolved = tempDir
      ? { dir: tempDir, isPrivate: false }
      : await resolveSkillSourceDir(config, skillName);
    if (!resolved) {
      missing.push(skillName);
      continue;
    }
    await ensureSymlink(resolved.dir, resolveSafeChildPath(raycastDir, skillName));
    linked.push(skillName);
  }

  const extraSkillRoots = (config.extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib));
  const removed = await cleanupStaleLibraryLinks(
    raycastDir,
    [...cleanupRoots, ...extraSkillRoots, ...extraCleanupRoots],
    new Set(linked),
  );

  return {
    linked: linked.sort(),
    copied: [],
    removed: removed.sort(),
    missing: missing.sort(),
    skippedGlobal: skippedGlobal.sort(),
  };
}
