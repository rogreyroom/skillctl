import fs from "node:fs/promises";
import path from "node:path";
import { detectTriggerCollisions } from "./collisions.js";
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
  listLibrarySkills,
  loadLibraryIndex,
  RECOMMENDED_MAX_GLOBAL_DESC_CHARS,
  RECOMMENDED_MAX_GLOBAL_SKILLS,
  RECOMMENDED_MAX_PROJECT_DESC_CHARS,
  RECOMMENDED_MAX_PROJECT_SKILLS,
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
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "./paths.js";
import type {
  AppConfig,
  DoctorIssue,
  LibraryIndex,
  SkillInfo,
} from "./types.js";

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
    } catch {
      issues.push({
        severity: "error",
        scope,
        code: "broken-symlink",
        message: `${labelPrefix}Broken symlink: ${fullPath}`,
        ...(projectDir ? { projectDir } : {}),
        fixable: true,
        fix: async () => {
          await fs.unlink(fullPath);
        },
      });
    }
  }
}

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
      if (/--token(?:=|\s+)\S+/i.test(content)) {
        issues.push({
          severity: "error",
          scope,
          code: "token-leak-detected",
          message: `${labelPrefix}Possible --token secret detected in ${file}. Remove any token from config/manifest files immediately.`,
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
    [agentsStat, claudeStat] = await Promise.all([
      fs.lstat(agentsPath),
      fs.lstat(claudePath),
    ]);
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
    [
      getProjectManifestPath(projectDir),
      getProjectLocalManifestPath(projectDir),
    ],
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
    if (resolvedExtra.startsWith(path.resolve(projectDir) + path.sep)) {
      await checkBrokenSymlinks(
        resolvedExtra,
        "project",
        issues,
        projectDir,
        prefix,
      );
    }
  }

  const { merged: manifest } = await loadMergedProjectManifest(projectDir);
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    getPrivateLibraryPath(config),
  );

  // Combined project + global context budget & trigger collision checks
  const activeSkillsMap = new Map<string, { name: string; description?: string; descriptionChars: number }>();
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
  for (const skillName of Object.keys(manifest?.skills ?? {})) {
    const info = skillByName.get(skillName);
    if (info && !activeSkillsMap.has(skillName)) {
      activeSkillsMap.set(skillName, {
        name: skillName,
        description: info.description,
        descriptionChars: info.descriptionChars ?? 0,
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

  const hasProjectSkills =
    Object.keys(manifest?.skills ?? {}).length > 0 || unmanaged.length > 0;
  if (hasProjectSkills) {
    const activeList = [...activeSkillsMap.values()];
    const totalDescChars = activeList.reduce(
      (sum, s) => sum + s.descriptionChars,
      0,
    );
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

  const useClaude = manifest.claude ?? config.agents.claude;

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
      privateNames.has(skillName) ||
        entry.private ||
        index.skills[skillName]?.private,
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

  const libraryExists = await pathExists(librarySkillsDir);
  // Missing in library (skip optional private refs, ephemeral temp skills, and committed repo copies in stateless CI without a local library)
  if (!availableNames.has(skillName)) {
    if (entry.temp) {
      const tempPath = resolveSafeChildPath(
        getProjectTempSkillsDir(projectDir),
        skillName,
      );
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
    if (globalSet.has(skillName)) {
      issues.push({
        severity: "warn",
        scope: "project",
        code: "project-global-duplicate",
        message: `${prefix}"${skillName}" is enabled both globally and in this project.`,
        projectDir,
        fixable: true,
        fix: async () => {
          const latest = await loadMergedProjectManifest(projectDir);
          if (latest.shared?.skills[skillName]) {
            delete latest.shared.skills[skillName];
            await saveProjectManifest(projectDir, latest.shared);
            await removeManifestIfEmpty(getProjectManifestPath(projectDir));
          }
          if (latest.local?.skills[skillName]) {
            delete latest.local.skills[skillName];
            await saveProjectLocalManifest(projectDir, latest.local);
            await removeManifestIfEmpty(
              getProjectLocalManifestPath(projectDir),
            );
          }
          await removeProjectSkillFiles(
            projectDir,
            skillName,
            useClaude,
            config.extraTargets?.project,
          );
          await syncProject(projectDir, config);
        },
      });
    }

    // Missing link/copy on disk
    const installedPath = resolveSafeChildPath(
      getProjectAgentsSkillsDir(projectDir),
      skillName,
    );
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

    // Guardrail: private skill must not be a committed real directory copy inside project
    if (isPrivateSkill) {
      try {
        const st = await fs.lstat(installedPath);
        if (!st.isSymbolicLink()) {
          issues.push({
            severity: "error",
            scope: "project",
            code: "private-skill-in-repo",
            message: `${prefix}Private skill "${skillName}" exists as a real copied directory in ${installedPath} (risk of leaking to git). Replace with a symlink.`,
            projectDir,
            fixable: false,
          });
        }
      } catch {
        // ignore
      }
    }

    // Drift detection for copied skills (or hash + metadata verification in stateless CI)
    if (entry.mode === "copy") {
      const librarySkillDir = path.join(librarySkillsDir, skillName);
      if (!availableNames.has(skillName) && !libraryExists) {
        try {
          const localHash = await computeDirHash(installedPath);
          if (entry.hash && localHash !== entry.hash) {
            issues.push({
              severity: "error",
              scope: "project",
              code: "copied-skill-hash-mismatch",
              message: `${prefix}Copied skill "${skillName}" on disk (${localHash}) does not match .skillctl.json lock hash (${entry.hash}).`,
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
              projectDir,
              fixable: false,
            });
          }
        } catch {
          // ignore hash errors on unreadable dir
        }
      } else {
        try {
          const libHash = await computeDirHash(librarySkillDir);
          const localHash = await computeDirHash(installedPath);
          if (libHash !== localHash) {
            issues.push({
              severity: "warn",
              scope: "project",
              code: "copied-skill-drift",
              message: `${prefix}Copied skill "${skillName}" differs from the library version (local: ${localHash}, library: ${libHash}).`,
              projectDir,
              fixable: true,
              fix: async () => {
                const newHash = await copySkillDir(
                  librarySkillDir,
                  installedPath,
                );
                if (useClaude) {
                  await copySkillDir(
                    librarySkillDir,
                    path.join(
                      getProjectClaudeSkillsDir(projectDir),
                      skillName,
                    ),
                  );
                }
                for (const extraRel of config.extraTargets?.project ?? []) {
                  const normalizedRel = normalizeProjectTargetPath(extraRel);
                  if (!normalizedRel) continue;
                  const resolvedExtra = path.resolve(projectDir, normalizedRel);
                  if (
                    resolvedExtra.startsWith(path.resolve(projectDir) + path.sep)
                  ) {
                    await copySkillDir(
                      librarySkillDir,
                      resolveSafeChildPath(resolvedExtra, skillName),
                    );
                  }
                }
                const latest = await loadMergedProjectManifest(projectDir);
                if (latest.shared?.skills[skillName]) {
                  latest.shared.skills[skillName].hash = newHash;
                  await saveProjectManifest(projectDir, latest.shared);
                }
                if (latest.local?.skills[skillName]) {
                  latest.local.skills[skillName].hash = newHash;
                  await saveProjectLocalManifest(projectDir, latest.local);
                }
              },
            });
          }
        } catch {
          // ignore hash errors on unreadable dir
        }
      }
    }
  }
}

async function runCoreDoctor(
  config: AppConfig,
  projectDirs: string[],
  includeProjectLabel: boolean,
  checkTrackedExistence: boolean,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const index = await loadLibraryIndex(config.libraryPath);

  // 1. Validate library skills (SKILL.md format, kebab-case, Raycast compatibility)
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
  );
  const availableNames = new Set(librarySkills.map((s) => s.name));
  const privateNames = new Set(
    librarySkills.filter((s) => s.isPrivate).map((s) => s.name),
  );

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
      const pubDupPath = resolveSafeChildPath(librarySkillsDir, privName);
      if (await pathExists(pubDupPath)) {
        issues.push({
          severity: "warn",
          scope: "library",
          code: "private-shadows-public",
          message: `Skill "${privName}" exists in both private-skills/ and agent-skills/skills/ (private version takes precedence).`,
          fixable: true,
          fix: async () => {
            await fs.rm(pubDupPath, { recursive: true, force: true });
            await syncGlobal(config, index);
            await syncRaycast(config, index);
            for (const dir of projectDirs) {
              if (await pathExists(dir)) {
                await syncProject(dir, config);
              }
            }
          },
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
    for (const valIssue of skill.issues) {
      issues.push({
        severity: VALIDATION_WARN_CODES.has(valIssue.code) ? "warn" : "error",
        scope: "library",
        code: valIssue.code,
        message: `[${skill.name}] ${valIssue.message}`,
        fixable: false,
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
    await checkBrokenSymlinks(
      getGlobalAntigravitySkillsDir(),
      "global",
      issues,
    );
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
      if (entry.name.startsWith(".")) continue;
      if (!availableNames.has(entry.name)) continue;
      const dupPath = path.join(cursorDir, entry.name);
      issues.push({
        severity: "warn",
        scope: "global",
        code: "legacy-cursor-duplicate",
        message: `Legacy skill "${entry.name}" in ~/.cursor/skills/ duplicates your central library (Cursor already reads ~/.agents/skills/ and .agents/skills/).`,
        fixable: true,
        fix: async () => {
          await fs.rm(dupPath, { recursive: true, force: true });
        },
      });
    }
  } catch {
    // ~/.cursor/skills may not exist
  }

  try {
    const agentsDir = getGlobalAgentsSkillsDir();
    const agentsEntries = await fs.readdir(agentsDir, { withFileTypes: true });
    for (const entry of agentsEntries) {
      if (entry.name.startsWith(".")) continue;
      if (globalSet.has(entry.name) || !availableNames.has(entry.name)) continue;
      const dupPath = path.join(agentsDir, entry.name);
      const lstat = await fs.lstat(dupPath);
      if (!lstat.isSymbolicLink() && lstat.isDirectory()) {
        issues.push({
          severity: "warn",
          scope: "global",
          code: "legacy-global-copy",
          message: `Unmanaged folder "${entry.name}" in ~/.agents/skills/ duplicates your central library but is not in global.`,
          fixable: true,
          fix: async () => {
            await fs.rm(dupPath, { recursive: true, force: true });
          },
        });
      }
    }
  } catch {
    // ~/.agents/skills may not exist
  }

  // 4. Raycast duplicates with global
  try {
    const raycastEntries = await fs.readdir(getRaycastSkillsDir());
    for (const name of raycastEntries) {
      if (globalSet.has(name)) {
        const dupPath = path.join(getRaycastSkillsDir(), name);
        issues.push({
          severity: "warn",
          scope: "raycast",
          code: "raycast-global-duplicate",
          message: `"${name}" is in both ~/.agents/skills (global) and ~/.config/raycast/skills.`,
          fixable: true,
          fix: async () => {
            await fs.rm(dupPath, { recursive: true, force: true });
          },
        });
      }
    }
  } catch {
    // Raycast dir may not exist yet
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
          config.trackedProjects = config.trackedProjects.filter(
            (p) => path.resolve(p) !== path.resolve(dir),
          );
          if (
            config.raycast.activeProject &&
            path.resolve(config.raycast.activeProject) === path.resolve(dir)
          ) {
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
): Promise<DoctorIssue[]> {
  return runCoreDoctor(
    config,
    projectDir ? [projectDir] : [],
    false,
    false,
  );
}

export async function runDoctorAll(config: AppConfig): Promise<DoctorIssue[]> {
  return runCoreDoctor(config, config.trackedProjects, true, true);
}
