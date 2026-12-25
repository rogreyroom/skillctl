import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { HARDCODED_SECRET_PATTERNS } from "./audit.js";
import { createSkillBackup } from "./backups.js";
import { detectTriggerCollisions } from "./collisions.js";
import { discoverWorkspaceDirs } from "./detect.js";
import {
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  removeManifestIfEmpty,
  saveConfig,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "./config.js";
import {
  computeDirHash,
  discoverProjectUnmanagedSkills,
  estimateTokens,
  inspectSkillDir,
  isValidDoctorIgnoreCode,
  listLibrarySkills,
  loadLibraryIndex,
  RECOMMENDED_MAX_GLOBAL_DESC_CHARS,
  RECOMMENDED_MAX_GLOBAL_SKILLS,
  RECOMMENDED_MAX_PROJECT_DESC_CHARS,
  RECOMMENDED_MAX_PROJECT_SKILLS,
  refreshRecordedSkillHash,
  resolveSkillSourceDir,
  tryFixSingleLineFrontmatterDescription,
  VALIDATION_WARN_CODES,
} from "./library.js";
import {
  copySkillDir,
  ensurePrivateLibraryIgnored,
  isPrivateLibraryGitIgnored,
  pathExists,
  removeProjectSkillFiles,
  syncGlobal,
  syncProject,
  syncRaycast,
} from "./linker.js";
import {
  expandHome,
  getConfigPath,
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getGlobalCursorSkillsDir,
  getLibraryIndexPath,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  getRaycastSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolveSafeChildPath,
  writeFileAtomic,
} from "./paths.js";
import type { AppConfig, DoctorIssue, LibraryIndex, SkillInfo } from "./types.js";

async function checkBrokenSymlinks(
  dirPath: string,
  scope: DoctorIssue["scope"],
  issues: DoctorIssue[],
  projectDir?: string,
  labelPrefix = "",
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    let lstat;
    try {
      lstat = await fs.lstat(fullPath);
    } catch {
      continue;
    }
    if (!lstat.isSymbolicLink()) continue;

    try {
      await fs.stat(fullPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
        continue;
      }
      issues.push({
        severity: "error",
        scope,
        code: "broken-symlink",
        message: `${labelPrefix}Broken symlink: ${fullPath}`,
        ...(projectDir ? { projectDir } : {}),
        fixable: true,
        fix: async () => {
          await fs.rm(fullPath, { force: true });
        },
      });
    }
  }
}

const TOKEN_PLACEHOLDER_RE =
  /^(?:<[^>]+>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|YOUR[_-]?TOKEN|TOKEN|EXAMPLE|PLACEHOLDER|xxx+)$/i;

async function checkTokenLeaks(
  files: string[],
  scope: DoctorIssue["scope"],
  issues: DoctorIssue[],
  projectDir?: string,
  labelPrefix = "",
): Promise<void> {
  for (const file of files) {
    try {
      const content = await fs.readFile(file, "utf8");
      let leaked = false;
      const tokenMatches = content.matchAll(/--token(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/gi);
      for (const m of tokenMatches) {
        const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (val && !TOKEN_PLACEHOLDER_RE.test(val)) {
          leaked = true;
          break;
        }
      }
      if (!leaked && HARDCODED_SECRET_PATTERNS.some((pat) => pat.re.test(content))) {
        leaked = true;
      }
      if (leaked) {
        issues.push({
          severity: "error",
          scope,
          code: "token-leak-detected",
          message: `${labelPrefix}Possible secret or --token value detected in ${file}. Remove any credential from config/manifest files immediately.`,
          ...(projectDir ? { projectDir } : {}),
          fixable: false,
        });
      }
    } catch {
      // file does not exist
    }
  }
}

async function checkInstructionFileConsistency(
  projectDir: string,
  issues: DoctorIssue[],
  labelPrefix = "",
): Promise<void> {
  const agentsPath = path.join(projectDir, "AGENTS.md");
  const claudePath = path.join(projectDir, "CLAUDE.md");

  let agentsStat;
  let claudeStat;
  try {
    [agentsStat, claudeStat] = await Promise.all([fs.lstat(agentsPath), fs.lstat(claudePath)]);
  } catch {
    return; // One or both do not exist
  }

  // Symlinked pair (e.g. CLAUDE.md -> AGENTS.md) is the ideal single-source setup
  if (agentsStat.isSymbolicLink() || claudeStat.isSymbolicLink()) return;
  if (!agentsStat.isFile() || !claudeStat.isFile()) return;

  let agentsContent: string;
  let claudeContent: string;
  try {
    [agentsContent, claudeContent] = await Promise.all([
      fs.readFile(agentsPath, "utf8"),
      fs.readFile(claudePath, "utf8"),
    ]);
  } catch {
    return;
  }

  const normA = agentsContent.replace(/\r\n/g, "\n").trim();
  const normC = claudeContent.replace(/\r\n/g, "\n").trim();
  if (!normA || !normC) return;

  // If either file explicitly delegates to the other (e.g. `@AGENTS.md` or mentions `AGENTS.md`/`CLAUDE.md`), skip warning
  if (/\bAGENTS\.md\b/i.test(normC) || /\bCLAUDE\.md\b/i.test(normA)) {
    return;
  }

  if (normA === normC) {
    issues.push({
      severity: "warn",
      scope: "project",
      code: "duplicate-instruction-files",
      message: `${labelPrefix}AGENTS.md and CLAUDE.md are separate files with identical content. Consider symlinking CLAUDE.md -> AGENTS.md (or using @AGENTS.md) to prevent drift.`,
      projectDir,
      fixable: false,
    });
  } else {
    issues.push({
      severity: "warn",
      scope: "project",
      code: "instruction-file-drift",
      message: `${labelPrefix}Both AGENTS.md and CLAUDE.md exist separately without referencing each other — project instructions may drift across agents.`,
      projectDir,
      fixable: false,
    });
  }
}

async function checkProjectDoctorIssues(
  config: AppConfig,
  index: LibraryIndex,
  projectDir: string,
  librarySkillsDir: string,
  availableNames: Set<string>,
  privateNames: Set<string>,
  globalSet: Set<string>,
  skillByName: Map<string, SkillInfo>,
  globalCollisionPairs: Set<string>,
  issues: DoctorIssue[],
  includeProjectLabel: boolean,
): Promise<void> {
  const prefix = includeProjectLabel ? `[${path.basename(projectDir)}] ` : "";

  await checkInstructionFileConsistency(projectDir, issues, prefix);

  await checkTokenLeaks(
    [getProjectManifestPath(projectDir), getProjectLocalManifestPath(projectDir)],
    "project",
    issues,
    projectDir,
    prefix,
  );

  await checkBrokenSymlinks(
    getProjectAgentsSkillsDir(projectDir),
    "project",
    issues,
    projectDir,
    prefix,
  );
  await checkBrokenSymlinks(
    getProjectClaudeSkillsDir(projectDir),
    "project",
    issues,
    projectDir,
    prefix,
  );
  for (const extraRel of config.extraTargets?.project ?? []) {
    const normalizedRel = normalizeProjectTargetPath(extraRel);
    if (!normalizedRel) continue;
    const resolvedExtra = path.resolve(projectDir, normalizedRel);
    if (isPathInside(resolvedExtra, projectDir)) {
      await checkBrokenSymlinks(resolvedExtra, "project", issues, projectDir, prefix);
    }
  }

  let loadedManifest: Awaited<ReturnType<typeof loadMergedProjectManifest>>;
  try {
    loadedManifest = await loadMergedProjectManifest(projectDir);
  } catch (err) {
    issues.push({
      severity: "error",
      scope: "project",
      code: "invalid-manifest",
      message: `${prefix}Project manifest is invalid: ${err instanceof Error ? err.message : String(err)}`,
      projectDir,
      fixable: false,
    });
    return;
  }
  const { merged: manifest } = loadedManifest;
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  // Check unmanaged skill directories for accidentally copied private skills
  for (const u of unmanaged) {
    if (!privateNames.has(u.name) && !index.skills[u.name]?.private) continue;
    try {
      const st = await fs.lstat(u.sourcePath);
      if (!st.isSymbolicLink()) {
        issues.push({
          severity: "error",
          scope: "project",
          code: "private-skill-in-repo",
          message: `${prefix}Private skill "${u.name}" exists as an unmanaged real directory in ${u.sourcePath} (risk of leaking to git). Remove it or replace with a symlink.`,
          projectDir,
          fixable: false,
        });
      }
    } catch {
      // ignore
    }
  }

  // Combined project + global context budget & trigger collision checks
  const activeSkillsMap = new Map<
    string,
    { name: string; description?: string; descriptionChars: number }
  >();
  for (const gName of index.global) {
    const info = skillByName.get(gName);
    if (info) {
      activeSkillsMap.set(gName, {
        name: gName,
        description: info.description,
        descriptionChars: info.descriptionChars ?? 0,
      });
    }
  }
  for (const [skillName, entry] of Object.entries(manifest?.skills ?? {})) {
    if (activeSkillsMap.has(skillName)) continue;
    const info = skillByName.get(skillName);
    if (info) {
      activeSkillsMap.set(skillName, {
        name: skillName,
        description: info.description,
        descriptionChars: info.descriptionChars ?? 0,
      });
      continue;
    }
    if (!isSafeSkillSegment(skillName)) continue;
    const onDiskPath = entry.temp
      ? resolveSafeChildPath(getProjectTempSkillsDir(projectDir), skillName)
      : resolveSafeChildPath(getProjectAgentsSkillsDir(projectDir), skillName);
    if (await pathExists(onDiskPath)) {
      const diskInfo = await inspectSkillDir(onDiskPath);
      activeSkillsMap.set(skillName, {
        name: skillName,
        description: diskInfo.description,
        descriptionChars: diskInfo.descriptionChars ?? 0,
      });
    }
  }
  for (const u of unmanaged) {
    if (!activeSkillsMap.has(u.name)) {
      activeSkillsMap.set(u.name, {
        name: u.name,
        description: u.info.description,
        descriptionChars: u.info.descriptionChars ?? 0,
      });
    }
  }

  const hasProjectSkills = Object.keys(manifest?.skills ?? {}).length > 0 || unmanaged.length > 0;
  if (hasProjectSkills) {
    const activeList = [...activeSkillsMap.values()];
    const totalDescChars = activeList.reduce((sum, s) => sum + s.descriptionChars, 0);
    if (
      activeList.length > RECOMMENDED_MAX_PROJECT_SKILLS ||
      totalDescChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS
    ) {
      issues.push({
        severity: "warn",
        scope: "project",
        code: "project-context-budget",
        message: `${prefix}Active project context is heavy: ${activeList.length} combined skills (global + project, ~${estimateTokens(totalDescChars)} description tokens). Consider pruning unused skills.`,
        projectDir,
        fixable: false,
      });
    }

    for (const col of detectTriggerCollisions(activeList)) {
      const pairKey = `${col.skillA}\0${col.skillB}`;
      if (globalCollisionPairs.has(pairKey)) continue;
      issues.push({
        severity: "warn",
        scope: "project",
        code: "trigger-collision",
        message: `${prefix}Possible trigger collision between "${col.skillA}" and "${col.skillB}" (${Math.round(col.similarity * 100)}% overlap on: ${col.sharedKeywords.slice(0, 6).join(", ")}). Clarify descriptions or add negative triggers.`,
        projectDir,
        fixable: false,
      });
    }
  }

  if (!manifest) return;

  const { shared: sharedManifest, local: localManifest } =
    await loadMergedProjectManifest(projectDir);
  const useClaude = manifest.claude ?? config.agents.claude;
  const libraryExists = await pathExists(librarySkillsDir);
  const projectTargetDirs = [getProjectAgentsSkillsDir(projectDir)];
  if (useClaude) projectTargetDirs.push(getProjectClaudeSkillsDir(projectDir));
  for (const extraRel of config.extraTargets?.project ?? []) {
    const normalizedRel = normalizeProjectTargetPath(extraRel);
    if (!normalizedRel) continue;
    const resolvedExtra = path.resolve(projectDir, normalizedRel);
    if (isPathInside(resolvedExtra, projectDir)) {
      projectTargetDirs.push(resolvedExtra);
    }
  }

  for (const [skillName, entry] of Object.entries(manifest.skills)) {
    if (!isSafeSkillSegment(skillName)) {
      issues.push({
        severity: "error",
        scope: "project",
        code: "unsafe-skill-name",
        message: `${prefix}Project manifest contains unsafe skill name "${skillName}".`,
        projectDir,
        fixable: false,
      });
      continue;
    }
    const isPrivateSkill = Boolean(
      privateNames.has(skillName) || entry.private || index.skills[skillName]?.private,
    );

    // Guardrail: private skills must never be copied into a repo or .skillctl.json with mode "copy"
    if (isPrivateSkill && entry.mode === "copy") {
      issues.push({
        severity: "error",
        scope: "project",
        code: "private-skill-in-repo",
        message: `${prefix}Private skill "${skillName}" is configured with mode "copy" in project manifest — private skills must only use symlink mode (--link or --private-ref).`,
        projectDir,
        fixable: false,
      });
    }

    // Guardrail: check across ALL project targets (always including .claude/skills/) BEFORE continuing
    if (isPrivateSkill) {
      const privateCheckDirs = projectTargetDirs.includes(getProjectClaudeSkillsDir(projectDir))
        ? projectTargetDirs
        : [...projectTargetDirs, getProjectClaudeSkillsDir(projectDir)];
      for (const targetDir of privateCheckDirs) {
        const targetSkillPath = resolveSafeChildPath(targetDir, skillName);
        try {
          const st = await fs.lstat(targetSkillPath);
          if (!st.isSymbolicLink()) {
            issues.push({
              severity: "error",
              scope: "project",
              code: "private-skill-in-repo",
              message: `${prefix}Private skill "${skillName}" exists as a real copied directory in ${targetSkillPath} (risk of leaking to git). Replace with a symlink.`,
              projectDir,
              fixable: false,
            });
          }
        } catch {
          // not present in this target
        }
      }
    }

    // Missing in library (skip optional private refs, ephemeral temp skills, and committed repo copies in stateless CI without a local library)
    if (!availableNames.has(skillName)) {
      if (entry.temp) {
        const tempPath = resolveSafeChildPath(getProjectTempSkillsDir(projectDir), skillName);
        if (await pathExists(tempPath)) {
          continue;
        }
      }
      if (!isPrivateSkill) {
        if (!libraryExists && entry.mode === "copy") {
          // Stateless CI runner without central dotfiles library: validate committed copy on disk below
        } else {
          issues.push({
            severity: "error",
            scope: "project",
            code: "missing-library-skill",
            message: `${prefix}Project skill "${skillName}" is not in library (${librarySkillsDir}).`,
            projectDir,
            fixable: false,
          });
          continue;
        }
      } else {
        continue;
      }
    }

    // Duplicate with global
    const isSharedCopyOnly =
      sharedManifest?.skills[skillName]?.mode === "copy" && !localManifest?.skills[skillName];
    let hasLocalCopyDrift = false;
    if (!isSharedCopyOnly && localManifest?.skills[skillName]?.mode === "copy") {
      const localPath = resolveSafeChildPath(getProjectAgentsSkillsDir(projectDir), skillName);
      if (await pathExists(localPath)) {
        try {
          const curHash = await computeDirHash(localPath);
          const recorded = localManifest.skills[skillName]?.hash;
          const libSource = await resolveSkillSourceDir(config, skillName);
          const libHash = libSource ? await computeDirHash(libSource.dir) : undefined;
          if ((recorded && curHash !== recorded) || (libHash && curHash !== libHash)) {
            hasLocalCopyDrift = true;
          }
        } catch {
          hasLocalCopyDrift = true;
        }
      }
    }
    const canAutoFixGlobalDup = !isSharedCopyOnly && !hasLocalCopyDrift;
    if (globalSet.has(skillName)) {
      issues.push({
        severity: "warn",
        scope: "project",
        code: "project-global-duplicate",
        message: isSharedCopyOnly
          ? `${prefix}"${skillName}" is enabled both globally and as a team-shared copy in .skillctl.json (remove from global or project manually).`
          : hasLocalCopyDrift
            ? `${prefix}"${skillName}" is enabled both globally and as a locally modified copy in this project (review/promote edits before removing).`
            : `${prefix}"${skillName}" is enabled both globally and in this project.`,
        projectDir,
        fixable: canAutoFixGlobalDup,
        ...(canAutoFixGlobalDup
          ? {
              fix: async () => {
                const latest = await loadMergedProjectManifest(projectDir);
                if (latest.shared?.skills[skillName]?.mode === "link") {
                  delete latest.shared.skills[skillName];
                  await saveProjectManifest(projectDir, latest.shared);
                  await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
                    claude: config.agents.claude,
                  });
                }
                if (latest.local?.skills[skillName]) {
                  delete latest.local.skills[skillName];
                  await saveProjectLocalManifest(projectDir, latest.local);
                  await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir), {
                    claude: config.agents.claude,
                  });
                }
                await removeProjectSkillFiles(
                  projectDir,
                  skillName,
                  useClaude,
                  config.extraTargets?.project,
                );
                await syncProject(projectDir, config);
              },
            }
          : {}),
      });
    }

    // Missing link/copy on disk
    const installedPath = resolveSafeChildPath(getProjectAgentsSkillsDir(projectDir), skillName);
    if (!(await pathExists(installedPath))) {
      // Optional private ref in .skillctl.json for a teammate without that skill is valid
      if (isPrivateSkill && !availableNames.has(skillName)) {
        continue;
      }
      issues.push({
        severity: "warn",
        scope: "project",
        code: "missing-installed-skill",
        message: `${prefix}Project skill "${skillName}" is configured in project manifest but missing from .agents/skills/.`,
        projectDir,
        fixable: true,
        fix: async () => {
          await syncProject(projectDir, config);
        },
      });
      continue;
    }

    // Drift detection for copied skills (never copy/update private skills into a repo)
    if (entry.mode === "copy" && !isPrivateSkill) {
      const resolvedLib = await resolveSkillSourceDir(config, skillName);
      if (resolvedLib?.isPrivate) {
        continue;
      }
      if (!resolvedLib && !libraryExists) {
        try {
          const localHash = await computeDirHash(installedPath);
          if (entry.hash && localHash !== entry.hash) {
            issues.push({
              severity: "error",
              scope: "project",
              code: "copied-skill-hash-mismatch",
              message: `${prefix}Copied skill "${skillName}" on disk (${localHash}) does not match .skillctl.json lock hash (${entry.hash}).`,
              skill: skillName,
              file: path.join(installedPath, "SKILL.md"),
              projectDir,
              fixable: false,
            });
          }
          const diskInfo = await inspectSkillDir(installedPath);
          for (const issue of diskInfo.issues) {
            issues.push({
              severity: VALIDATION_WARN_CODES.has(issue.code) ? "warn" : "error",
              scope: "project",
              code: issue.code,
              message: `${prefix}Committed skill "${skillName}": ${issue.message}`,
              skill: skillName,
              file: issue.relPath
                ? path.join(installedPath, issue.relPath)
                : path.join(installedPath, "SKILL.md"),
              projectDir,
              fixable: false,
            });
          }
        } catch {
          // ignore hash errors on unreadable dir
        }
      } else if (resolvedLib) {
        try {
          const libHash = await computeDirHash(resolvedLib.dir);
          const localHash = await computeDirHash(installedPath);
          let secondaryTargetDrifted = false;
          for (const targetDir of projectTargetDirs.slice(1)) {
            const altPath = resolveSafeChildPath(targetDir, skillName);
            if (!(await pathExists(altPath))) {
              secondaryTargetDrifted = true;
              break;
            }
            const altHash = await computeDirHash(altPath);
            if (altHash !== libHash) {
              secondaryTargetDrifted = true;
              break;
            }
          }
          if (libHash !== localHash || secondaryTargetDrifted) {
            // 3-way drift guard: if local copy was modified relative to its recorded hash AND differs from library,
            // do not auto-overwrite user edits in `doctor --fix`.
            const hasLocalEdits = Boolean(
              entry.hash && localHash !== entry.hash && localHash !== libHash,
            );
            issues.push({
              severity: "warn",
              scope: "project",
              code: "copied-skill-drift",
              message:
                libHash !== localHash
                  ? hasLocalEdits
                    ? `${prefix}Copied skill "${skillName}" has local edits differing from both its lock hash (${entry.hash}) and the library (${libHash}); run \`skillctl promote ${skillName}\` or \`skillctl sync --force\`.`
                    : `${prefix}Copied skill "${skillName}" differs from the library version (local: ${localHash}, library: ${libHash}).`
                  : `${prefix}Copied skill "${skillName}" differs in a secondary target (.claude/skills or extraTargets) from the library version.`,
              projectDir,
              fixable: !hasLocalEdits,
              ...(!hasLocalEdits
                ? {
                    fix: async () => {
                      // Abort if an earlier fix (e.g. project-global-duplicate) already removed this skill
                      const latest = await loadMergedProjectManifest(projectDir);
                      if (latest.merged?.skills[skillName]?.mode !== "copy") {
                        return;
                      }
                      const freshLib = await resolveSkillSourceDir(config, skillName);
                      if (!freshLib || freshLib.isPrivate) return;
                      const newHash = await copySkillDir(freshLib.dir, installedPath);
                      for (const targetDir of projectTargetDirs.slice(1)) {
                        await copySkillDir(
                          freshLib.dir,
                          resolveSafeChildPath(targetDir, skillName),
                        );
                      }
                      const libCommit = index.skills[skillName]?.commit;
                      // Update only the effective manifest layer (local overrides shared)
                      if (latest.local?.skills[skillName]) {
                        latest.local.skills[skillName].hash = newHash;
                        if (libCommit) latest.local.skills[skillName].commit = libCommit;
                        await saveProjectLocalManifest(projectDir, latest.local);
                      } else if (latest.shared?.skills[skillName]) {
                        latest.shared.skills[skillName].hash = newHash;
                        if (libCommit) latest.shared.skills[skillName].commit = libCommit;
                        await saveProjectManifest(projectDir, latest.shared);
                      }
                    },
                  }
                : {}),
            });
          }
        } catch {
          // ignore hash errors on unreadable dir
        }
      }
    }
  }
}

export interface DoctorOptions {
  noAllowlist?: boolean;
  /** Optional sink populated with issues suppressed by `doctorIgnore`. */
  ignoredOut?: DoctorIssue[];
}

function getEffectiveDoctorIgnoreSet(
  index: LibraryIndex,
  skillName: string,
  noAllowlist: boolean,
): Set<string> {
  if (noAllowlist) return new Set();
  const raw = Object.hasOwn(index.skills, skillName)
    ? index.skills[skillName]?.doctorIgnore
    : undefined;
  if (!Array.isArray(raw)) return new Set();
  const valid = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (isValidDoctorIgnoreCode(trimmed)) {
        valid.add(trimmed);
      }
    }
  }
  return valid;
}

async function runCoreDoctor(
  config: AppConfig,
  projectDirs: string[],
  includeProjectLabel: boolean,
  checkTrackedExistence: boolean,
  options: DoctorOptions = {},
): Promise<DoctorIssue[]> {
  const noAllowlist = Boolean(options.noAllowlist);
  const issues: DoctorIssue[] = [];
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const index = await loadLibraryIndex(config.libraryPath);

  // 1. Validate library skills (SKILL.md format, kebab-case, Raycast compatibility)
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const availableNames = new Set(librarySkills.map((s) => s.name));
  const privateNames = new Set(librarySkills.filter((s) => s.isPrivate).map((s) => s.name));

  // Check private-skills directory gitignore protection when inside a git repo
  const privateLibraryDir = getPrivateLibraryPath(config);
  if (await pathExists(privateLibraryDir)) {
    const ignoreStatus = await isPrivateLibraryGitIgnored(privateLibraryDir);
    if (ignoreStatus.insideGitRepo && !ignoreStatus.ignored) {
      issues.push({
        severity: "error",
        scope: "library",
        code: "private-library-not-ignored",
        message: `Private skills directory (${privateLibraryDir}) is inside git repo ${ignoreStatus.repoRoot} without "${ignoreStatus.pattern}" in .gitignore.`,
        fixable: true,
        fix: async () => {
          await ensurePrivateLibraryIgnored(privateLibraryDir);
        },
      });
    }

    // Warn when a private skill also has a duplicate/superseded copy in public agent-skills/skills/
    for (const privName of privateNames) {
      if (!isSafeSkillSegment(privName)) continue;
      const privPath = resolveSafeChildPath(privateLibraryDir, privName);
      const pubDupPath = resolveSafeChildPath(librarySkillsDir, privName);
      if ((await pathExists(privPath)) && (await pathExists(pubDupPath))) {
        let canAutoFixShadow = false;
        try {
          const privLstat = await fs.lstat(privPath);
          if (privLstat.isDirectory() && !privLstat.isSymbolicLink()) {
            const realPriv = await fs.realpath(privPath);
            const realPub = await fs.realpath(pubDupPath).catch(() => path.resolve(pubDupPath));
            canAutoFixShadow = !pathsEqual(realPriv, realPub);
          }
        } catch {
          canAutoFixShadow = false;
        }
        issues.push({
          severity: "warn",
          scope: "library",
          code: "private-shadows-public",
          message: `Skill "${privName}" exists in both private-skills/ and agent-skills/skills/ (private version takes precedence).`,
          fixable: canAutoFixShadow,
          ...(canAutoFixShadow
            ? {
                fix: async () => {
                  // Re-verify private version is a distinct real directory before removing superseded public copy
                  const privLstat = await fs.lstat(privPath).catch(() => null);
                  if (!privLstat || privLstat.isSymbolicLink() || !privLstat.isDirectory()) return;
                  const realPriv = await fs.realpath(privPath).catch(() => null);
                  const realPub = await fs.realpath(pubDupPath).catch(() => null);
                  if (!realPriv || (realPub && pathsEqual(realPriv, realPub))) return;
                  await createSkillBackup(pubDupPath, {
                    skill: privName,
                    reason: "manual",
                    isPrivate: false,
                  }).catch(() => {});
                  await fs.rm(pubDupPath, { recursive: true, force: true });
                  await syncGlobal(config, index);
                  await syncRaycast(config, index);
                  const allDirs = [
                    ...new Set([
                      ...projectDirs.map((d) => path.resolve(d)),
                      ...config.trackedProjects.map((d) => path.resolve(d)),
                    ]),
                  ];
                  for (const dir of allDirs) {
                    if (await pathExists(dir)) {
                      await syncProject(dir, config);
                    }
                  }
                },
              }
            : {}),
        });
      }
    }
  }

  // Check for accidental --token= secret leaks in global config & index
  await checkTokenLeaks(
    [getLibraryIndexPath(config.libraryPath), getConfigPath()],
    "library",
    issues,
  );

  for (const skill of librarySkills) {
    // Never apply primary index.yaml allowlists or hashes to read-only overlay skills
    const ignoredCodes = skill.isReadOnly
      ? new Set<string>()
      : getEffectiveDoctorIgnoreSet(index, skill.name, noAllowlist);
    let skillDirIsReal = false;
    let realSkillDir: string | null = null;
    try {
      const skillDirStat = await fs.lstat(skill.dirPath);
      if (skillDirStat.isDirectory() && !skillDirStat.isSymbolicLink()) {
        skillDirIsReal = true;
        realSkillDir = await fs.realpath(skill.dirPath);
      }
    } catch {
      skillDirIsReal = false;
    }

    // Detect unexpected on-disk mutations vs recorded install/update hash (primary/private only)
    let isTampered = false;
    const recordedHash =
      !skill.isReadOnly && Object.hasOwn(index.skills, skill.name)
        ? index.skills[skill.name]?.hash
        : undefined;
    if (recordedHash && !skillDirIsReal) {
      isTampered = true;
      issues.push({
        severity: "warn",
        scope: "library",
        code: "library-skill-tampered",
        message: `[${skill.name}] Tracked library skill directory is now a symlink instead of a real directory (recorded install hash: ${recordedHash}). Inspect for tampering or run \`skillctl audit ${skill.name}\`.`,
        skill: skill.name,
        file: skill.skillMdPath,
        fixable: false,
      });
    } else if (recordedHash && skillDirIsReal) {
      try {
        const actualHash = await computeDirHash(skill.dirPath);
        if (actualHash !== recordedHash) {
          isTampered = true;
          issues.push({
            severity: "warn",
            scope: "library",
            code: "library-skill-tampered",
            message: `[${skill.name}] On-disk hash (${actualHash}) differs from recorded install hash (${recordedHash}). If you did not edit this skill manually, inspect for post-install tampering or run \`skillctl audit ${skill.name}\`.`,
            skill: skill.name,
            file: skill.skillMdPath,
            fixable: false,
          });
        }
      } catch {
        // ignore unreadable dir
      }
    }

    for (const valIssue of skill.issues) {
      if (ignoredCodes.has(valIssue.code)) {
        options.ignoredOut?.push({
          severity: VALIDATION_WARN_CODES.has(valIssue.code) ? "warn" : "error",
          scope: "library",
          code: valIssue.code,
          message: `[${skill.name}] ${valIssue.message}`,
          skill: skill.name,
          file: valIssue.relPath ? path.join(skill.dirPath, valIssue.relPath) : skill.skillMdPath,
          fixable: false,
        });
        continue;
      }

      let fixable = false;
      let fix: (() => Promise<void>) | undefined;

      if (
        !skill.isReadOnly &&
        skillDirIsReal &&
        realSkillDir &&
        valIssue.code === "script-not-executable" &&
        valIssue.relPath &&
        process.platform !== "win32"
      ) {
        const scriptsDirPath = path.join(skill.dirPath, "scripts");
        const scriptPath = path.resolve(skill.dirPath, valIssue.relPath);
        if (isPathInside(scriptPath, scriptsDirPath)) {
          try {
            const scriptsDirStat = await fs.lstat(scriptsDirPath);
            const st = await fs.lstat(scriptPath);
            if (
              scriptsDirStat.isDirectory() &&
              !scriptsDirStat.isSymbolicLink() &&
              st.isFile() &&
              !st.isSymbolicLink()
            ) {
              const realScriptPath = await fs.realpath(scriptPath);
              if (isPathInside(realScriptPath, realSkillDir)) {
                fixable = true;
                fix = async () => {
                  const dirSt = await fs.lstat(scriptsDirPath);
                  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
                    throw new Error(
                      `Refusing to chmod script inside symlinked scripts/ directory: ${scriptsDirPath}`,
                    );
                  }
                  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
                  const fh = await fs.open(scriptPath, flags);
                  try {
                    const fhStat = await fh.stat();
                    if (!fhStat.isFile()) {
                      throw new Error(`Target is no longer a regular file: ${scriptPath}`);
                    }
                    const mode = fhStat.mode & 0o777;
                    // Add execute bit wherever read bit is set (e.g. 0644 -> 0755, 0600 -> 0700)
                    const nextMode = mode | ((mode & 0o444) >> 2) | 0o100;
                    await fh.chmod(nextMode);
                  } finally {
                    await fh.close();
                  }
                  if (!isTampered) {
                    await refreshRecordedSkillHash(config.libraryPath, skill.name, skill.dirPath, {
                      onlyIfTracked: true,
                    });
                  }
                };
              }
            }
          } catch {
            // unreadable or symlinked script
          }
        }
      } else if (!skill.isReadOnly && skillDirIsReal && valIssue.code === "invalid-frontmatter") {
        try {
          const st = await fs.lstat(skill.skillMdPath);
          if (st.isFile() && !st.isSymbolicLink()) {
            const rawMd = await fs.readFile(skill.skillMdPath, "utf8");
            if (tryFixSingleLineFrontmatterDescription(rawMd) !== null) {
              fixable = true;
              fix = async () => {
                const dirSt = await fs.lstat(skill.dirPath);
                if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
                  throw new Error(
                    `Refusing to modify SKILL.md inside symlinked skill directory: ${skill.dirPath}`,
                  );
                }
                const latestStat = await fs.lstat(skill.skillMdPath);
                if (!latestStat.isFile() || latestStat.isSymbolicLink()) {
                  throw new Error(`Refusing to modify non-regular SKILL.md: ${skill.skillMdPath}`);
                }
                const freshMd = await fs.readFile(skill.skillMdPath, "utf8");
                const repaired = tryFixSingleLineFrontmatterDescription(freshMd);
                if (!repaired) {
                  throw new Error(
                    `SKILL.md changed and is no longer safely auto-fixable: ${skill.skillMdPath}`,
                  );
                }
                await writeFileAtomic(skill.skillMdPath, repaired);
                if (!isTampered) {
                  await refreshRecordedSkillHash(config.libraryPath, skill.name, skill.dirPath, {
                    onlyIfTracked: true,
                  });
                }
              };
            }
          }
        } catch {
          // unreadable SKILL.md
        }
      }

      issues.push({
        severity: VALIDATION_WARN_CODES.has(valIssue.code) ? "warn" : "error",
        scope: "library",
        code: valIssue.code,
        message: `[${skill.name}] ${valIssue.message}`,
        skill: skill.name,
        file: valIssue.relPath ? path.join(skill.dirPath, valIssue.relPath) : skill.skillMdPath,
        fixable,
        ...(fix ? { fix } : {}),
      });
    }
  }

  // 2. Check index.yaml references to missing skills & global context budget
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  let globalDescChars = 0;
  for (const globalSkill of index.global) {
    if (!availableNames.has(globalSkill)) {
      issues.push({
        severity: "error",
        scope: "global",
        code: "missing-library-skill",
        message: `Global skill "${globalSkill}" in index.yaml does not exist in ${librarySkillsDir}.`,
        fixable: false,
      });
    } else {
      globalDescChars += skillByName.get(globalSkill)?.descriptionChars ?? 0;
    }
  }

  if (
    index.global.length > RECOMMENDED_MAX_GLOBAL_SKILLS ||
    globalDescChars > RECOMMENDED_MAX_GLOBAL_DESC_CHARS
  ) {
    issues.push({
      severity: "warn",
      scope: "global",
      code: "global-context-budget",
      message: `Global skills are heavy: ${index.global.length} always-on skills (~${estimateTokens(globalDescChars)} description tokens). Consider moving stack-specific skills to per-project manifests.`,
      fixable: false,
    });
  }

  // Trigger collisions among global skills
  const globalCollisionPairs = new Set<string>();
  const globalSkillInfos = index.global
    .map((n) => skillByName.get(n))
    .filter((s): s is SkillInfo => Boolean(s));
  for (const col of detectTriggerCollisions(globalSkillInfos)) {
    globalCollisionPairs.add(`${col.skillA}\0${col.skillB}`);
    issues.push({
      severity: "warn",
      scope: "global",
      code: "trigger-collision",
      message: `Possible trigger collision between global skills "${col.skillA}" and "${col.skillB}" (${Math.round(col.similarity * 100)}% overlap on: ${col.sharedKeywords.slice(0, 6).join(", ")}). Clarify descriptions or add negative triggers.`,
      fixable: false,
    });
  }

  // 3. Broken symlinks in global and raycast folders
  await checkBrokenSymlinks(getGlobalAgentsSkillsDir(), "global", issues);
  if (config.agents.claude) {
    await checkBrokenSymlinks(getGlobalClaudeSkillsDir(), "global", issues);
  }
  if (config.agents.antigravity) {
    await checkBrokenSymlinks(getGlobalAntigravitySkillsDir(), "global", issues);
  }
  for (const extraGlobal of config.extraTargets?.global ?? []) {
    if (extraGlobal.trim()) {
      await checkBrokenSymlinks(expandHome(extraGlobal), "global", issues);
    }
  }
  await checkBrokenSymlinks(getGlobalCursorSkillsDir(), "global", issues);
  await checkBrokenSymlinks(getRaycastSkillsDir(), "raycast", issues);

  // 3b. Legacy/stale duplicates in ~/.cursor/skills/ and unmanaged copies in ~/.agents/skills/
  const globalSet = new Set(index.global);
  try {
    const cursorDir = getGlobalCursorSkillsDir();
    const cursorEntries = await fs.readdir(cursorDir, { withFileTypes: true });
    for (const entry of cursorEntries) {
      if (entry.name.startsWith(".") || !isSafeSkillSegment(entry.name)) continue;
      if (!availableNames.has(entry.name)) continue;
      const dupPath = resolveSafeChildPath(cursorDir, entry.name);
      let isSafeToDelete = false;
      try {
        const st = await fs.lstat(dupPath);
        const libSource = await resolveSkillSourceDir(config, entry.name);
        if (libSource) {
          const realLib = await fs.realpath(libSource.dir).catch(() => path.resolve(libSource.dir));
          if (st.isSymbolicLink()) {
            const rawTarget = await fs.readlink(dupPath);
            const resolvedTarget = path.resolve(path.dirname(dupPath), rawTarget);
            const realTarget = await fs.realpath(resolvedTarget).catch(() => resolvedTarget);
            isSafeToDelete = pathsEqual(realTarget, realLib);
          } else if (st.isDirectory()) {
            const realDup = await fs.realpath(dupPath).catch(() => path.resolve(dupPath));
            if (!pathsEqual(realDup, realLib)) {
              isSafeToDelete =
                (await computeDirHash(dupPath)) === (await computeDirHash(libSource.dir));
            }
          }
        }
      } catch {
        isSafeToDelete = false;
      }
      issues.push({
        severity: "warn",
        scope: "global",
        code: "legacy-cursor-duplicate",
        message: isSafeToDelete
          ? `Legacy skill "${entry.name}" in ~/.cursor/skills/ duplicates your central library (Cursor already reads ~/.agents/skills/ and .agents/skills/).`
          : `Legacy skill "${entry.name}" in ~/.cursor/skills/ differs from your central library; review before removing manually.`,
        fixable: isSafeToDelete,
        ...(isSafeToDelete
          ? {
              fix: async () => {
                await fs.rm(dupPath, { recursive: true, force: true });
              },
            }
          : {}),
      });
    }
  } catch {
    // ~/.cursor/skills may not exist
  }

  try {
    const agentsDir = getGlobalAgentsSkillsDir();
    const agentsEntries = await fs.readdir(agentsDir, { withFileTypes: true });
    for (const entry of agentsEntries) {
      if (entry.name.startsWith(".") || !isSafeSkillSegment(entry.name)) continue;
      if (globalSet.has(entry.name) || !availableNames.has(entry.name)) continue;
      const dupPath = resolveSafeChildPath(agentsDir, entry.name);
      const lstat = await fs.lstat(dupPath);
      if (!lstat.isSymbolicLink() && lstat.isDirectory()) {
        let matchesLibrary = false;
        try {
          const libSource = await resolveSkillSourceDir(config, entry.name);
          if (libSource) {
            const realLib = await fs
              .realpath(libSource.dir)
              .catch(() => path.resolve(libSource.dir));
            const realDup = await fs.realpath(dupPath).catch(() => path.resolve(dupPath));
            if (!pathsEqual(realDup, realLib)) {
              matchesLibrary =
                (await computeDirHash(dupPath)) === (await computeDirHash(libSource.dir));
            }
          }
        } catch {
          matchesLibrary = false;
        }
        issues.push({
          severity: "warn",
          scope: "global",
          code: "legacy-global-copy",
          message: matchesLibrary
            ? `Unmanaged folder "${entry.name}" in ~/.agents/skills/ duplicates your central library but is not in global.`
            : `Unmanaged folder "${entry.name}" in ~/.agents/skills/ differs from your central library; review before removing manually.`,
          fixable: matchesLibrary,
          ...(matchesLibrary
            ? {
                fix: async () => {
                  await fs.rm(dupPath, { recursive: true, force: true });
                },
              }
            : {}),
        });
      }
    }
  } catch {
    // ~/.agents/skills may not exist
  }

  // 4. Raycast duplicates with global & stale activeProject
  try {
    const raycastDir = getRaycastSkillsDir();
    const raycastEntries = await fs.readdir(raycastDir);
    for (const name of raycastEntries) {
      if (name.startsWith(".") || !isSafeSkillSegment(name)) continue;
      if (globalSet.has(name)) {
        const dupPath = resolveSafeChildPath(raycastDir, name);
        let isSafeToDelete = false;
        try {
          const st = await fs.lstat(dupPath);
          const libSource = await resolveSkillSourceDir(config, name);
          if (libSource) {
            const realLib = await fs
              .realpath(libSource.dir)
              .catch(() => path.resolve(libSource.dir));
            if (st.isSymbolicLink()) {
              const rawTarget = await fs.readlink(dupPath);
              const resolvedTarget = path.resolve(path.dirname(dupPath), rawTarget);
              const realTarget = await fs.realpath(resolvedTarget).catch(() => resolvedTarget);
              isSafeToDelete = pathsEqual(realTarget, realLib);
            } else if (st.isDirectory()) {
              const realDup = await fs.realpath(dupPath).catch(() => path.resolve(dupPath));
              if (!pathsEqual(realDup, realLib)) {
                isSafeToDelete =
                  (await computeDirHash(dupPath)) === (await computeDirHash(libSource.dir));
              }
            }
          }
        } catch {
          isSafeToDelete = false;
        }
        issues.push({
          severity: "warn",
          scope: "raycast",
          code: "raycast-global-duplicate",
          message: isSafeToDelete
            ? `"${name}" is in both ~/.agents/skills (global) and ~/.config/raycast/skills.`
            : `"${name}" in ~/.config/raycast/skills differs from your central library; review before removing manually.`,
          fixable: isSafeToDelete,
          ...(isSafeToDelete
            ? {
                fix: async () => {
                  const st = await fs.lstat(dupPath).catch(() => null);
                  if (!st) return;
                  if (!st.isSymbolicLink()) {
                    const libSource = await resolveSkillSourceDir(config, name);
                    if (!libSource) return;
                    if ((await computeDirHash(dupPath)) !== (await computeDirHash(libSource.dir))) {
                      return;
                    }
                  }
                  await fs.rm(dupPath, { recursive: true, force: true });
                  if (config.raycast.pinned.includes(name)) {
                    config.raycast.pinned = config.raycast.pinned.filter((p) => p !== name);
                    await saveConfig(config);
                  }
                },
              }
            : {}),
        });
      }
    }
  } catch {
    // Raycast dir may not exist yet
  }

  if (
    checkTrackedExistence &&
    config.raycast.activeProject &&
    !projectDirs.some((d) => pathsEqual(d, config.raycast.activeProject!)) &&
    !(await pathExists(config.raycast.activeProject))
  ) {
    const staleRaycastProj = config.raycast.activeProject;
    issues.push({
      severity: "warn",
      scope: "raycast",
      code: "stale-raycast-project",
      message: `Raycast active project directory no longer exists: ${staleRaycastProj}`,
      fixable: true,
      fix: async () => {
        delete config.raycast.activeProject;
        await syncRaycast(config, index);
        await saveConfig(config);
      },
    });
  }

  // 5. Project checks
  for (const dir of projectDirs) {
    if (checkTrackedExistence && !(await pathExists(dir))) {
      issues.push({
        severity: "warn",
        scope: "project",
        code: "stale-tracked-project",
        message: `Tracked project directory no longer exists: ${dir}`,
        projectDir: dir,
        fixable: true,
        fix: async () => {
          config.trackedProjects = config.trackedProjects.filter((p) => !pathsEqual(p, dir));
          if (config.raycast.activeProject && pathsEqual(config.raycast.activeProject, dir)) {
            delete config.raycast.activeProject;
            await syncRaycast(config, index);
          }
          await saveConfig(config);
        },
      });
      continue;
    }

    await checkProjectDoctorIssues(
      config,
      index,
      dir,
      librarySkillsDir,
      availableNames,
      privateNames,
      globalSet,
      skillByName,
      globalCollisionPairs,
      issues,
      includeProjectLabel,
    );
  }

  return issues;
}

export async function runDoctor(
  config: AppConfig,
  projectDir?: string,
  options: DoctorOptions = {},
): Promise<DoctorIssue[]> {
  return runCoreDoctor(config, projectDir ? [projectDir] : [], false, false, options);
}

export async function runDoctorAll(
  config: AppConfig,
  options: DoctorOptions = {},
): Promise<DoctorIssue[]> {
  return runCoreDoctor(config, config.trackedProjects, true, true, options);
}

export async function runDoctorWorkspaces(
  config: AppConfig,
  rootDir: string,
  options: DoctorOptions = {},
): Promise<DoctorIssue[]> {
  const wsDirs = await discoverWorkspaceDirs(rootDir);
  const manifestWorkspaces: string[] = [];
  for (const wsDir of wsDirs) {
    try {
      const loaded = await loadMergedProjectManifest(wsDir);
      if (loaded.merged) {
        manifestWorkspaces.push(wsDir);
      }
    } catch {
      // Invalid workspace manifest will be reported by runCoreDoctor
      manifestWorkspaces.push(wsDir);
    }
  }

  const issues = await runCoreDoctor(
    config,
    [rootDir, ...manifestWorkspaces],
    true,
    false,
    options,
  );

  // Check root<->workspace duplicate skills and combined workspace context budgets
  let rootSkillNames = new Set<string>();
  try {
    const rootLoaded = await loadMergedProjectManifest(rootDir);
    if (rootLoaded.merged) {
      rootSkillNames = new Set(Object.keys(rootLoaded.merged.skills));
    }
  } catch {
    // already reported
  }

  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));

  const rootUnmanaged = await discoverProjectUnmanagedSkills(
    rootDir,
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );

  for (const wsDir of manifestWorkspaces) {
    let wsLoaded;
    try {
      wsLoaded = await loadMergedProjectManifest(wsDir);
    } catch {
      continue;
    }
    if (!wsLoaded.merged) continue;
    const wsRel = path.relative(rootDir, wsDir).split(path.sep).join("/");
    const wsSkillNames = Object.keys(wsLoaded.merged.skills);

    // 1. Root <-> workspace duplicate skill detection
    for (const skillName of wsSkillNames) {
      if (rootSkillNames.has(skillName)) {
        issues.push({
          severity: "warn",
          scope: "project",
          code: "workspace-root-duplicate",
          skill: skillName,
          projectDir: wsDir,
          message: `Skill "${skillName}" is enabled in both monorepo root and workspace "${wsRel}". Remove it from one manifest to avoid duplicate context.`,
          fixable: false,
        });
      }
    }

    // 2. Combined global + root + workspace context budget (including root & workspace unmanaged skills)
    const wsUnmanaged = await discoverProjectUnmanagedSkills(
      wsDir,
      config.libraryPath,
      getPrivateLibraryPath(config),
      config.extraLibraries,
    );
    const combinedCharsByName = new Map<string, number>();
    for (const name of [...index.global, ...rootSkillNames, ...wsSkillNames]) {
      if (!combinedCharsByName.has(name)) {
        combinedCharsByName.set(name, skillByName.get(name)?.descriptionChars ?? 0);
      }
    }
    for (const u of [...rootUnmanaged, ...wsUnmanaged]) {
      if (!combinedCharsByName.has(u.name)) {
        combinedCharsByName.set(u.name, u.info.descriptionChars ?? 0);
      }
    }
    const combinedChars = [...combinedCharsByName.values()].reduce((sum, n) => sum + n, 0);
    if (
      combinedCharsByName.size > RECOMMENDED_MAX_PROJECT_SKILLS ||
      combinedChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS
    ) {
      issues.push({
        severity: "warn",
        scope: "project",
        code: "workspace-context-budget",
        projectDir: wsDir,
        message: `Workspace "${wsRel}" combined context budget (global + root + workspace) is heavy: ${combinedCharsByName.size} active skills (~${estimateTokens(combinedChars)} desc tokens; recommended <= ${RECOMMENDED_MAX_PROJECT_SKILLS} skills / <= ${estimateTokens(RECOMMENDED_MAX_PROJECT_DESC_CHARS)} tokens).`,
        fixable: false,
      });
    }
  }

  return issues;
}
