import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  removeManifestIfEmpty,
  saveProjectLocalManifest,
  saveProjectManifest,
  trackProject,
} from "../config.js";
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
  resolveSkillSourceDir,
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
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  getProjectTempSkillsDir,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import type { LibraryIndex, SkillInfo } from "../types.js";
import { isInteractiveTty, renderCard, sanitizeTerminalText } from "../ui.js";
import { runAuditCommand } from "./audit.js";
import { runBudgetCommand } from "./budget.js";
import { runDoctorCommand } from "./doctor.js";
import { runEditCommand, runInfoCommand } from "./library.js";
import { runOutdatedCommand } from "./outdated.js";
import { sanitizeSharedManifestSource } from "./project.js";
import { runRollbackCommand } from "./rollback.js";
import { runSplitCommand } from "./split.js";
import { runStatsCommand } from "./stats.js";
import { runSuggestCommand } from "./suggest.js";
import { runTryCommand } from "./try.js";
import { runUpdateCommand } from "./update.js";

export const DASHBOARD_FILTER_THRESHOLD = 25;

/**
 * Filter library skills by keyword, `#tag` / `tag:<name>`, or `@group` for
 * scalable selection in large libraries (100+ skills).
 */
export function filterSkillsForDashboard(
  skills: SkillInfo[],
  index: LibraryIndex,
  rawQuery: string,
): SkillInfo[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return skills;

  if (q.startsWith("@")) {
    const groupQuery = q.slice(1).trim();
    if (!groupQuery) return skills;
    const matchingMembers = new Set<string>();
    for (const [groupName, members] of Object.entries(index.groups ?? {})) {
      if (groupName.toLowerCase() === groupQuery || groupName.toLowerCase().includes(groupQuery)) {
        for (const m of members) matchingMembers.add(m);
      }
    }
    return skills.filter((s) => matchingMembers.has(s.name));
  }

  if (q.startsWith("#") || q.startsWith("tag:")) {
    const tagQuery = (q.startsWith("#") ? q.slice(1) : q.slice(4)).trim();
    if (!tagQuery) return skills;
    return skills.filter((s) => {
      const tags = index.skills[s.name]?.tags ?? [];
      return tags.some((t) => t.toLowerCase().includes(tagQuery));
    });
  }

  // Reverse map skill -> group names for keyword search
  const skillGroups = new Map<string, string[]>();
  for (const [groupName, members] of Object.entries(index.groups ?? {})) {
    for (const m of members) {
      const list = skillGroups.get(m) ?? [];
      list.push(groupName.toLowerCase());
      skillGroups.set(m, list);
    }
  }

  return skills.filter((s) => {
    if (s.name.toLowerCase().includes(q)) return true;
    if ((s.description ?? "").toLowerCase().includes(q)) return true;
    const tags = index.skills[s.name]?.tags ?? [];
    if (tags.some((t) => t.toLowerCase().includes(q))) return true;
    const groups = skillGroups.get(s.name) ?? [];
    if (groups.some((g) => g.includes(q))) return true;
    return false;
  });
}

export interface TokenBudgetDelta {
  beforeChars: number;
  afterChars: number;
  beforeTokens: number;
  afterTokens: number;
  deltaTokens: number;
  added: string[];
  removed: string[];
}

export function computeTokenBudgetDelta(
  beforeNames: Iterable<string>,
  afterNames: Iterable<string>,
  skillMap: Map<string, Pick<SkillInfo, "descriptionChars">>,
  extraDescChars?: Map<string, number>,
): TokenBudgetDelta {
  const beforeSet = new Set(beforeNames);
  const afterSet = new Set(afterNames);

  const charsFor = (name: string): number =>
    skillMap.get(name)?.descriptionChars ?? extraDescChars?.get(name) ?? 0;

  let beforeChars = 0;
  for (const n of beforeSet) beforeChars += charsFor(n);

  let afterChars = 0;
  for (const n of afterSet) afterChars += charsFor(n);

  const beforeTokens = estimateTokens(beforeChars);
  const afterTokens = estimateTokens(afterChars);

  const added = [...afterSet].filter((n) => !beforeSet.has(n)).sort();
  const removed = [...beforeSet].filter((n) => !afterSet.has(n)).sort();

  return {
    beforeChars,
    afterChars,
    beforeTokens,
    afterTokens,
    deltaTokens: afterTokens - beforeTokens,
    added,
    removed,
  };
}

export function formatTokenDelta(
  delta: Pick<TokenBudgetDelta, "beforeTokens" | "afterTokens" | "deltaTokens">,
  recommendedMaxTokens?: number,
): string {
  const sign = delta.deltaTokens > 0 ? "+" : "";
  const deltaStr =
    delta.deltaTokens === 0 ? "±0t" : `${sign}${delta.deltaTokens}t`;
  const overBudget =
    recommendedMaxTokens !== undefined &&
    delta.afterTokens > recommendedMaxTokens;
  const coloredDelta =
    delta.deltaTokens > 0
      ? overBudget
        ? pc.yellow(deltaStr)
        : pc.cyan(deltaStr)
      : delta.deltaTokens < 0
        ? pc.green(deltaStr)
        : pc.dim(deltaStr);
  return `~${delta.beforeTokens}t → ~${delta.afterTokens}t (${coloredDelta})`;
}

async function maybeFilterSkills(
  candidates: SkillInfo[],
  index: LibraryIndex,
): Promise<SkillInfo[] | null> {
  if (candidates.length <= DASHBOARD_FILTER_THRESHOLD) {
    return candidates;
  }
  const rawQuery = await p.text({
    message: `Filter ${candidates.length} skills by keyword, #tag, or @group (leave blank for all):`,
    placeholder: "e.g. nuxt, #testing, @frontend",
  });
  if (p.isCancel(rawQuery)) return null;
  const filtered = filterSkillsForDashboard(
    candidates,
    index,
    String(rawQuery ?? ""),
  );
  if (filtered.length === 0) {
    p.log.warn(
      `No skills matched "${sanitizeTerminalText(String(rawQuery ?? ""))}".`,
    );
    return null;
  }
  if (String(rawQuery ?? "").trim().length > 0) {
    p.log.info(
      `Showing ${filtered.length} of ${candidates.length} skills (unfiltered skills remain unchanged).`,
    );
  }
  return filtered;
}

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
      config.extraLibraries,
    );
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );

    const skillMap = new Map(librarySkills.map((s) => [s.name, s]));
    const globalSet = new Set(index.global);
    const sharedSkills = existing.shared?.skills ?? {};
    const localSkills = existing.local?.skills ?? {};
    const groupEntries = Object.entries(index.groups ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );

    const globalDescChars = index.global.reduce(
      (sum, name) => sum + (skillMap.get(name)?.descriptionChars ?? 0),
      0,
    );
    const combinedDesc = new Map<string, number>();
    for (const n of index.global) {
      combinedDesc.set(n, skillMap.get(n)?.descriptionChars ?? 0);
    }
    for (const n of Object.keys(sharedSkills)) {
      if (!combinedDesc.has(n)) {
        combinedDesc.set(n, skillMap.get(n)?.descriptionChars ?? 0);
      }
    }
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const tempSkillNames: string[] = [];
    for (const [n, entry] of Object.entries(localSkills)) {
      if (entry.temp) tempSkillNames.push(n);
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
      if (!combinedDesc.has(u.name)) {
        combinedDesc.set(u.name, u.info.descriptionChars ?? 0);
      }
    }

    const totalProjectChars = [...combinedDesc.values()].reduce((a, b) => a + b, 0);
    const globalHeavy =
      index.global.length > RECOMMENDED_MAX_GLOBAL_SKILLS ||
      globalDescChars > RECOMMENDED_MAX_GLOBAL_DESC_CHARS;
    const projectHeavy =
      combinedDesc.size > RECOMMENDED_MAX_PROJECT_SKILLS ||
      totalProjectChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS;

    const switchableProjectSkills = Object.entries(existing.merged?.skills ?? {})
      .filter(([name, entry]) => {
        const s = sharedSkills[name];
        const l = localSkills[name];
        return (
          !entry.temp &&
          !entry.private &&
          !s?.temp &&
          !s?.private &&
          !l?.temp &&
          !l?.private
        );
      })
      .map(([name, entry]) => ({ name, mode: entry.mode }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const rows: Array<[string, string]> = [
      [
        "Library",
        `${librarySkills.length} skills · ${groupEntries.length} groups · ${sanitizeTerminalText(config.libraryPath)}`,
      ],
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

    const menuOptions: Array<{ value: string; label: string; hint?: string }> = [
      {
        value: "toggle-project",
        label: "Toggle project skills",
        hint: "Enable/disable personal symlink skills (with keyword/#tag/@group filter)",
      },
    ];
    if (!inHomeDir && groupEntries.length > 0) {
      menuOptions.push({
        value: "toggle-groups",
        label: "Toggle @group bundles",
        hint: `Enable/disable whole @groups (${groupEntries.length} available)`,
      });
    }
    if (!inHomeDir && switchableProjectSkills.length > 0) {
      menuOptions.push({
        value: "switch-mode",
        label: "Switch skill mode (link ↔ copy)",
        hint: "Move a project skill between personal link and repo-shared copy",
      });
    }
    menuOptions.push(
      {
        value: "toggle-global",
        label: "Toggle global skills",
        hint: "Manage always-on global skills (~/.agents/skills)",
      },
      {
        value: "budget",
        label: "Token budget diagnostics",
        hint: "Visual breakdown of description & body tokens, split & demote tips",
      },
      {
        value: "updates",
        label: "Upstream updates (outdated / update -i)",
        hint: "Check remote commits or interactively update/pin outdated skills",
      },
      {
        value: "try-tools",
        label: "Temporary skills (try)",
        hint:
          tempSkillNames.length > 0
            ? `${tempSkillNames.length} active temp skill(s) — list, keep, or clean`
            : "List, graduate (--keep), or clean temporary skills",
      },
      {
        value: "skill-tools",
        label: "Skill tools (info / edit / split / rollback)",
        hint: "Inspect details, edit SKILL.md, split heavy sections, or restore snapshot",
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
    );

    const action = await p.select({
      message: "Choose an action:",
      options: menuOptions,
    });

    if (p.isCancel(action) || action === "exit") {
      p.outro("Done.");
      return;
    }

    if (action === "toggle-project") {
      if (inHomeDir) {
        p.log.warn(
          `Cannot toggle project skills in your home directory (${sanitizeTerminalText(projectDir)}) because ~/.agents/skills is your global directory. Use "Toggle global skills" or run inside a project repository.`,
        );
        continue;
      }
      const nonGlobal = librarySkills.filter((s) => !globalSet.has(s.name));
      if (nonGlobal.length === 0) {
        p.log.warn("All library skills are already enabled globally.");
        continue;
      }

      const displayed = await maybeFilterSkills(nonGlobal, index);
      if (!displayed) continue;

      const currentActive = new Set([
        ...Object.keys(sharedSkills),
        ...Object.keys(localSkills),
      ]);
      const offeredNames = new Set(displayed.map((s) => s.name));
      const chosen = await p.multiselect({
        message: "Select project skills (space to toggle, enter to apply):",
        options: displayed.map((s) => {
          const tags = index.skills[s.name]?.tags ?? [];
          const tagSuffix = tags.length > 0 ? ` #${tags.slice(0, 2).join(" #")}` : "";
          const modeSuffix = sharedSkills[s.name]
            ? pc.dim(" [repo]")
            : localSkills[s.name]
              ? pc.dim(" [link]")
              : "";
          return {
            value: s.name,
            label: `${sanitizeTerminalText(s.name)}${modeSuffix}`,
            hint: `~${estimateTokens(s.descriptionChars ?? 0)}t${tagSuffix}${s.description ? ` — ${sanitizeTerminalText(s.description).slice(0, 44)}` : ""}`,
          };
        }),
        initialValues: [...currentActive].filter((n) => offeredNames.has(n)),
        required: false,
      });
      if (p.isCancel(chosen)) continue;

      const selectedSet = new Set(chosen as string[]);
      const deselectedShared = [...currentActive].filter(
        (n) =>
          offeredNames.has(n) &&
          !selectedSet.has(n) &&
          Boolean(sharedSkills[n]),
      );
      if (deselectedShared.length > 0) {
        const confirmRepoDelete = await p.confirm({
          message: `Remove ${deselectedShared.length} team-shared [repo] skill(s) from .skillctl.json and disk (${deselectedShared.map(sanitizeTerminalText).join(", ")})?`,
          initialValue: false,
        });
        if (p.isCancel(confirmRepoDelete) || !confirmRepoDelete) {
          for (const n of deselectedShared) selectedSet.add(n);
        }
      }

      const beforeCombinedNames = new Set(combinedDesc.keys());
      const afterCombinedNames = new Set(combinedDesc.keys());
      for (const name of currentActive) {
        if (offeredNames.has(name) && !selectedSet.has(name) && !globalSet.has(name)) {
          afterCombinedNames.delete(name);
        }
      }
      for (const name of selectedSet) {
        afterCombinedNames.add(name);
      }
      const budgetDelta = computeTokenBudgetDelta(
        beforeCombinedNames,
        afterCombinedNames,
        skillMap,
        combinedDesc,
      );

      const sharedManifest = existing.shared ?? {
        skills: {},
        claude: config.agents.claude,
      };
      const localManifest = existing.local ?? {
        skills: {},
        claude: sharedManifest.claude ?? config.agents.claude,
        gitExclude: true,
      };
      const useClaude = existing.merged?.claude ?? config.agents.claude;

      let sharedDirty = false;
      let localDirty = false;

      // Only remove skills that were actually offered in the multiselect (preserve filtered-out, temp, missing, private-ref, global-dup entries)
      for (const name of currentActive) {
        if (!offeredNames.has(name) || selectedSet.has(name)) continue;
        const wasTemp = Boolean(
          localManifest.skills[name]?.temp || sharedManifest.skills[name]?.temp,
        );
        if (sharedManifest.skills[name]) {
          delete sharedManifest.skills[name];
          sharedDirty = true;
        }
        if (localManifest.skills[name]) {
          delete localManifest.skills[name];
          localDirty = true;
        }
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
          localDirty = true;
        }
      }

      if (sharedDirty) {
        if (Object.keys(sharedManifest.skills).length > 0) {
          await saveProjectManifest(projectDir, sharedManifest);
        } else if (existing.shared) {
          await saveProjectManifest(projectDir, sharedManifest);
          await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
            claude: config.agents.claude,
          });
        }
      }
      if (localDirty) {
        if (Object.keys(localManifest.skills).length > 0) {
          await saveProjectLocalManifest(projectDir, localManifest);
        } else if (existing.local) {
          await saveProjectLocalManifest(projectDir, localManifest);
          await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir), {
            claude: config.agents.claude,
          });
        }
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
        `Synced project: ${res.linked.length} linked, ${res.copied.length} copied, ${res.removed.length} removed · Budget: ${formatTokenDelta(budgetDelta, estimateTokens(RECOMMENDED_MAX_PROJECT_DESC_CHARS))}`,
      );
      continue;
    }

    if (action === "toggle-groups") {
      const currentActive = new Set([
        ...Object.keys(sharedSkills),
        ...Object.keys(localSkills),
      ]);
      const groupOptions = groupEntries.map(([groupName, members]) => {
        const validMembers = members.filter((m) => skillMap.has(m));
        const nonGlobalMembers = validMembers.filter((m) => !globalSet.has(m));
        const activeCount = nonGlobalMembers.filter((m) =>
          currentActive.has(m),
        ).length;
        const missingChars = nonGlobalMembers
          .filter((m) => !currentActive.has(m))
          .reduce((sum, m) => sum + (skillMap.get(m)?.descriptionChars ?? 0), 0);
        const fullyActive =
          nonGlobalMembers.length > 0 && activeCount === nonGlobalMembers.length;
        return {
          value: groupName,
          label: `@${sanitizeTerminalText(groupName)} (${validMembers.length} skills)`,
          hint: `${activeCount}/${nonGlobalMembers.length} project-active${missingChars > 0 ? ` · +~${estimateTokens(missingChars)}t to enable` : ""}`,
          fullyActive,
        };
      });

      const initialGroups = groupOptions
        .filter((g) => g.fullyActive)
        .map((g) => g.value);

      const chosenGroups = await p.multiselect({
        message: "Select @group bundles to enable in this project:",
        options: groupOptions.map(({ value, label, hint }) => ({
          value,
          label,
          hint,
        })),
        initialValues: initialGroups,
        required: false,
      });
      if (p.isCancel(chosenGroups)) continue;

      const selectedGroupSet = new Set(chosenGroups as string[]);
      const initialGroupSet = new Set(initialGroups);

      const keepFromSelectedGroups = new Set<string>();
      for (const g of selectedGroupSet) {
        for (const m of index.groups?.[g] ?? []) {
          if (skillMap.has(m) && !globalSet.has(m)) {
            keepFromSelectedGroups.add(m);
          }
        }
      }

      const toAdd = [...keepFromSelectedGroups].filter(
        (m) => !currentActive.has(m),
      );
      const toRemove = new Set<string>();
      for (const g of initialGroupSet) {
        if (selectedGroupSet.has(g)) continue;
        for (const m of index.groups?.[g] ?? []) {
          if (
            currentActive.has(m) &&
            !keepFromSelectedGroups.has(m) &&
            !globalSet.has(m)
          ) {
            toRemove.add(m);
          }
        }
      }

      const deselectedShared = [...toRemove].filter((n) =>
        Boolean(sharedSkills[n]),
      );
      if (deselectedShared.length > 0) {
        const confirmRepoDelete = await p.confirm({
          message: `Remove ${deselectedShared.length} team-shared [repo] skill(s) from deselected group(s) (${deselectedShared.map(sanitizeTerminalText).join(", ")})?`,
          initialValue: false,
        });
        if (p.isCancel(confirmRepoDelete) || !confirmRepoDelete) {
          for (const n of deselectedShared) toRemove.delete(n);
        }
      }

      if (toAdd.length === 0 && toRemove.size === 0) {
        p.log.info("No group changes to apply.");
        continue;
      }

      const beforeCombinedNames = new Set(combinedDesc.keys());
      const afterCombinedNames = new Set(combinedDesc.keys());
      for (const n of toAdd) afterCombinedNames.add(n);
      for (const n of toRemove) afterCombinedNames.delete(n);
      const budgetDelta = computeTokenBudgetDelta(
        beforeCombinedNames,
        afterCombinedNames,
        skillMap,
        combinedDesc,
      );

      const sharedManifest = existing.shared ?? {
        skills: {},
        claude: config.agents.claude,
      };
      const localManifest = existing.local ?? {
        skills: {},
        claude: sharedManifest.claude ?? config.agents.claude,
        gitExclude: true,
      };
      const useClaude = existing.merged?.claude ?? config.agents.claude;

      let sharedDirty = false;
      let localDirty = false;

      for (const name of toRemove) {
        const wasTemp = Boolean(
          localManifest.skills[name]?.temp || sharedManifest.skills[name]?.temp,
        );
        if (sharedManifest.skills[name]) {
          delete sharedManifest.skills[name];
          sharedDirty = true;
        }
        if (localManifest.skills[name]) {
          delete localManifest.skills[name];
          localDirty = true;
        }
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
      for (const name of toAdd) {
        if (!sharedManifest.skills[name] && !localManifest.skills[name]) {
          localManifest.skills[name] = { mode: "link" };
          localDirty = true;
        }
      }

      if (sharedDirty) {
        if (Object.keys(sharedManifest.skills).length > 0) {
          await saveProjectManifest(projectDir, sharedManifest);
        } else if (existing.shared) {
          await saveProjectManifest(projectDir, sharedManifest);
          await removeManifestIfEmpty(getProjectManifestPath(projectDir), {
            claude: config.agents.claude,
          });
        }
      }
      if (localDirty) {
        if (Object.keys(localManifest.skills).length > 0) {
          await saveProjectLocalManifest(projectDir, localManifest);
        } else if (existing.local) {
          await saveProjectLocalManifest(projectDir, localManifest);
          await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir), {
            claude: config.agents.claude,
          });
        }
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
        `Applied @group changes (+${toAdd.length}, -${toRemove.size}): ${res.linked.length} linked, ${res.copied.length} copied · Budget: ${formatTokenDelta(budgetDelta, estimateTokens(RECOMMENDED_MAX_PROJECT_DESC_CHARS))}`,
      );
      continue;
    }

    if (action === "switch-mode") {
      const picked = await p.select({
        message: "Select a project skill to switch between link (personal) and copy (repo-shared):",
        options: switchableProjectSkills.map((s) => ({
          value: s.name,
          label: `${sanitizeTerminalText(s.name)} ${pc.dim(`[${s.mode}]`)}`,
          hint:
            s.mode === "link"
              ? "Switch to repo-shared --copy (.skillctl.json)"
              : "Switch to personal --link (.skillctl.local.json)",
        })),
      });
      if (p.isCancel(picked)) continue;
      const skillName = String(picked);
      const currentEntry = switchableProjectSkills.find(
        (s) => s.name === skillName,
      );
      if (!currentEntry) continue;

      const sharedManifest = existing.shared ?? {
        skills: {},
        claude: config.agents.claude,
      };
      const localManifest = existing.local ?? {
        skills: {},
        claude: sharedManifest.claude ?? config.agents.claude,
        gitExclude: true,
      };
      const useClaude = existing.merged?.claude ?? config.agents.claude;

      if (currentEntry.mode === "link") {
        // Security invariant: verify skill exists in library and is never private before copying into a team repo
        const resolvedLib = await resolveSkillSourceDir(config, skillName);
        if (!resolvedLib) {
          p.log.warn(
            `Cannot switch "${sanitizeTerminalText(skillName)}" to repo-shared --copy mode because it does not exist in your central library.`,
          );
          continue;
        }
        const isPrivate =
          resolvedLib.isPrivate ||
          Boolean(index.skills[skillName]?.private) ||
          Boolean(skillMap.get(skillName)?.isPrivate) ||
          Boolean(localSkills[skillName]?.private) ||
          Boolean(sharedSkills[skillName]?.private);
        if (isPrivate) {
          p.log.warn(
            `Cannot switch private skill "${sanitizeTerminalText(skillName)}" to repo-shared --copy mode. Use \`skillctl add ${sanitizeTerminalText(skillName)} --private-ref\` instead.`,
          );
          continue;
        }
        const safeSource = sanitizeSharedManifestSource(
          index.skills[skillName]?.source,
        );
        delete localManifest.skills[skillName];
        sharedManifest.skills[skillName] = {
          mode: "copy",
          ...(safeSource ? { source: safeSource } : {}),
          ...(safeSource && index.skills[skillName]?.commit
            ? { commit: index.skills[skillName]!.commit }
            : {}),
        };
      } else {
        // Switching copy -> link: verify library source exists and check ALL target dirs for drift
        if (!isSafeSkillSegment(skillName)) {
          p.log.warn(`Invalid skill name "${sanitizeTerminalText(skillName)}".`);
          continue;
        }
        const resolvedLib = await resolveSkillSourceDir(config, skillName);
        if (!resolvedLib) {
          p.log.warn(
            `Cannot switch "${sanitizeTerminalText(skillName)}" to symlink mode because it does not exist in your central library.`,
          );
          continue;
        }
        const libHash = await computeDirHash(resolvedLib.dir);
        const manifestHash =
          sharedManifest.skills[skillName]?.hash ??
          localManifest.skills[skillName]?.hash;
        const realProjectDir = await fs.realpath(projectDir);

        const targetBaseDirs: string[] = [getProjectAgentsSkillsDir(projectDir)];
        if (useClaude) {
          targetBaseDirs.push(getProjectClaudeSkillsDir(projectDir));
        }
        for (const extraRel of config.extraTargets?.project ?? []) {
          const normalizedRel = normalizeProjectTargetPath(extraRel);
          if (!normalizedRel) continue;
          const resolvedExtra = path.resolve(projectDir, normalizedRel);
          if (isPathInside(resolvedExtra, projectDir)) {
            targetBaseDirs.push(resolvedExtra);
          }
        }

        let hasDrift = false;
        for (const baseDir of targetBaseDirs) {
          let baseStat;
          try {
            baseStat = await fs.lstat(baseDir);
          } catch {
            continue;
          }
          if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) continue;
          let realBase: string;
          try {
            realBase = await fs.realpath(baseDir);
          } catch {
            continue;
          }
          if (!isPathInside(realBase, realProjectDir)) continue;

          const projCopyDir = resolveSafeChildPath(baseDir, skillName);
          let projStat;
          try {
            projStat = await fs.lstat(projCopyDir);
          } catch {
            continue;
          }
          if (projStat.isSymbolicLink() || !projStat.isDirectory()) {
            hasDrift = true;
            break;
          }
          const projHash = await computeDirHash(projCopyDir);
          if (projHash !== libHash && (!manifestHash || projHash !== manifestHash)) {
            hasDrift = true;
            break;
          }
        }
        if (hasDrift) {
          const confirmDiscard = await p.confirm({
            message: `"${sanitizeTerminalText(skillName)}" has local edits in this repo that differ from your library. Discard local edits and switch to symlink? (Tip: run \`skillctl promote ${sanitizeTerminalText(skillName)}\` first to keep them.)`,
            initialValue: false,
          });
          if (p.isCancel(confirmDiscard) || !confirmDiscard) continue;
        }
        delete sharedManifest.skills[skillName];
        localManifest.skills[skillName] = { mode: "link" };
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
      await syncProject(projectDir, config, undefined, {
        replaceRealDirSkills: new Set([skillName]),
      });
      if (
        config.raycast.activeProject &&
        pathsEqual(config.raycast.activeProject, projectDir)
      ) {
        await syncRaycast(config, index);
      }
      const nextMode = currentEntry.mode === "link" ? "copy" : "link";
      p.log.success(
        `Switched "${sanitizeTerminalText(skillName)}" from ${currentEntry.mode} → ${nextMode}.`,
      );
      continue;
    }

    if (action === "toggle-global") {
      if (librarySkills.length === 0) {
        p.log.warn("No skills found in library.");
        continue;
      }

      const displayed = await maybeFilterSkills(librarySkills, index);
      if (!displayed) continue;

      const offeredNames = new Set(displayed.map((s) => s.name));
      const preservedGlobals = index.global.filter(
        (n) => !offeredNames.has(n),
      );
      const chosen = await p.multiselect({
        message: "Select always-on global skills:",
        options: displayed.map((s) => {
          const tags = index.skills[s.name]?.tags ?? [];
          const tagSuffix = tags.length > 0 ? ` #${tags.slice(0, 2).join(" #")}` : "";
          return {
            value: s.name,
            label: sanitizeTerminalText(s.name),
            hint: `~${estimateTokens(s.descriptionChars ?? 0)}t${tagSuffix}`,
          };
        }),
        initialValues: index.global.filter((n) => offeredNames.has(n)),
        required: false,
      });
      if (p.isCancel(chosen)) continue;

      const beforeGlobals = [...index.global];
      const nextGlobals = [
        ...new Set([...preservedGlobals, ...(chosen as string[])]),
      ].sort();
      const globalDelta = computeTokenBudgetDelta(
        beforeGlobals,
        nextGlobals,
        skillMap,
      );

      index.global = nextGlobals;
      await saveLibraryIndex(config.libraryPath, index);
      const res = await syncGlobal(config, index);
      await syncRaycast(config, index);
      p.log.success(
        `Synced globals: ${res.linked.length} linked, ${res.removed.length} removed · Global budget: ${formatTokenDelta(globalDelta, estimateTokens(RECOMMENDED_MAX_GLOBAL_DESC_CHARS))}`,
      );
      continue;
    }

    if (action === "budget") {
      await runBudgetCommand({ dir: projectDir });
      process.exitCode = 0;
      continue;
    }

    if (action === "updates") {
      const sub = await p.select({
        message: "Upstream updates:",
        options: [
          {
            value: "outdated",
            label: "Check outdated skills",
            hint: "Lightweight git ls-remote check across tracked skills",
          },
          {
            value: "update-interactive",
            label: "Interactive update (skillctl update -i)",
            hint: "Review outdated skills with compare links, diff preview, update or pin",
          },
          { value: "back", label: "Back" },
        ],
      });
      if (p.isCancel(sub) || sub === "back") continue;
      if (sub === "outdated") {
        await runOutdatedCommand({});
      } else if (sub === "update-interactive") {
        await runUpdateCommand([], { interactive: true });
      }
      process.exitCode = 0;
      continue;
    }

    if (action === "try-tools") {
      const subOptions: Array<{ value: string; label: string; hint?: string }> = [
        {
          value: "list",
          label: "List temporary skills",
          hint: "Show active temporary skills in this project",
        },
      ];
      if (tempSkillNames.length > 0) {
        subOptions.push(
          {
            value: "keep",
            label: "Keep a temporary skill",
            hint: "Graduate a temp skill into your central library",
          },
          {
            value: "clean",
            label: "Clean all temporary skills",
            hint: `Remove ${tempSkillNames.length} temp skill(s) from this project`,
          },
        );
      }
      subOptions.push({ value: "back", label: "Back" });

      const sub = await p.select({
        message: "Temporary skills (try):",
        options: subOptions,
      });
      if (p.isCancel(sub) || sub === "back") continue;

      if (sub === "list") {
        await runTryCommand(undefined, { list: true, dir: projectDir });
      } else if (sub === "keep") {
        const pickedTemp = await p.select({
          message: "Select a temporary skill to graduate to your library:",
          options: tempSkillNames.sort().map((n) => ({
            value: n,
            label: sanitizeTerminalText(n),
          })),
        });
        if (!p.isCancel(pickedTemp)) {
          await runTryCommand(undefined, {
            keep: String(pickedTemp),
            dir: projectDir,
          });
        }
      } else if (sub === "clean") {
        const confirmed = await p.confirm({
          message: `Remove all ${tempSkillNames.length} temporary skill(s) from this project?`,
          initialValue: false,
        });
        if (!p.isCancel(confirmed) && confirmed) {
          await runTryCommand(undefined, { clean: true, dir: projectDir });
        }
      }
      process.exitCode = 0;
      continue;
    }

    if (action === "skill-tools") {
      const sub = await p.select({
        message: "Skill tools:",
        options: [
          {
            value: "info",
            label: "Inspect skill (info)",
            hint: "Show metadata, tags, rules, and tracked project usage",
          },
          {
            value: "edit",
            label: "Edit skill (edit)",
            hint: "Open SKILL.md in $EDITOR and validate on save",
          },
          {
            value: "split",
            label: "Split heavy skill (split)",
            hint: "Move heavy ## sections into references/<slug>.md",
          },
          {
            value: "rollback",
            label: "Rollback skill snapshot (rollback)",
            hint: "List or restore pre-mutation backups",
          },
          { value: "back", label: "Back" },
        ],
      });
      if (p.isCancel(sub) || sub === "back") continue;

      if (sub === "info") {
        await runInfoCommand(undefined, {});
      } else if (sub === "edit") {
        await runEditCommand(undefined);
      } else if (sub === "split") {
        await runSplitCommand(undefined, {});
      } else if (sub === "rollback") {
        await runRollbackCommand(undefined, {});
      }
      process.exitCode = 0;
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
      process.exitCode = 0;
      continue;
    }

    if (action === "stats") {
      await runStatsCommand({});
      process.exitCode = 0;
      continue;
    }
  }
}
