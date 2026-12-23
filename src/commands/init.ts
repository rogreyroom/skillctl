import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { auditSkillDir } from "../audit.js";
import {
  configExists,
  loadConfig,
  loadMergedProjectManifest,
  removeManifestIfEmpty,
  saveProjectLocalManifest,
  saveProjectManifest,
  trackProject,
} from "../config.js";
import { runSetupCommand } from "./setup.js";
import {
  detectProjectGroups,
  detectProjectSkills,
  scanProjectFacts,
} from "../detect.js";
import { findGlobalDuplicates } from "../duplicates.js";
import {
  discoverProjectUnmanagedSkills,
  importSkillDirToLibrary,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import {
  removeProjectSkillFiles,
  syncGitExclude,
  syncGitIgnoreFile,
  syncProject,
} from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  isHomeDirectory,
  isSafeSkillSegment,
  resolveSafeChildPath,
  resolveWorkspaceProjectDir,
} from "../paths.js";
import { isInteractiveTty, sanitizeTerminalText } from "../ui.js";
import type {
  GitIgnoreTarget,
  InstallMode,
  ProjectManifest,
} from "../types.js";

export interface InitOptions {
  copy?: boolean;
  link?: boolean;
  claude?: boolean;
  yes?: boolean;
  dir?: string;
  workspace?: string;
}

export async function runInitCommand(options: InitOptions): Promise<void> {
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
    projectDir = path.resolve(options.dir ?? process.cwd());
  }
  if (isHomeDirectory(projectDir)) {
    console.error(
      pc.red(
        `Refusing to initialize a project in your home directory (${projectDir}) because ~/.agents/skills is your global directory.`,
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

  if (!options.yes && !isInteractiveTty()) {
    console.error(
      pc.red(
        "Interactive `skillctl init` requires a TTY. Pass `--yes` in non-interactive environments.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Zero-friction first run: guide new users through setup automatically
  if (!options.yes && !(await configExists())) {
    const runSetup = await p.confirm({
      message:
        "skillctl isn't configured yet. Run first-time setup now?",
      initialValue: true,
    });
    if (p.isCancel(runSetup)) {
      p.cancel("Init cancelled.");
      return;
    }
    if (runSetup) {
      await runSetupCommand({});
    }
  }

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const existing = await loadMergedProjectManifest(projectDir);

  // Track any skills imported from the project during this init run
  const importedModes = new Map<string, InstallMode>();
  const removedImported = new Set<string>();
  const deferredRemovals: string[] = [];
  const deferredRemovalNames = new Set<string>();

  if (!options.yes) {
    p.intro(pc.cyan(`skillctl init — ${sanitizeTerminalText(path.basename(projectDir))}`));

    // Step 1: Discover project skills not yet in the central library
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );

    if (unmanaged.length > 0) {
      const listPreview = unmanaged
        .map(
          (u) =>
            `  ${pc.yellow("•")} ${pc.bold(sanitizeTerminalText(u.name))} ${pc.dim(`(${sanitizeTerminalText(u.relativeSource)})`)}`,
        )
        .join("\n");
      p.log.info(
        `Found ${unmanaged.length} skill(s) in this project that are not in your library:\n${listPreview}`,
      );

      const toSave = await p.multiselect({
        message: "Save any of these project skills into your central library?",
        options: unmanaged.map((u) => ({
          value: u.name,
          label: sanitizeTerminalText(u.name),
          hint: sanitizeTerminalText(u.relativeSource),
        })),
        required: false,
      });

      if (p.isCancel(toSave)) {
        p.cancel("Init cancelled.");
        return;
      }

      const saveNames = toSave as string[];
      if (saveNames.length > 0) {
        const unmanagedByName = new Map(unmanaged.map((u) => [u.name, u]));
        const savedOk: string[] = [];
        for (const name of saveNames) {
          const item = unmanagedByName.get(name);
          if (!item) continue;
          const audit = await auditSkillDir(item.sourcePath, item.name);
          if (audit.criticalCount > 0) {
            p.log.warn(
              `Skipped importing "${sanitizeTerminalText(item.name)}" — security audit found ${audit.criticalCount} critical issue(s). Run \`skillctl audit --project\` to inspect.`,
            );
            continue;
          }
          await importSkillDirToLibrary(
            item.sourcePath,
            config.libraryPath,
            item.name,
          );
          savedOk.push(name);
        }
        if (savedOk.length > 0) {
          p.log.success(
            `Saved ${savedOk.length} skill(s) to library: ${savedOk.map(sanitizeTerminalText).join(", ")}`,
          );

          const disposition = await p.select({
            message:
              "What should happen to those saved skill(s) in this project?",
            options: [
              {
                value: "keep-repo",
                label: "Keep in repo (shared / copy)",
                hint: "Tracked in .skillctl.json so teammates keep them",
              },
              {
                value: "keep-local",
                label: "Replace with personal symlink (git-excluded)",
                hint: "Tracked in .skillctl.local.json and excluded via .git/info/exclude",
              },
              {
                value: "remove",
                label: "Remove from project (keep in library only)",
                hint: "Deletes the project folder copy now that it's saved in your library",
              },
            ],
            initialValue: "keep-repo",
          });

          if (p.isCancel(disposition)) {
            p.cancel("Init cancelled.");
            return;
          }

          for (const name of savedOk) {
            const item = unmanagedByName.get(name);
            if (!item) continue;
            if (disposition === "remove") {
              // Defer deleting original project directory until all prompts succeed
              deferredRemovals.push(item.sourcePath);
              deferredRemovalNames.add(name);
              removedImported.add(name);
            } else if (disposition === "keep-repo") {
              importedModes.set(name, "copy");
            } else if (disposition === "keep-local") {
              deferredRemovals.push(item.sourcePath);
              deferredRemovalNames.add(name);
              importedModes.set(name, "link");
            }
          }
        }
      }
    }
  }

  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );

  if (librarySkills.length === 0) {
    console.log(
      pc.yellow(
        `No skills found in library (${config.libraryPath}/skills). Add or import skills first (e.g. \`skillctl setup\` or \`skillctl install <repo>\`).`,
      ),
    );
    return;
  }

  const availableNames = new Set(librarySkills.map((s) => s.name));
  const globalSet = new Set(index.global);
  const projectFacts = await scanProjectFacts(projectDir, {
    scanWorkspaces: !options.workspace,
  });
  const [matches, groupMatches] = await Promise.all([
    detectProjectSkills(projectDir, index, availableNames, projectFacts),
    detectProjectGroups(projectDir, index, availableNames, projectFacts),
  ]);
  const matchMap = new Map(matches.map((m) => [m.skill, m.reasons]));

  const explicitMode: InstallMode | undefined = options.copy
    ? "copy"
    : options.link
      ? "link"
      : undefined;
  const privateSkillSet = new Set(
    librarySkills.filter((s) => s.isPrivate).map((s) => s.name),
  );

  if (options.yes) {
    const selected = matches
      .map((m) => m.skill)
      .filter((name) => !globalSet.has(name));

    const sharedManifest: ProjectManifest = {
      ...(existing.shared ?? {}),
      skills: { ...(existing.shared?.skills ?? {}) },
      claude: options.claude ?? existing.shared?.claude ?? config.agents.claude,
    };
    const localManifest: ProjectManifest = {
      ...(existing.local ?? {}),
      skills: { ...(existing.local?.skills ?? {}) },
      claude: options.claude ?? existing.local?.claude ?? config.agents.claude,
      gitExclude: existing.local?.gitExclude ?? true,
    };

    const switchedToLinkNames = new Set<string>();
    for (const skill of selected) {
      let mode = explicitMode ?? index.skills[skill]?.defaultMode ?? "link";
      // Guardrail: private skills can never be copied into a repo
      if (mode === "copy" && (privateSkillSet.has(skill) || index.skills[skill]?.private)) {
        mode = "link";
      }
      if (mode === "copy") {
        sharedManifest.skills[skill] = {
          ...(sharedManifest.skills[skill] ?? {}),
          mode: "copy",
        };
        delete localManifest.skills[skill];
      } else {
        if (sharedManifest.skills[skill]?.mode === "copy") {
          switchedToLinkNames.add(skill);
        }
        localManifest.skills[skill] = {
          ...(localManifest.skills[skill] ?? {}),
          mode: "link",
        };
        delete sharedManifest.skills[skill];
      }
    }

    if (Object.keys(sharedManifest.skills).length > 0 || existing.shared) {
      await saveProjectManifest(projectDir, sharedManifest);
      await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
        claude: config.agents.claude,
      });
    }
    if (Object.keys(localManifest.skills).length > 0 || existing.local) {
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
    console.log(
      pc.green(
        `Initialized ${path.basename(projectDir)}: ${result.linked.length} linked, ${result.copied.length} copied.`,
      ),
    );
    return;
  }

  if (groupMatches.length > 0) {
    const groupSummary = groupMatches
      .map(
        (g) =>
          `  ${pc.cyan("•")} ${pc.bold(`@${sanitizeTerminalText(g.group)}`)} ${pc.dim(`[${g.skills.map(sanitizeTerminalText).join(", ")}]`)} ${pc.dim(`(${g.reasons.map(sanitizeTerminalText).join(", ")})`)}`,
      )
      .join("\n");
    p.log.info(`Detected matching @group bundles:\n${groupSummary}`);
  }

  if (matches.length > 0) {
    const summary = matches
      .map(
        (m) =>
          `  ${pc.green("•")} ${pc.bold(m.skill)} ${pc.dim(`(${m.reasons.join(", ")})`)}${globalSet.has(m.skill) ? pc.yellow(" [already global]") : ""}`,
      )
      .join("\n");
    p.log.info(`Detected matching skills:\n${summary}`);
  } else {
    p.log.info("No automatic matches found from index.yaml rules.");
  }

  const nonGlobalSkills = librarySkills.filter((s) => !globalSet.has(s.name));
  const preselected = new Set<string>(
    existing.merged ? Object.keys(existing.merged.skills) : [],
  );
  for (const m of matches) {
    if (!globalSet.has(m.skill)) {
      preselected.add(m.skill);
    }
  }
  for (const name of importedModes.keys()) {
    if (!globalSet.has(name)) {
      preselected.add(name);
    }
  }
  for (const name of removedImported) {
    preselected.delete(name);
  }

  if (nonGlobalSkills.length === 0) {
    p.log.warn("All skills in your library are already enabled globally.");
    p.outro("Nothing to add to this project.");
    return;
  }

  const chosen = await p.multiselect({
    message: "Select skills to enable for this project:",
    options: nonGlobalSkills.map((skill) => {
      const reasons = matchMap.get(skill.name);
      const hintParts: string[] = [];
      if (reasons) hintParts.push(`matched: ${reasons.join(", ")}`);
      if (importedModes.has(skill.name)) hintParts.push("imported");
      if (skill.description) {
        const cleanDesc = sanitizeTerminalText(skill.description);
        if (cleanDesc) {
          hintParts.push(
            cleanDesc.length > 60 ? cleanDesc.slice(0, 57) + "..." : cleanDesc,
          );
        }
      }
      return {
        value: skill.name,
        label: skill.name,
        hint: hintParts.join(" — ") || undefined,
      };
    }),
    initialValues: [...preselected].filter((name) => !globalSet.has(name)),
    required: false,
  });

  if (p.isCancel(chosen)) {
    p.cancel("Init cancelled.");
    return;
  }

  const selectedNames = chosen as string[];

  const dups = findGlobalDuplicates(selectedNames, index);
  if (dups.length > 0) {
    p.log.warn(
      `Already active globally (will skip duplicates): ${dups.join(", ")}`,
    );
  }
  const filteredNames = selectedNames.filter((n) => !globalSet.has(n));

  // Decide per-skill mode: all personal (link), all shared (copy), or mixed
  const skillModes = new Map<string, InstallMode>();
  if (filteredNames.length > 0) {
    if (options.copy) {
      for (const n of filteredNames) skillModes.set(n, "copy");
    } else if (options.link) {
      for (const n of filteredNames) skillModes.set(n, "link");
    } else {
      const strategy = await p.select({
        message: "How should these skills be stored in this project?",
        options: [
          {
            value: "link",
            label: "All personal (symlink, excluded from git)",
            hint: "Saved in .skillctl.local.json + .git/info/exclude",
          },
          {
            value: "copy",
            label: "All shared in repo (copy, committed to git)",
            hint: "Saved in .skillctl.json for teammates & CI",
          },
          {
            value: "mixed",
            label: "Mixed (choose which belong in the repo vs personal)",
            hint: "Repo skills → .skillctl.json (copy), personal → .skillctl.local.json (link)",
          },
        ],
        initialValue:
          importedModes.size > 0 &&
          [...importedModes.values()].includes("copy")
            ? "mixed"
            : "link",
      });
      if (p.isCancel(strategy)) {
        p.cancel("Init cancelled.");
        return;
      }

      if (strategy === "link") {
        for (const n of filteredNames) skillModes.set(n, "link");
      } else if (strategy === "copy") {
        for (const n of filteredNames) skillModes.set(n, "copy");
      } else {
        const preShared = filteredNames.filter(
          (n) =>
            importedModes.get(n) === "copy" ||
            existing.shared?.skills[n]?.mode === "copy",
        );
        const sharedChoice = await p.multiselect({
          message:
            "Select skills to COMMIT to the repo (unselected stay personal & git-excluded):",
          options: filteredNames.map((n) => ({
            value: n,
            label: n,
          })),
          initialValues: preShared,
          required: false,
        });
        if (p.isCancel(sharedChoice)) {
          p.cancel("Init cancelled.");
          return;
        }
        const sharedSet = new Set(sharedChoice as string[]);
        for (const n of filteredNames) {
          skillModes.set(n, sharedSet.has(n) ? "copy" : "link");
        }
      }
    }
  }

  // Safety guardrail: private skills can never be copied into a shared git repo
  const forcedLocalPrivate: string[] = [];
  for (const [skillName, mode] of skillModes) {
    if (
      mode === "copy" &&
      (privateSkillSet.has(skillName) || index.skills[skillName]?.private)
    ) {
      skillModes.set(skillName, "link");
      forcedLocalPrivate.push(skillName);
    }
  }
  if (forcedLocalPrivate.length > 0) {
    p.log.warn(
      `Private skill(s) kept personal & symlink-only (never copied to git): ${forcedLocalPrivate.join(", ")}`,
    );
  }

  const hasPersonal = [...skillModes.values()].includes("link");
  let gitIgnore: GitIgnoreTarget = "exclude";
  if (hasPersonal) {
    const ignoreChoice = await p.select({
      message: "How should linked/installed skills be ignored by Git?",
      options: [
        {
          value: "exclude",
          label: ".git/info/exclude (personal)",
          hint: "Local to your machine; never touches the repo's .gitignore",
        },
        {
          value: "gitignore",
          label: ".gitignore (team-shared managed block)",
          hint: "Ignores only installed skill paths while keeping hand-written repo skills committed",
        },
        {
          value: "none",
          label: "None (manage ignore rules yourself)",
        },
      ],
      initialValue:
        existing.merged?.gitIgnore ??
        (existing.merged?.gitExclude === false ? "none" : "exclude"),
    });
    if (p.isCancel(ignoreChoice)) {
      p.cancel("Init cancelled.");
      return;
    }
    gitIgnore = ignoreChoice as GitIgnoreTarget;
  }

  const claudeAnswer =
    options.claude !== undefined
      ? options.claude
      : await p.confirm({
          message: "Also sync into .claude/skills/ for Claude Code?",
          initialValue: existing.merged?.claude ?? config.agents.claude,
        });
  if (p.isCancel(claudeAnswer)) {
    p.cancel("Init cancelled.");
    return;
  }

  const sharedManifest: ProjectManifest = {
    ...(existing.shared?.$schema ? { $schema: existing.shared.$schema } : {}),
    skills: {},
    claude: Boolean(claudeAnswer),
    ...(gitIgnore === "gitignore" ? { gitIgnore } : {}),
    ...(existing.shared?.includePackageSkills !== undefined
      ? { includePackageSkills: existing.shared.includePackageSkills }
      : {}),
  };
  const localManifest: ProjectManifest = {
    ...(existing.local?.$schema ? { $schema: existing.local.$schema } : {}),
    skills: {},
    claude: Boolean(claudeAnswer),
    gitExclude: gitIgnore !== "none",
    gitIgnore,
    ...(existing.local?.includePackageSkills !== undefined
      ? { includePackageSkills: existing.local.includePackageSkills }
      : {}),
  };

  const convertedToLinkNames = new Set<string>(deferredRemovalNames);
  for (const [skillName, mode] of skillModes) {
    const prevSharedEntry = existing.shared?.skills[skillName];
    const prevEntry = existing.local?.skills[skillName] ?? prevSharedEntry;
    if (mode === "copy") {
      sharedManifest.skills[skillName] = {
        ...(prevEntry?.source ? { source: prevEntry.source } : {}),
        ...(prevEntry?.commit ? { commit: prevEntry.commit } : {}),
        ...(prevEntry?.hash ? { hash: prevEntry.hash } : {}),
        mode: "copy",
      };
    } else if (prevSharedEntry?.private && prevSharedEntry.mode === "link") {
      // Preserve team-shared `--private-ref` entries in .skillctl.json
      sharedManifest.skills[skillName] = { ...prevSharedEntry };
    } else {
      if (prevSharedEntry?.mode === "copy") {
        convertedToLinkNames.add(skillName);
      }
      localManifest.skills[skillName] = {
        ...(prevEntry?.source ? { source: prevEntry.source } : {}),
        ...(prevEntry?.temp ? { temp: true } : {}),
        ...(prevEntry?.createdAt ? { createdAt: prevEntry.createdAt } : {}),
        mode: "link",
      };
    }
  }

  // Apply deferred unmanaged directory removals only after all prompts succeeded
  for (const srcPath of deferredRemovals) {
    await fs.rm(srcPath, { recursive: true, force: true });
  }

  // Remove any previously managed skills that the user deselected
  const useClaudeFinal = Boolean(claudeAnswer);
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  for (const [prevName, prevEntry] of Object.entries(
    existing.merged?.skills ?? {},
  )) {
    if (!skillModes.has(prevName)) {
      await removeProjectSkillFiles(
        projectDir,
        prevName,
        useClaudeFinal || Boolean(existing.merged?.claude),
        config.extraTargets?.project,
      );
      if (prevEntry.temp && isSafeSkillSegment(prevName)) {
        await fs.rm(resolveSafeChildPath(projectTempDir, prevName), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  if (Object.keys(sharedManifest.skills).length > 0) {
    await saveProjectManifest(projectDir, sharedManifest);
  } else if (existing.shared) {
    await saveProjectManifest(projectDir, sharedManifest);
    await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
      claude: config.agents.claude,
    });
  }

  if (Object.keys(localManifest.skills).length > 0) {
    await saveProjectLocalManifest(projectDir, localManifest);
  } else if (existing.local) {
    await saveProjectLocalManifest(projectDir, localManifest);
    await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir), {
      claude: config.agents.claude,
    });
  }

  await trackProject(config, projectDir);
  const result = await syncProject(projectDir, config, undefined, {
    ...(convertedToLinkNames.size > 0
      ? { replaceRealDirSkills: convertedToLinkNames }
      : {}),
  });
  const afterSync = await loadMergedProjectManifest(projectDir);
  if (!afterSync.merged) {
    await syncGitExclude(projectDir, []);
    await syncGitIgnoreFile(projectDir, []);
  }

  const parts: string[] = [];
  if (result.linked.length > 0)
    parts.push(`${result.linked.length} personal (linked)`);
  if (result.copied.length > 0)
    parts.push(`${result.copied.length} repo (copied)`);
  if (result.removed.length > 0) parts.push(`${result.removed.length} removed`);

  p.outro(
    `${pc.green("Synced project skills")} (${parts.join(", ") || "none"}).\n` +
      `  Tip: run ${pc.cyan("skillctl raycast use")} anytime to expose this project's skills to Raycast.`,
  );
}
