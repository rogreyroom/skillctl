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
  loadLibraryIndex,
  resolveSkillSourceDir,
} from "./library.js";
import {
  expandHome,
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getHomeDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectLocalManifestPath,
  getProjectTempSkillsDir,
  getRaycastSkillsDir,
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "./paths.js";
import type {
  AppConfig,
  GitIgnoreTarget,
  LibraryIndex,
  ProjectManifest,
} from "./types.js";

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
    return (
      resolvedTarget === resolvedLib ||
      resolvedTarget.startsWith(resolvedLib + path.sep)
    );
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
): Promise<"created" | "updated" | "unchanged"> {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  const resolvedTarget = path.resolve(targetPath);

  try {
    const stat = await fs.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      const existing = await fs.readlink(linkPath);
      const resolvedExisting = path.resolve(path.dirname(linkPath), existing);
      if (resolvedExisting === resolvedTarget) {
        return "unchanged";
      }
      await fs.unlink(linkPath);
      await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
      return "updated";
    }
    await fs.rm(linkPath, { recursive: true, force: true });
    await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
    return "updated";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await fs.symlink(resolvedTarget, linkPath, DIR_SYMLINK_TYPE);
      return "created";
    }
    throw err;
  }
}

export async function copySkillDir(
  sourceDir: string,
  destDir: string,
): Promise<string> {
  await fs.mkdir(path.dirname(destDir), { recursive: true });
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.cp(sourceDir, destDir, {
    recursive: true,
    filter: async (src) => {
      const stat = await fs.lstat(src);
      return !stat.isSymbolicLink();
    },
  });
  return computeDirHash(destDir);
}

export interface SyncProjectOptions {
  gitIgnore?: GitIgnoreTarget;
  fromPackages?: boolean;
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

export async function syncGlobal(
  config: AppConfig,
  index: LibraryIndex,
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
      await ensureSymlink(
        resolved.dir,
        resolveSafeChildPath(targetDir, skillName),
      );
      linked.add(skillName);
    }

    const stale = await cleanupStaleLibraryLinks(
      targetDir,
      [librarySkillsDir, privateLibraryDir],
      desired,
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

export async function resolveGitInfo(
  projectDir: string,
): Promise<GitRepoInfo | null> {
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
        const commondirRaw = await fs.readFile(
          path.join(gitDir, "commondir"),
          "utf8",
        );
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
        isWorktree: commonGitDir !== gitDir,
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

async function writeManagedIgnoreFile(
  filePath: string,
  patterns: string[],
  createIfEmpty = false,
  startMarker = GIT_EXCLUDE_START,
  endMarker = GIT_EXCLUDE_END,
): Promise<boolean> {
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

  await fs.mkdir(path.dirname(filePath), { recursive: true });

  const startIdx = existing.indexOf(startMarker);
  const endIdx = existing.indexOf(endMarker);
  let base = existing;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing
      .slice(endIdx + endMarker.length)
      .replace(/^\r?\n/, "");
    base = [before, after].filter(Boolean).join("\n");
  } else {
    base = existing.trimEnd();
  }

  let nextContent = base;
  if (uniquePatterns.length > 0) {
    const block = [startMarker, ...uniquePatterns, endMarker].join("\n");
    nextContent = base ? `${base}\n\n${block}\n` : `${block}\n`;
  } else if (nextContent && !nextContent.endsWith("\n")) {
    nextContent += "\n";
  }

  await fs.writeFile(filePath, nextContent, "utf8");
  return true;
}

/**
 * Walk upward from `dirPath` to find an enclosing git repository root (if any),
 * stopping at the home directory boundary so we never accidentally touch parent repos.
 */
export async function findEnclosingGitRepo(
  dirPath: string,
): Promise<{ repoRoot: string; relPath: string } | null> {
  const resolvedTarget = path.resolve(dirPath);
  const homeRoot = path.resolve(getHomeDir());
  let current = path.dirname(resolvedTarget);

  while (true) {
    const info = await resolveGitInfo(current);
    if (info) {
      const rel = path
        .relative(current, resolvedTarget)
        .split(path.sep)
        .join("/");
      if (rel && !rel.startsWith("..")) {
        return { repoRoot: current, relPath: rel };
      }
      return null;
    }
    if (current === homeRoot) break;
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

export async function isPrivateLibraryGitIgnored(
  privateLibraryPath: string,
): Promise<{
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
      (l) =>
        l === pattern ||
        l === relClean ||
        l === `/${pattern}` ||
        l === `/${relClean}`,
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

export async function syncGitExclude(
  projectDir: string,
  patterns: string[],
): Promise<boolean> {
  const gitInfo = await resolveGitInfo(projectDir);
  if (!gitInfo) return false;
  const excludePath = path.join(gitInfo.commonGitDir, "info", "exclude");
  return writeManagedIgnoreFile(excludePath, patterns, true);
}

export async function syncGitIgnoreFile(
  projectDir: string,
  patterns: string[],
): Promise<boolean> {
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
  const manifest: ProjectManifest = manifestOverride ??
    loaded.merged ?? { skills: {} };

  const includePackages = Boolean(
    options?.fromPackages ?? manifest.includePackageSkills,
  );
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
  const pkgSkills = includePackages
    ? await discoverPackageSkills(projectDir)
    : [];
  const pkgSkillNames = new Set(pkgSkills.map((p) => p.name));

  const linked = new Set<string>();
  const copied = new Set<string>();
  const fromPackages = new Set<string>();
  const removed = new Set<string>();
  const missing = new Set<string>();
  const missingPrivateMap = new Map<string, MissingPrivateSkill>();
  const skillIgnorePatterns: string[] = [];
  const localOnlyExcludePatterns: string[] = [];
  let sharedDirty = false;
  let localDirty = false;
  let overrideDirty = false;

  if (await pathExists(getProjectLocalManifestPath(projectDir))) {
    localOnlyExcludePatterns.push(".skillctl.local.json");
  }

  for (const target of targets) {
    await ensureRealDirectory(target.dir);

    for (const [skillName, entry] of Object.entries(manifest.skills)) {
      if (!isSafeSkillSegment(skillName)) {
        throw new Error(
          `Refusing to sync unsafe skill name "${skillName}" from project manifest.`,
        );
      }
      let resolved = await resolveSkillSourceDir(config, skillName);
      if (entry.temp) {
        const tempCandidate = resolveSafeChildPath(projectTempDir, skillName);
        if (await pathExists(tempCandidate)) {
          resolved = { dir: tempCandidate, isPrivate: false };
        }
      }
      const isPrivateSkill = Boolean(
        resolved?.isPrivate ||
          entry.private ||
          libraryIndex.skills[skillName]?.private,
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
        const hash = await copySkillDir(resolved.dir, destPath);
        const libCommit = libraryIndex.skills[skillName]?.commit;
        if (entry.hash !== hash || (libCommit && entry.commit !== libCommit)) {
          entry.hash = hash;
          if (libCommit) entry.commit = libCommit;
          if (manifestOverride) {
            overrideDirty = true;
          } else if (loaded.local?.skills[skillName]) {
            loaded.local.skills[skillName].hash = hash;
            if (libCommit) loaded.local.skills[skillName].commit = libCommit;
            localDirty = true;
          } else if (loaded.shared?.skills[skillName]) {
            loaded.shared.skills[skillName].hash = hash;
            if (libCommit) loaded.shared.skills[skillName].commit = libCommit;
            sharedDirty = true;
          }
        }
        copied.add(skillName);
      } else {
        await ensureSymlink(resolved.dir, destPath);
        linked.add(skillName);
        skillIgnorePatterns.push(`${target.relPrefix}/${skillName}`);
      }
    }

    // Link skills bundled inside installed node_modules packages (never overwriting repo/library skills)
    for (const pkgSkill of pkgSkills) {
      if (desired.has(pkgSkill.name)) continue;
      const destPath = resolveSafeChildPath(target.dir, pkgSkill.name);
      if (await pathExists(destPath)) {
        const isExistingPkgLink = await isSymlinkToLibrary(
          destPath,
          nodeModulesDir,
        );
        if (!isExistingPkgLink) continue; // Keep hand-written repo skill untouched
      }
      await ensureSymlink(pkgSkill.sourcePath, destPath);
      fromPackages.add(pkgSkill.name);
      skillIgnorePatterns.push(`${target.relPrefix}/${pkgSkill.name}`);
    }

    const staleLib = await cleanupStaleLibraryLinks(
      target.dir,
      [librarySkillsDir, privateLibraryDir, projectTempDir],
      desired,
    );
    for (const s of staleLib) removed.add(s);

    if (includePackages) {
      const stalePkg = await cleanupStaleLibraryLinks(
        target.dir,
        nodeModulesDir,
        pkgSkillNames,
      );
      for (const s of stalePkg) removed.add(s);
    }
  }

  const effectiveGitIgnore: GitIgnoreTarget =
    options?.gitIgnore ??
    manifest.gitIgnore ??
    (manifest.gitExclude === false ? "none" : "exclude");

  if (effectiveGitIgnore === "gitignore") {
    await syncGitIgnoreFile(projectDir, skillIgnorePatterns);
    await syncGitExclude(projectDir, localOnlyExcludePatterns);
  } else if (effectiveGitIgnore === "exclude") {
    await syncGitExclude(projectDir, [
      ...localOnlyExcludePatterns,
      ...skillIgnorePatterns,
    ]);
    await syncGitIgnoreFile(projectDir, []);
  } else {
    await syncGitExclude(projectDir, []);
    await syncGitIgnoreFile(projectDir, []);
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
    ...(fromPackages.size > 0
      ? { fromPackages: [...fromPackages].sort() }
      : {}),
    removed: [...removed].sort(),
    missing: [...missing].sort(),
    ...(missingPrivate.length > 0 ? { missingPrivate } : {}),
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
    if (resolvedExtra.startsWith(resolvedProjectDir + path.sep)) {
      dirs.push(resolvedExtra);
    }
  }
  for (const dir of dirs) {
    const p = resolveSafeChildPath(dir, skillName);
    await fs.rm(p, { recursive: true, force: true });
  }
}

export async function syncRaycast(
  config: AppConfig,
  index: LibraryIndex,
): Promise<SyncResult> {
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const raycastDir = getRaycastSkillsDir();
  await ensureRealDirectory(raycastDir);

  const globalSet = new Set(index.global);
  const candidateSkills = new Set<string>(config.raycast.pinned);

  if (config.raycast.activeProject) {
    const { merged } = await loadMergedProjectManifest(
      config.raycast.activeProject,
    );
    if (merged) {
      for (const skillName of Object.keys(merged.skills)) {
        candidateSkills.add(skillName);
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
    const resolved = await resolveSkillSourceDir(config, skillName);
    if (!resolved) {
      missing.push(skillName);
      continue;
    }
    await ensureSymlink(
      resolved.dir,
      resolveSafeChildPath(raycastDir, skillName),
    );
    linked.push(skillName);
  }

  const removed = await cleanupStaleLibraryLinks(
    raycastDir,
    [librarySkillsDir, privateLibraryDir],
    desired,
  );

  return {
    linked: linked.sort(),
    copied: [],
    removed: removed.sort(),
    missing: missing.sort(),
    skippedGlobal: skippedGlobal.sort(),
  };
}
