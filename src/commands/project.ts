import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  removeManifestIfEmpty,
  saveConfig,
  saveProjectLocalManifest,
  saveProjectManifest,
  trackProject,
} from "../config.js";
import { discoverWorkspaceDirs } from "../detect.js";
import { findGlobalDuplicates } from "../duplicates.js";
import {
  computeDirHash,
  discoverProjectUnmanagedSkills,
  expandSkillTargets,
  inspectSkillDir,
  isValidTag,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  resolveSkillSourceDir,
} from "../library.js";
import {
  pathExists,
  removeProjectSkillFiles,
  resolveGitInfo,
  syncGitExclude,
  syncGitIgnoreFile,
  syncProject,
  syncRaycast,
} from "../linker.js";
import {
  parseNpmInstallSource,
  resolveLocalSkillSource,
} from "../install/sources.js";
import { runInstallCommand } from "./install.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  isHomeDirectory,
  isSafeSkillSegment,
  redactUrlCredentials,
  resolveProjectDir,
  resolveSafeChildPath,
  resolveWorkspaceProjectDir,
} from "../paths.js";
import type { InstallMode, ProjectManifest, SkillInfo } from "../types.js";
import {
  badge,
  formatSkillRow,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export function sanitizeSharedManifestSource(rawSource?: string): string | undefined {
  if (!rawSource) return undefined;
  const trimmed = rawSource.trim();
  if (!trimmed) return undefined;
  // Never commit local machine filesystem paths or file:// URLs into shared .skillctl.json
  if (
    path.isAbsolute(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    /^\.\.?[\\/]/.test(trimmed) ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^file:/i.test(trimmed)
  ) {
    return undefined;
  }
  return redactUrlCredentials(trimmed);
}

export interface AddOptions {
  copy?: boolean;
  link?: boolean;
  privateRef?: boolean;
  temp?: boolean;
  force?: boolean;
  quiet?: boolean;
  dir?: string;
  workspace?: string;
}

export async function runProjectAddCommand(
  skillNames: string[],
  options: AddOptions,
): Promise<void> {
  if (options.copy && options.link) {
    console.error(pc.red("Cannot combine --copy with --link."));
    process.exitCode = 1;
    return;
  }
  let projectDir: string;
  if (options.workspace) {
    try {
      const resolved = await resolveWorkspaceProjectDir(
        options.dir,
        options.workspace,
      );
      projectDir = resolved.workspaceDir;
    } catch (err) {
      console.error(
        pc.red(
          sanitizeTerminalText(
            err instanceof Error ? err.message : String(err),
          ),
        ),
      );
      process.exitCode = 1;
      return;
    }
  } else {
    projectDir = await resolveProjectDir(options.dir);
  }
  if (isHomeDirectory(projectDir)) {
    console.error(
      pc.red(
        `Refusing to add project skills in your home directory (${projectDir}) because ~/.agents/skills is your global directory.`,
      ),
    );
    console.error(
      pc.dim(
        "  Run inside a project repository, pass --dir <project>, or use `skillctl global add` instead.",
      ),
    );
    process.exitCode = 1;
    return;
  }
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const availableNames = new Set(librarySkills.map((s) => s.name));
  const globalSet = new Set(index.global);

  const existing = await loadMergedProjectManifest(projectDir);
  const mergedSkills = existing.merged?.skills ?? {};

  let targets = skillNames;
  if (targets.length === 0) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Provide at least one skill name (`skillctl add <skill>`) in non-interactive mode.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const candidates = librarySkills.filter(
      (s) => !mergedSkills[s.name] && !globalSet.has(s.name),
    );
    if (candidates.length === 0) {
      console.log(pc.yellow("No additional library skills available to add."));
      return;
    }
    const chosen = await p.multiselect({
      message: "Select skills to add to this project:",
      options: candidates.map((s) => ({
        value: s.name,
        label: s.name,
        hint: s.description ? sanitizeTerminalText(s.description) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targets = chosen as string[];
  } else {
    const expanded = expandSkillTargets(targets, index);
    if (expanded.unknownGroups.length > 0) {
      console.error(
        pc.red(
          `Unknown skill group(s) in index.yaml: ${expanded.unknownGroups.join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    targets = expanded.resolved;
  }

  const missing = targets.filter((n) => !availableNames.has(n));
  if (missing.length > 0) {
    console.error(
      pc.red(`Unknown skill(s) not in library: ${missing.join(", ")}`),
    );
    process.exitCode = 1;
    return;
  }

  // Bidirectional duplicate check: project vs global
  const dups = findGlobalDuplicates(targets, index);
  if (dups.length > 0 && !options.force) {
    if (!options.quiet) {
      console.log(
        pc.yellow(
          `Warning: already active globally (skipping; pass --force to add anyway): ${dups.join(", ")}`,
        ),
      );
    }
    targets = targets.filter((n) => !globalSet.has(n));
  }

  if (targets.length === 0) return;

  const sharedManifest: ProjectManifest = existing.shared ?? {
    skills: {},
    claude: config.agents.claude,
  };
  const localManifest: ProjectManifest = existing.local ?? {
    skills: {},
    claude: config.agents.claude,
    gitExclude: true,
  };

  let dirtyShared = false;
  let dirtyLocal = false;
  const switchedToLinkNames = new Set<string>();

  const explicitMode: InstallMode | undefined = options.copy
    ? "copy"
    : options.link
      ? "link"
      : undefined;

  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const blockedPrivateCopy: string[] = [];

  for (const name of targets) {
    const isPrivateSkill = Boolean(
      skillByName.get(name)?.isPrivate || index.skills[name]?.private,
    );
    const mode = options.temp
      ? "link"
      : explicitMode ?? index.skills[name]?.defaultMode ?? "link";

    if (options.temp) {
      if (sharedManifest.skills[name]?.mode === "copy") {
        switchedToLinkNames.add(name);
      }
      localManifest.skills[name] = {
        mode: "link",
        temp: true,
        createdAt: new Date().toISOString(),
      };
      dirtyLocal = true;
      if (sharedManifest.skills[name]) {
        delete sharedManifest.skills[name];
        dirtyShared = true;
      }
      continue;
    }

    if (options.privateRef) {
      if (sharedManifest.skills[name]?.mode === "copy") {
        switchedToLinkNames.add(name);
      }
      const safeSource = sanitizeSharedManifestSource(index.skills[name]?.source);
      sharedManifest.skills[name] = {
        mode: "link",
        private: true,
        ...(safeSource ? { source: safeSource } : {}),
      };
      dirtyShared = true;
      if (localManifest.skills[name]) {
        delete localManifest.skills[name];
        dirtyLocal = true;
      }
      continue;
    }

    if (isPrivateSkill && mode === "copy") {
      blockedPrivateCopy.push(name);
      continue;
    }

    if (mode === "copy") {
      const rawSource = index.skills[name]?.source;
      const publicSource =
        rawSource && !parseNpmInstallSource(rawSource)
          ? sanitizeSharedManifestSource(rawSource)
          : undefined;
      const recordedCommit = index.skills[name]?.commit;
      sharedManifest.skills[name] = {
        mode: "copy",
        ...(publicSource ? { source: publicSource } : {}),
        ...(recordedCommit ? { commit: recordedCommit } : {}),
      };
      dirtyShared = true;
      if (localManifest.skills[name]) {
        delete localManifest.skills[name];
        dirtyLocal = true;
      }
    } else {
      if (sharedManifest.skills[name]?.mode === "copy") {
        switchedToLinkNames.add(name);
      }
      localManifest.skills[name] = { mode: "link" };
      dirtyLocal = true;
      if (sharedManifest.skills[name]) {
        delete sharedManifest.skills[name];
        dirtyShared = true;
      }
    }
  }

  if (blockedPrivateCopy.length > 0) {
    console.error(
      pc.red(
        `Refusing to --copy private skill(s) into repository: ${blockedPrivateCopy.join(", ")}.`,
      ),
    );
    console.error(
      pc.dim(
        "  Use personal symlink mode (`skillctl add <skill>`), or `--private-ref` to add a reference-only entry in .skillctl.json for teammates with their own token.",
      ),
    );
    process.exitCode = 1;
    if (!dirtyShared && !dirtyLocal) return;
  }

  if (dirtyShared) {
    await saveProjectManifest(projectDir, sharedManifest);
    await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
      claude: config.agents.claude,
    });
  }
  if (dirtyLocal) {
    await saveProjectLocalManifest(projectDir, localManifest);
    await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir), {
      claude: config.agents.claude,
    });
  }

  await trackProject(config, projectDir);
  const result = await syncProject(projectDir, config, undefined, {
    ...(switchedToLinkNames.size > 0
      ? { replaceRealDirSkills: switchedToLinkNames }
      : {}),
  });

  const addedNames = targets.filter((n) => !blockedPrivateCopy.includes(n));
  if (addedNames.length > 0 && !options.quiet) {
    console.log(
      pc.green(
        `Added ${addedNames.join(", ")} (${result.linked.length} personal/linked, ${result.copied.length} repo/copied).`,
      ),
    );
  }
}

export async function runProjectRmCommand(
  skillNames: string[],
  options: { dir?: string; workspace?: string },
): Promise<void> {
  let projectDir: string;
  if (options.workspace) {
    try {
      const resolved = await resolveWorkspaceProjectDir(
        options.dir,
        options.workspace,
      );
      projectDir = resolved.workspaceDir;
    } catch (err) {
      console.error(
        pc.red(
          sanitizeTerminalText(
            err instanceof Error ? err.message : String(err),
          ),
        ),
      );
      process.exitCode = 1;
      return;
    }
  } else {
    projectDir = await resolveProjectDir(options.dir);
  }
  const config = await loadConfig();
  const existing = await loadMergedProjectManifest(projectDir);

  if (!existing.merged || Object.keys(existing.merged.skills).length === 0) {
    console.log(pc.yellow("No skills configured in this project."));
    return;
  }

  const index = await loadLibraryIndex(config.libraryPath);
  let targets = skillNames;
  if (targets.length === 0) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Provide at least one skill name (`skillctl rm <skill>`) in non-interactive mode.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const chosen = await p.multiselect({
      message: "Select skills to remove from this project:",
      options: Object.entries(existing.merged.skills).map(([name, entry]) => ({
        value: name,
        label: name,
        hint: entry.mode === "copy" ? "repo (copy)" : "personal (link)",
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targets = chosen as string[];
  } else {
    const expanded = expandSkillTargets(targets, index);
    if (expanded.unknownGroups.length > 0) {
      console.error(
        pc.red(
          `Unknown skill group(s) in index.yaml: ${expanded.unknownGroups.join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    targets = expanded.resolved;
  }

  const useClaude = existing.merged.claude ?? config.agents.claude;
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  const removed: string[] = [];

  for (const name of targets) {
    let found = false;
    let wasTemp = false;
    if (existing.shared?.skills[name]) {
      delete existing.shared.skills[name];
      found = true;
    }
    if (existing.local?.skills[name]) {
      wasTemp = Boolean(existing.local.skills[name].temp);
      delete existing.local.skills[name];
      found = true;
    }
    if (found) {
      await removeProjectSkillFiles(
        projectDir,
        name,
        useClaude,
        config.extraTargets?.project,
      );
      if (wasTemp && isSafeSkillSegment(name)) {
        await fs.rm(resolveSafeChildPath(projectTempDir, name), {
          recursive: true,
          force: true,
        });
      }
      removed.push(name);
    }
  }

  if (existing.shared) {
    await saveProjectManifest(projectDir, existing.shared);
    await removeManifestIfEmpty(getProjectManifestPath(projectDir));
  }
  if (existing.local) {
    await saveProjectLocalManifest(projectDir, existing.local);
    await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir));
  }

  await syncProject(projectDir, config);
  const remaining = await loadMergedProjectManifest(projectDir);
  if (!remaining.merged) {
    await syncGitExclude(projectDir, []);
    await syncGitIgnoreFile(projectDir, []);
  }

  if (removed.length > 0) {
    console.log(pc.green(`Removed from project: ${removed.join(", ")}`));
  } else {
    console.log(pc.yellow("No matching skills found in project manifest."));
  }
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

async function installMissingProjectSkills(
  projectDir: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  strictIntegrity = false,
  offline = false,
): Promise<{ attempted: string[]; skippedOffline: string[]; integrityFailed: boolean }> {
  const { merged } = await loadMergedProjectManifest(projectDir);
  if (!merged) return { attempted: [], skippedOffline: [], integrityFailed: false };

  const index = await loadLibraryIndex(config.libraryPath);
  const bySourceAndCommit = new Map<
    string,
    {
      source: string;
      commit?: string;
      names: string[];
      expectedHashes: Record<string, string>;
    }
  >();
  const expectedHashes = new Map<string, string>();
  let integrityFailed = false;

  for (const [skillName, entry] of Object.entries(merged.skills)) {
    const resolved = await resolveSkillSourceDir(config, skillName);
    if (resolved) continue;

    const isPrivate = Boolean(
      entry.private || index.skills[skillName]?.private,
    );
    if (isPrivate) continue;

    const source = entry.source ?? index.skills[skillName]?.source;
    if (!source || parseNpmInstallSource(source)) continue;

    let commit: string | undefined;
    if (entry.commit) {
      if (HEX_SHA_RE.test(entry.commit)) {
        commit = entry.commit;
      } else {
        console.error(
          `${badge("INVALID COMMIT", "yellow")} ${pc.yellow(`Manifest commit "${sanitizeTerminalText(entry.commit)}" for "${sanitizeTerminalText(skillName)}" is not a valid hex SHA.${strictIntegrity ? " Refusing unpinned install under --strict." : " Falling back to default branch HEAD."}`)}`,
        );
        if (strictIntegrity) {
          integrityFailed = true;
          process.exitCode = 1;
          continue;
        }
      }
    }
    const key = `${source}\0${commit ?? ""}`;
    const bucket = bySourceAndCommit.get(key) ?? {
      source,
      commit,
      names: [],
      expectedHashes: {},
    };
    bucket.names.push(skillName);
    if (entry.hash) {
      bucket.expectedHashes[skillName] = entry.hash;
      expectedHashes.set(skillName, entry.hash);
    }
    bySourceAndCommit.set(key, bucket);
  }

  const attempted: string[] = [];
  const skippedOffline: string[] = [];
  for (const { source, commit, names, expectedHashes: bucketHashes } of bySourceAndCommit.values()) {
    if (offline) {
      const localDir = await resolveLocalSkillSource(source);
      if (!localDir) {
        skippedOffline.push(...names);
        console.log(
          `${badge("offline", "yellow")} ${pc.yellow(`Skipped remote install of ${names.map(sanitizeTerminalText).join(", ")} from ${sanitizeTerminalText(redactUrlCredentials(source))} (--offline mode; re-run without --offline when online).`)}`,
        );
        if (strictIntegrity) {
          process.exitCode = 1;
        }
        continue;
      }
    }
    console.log(
      pc.cyan(
        `Installing missing skill(s) from ${sanitizeTerminalText(redactUrlCredentials(source))}${commit ? ` @ ${sanitizeTerminalText(commit.slice(0, 7))}` : ""}: ${names.map(sanitizeTerminalText).join(", ")}...`,
      ),
    );
    await runInstallCommand(source, {
      skill: names,
      overwrite: false,
      recordPin: false,
      strictIntegrity,
      ...(Object.keys(bucketHashes).length > 0
        ? { expectedHashes: bucketHashes }
        : {}),
      ...(commit ? { pin: commit } : {}),
    });
    attempted.push(...names);
  }

  if (strictIntegrity) {
    for (const skillName of attempted) {
      const resolved = await resolveSkillSourceDir(config, skillName);
      if (!resolved) {
        integrityFailed = true;
        process.exitCode = 1;
      }
    }
  }

  for (const [skillName, expected] of expectedHashes) {
    const resolved = await resolveSkillSourceDir(config, skillName);
    if (!resolved) {
      if (strictIntegrity) {
        integrityFailed = true;
        process.exitCode = 1;
      }
      continue;
    }
    try {
      const actual = await computeDirHash(resolved.dir);
      if (actual !== expected) {
        console.error(
          `${badge("HASH MISMATCH", "red")} ${pc.yellow(`Installed "${sanitizeTerminalText(skillName)}" hash (${actual}) differs from manifest lock hash (${sanitizeTerminalText(expected)}).`)}`,
        );
        if (strictIntegrity) {
          integrityFailed = true;
          process.exitCode = 1;
        }
      }
    } catch {
      if (strictIntegrity) {
        integrityFailed = true;
        process.exitCode = 1;
      }
    }
  }

  return { attempted, skippedOffline, integrityFailed };
}

export async function runProjectSyncCommand(options: {
  dir?: string;
  all?: boolean;
  gitignore?: boolean;
  fromPackages?: boolean;
  installMissing?: boolean;
  strict?: boolean;
  force?: boolean;
  offline?: boolean;
  workspace?: string;
  workspaces?: boolean;
}): Promise<void> {
  if (options.workspace && options.workspaces) {
    console.error(pc.red("Cannot combine --workspace with --workspaces on `skillctl sync`."));
    process.exitCode = 1;
    return;
  }
  if (options.all && (options.workspace || options.workspaces)) {
    console.error(pc.red("Cannot combine --all with --workspace or --workspaces on `skillctl sync`."));
    process.exitCode = 1;
    return;
  }
  const isOffline = Boolean(options.offline || process.env.SKILLCTL_OFFLINE === "1");
  const config = await loadConfig();
  const syncOpts = {
    ...(options.gitignore ? { gitIgnore: "gitignore" as const } : {}),
    ...(options.fromPackages ? { fromPackages: true } : {}),
    ...(options.force ? { force: true } : {}),
  };

  if (options.workspaces) {
    const rootDir = await resolveProjectDir(options.dir);
    const wsDirs = await discoverWorkspaceDirs(rootDir);
    const targets: Array<{ label: string; dir: string; hasManifest: boolean }> = [];
    let hadManifestError = false;
    try {
      const rootManifest = await loadMergedProjectManifest(rootDir);
      if (rootManifest.merged || options.fromPackages) {
        targets.push({
          label: path.basename(rootDir) + " (root)",
          dir: rootDir,
          hasManifest: Boolean(rootManifest.merged),
        });
      }
    } catch (err) {
      hadManifestError = true;
      console.error(
        pc.red(
          `Invalid manifest in ${sanitizeTerminalText(rootDir)}: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        ),
      );
      process.exitCode = 1;
    }
    for (const wsDir of wsDirs) {
      const label = path.relative(rootDir, wsDir).split(path.sep).join("/");
      try {
        const wsManifest = await loadMergedProjectManifest(wsDir);
        if (wsManifest.merged || options.fromPackages) {
          targets.push({
            label,
            dir: wsDir,
            hasManifest: Boolean(wsManifest.merged),
          });
        }
      } catch (err) {
        hadManifestError = true;
        console.error(
          pc.red(
            `Invalid manifest in ${sanitizeTerminalText(label)}: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
          ),
        );
        process.exitCode = 1;
      }
    }
    if (targets.length === 0) {
      if (!hadManifestError) {
        console.log(
          pc.yellow(
            `No root or workspace skill manifests found under ${sanitizeTerminalText(rootDir)}.`,
          ),
        );
      }
      return;
    }
    for (const t of targets) {
      try {
        if (options.installMissing) {
          const res = await installMissingProjectSkills(
            t.dir,
            config,
            Boolean(options.strict),
            isOffline,
          );
          if (options.strict && (res.integrityFailed || res.skippedOffline.length > 0)) {
            console.error(
              pc.red(
                res.integrityFailed
                  ? `Aborted syncing ${sanitizeTerminalText(t.label)} due to lockfile integrity failure (--strict).`
                  : `Aborted syncing ${sanitizeTerminalText(t.label)} because missing remote skill(s) could not be installed in --offline mode (--strict).`,
              ),
            );
            continue;
          }
        }
        if (t.hasManifest) {
          await trackProject(config, t.dir);
        }
        const result = await syncProject(t.dir, config, undefined, syncOpts);
        const pkgPart = result.fromPackages?.length
          ? `, ${result.fromPackages.length} from packages`
          : "";
        console.log(
          `${pc.green("✓")} ${pc.bold(sanitizeTerminalText(t.label))}: ${result.linked.length} linked, ${result.copied.length} copied${pkgPart}, ${result.removed.length} removed`,
        );
        if (result.skippedDrifted?.length) {
          console.log(
            pc.yellow(
              `  Skipped locally modified copied skill(s): ${result.skippedDrifted.map(sanitizeTerminalText).join(", ")}`,
            ),
          );
        }
      } catch (err) {
        console.error(
          pc.red(
            `Failed to sync ${sanitizeTerminalText(t.label)}: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
          ),
        );
        process.exitCode = 1;
      }
    }
    return;
  }

  if (options.all) {
    if (config.trackedProjects.length === 0) {
      console.log(pc.yellow("No tracked projects to sync."));
      return;
    }
    let syncedCount = 0;
    for (const dir of config.trackedProjects) {
      if (!(await pathExists(dir))) {
        console.log(pc.yellow(`Skipping missing directory: ${dir}`));
        continue;
      }
      let merged;
      try {
        ({ merged } = await loadMergedProjectManifest(dir));
      } catch (err) {
        console.error(
          pc.red(
            `Invalid manifest in ${sanitizeTerminalText(dir)}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        process.exitCode = 1;
        continue;
      }
      if (!merged && !options.fromPackages) continue;
      if (options.installMissing) {
        const res = await installMissingProjectSkills(
          dir,
          config,
          Boolean(options.strict),
          isOffline,
        );
        if (options.strict && (res.integrityFailed || res.skippedOffline.length > 0)) {
          console.error(
            pc.red(
              res.integrityFailed
                ? `Aborted syncing ${sanitizeTerminalText(path.basename(dir))} due to lockfile integrity failure (--strict).`
                : `Aborted syncing ${sanitizeTerminalText(path.basename(dir))} because missing remote skill(s) could not be installed in --offline mode (--strict).`,
            ),
          );
          continue;
        }
      }
      const result = await syncProject(dir, config, undefined, syncOpts);
      syncedCount++;
      const pkgPart = result.fromPackages?.length
        ? `, ${result.fromPackages.length} from packages`
        : "";
      console.log(
        `${pc.green("✓")} ${pc.bold(path.basename(dir))} ${pc.dim(`(${dir})`)}: ${result.linked.length} linked, ${result.copied.length} copied${pkgPart}, ${result.removed.length} removed`,
      );
      if (result.skippedDrifted?.length) {
        console.log(
          pc.yellow(
            `  Skipped locally modified copied skill(s) (run \`skillctl diff\` / \`promote\` or pass \`--force\`): ${result.skippedDrifted.join(", ")}`,
          ),
        );
      }
    }
    console.log(pc.cyan(`Synced ${syncedCount} tracked project(s).`));
    return;
  }

  let projectDir: string;
  if (options.workspace) {
    try {
      const resolved = await resolveWorkspaceProjectDir(
        options.dir,
        options.workspace,
      );
      projectDir = resolved.workspaceDir;
    } catch (err) {
      console.error(
        pc.red(
          sanitizeTerminalText(
            err instanceof Error ? err.message : String(err),
          ),
        ),
      );
      process.exitCode = 1;
      return;
    }
  } else {
    projectDir = await resolveProjectDir(options.dir);
  }
  let existing = await loadMergedProjectManifest(projectDir);

  // If running in a linked git worktree without .skillctl.local.json, inherit it from the main worktree
  if (!existing.local) {
    const gitInfo = await resolveGitInfo(projectDir);
    if (gitInfo?.isWorktree && gitInfo.mainWorktreeDir !== projectDir) {
      const mainLoaded = await loadMergedProjectManifest(
        gitInfo.mainWorktreeDir,
      );
      if (mainLoaded.local && Object.keys(mainLoaded.local.skills).length > 0) {
        await saveProjectLocalManifest(projectDir, mainLoaded.local);
        existing = await loadMergedProjectManifest(projectDir);
        console.log(
          pc.dim(
            `Inherited .skillctl.local.json from main worktree (${gitInfo.mainWorktreeDir}).`,
          ),
        );
      }
    }
  }

  if (!existing.merged && !options.fromPackages) {
    console.log(
      pc.yellow(
        `No .skillctl.json or .skillctl.local.json found in ${projectDir}. Run \`skillctl init\` or pass \`--from-packages\`.`,
      ),
    );
    return;
  }

  if (options.installMissing) {
    const installRes = await installMissingProjectSkills(
      projectDir,
      config,
      Boolean(options.strict),
      isOffline,
    );
    if (
      options.strict &&
      (installRes.integrityFailed || installRes.skippedOffline.length > 0)
    ) {
      console.error(
        pc.red(
          installRes.integrityFailed
            ? "Aborted project sync due to lockfile integrity failure (--strict). Manifest and project files were not modified."
            : "Aborted project sync because missing remote skill(s) could not be installed in --offline mode (--strict). Manifest and project files were not modified.",
        ),
      );
      return;
    }
  }

  await trackProject(config, projectDir);
  const result = await syncProject(projectDir, config, undefined, syncOpts);

  const pkgPart = result.fromPackages?.length
    ? `, ${result.fromPackages.length} from packages (${result.fromPackages.join(", ")})`
    : "";
  console.log(
    pc.green(
      `Synced project: ${result.linked.length} linked, ${result.copied.length} copied${pkgPart}, ${result.removed.length} removed.`,
    ),
  );
  if (result.skippedDrifted && result.skippedDrifted.length > 0) {
    console.log(
      pc.yellow(
        `Skipped locally modified copied skill(s) to preserve edits: ${result.skippedDrifted.join(", ")}`,
      ),
    );
    console.log(
      pc.dim(
        "  Run `skillctl diff` to inspect, `skillctl promote` to push back to library, or `skillctl sync --force` to overwrite.",
      ),
    );
  }
  if (result.missing.length > 0) {
    console.log(
      pc.yellow(`Missing in library: ${result.missing.join(", ")}`),
    );
    if (!options.installMissing) {
      console.log(
        pc.dim(
          "  Tip: if the manifest records upstream sources, pass `--install-missing` to auto-install public skills.",
        ),
      );
    }
  }
  if (result.missingPrivate && result.missingPrivate.length > 0) {
    for (const priv of result.missingPrivate) {
      const cleanSrc = priv.source?.replace(/^npm:/, "");
      const hint = cleanSrc
        ? ` (install with your own token: skillctl install ${cleanSrc} --token=<YOUR_TOKEN>)`
        : " (requires local install in private-skills/)";
      console.log(
        `${badge("private", "yellow")} ${pc.dim(`Skipped optional private skill "${priv.name}"${hint}`)}`,
      );
    }
  }
}

export async function runPruneCommand(options: {
  dryRun?: boolean;
  json?: boolean;
} = {}): Promise<void> {
  const config = await loadConfig();
  const keptProjects: string[] = [];
  const removedProjects: string[] = [];

  for (const dir of config.trackedProjects) {
    if (await pathExists(dir)) {
      keptProjects.push(dir);
    } else {
      removedProjects.push(dir);
    }
  }

  let clearedRaycastActive: string | null = null;
  if (
    config.raycast.activeProject &&
    !(await pathExists(config.raycast.activeProject))
  ) {
    clearedRaycastActive = config.raycast.activeProject;
  }

  const changed = removedProjects.length > 0 || clearedRaycastActive !== null;

  if (changed && !options.dryRun) {
    config.trackedProjects = keptProjects;
    if (clearedRaycastActive) {
      delete config.raycast.activeProject;
    }
    await saveConfig(config);
    if (clearedRaycastActive) {
      const index = await loadLibraryIndex(config.libraryPath);
      await syncRaycast(config, index);
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: Boolean(options.dryRun),
          removedProjects,
          keptCount: keptProjects.length,
          clearedRaycastActive,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!changed) {
    console.log(
      pc.green(
        `Nothing to prune (${keptProjects.length} tracked project(s) all exist).`,
      ),
    );
    return;
  }

  const verb = options.dryRun ? "Would remove" : "Removed";
  if (removedProjects.length > 0) {
    console.log(
      pc.yellow(
        `${verb} ${removedProjects.length} stale tracked project(s):`,
      ),
    );
    for (const dir of removedProjects) {
      console.log(`  ${pc.dim("•")} ${dir}`);
    }
  }
  if (clearedRaycastActive) {
    console.log(
      pc.yellow(
        `${options.dryRun ? "Would clear" : "Cleared"} missing Raycast active project: ${clearedRaycastActive}`,
      ),
    );
  }
}

export async function runListCommand(options: {
  dir?: string;
  project?: boolean;
  private?: boolean;
  tag?: string;
  json?: boolean;
}): Promise<void> {
  const tagFilter = options.tag !== undefined ? options.tag.trim() : undefined;
  if (tagFilter !== undefined && !isValidTag(tagFilter)) {
    console.error(
      pc.red(
        `Invalid --tag "${sanitizeTerminalText(tagFilter)}". Tags must be kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars).`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const allLibrarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const getOwnIndexEntry = (name: string) =>
    Object.hasOwn(index.skills, name) ? index.skills[name] : undefined;
  const libraryByName = new Map(allLibrarySkills.map((s) => [s.name, s]));
  const hasTag = (name: string): boolean => {
    if (!tagFilter) return true;
    if (libraryByName.get(name)?.isReadOnly) return false;
    return Boolean(getOwnIndexEntry(name)?.tags?.includes(tagFilter));
  };
  const librarySkills = allLibrarySkills.filter(
    (s) => (!options.private || s.isPrivate) && hasTag(s.name),
  );
  const existing = await loadMergedProjectManifest(projectDir);
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );

  const globalSet = new Set(index.global);
  const sharedSkills = existing.shared?.skills ?? {};
  const localSkills = existing.local?.skills ?? {};
  const raycastPinned = new Set(config.raycast.pinned);

  // Inspect ephemeral `temp` skills stored in projectTempDir so list -p / --json displays their description and issues
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  const tempByName = new Map<string, SkillInfo>();
  for (const [name, entry] of Object.entries(localSkills)) {
    if (!entry.temp || !isSafeSkillSegment(name)) continue;
    const tempSkillDir = resolveSafeChildPath(projectTempDir, name);
    if (await pathExists(tempSkillDir)) {
      try {
        tempByName.set(name, await inspectSkillDir(tempSkillDir));
      } catch {
        // ignore unreadable temp skill
      }
    }
  }
  // Only consult ephemeral `temp` skill metadata in project mode (-p) so library mode never gets shadowed
  const getSkillMeta = (name: string): SkillInfo | undefined =>
    options.project && localSkills[name]?.temp
      ? tempByName.get(name) ?? libraryByName.get(name)
      : libraryByName.get(name);

  if (options.json) {
    const projectSkillNames = [
      ...new Set([...Object.keys(sharedSkills), ...Object.keys(localSkills)]),
    ].sort();
    let names = options.project
      ? [...new Set([...projectSkillNames, ...index.global])].sort()
      : librarySkills.map((s) => s.name);

    if (options.private) {
      names = names.filter((name) => {
        const libMeta = libraryByName.get(name);
        return Boolean(
          libMeta?.isPrivate ||
            sharedSkills[name]?.private ||
            localSkills[name]?.private ||
            (!libMeta?.isReadOnly && getOwnIndexEntry(name)?.private),
        );
      });
    }

    if (tagFilter) {
      names = names.filter((name) => hasTag(name));
    }

    const skills = names.map((name) => {
      const meta = getSkillMeta(name);
      return {
        name,
        description: meta?.description ?? null,
        private: Boolean(
          libraryByName.get(name)?.isPrivate ||
            meta?.isPrivate ||
            sharedSkills[name]?.private ||
            localSkills[name]?.private ||
            (!meta?.isReadOnly && getOwnIndexEntry(name)?.private),
        ),
        readOnly: Boolean(meta?.isReadOnly),
        ...(meta?.sourceLibrary ? { sourceLibrary: meta.sourceLibrary } : {}),
        global: globalSet.has(name),
        repo: sharedSkills[name]?.mode ?? null,
        local: localSkills[name]?.mode ?? null,
        temp: Boolean(localSkills[name]?.temp),
        raycastPinned: raycastPinned.has(name),
        tags: meta?.isReadOnly ? [] : getOwnIndexEntry(name)?.tags ?? [],
        issues: meta?.issues.length ?? 0,
      };
    });

    console.log(
      JSON.stringify(
        {
          libraryPath: config.libraryPath,
          privateLibraryPath,
          projectDir,
          ...(tagFilter ? { tag: tagFilter } : {}),
          skills,
          unmanaged: tagFilter
            ? []
            : unmanaged.map((u) => ({
                name: u.name,
                path: u.relativeSource,
                description: u.info.description ?? null,
              })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (options.project) {
    const projectSkillNames = [
      ...new Set([...Object.keys(sharedSkills), ...Object.keys(localSkills)]),
    ]
      .sort()
      .filter(
        (name) =>
          hasTag(name) &&
          (!options.private ||
            Boolean(
              libraryByName.get(name)?.isPrivate ||
                sharedSkills[name]?.private ||
                localSkills[name]?.private,
            )),
      );

    console.log(
      sectionHeader(
        `Project: ${path.basename(projectDir)}`,
        projectDir,
      ),
    );

    const nameWidth = Math.min(
      30,
      Math.max(
        14,
        ...projectSkillNames.map((n) => n.length),
        ...unmanaged.map((u) => u.name.length),
        ...index.global.map((g) => g.length),
      ),
    );

    const visibleUnmanaged = tagFilter ? [] : unmanaged;
    if (projectSkillNames.length === 0 && visibleUnmanaged.length === 0) {
      console.log(pc.dim("  (no project-specific skills)"));
    } else {
      for (const name of projectSkillNames) {
        const meta = getSkillMeta(name);
        const isPrivate = Boolean(
          libraryByName.get(name)?.isPrivate ||
            meta?.isPrivate ||
            sharedSkills[name]?.private ||
            localSkills[name]?.private ||
            index.skills[name]?.private,
        );
        const badges: string[] = [];
        if (isPrivate) badges.push(badge("private", "yellow"));
        if (sharedSkills[name]) {
          badges.push(
            badge(
              sharedSkills[name].private
                ? "repo:private-ref"
                : `repo:${sharedSkills[name].mode}`,
              "green",
            ),
          );
        }
        if (localSkills[name]) {
          badges.push(
            localSkills[name].temp
              ? badge("temp", "yellow")
              : badge(`local:${localSkills[name].mode}`, "blue"),
          );
        }
        const installed = await pathExists(
          path.join(getProjectAgentsSkillsDir(projectDir), name),
        );
        if (!installed) {
          badges.push(
            badge(
              isPrivate && !meta ? "not installed locally" : "missing on disk",
              isPrivate && !meta ? "dim" : "red",
            ),
          );
        }
        if (!meta && !isPrivate && !localSkills[name]?.temp) {
          badges.push(badge("missing in library", "red"));
        } else if (meta && meta.issues.length > 0) {
          badges.push(badge(`${meta.issues.length} issue(s)`, "red"));
        }

        console.log(
          formatSkillRow({
            name,
            nameWidth,
            badges,
            description: meta?.description,
          }),
        );
      }

      for (const item of visibleUnmanaged) {
        console.log(
          formatSkillRow({
            name: item.name,
            nameWidth,
            badges: [badge(`unmanaged: ${item.relativeSource}`, "yellow")],
            description: item.info.description,
          }),
        );
      }
    }

    const filteredGlobals = index.global.filter((name) => hasTag(name));
    if (filteredGlobals.length > 0) {
      console.log(
        sectionHeader("Global skills", "also active in this project"),
      );
      for (const name of filteredGlobals) {
        const meta = libraryByName.get(name);
        const badges = [badge("global", "cyan")];
        if (meta?.isPrivate) badges.unshift(badge("private", "yellow"));
        console.log(
          formatSkillRow({
            name,
            nameWidth,
            badges,
            description: meta?.description,
          }),
        );
      }
    }
    console.log("");
    return;
  }

  console.log(
    sectionHeader(
      options.private
        ? `Private Skills (${librarySkills.length})`
        : `Skill Library (${librarySkills.length})`,
      options.private ? privateLibraryPath : config.libraryPath,
    ),
  );
  const nameWidth = Math.min(
    30,
    Math.max(
      14,
      ...librarySkills.map((s) => s.name.length),
      ...unmanaged.map((u) => u.name.length),
    ),
  );

  if (librarySkills.length === 0) {
    console.log(
      pc.dim(
        options.private
          ? "  (no private skills installed)"
          : "  (no skills in library)",
      ),
    );
  } else {
    for (const skill of librarySkills) {
      const badges: string[] = [];
      if (skill.isPrivate) badges.push(badge("private", "yellow"));
      if (skill.isReadOnly) badges.push(badge("overlay", "blue"));
      if (globalSet.has(skill.name)) badges.push(badge("global", "cyan"));
      if (sharedSkills[skill.name]) {
        badges.push(
          badge(
            sharedSkills[skill.name].private
              ? "repo:private-ref"
              : `repo:${sharedSkills[skill.name].mode}`,
            "green",
          ),
        );
      }
      if (localSkills[skill.name]) {
        badges.push(
          localSkills[skill.name].temp
            ? badge("temp", "yellow")
            : badge(`local:${localSkills[skill.name].mode}`, "blue"),
        );
      }
      if (raycastPinned.has(skill.name))
        badges.push(badge("raycast", "magenta"));
      if (!skill.isReadOnly) {
        for (const t of getOwnIndexEntry(skill.name)?.tags ?? []) {
          badges.push(badge(`#${t}`, "dim"));
        }
      }
      if (skill.issues.length > 0) {
        badges.push(badge(`${skill.issues.length} issue(s)`, "red"));
      }

      console.log(
        formatSkillRow({
          name: skill.name,
          nameWidth,
          badges,
          description: skill.description,
        }),
      );
    }
  }

  if (!tagFilter && unmanaged.length > 0) {
    console.log(sectionHeader("Unmanaged skills in current project"));
    for (const item of unmanaged) {
      console.log(
        formatSkillRow({
          name: item.name,
          nameWidth,
          badges: [badge(item.relativeSource, "yellow")],
          description: item.info.description,
        }),
      );
    }
  }
  console.log("");
}
