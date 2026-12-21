import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  removeManifestIfEmpty,
  saveProjectLocalManifest,
  saveProjectManifest,
  trackProject,
} from "../config.js";
import {
  discoverProjectUnmanagedSkills,
  estimateTokens,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
  RECOMMENDED_MAX_GLOBAL_DESC_CHARS,
  RECOMMENDED_MAX_GLOBAL_SKILLS,
  RECOMMENDED_MAX_PROJECT_DESC_CHARS,
  RECOMMENDED_MAX_PROJECT_SKILLS,
  saveLibraryIndex,
} from "../library.js";
import {
  pathExists,
  removeProjectSkillFiles,
  syncGitExclude,
  syncGitIgnoreFile,
  syncGlobal,
  syncProject,
  syncRaycast,
} from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  isHomeDirectory,
  isSafeSkillSegment,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { isInteractiveTty, renderCard, sanitizeTerminalText } from "../ui.js";
import { runAuditCommand } from "./audit.js";
import { runDoctorCommand } from "./doctor.js";
import { runStatsCommand } from "./stats.js";
import { runSuggestCommand } from "./suggest.js";

export async function runDashboardCommand(options: {
  dir?: string;
} = {}): Promise<void> {
  if (!isInteractiveTty()) {
    console.error(
      pc.red(
        "Interactive dashboard requires a TTY. Run `skillctl --help` for CLI commands.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  const projectDir = await resolveProjectDir(options.dir);
  const inHomeDir = isHomeDirectory(projectDir);

  p.intro(
    pc.cyan(`◆ skillctl dashboard — ${sanitizeTerminalText(path.basename(projectDir))}`),
  );

  while (true) {
    const config = await loadConfig();
    const privateLibraryPath = getPrivateLibraryPath(config);
    const index = await loadLibraryIndex(config.libraryPath);
    const librarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryPath,
    );
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
    );

    const skillMap = new Map(librarySkills.map((s) => [s.name, s]));
    const globalSet = new Set(index.global);
    const sharedSkills = existing.shared?.skills ?? {};
    const localSkills = existing.local?.skills ?? {};

    const globalDescChars = index.global.reduce(
      (sum, name) => sum + (skillMap.get(name)?.descriptionChars ?? 0),
      0,
    );
    const combinedDesc = new Map<string, number>();
    for (const n of index.global) {
      combinedDesc.set(n, skillMap.get(n)?.descriptionChars ?? 0);
    }
    for (const n of Object.keys(sharedSkills)) {
      if (!combinedDesc.has(n)) combinedDesc.set(n, skillMap.get(n)?.descriptionChars ?? 0);
    }
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    for (const [n, entry] of Object.entries(localSkills)) {
      if (combinedDesc.has(n)) continue;
      if (entry.temp && isSafeSkillSegment(n)) {
        const tempPath = resolveSafeChildPath(projectTempDir, n);
        if (await pathExists(tempPath)) {
          const tempInfo = await inspectSkillDir(tempPath);
          combinedDesc.set(n, tempInfo.descriptionChars ?? 0);
          continue;
        }
      }
      combinedDesc.set(n, skillMap.get(n)?.descriptionChars ?? 0);
    }
    for (const u of unmanaged) {
      if (!combinedDesc.has(u.name)) combinedDesc.set(u.name, u.info.descriptionChars ?? 0);
    }

    const totalProjectChars = [...combinedDesc.values()].reduce((a, b) => a + b, 0);
    const globalHeavy =
      index.global.length > RECOMMENDED_MAX_GLOBAL_SKILLS ||
      globalDescChars > RECOMMENDED_MAX_GLOBAL_DESC_CHARS;
    const projectHeavy =
      combinedDesc.size > RECOMMENDED_MAX_PROJECT_SKILLS ||
      totalProjectChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS;

    const rows: Array<[string, string]> = [
      ["Library", `${librarySkills.length} skills · ${config.libraryPath}`],
      [
        "Global",
        `${index.global.length} active · ${globalHeavy ? pc.yellow(`~${estimateTokens(globalDescChars)}t`) : pc.green(`~${estimateTokens(globalDescChars)}t`)}`,
      ],
      [
        "Project",
        `${sanitizeTerminalText(path.basename(projectDir))} (${Object.keys(sharedSkills).length} repo · ${Object.keys(localSkills).length} local · ${unmanaged.length} unmanaged)`,
      ],
      [
        "Active budget",
        `${combinedDesc.size} total · ${projectHeavy ? pc.yellow(`~${estimateTokens(totalProjectChars)} desc tokens`) : pc.green(`~${estimateTokens(totalProjectChars)} desc tokens`)}`,
      ],
    ];
    console.log("");
    console.log(renderCard("Live Overview", rows));
    console.log("");

    const action = await p.select({
      message: "Choose an action:",
      options: [
        {
          value: "toggle-project",
          label: "Toggle project skills",
          hint: "Enable/disable personal symlink skills for this project",
        },
        {
          value: "toggle-global",
          label: "Toggle global skills",
          hint: "Manage always-on global skills (~/.agents/skills)",
        },
        {
          value: "doctor",
          label: "Run doctor",
          hint: "Check links, quality lints, budgets, and trigger collisions",
        },
        {
          value: "audit",
          label: "Run security audit",
          hint: "Scan active project skills for prompt injection & unsafe patterns",
        },
        {
          value: "suggest",
          label: "Suggest skills for this project",
          hint: "Uncovered stack gaps, bloated docs, MCP recipes",
        },
        {
          value: "stats",
          label: "Library stats & unused skills",
          hint: "Usage across tracked projects and promote/demote hints",
        },
        { value: "exit", label: "Exit" },
      ],
    });

    if (p.isCancel(action) || action === "exit") {
      p.outro("Done.");
      return;
    }

    if (action === "toggle-project") {
      if (inHomeDir) {
        p.log.warn(
          `Cannot toggle project skills in your home directory (${projectDir}) because ~/.agents/skills is your global directory. Use "Toggle global skills" or run inside a project repository.`,
        );
        continue;
      }
      const nonGlobal = librarySkills.filter((s) => !globalSet.has(s.name));
      if (nonGlobal.length === 0) {
        p.log.warn("All library skills are already enabled globally.");
        continue;
      }
      const currentActive = new Set([
        ...Object.keys(sharedSkills),
        ...Object.keys(localSkills),
      ]);
      const offeredNames = new Set(nonGlobal.map((s) => s.name));
      const chosen = await p.multiselect({
        message: "Select project skills (space to toggle, enter to apply):",
        options: nonGlobal.map((s) => ({
          value: s.name,
          label: `${sanitizeTerminalText(s.name)}${sharedSkills[s.name] ? pc.dim(" [repo]") : ""}`,
          hint: `~${estimateTokens(s.descriptionChars ?? 0)}t${s.description ? ` — ${sanitizeTerminalText(s.description).slice(0, 50)}` : ""}`,
        })),
        initialValues: [...currentActive].filter((n) => offeredNames.has(n)),
        required: false,
      });
      if (p.isCancel(chosen)) continue;

      const selectedSet = new Set(chosen as string[]);
      const deselectedRepoCopies = [...currentActive].filter(
        (n) =>
          offeredNames.has(n) &&
          !selectedSet.has(n) &&
          sharedSkills[n]?.mode === "copy",
      );
      if (deselectedRepoCopies.length > 0) {
        const confirmRepoDelete = await p.confirm({
          message: `Remove ${deselectedRepoCopies.length} team-shared [repo] skill(s) from .skillctl.json and disk (${deselectedRepoCopies.join(", ")})?`,
          initialValue: false,
        });
        if (p.isCancel(confirmRepoDelete) || !confirmRepoDelete) {
          for (const n of deselectedRepoCopies) selectedSet.add(n);
        }
      }

      const sharedManifest = existing.shared ?? { skills: {}, claude: config.agents.claude };
      const localManifest = existing.local ?? {
        skills: {},
        claude: sharedManifest.claude ?? config.agents.claude,
        gitExclude: true,
      };
      const useClaude = existing.merged?.claude ?? config.agents.claude;

      // Only remove skills that were actually offered in the multiselect (preserve temp, missing, private-ref, global-dup entries)
      const fs = await import("node:fs/promises");
      const projectTempDir = getProjectTempSkillsDir(projectDir);
      for (const name of currentActive) {
        if (!offeredNames.has(name) || selectedSet.has(name)) continue;
        const wasTemp = Boolean(
          localManifest.skills[name]?.temp || sharedManifest.skills[name]?.temp,
        );
        delete sharedManifest.skills[name];
        delete localManifest.skills[name];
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
      }
      // Add newly selected as personal symlink
      for (const name of selectedSet) {
        if (!sharedManifest.skills[name] && !localManifest.skills[name]) {
          localManifest.skills[name] = { mode: "link" };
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
      const res = await syncProject(projectDir, config);
      const afterSync = await loadMergedProjectManifest(projectDir);
      if (!afterSync.merged) {
        await syncGitExclude(projectDir, []);
        await syncGitIgnoreFile(projectDir, []);
      }
      if (
        config.raycast.activeProject &&
        pathsEqual(config.raycast.activeProject, projectDir)
      ) {
        await syncRaycast(config, index);
      }
      p.log.success(
        `Synced project: ${res.linked.length} linked, ${res.copied.length} copied, ${res.removed.length} removed.`,
      );
      continue;
    }

    if (action === "toggle-global") {
      if (librarySkills.length === 0) {
        p.log.warn("No skills found in library.");
        continue;
      }
      const unofferedGlobals = index.global.filter((n) => !skillMap.has(n));
      const chosen = await p.multiselect({
        message: "Select always-on global skills:",
        options: librarySkills.map((s) => ({
          value: s.name,
          label: sanitizeTerminalText(s.name),
          hint: `~${estimateTokens(s.descriptionChars ?? 0)}t`,
        })),
        initialValues: index.global.filter((n) => skillMap.has(n)),
        required: false,
      });
      if (p.isCancel(chosen)) continue;
      index.global = [
        ...new Set([...unofferedGlobals, ...(chosen as string[])]),
      ].sort();
      await saveLibraryIndex(config.libraryPath, index);
      const res = await syncGlobal(config, index);
      await syncRaycast(config, index);
      p.log.success(
        `Synced globals: ${res.linked.length} linked, ${res.removed.length} removed.`,
      );
      continue;
    }

    if (action === "doctor") {
      await runDoctorCommand({ dir: projectDir });
      process.exitCode = 0;
      continue;
    }

    if (action === "audit") {
      await runAuditCommand([], { project: true, dir: projectDir });
      process.exitCode = 0;
      continue;
    }

    if (action === "suggest") {
      await runSuggestCommand({ dir: projectDir });
      continue;
    }

    if (action === "stats") {
      await runStatsCommand({});
      continue;
    }
  }
}
