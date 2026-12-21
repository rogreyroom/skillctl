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
import { findGlobalDuplicates } from "../duplicates.js";
import {
  computeDirHash,
  discoverProjectUnmanagedSkills,
  expandSkillTargets,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
  resolveSkillSourceDir,
} from "../library.js";
import {
  pathExists,
  removeProjectSkillFiles,
  resolveGitInfo,
  syncProject,
  syncRaycast,
} from "../linker.js";
import { parseNpmInstallSource, runInstallCommand } from "./install.js";
import {
  getHomeDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import type { InstallMode, ProjectManifest, SkillInfo } from "../types.js";
import {
  badge,
  formatSkillRow,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export interface AddOptions {
  copy?: boolean;
  link?: boolean;
  privateRef?: boolean;
  temp?: boolean;
  force?: boolean;
  quiet?: boolean;
  dir?: string;
}

export async function runProjectAddCommand(
  skillNames: string[],
  options: AddOptions,
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  if (path.resolve(projectDir) === path.resolve(getHomeDir())) {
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
  );
  const availableNames = new Set(librarySkills.map((s) => s.name));
  const globalSet = new Set(index.global);

  const existing = await loadMergedProjectManifest(projectDir);
  const mergedSkills = existing.merged?.skills ?? {};

  let targets = skillNames;
  if (targets.length === 0) {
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

  let touchedShared = false;
  let touchedLocal = false;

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
      localManifest.skills[name] = {
        mode: "link",
        temp: true,
      };
      delete sharedManifest.skills[name];
      touchedLocal = true;
      continue;
    }

    if (options.privateRef) {
      sharedManifest.skills[name] = {
        mode: "link",
        private: true,
        ...(index.skills[name]?.source
          ? { source: index.skills[name].source }
          : {}),
      };
      delete localManifest.skills[name];
      touchedShared = true;
      continue;
    }

    if (isPrivateSkill && mode === "copy") {
      blockedPrivateCopy.push(name);
      continue;
    }

    if (mode === "copy") {
      const publicSource =
        index.skills[name]?.source &&
        !parseNpmInstallSource(index.skills[name].source)
          ? index.skills[name].source
          : undefined;
      const recordedCommit = index.skills[name]?.commit;
      sharedManifest.skills[name] = {
        mode: "copy",
        ...(publicSource ? { source: publicSource } : {}),
        ...(recordedCommit ? { commit: recordedCommit } : {}),
      };
      delete localManifest.skills[name];
      touchedShared = true;
    } else {
      localManifest.skills[name] = { mode: "link" };
      delete sharedManifest.skills[name];
      touchedLocal = true;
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
    if (!touchedShared && !touchedLocal) return;
  }

  if (touchedShared) {
    await saveProjectManifest(projectDir, sharedManifest);
    await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir));
  }
  if (touchedLocal) {
    await saveProjectLocalManifest(projectDir, localManifest);
    await removeManifestIfEmpty(getProjectManifestPath(projectDir));
  }

  await trackProject(config, projectDir);
  const result = await syncProject(projectDir, config);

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
  options: { dir?: string },
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const existing = await loadMergedProjectManifest(projectDir);

  if (!existing.merged || Object.keys(existing.merged.skills).length === 0) {
    console.log(pc.yellow("No skills configured in this project."));
    return;
  }

  const index = await loadLibraryIndex(config.libraryPath);
  let targets = skillNames;
  if (targets.length === 0) {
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
  const removed: string[] = [];

  for (const name of targets) {
    let found = false;
    if (existing.shared?.skills[name]) {
      delete existing.shared.skills[name];
      found = true;
    }
    if (existing.local?.skills[name]) {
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
): Promise<{ attempted: string[]; integrityFailed: boolean }> {
  const { merged } = await loadMergedProjectManifest(projectDir);
  if (!merged) return { attempted: [], integrityFailed: false };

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
  for (const { source, commit, names, expectedHashes: bucketHashes } of bySourceAndCommit.values()) {
    console.log(
      pc.cyan(
        `Installing missing skill(s) from ${sanitizeTerminalText(source)}${commit ? ` @ ${sanitizeTerminalText(commit.slice(0, 7))}` : ""}: ${names.map(sanitizeTerminalText).join(", ")}...`,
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

  return { attempted, integrityFailed };
}

export async function runProjectSyncCommand(options: {
  dir?: string;
  all?: boolean;
  gitignore?: boolean;
  fromPackages?: boolean;
  installMissing?: boolean;
  strict?: boolean;
}): Promise<void> {
  const config = await loadConfig();
  const syncOpts = {
    ...(options.gitignore ? { gitIgnore: "gitignore" as const } : {}),
    ...(options.fromPackages ? { fromPackages: true } : {}),
  };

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
      const { merged } = await loadMergedProjectManifest(dir);
      if (!merged && !options.fromPackages) continue;
      if (options.installMissing) {
        const res = await installMissingProjectSkills(
          dir,
          config,
          Boolean(options.strict),
        );
        if (res.integrityFailed && options.strict) {
          console.error(
            pc.red(
              `Aborted syncing ${sanitizeTerminalText(path.basename(dir))} due to lockfile integrity failure (--strict).`,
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
    }
    console.log(pc.cyan(`Synced ${syncedCount} tracked project(s).`));
    return;
  }

  const projectDir = await resolveProjectDir(options.dir);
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
    );
    if (installRes.integrityFailed && options.strict) {
      console.error(
        pc.red(
          "Aborted project sync due to lockfile integrity failure (--strict). Manifest and project files were not modified.",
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
  json?: boolean;
}): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const allLibrarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
  );
  const librarySkills = options.private
    ? allLibrarySkills.filter((s) => s.isPrivate)
    : allLibrarySkills;
  const existing = await loadMergedProjectManifest(projectDir);
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    privateLibraryPath,
  );

  const libraryByName = new Map(allLibrarySkills.map((s) => [s.name, s]));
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
      names = names.filter(
        (name) =>
          Boolean(
            libraryByName.get(name)?.isPrivate ||
              sharedSkills[name]?.private ||
              localSkills[name]?.private ||
              index.skills[name]?.private,
          ),
      );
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
            index.skills[name]?.private,
        ),
        global: globalSet.has(name),
        repo: sharedSkills[name]?.mode ?? null,
        local: localSkills[name]?.mode ?? null,
        temp: Boolean(localSkills[name]?.temp),
        raycastPinned: raycastPinned.has(name),
        issues: meta?.issues.length ?? 0,
      };
    });

    console.log(
      JSON.stringify(
        {
          libraryPath: config.libraryPath,
          privateLibraryPath,
          projectDir,
          skills,
          unmanaged: unmanaged.map((u) => ({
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
          !options.private ||
          Boolean(
            libraryByName.get(name)?.isPrivate ||
              sharedSkills[name]?.private ||
              localSkills[name]?.private,
          ),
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

    if (projectSkillNames.length === 0 && unmanaged.length === 0) {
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

      for (const item of unmanaged) {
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

    if (index.global.length > 0) {
      console.log(
        sectionHeader("Global skills", "also active in this project"),
      );
      for (const name of index.global) {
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
        badges.push(badge(`local:${localSkills[skill.name].mode}`, "blue"));
      }
      if (raycastPinned.has(skill.name))
        badges.push(badge("raycast", "magenta"));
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

  if (unmanaged.length > 0) {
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
