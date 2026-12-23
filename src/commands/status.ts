import path from "node:path";
import pc from "picocolors";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import { discoverWorkspaceDirs } from "../detect.js";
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
} from "../library.js";
import { pathExists, resolveGitInfo } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, renderCard, sanitizeTerminalText, sectionHeader } from "../ui.js";

export async function runStatusCommand(options: {
  dir?: string;
  workspaces?: boolean;
  json?: boolean;
}): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const privateCount = librarySkills.filter((s) => s.isPrivate).length;
  const existing = await loadMergedProjectManifest(projectDir);
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const gitInfo = await resolveGitInfo(projectDir);

  const repoCount = Object.keys(existing.shared?.skills ?? {}).length;
  const localCount = Object.keys(existing.local?.skills ?? {}).length;

  const skillMap = new Map(librarySkills.map((s) => [s.name, s]));
  const globalDescChars = index.global.reduce(
    (sum, name) => sum + (skillMap.get(name)?.descriptionChars ?? 0),
    0,
  );
  const globalPromptTokens = estimateTokens(globalDescChars);
  const globalBudgetHeavy =
    index.global.length > RECOMMENDED_MAX_GLOBAL_SKILLS ||
    globalDescChars > RECOMMENDED_MAX_GLOBAL_DESC_CHARS;

  // Combined project active context budget (global + repo + local + unmanaged)
  const combinedDescCharsBySkill = new Map<string, number>();
  for (const name of index.global) {
    combinedDescCharsBySkill.set(name, skillMap.get(name)?.descriptionChars ?? 0);
  }
  for (const name of Object.keys(existing.shared?.skills ?? {})) {
    if (!combinedDescCharsBySkill.has(name)) {
      combinedDescCharsBySkill.set(name, skillMap.get(name)?.descriptionChars ?? 0);
    }
  }
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
    if (combinedDescCharsBySkill.has(name)) continue;
    if (entry.temp && isSafeSkillSegment(name)) {
      const tempDir = resolveSafeChildPath(projectTempDir, name);
      if (await pathExists(tempDir)) {
        const tempInfo = await inspectSkillDir(tempDir);
        combinedDescCharsBySkill.set(name, tempInfo.descriptionChars ?? 0);
        continue;
      }
    }
    combinedDescCharsBySkill.set(name, skillMap.get(name)?.descriptionChars ?? 0);
  }
  for (const u of unmanaged) {
    if (!combinedDescCharsBySkill.has(u.name)) {
      combinedDescCharsBySkill.set(u.name, u.info.descriptionChars ?? 0);
    }
  }
  const projectActiveCount = combinedDescCharsBySkill.size;
  const projectDescChars = [...combinedDescCharsBySkill.values()].reduce(
    (sum, n) => sum + n,
    0,
  );
  const projectPromptTokens = estimateTokens(projectDescChars);
  const projectBudgetHeavy =
    projectActiveCount > RECOMMENDED_MAX_PROJECT_SKILLS ||
    projectDescChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS;

  // Optional --workspaces summary
  const workspaceSummaries: Array<{
    relPath: string;
    dir: string;
    repoCount: number;
    localCount: number;
    combinedActiveCount: number;
    estimatedDescriptionTokens: number;
    heavy: boolean;
    error?: string;
  }> = [];

  if (options.workspaces) {
    const wsDirs = await discoverWorkspaceDirs(projectDir);
    for (const wsDir of wsDirs) {
      const relPath = path.relative(projectDir, wsDir).split(path.sep).join("/");
      let wsManifest;
      try {
        wsManifest = await loadMergedProjectManifest(wsDir);
      } catch (err) {
        workspaceSummaries.push({
          relPath,
          dir: wsDir,
          repoCount: 0,
          localCount: 0,
          combinedActiveCount: combinedDescCharsBySkill.size,
          estimatedDescriptionTokens: projectPromptTokens,
          heavy: projectBudgetHeavy,
          error: err instanceof Error ? err.message : String(err),
        });
        process.exitCode = 1;
        continue;
      }
      if (!wsManifest.merged) continue;
      const wsRepo = Object.keys(wsManifest.shared?.skills ?? {});
      const wsLocal = Object.keys(wsManifest.local?.skills ?? {});
      const wsCombined = new Map<string, number>(combinedDescCharsBySkill);
      for (const n of [...wsRepo, ...wsLocal]) {
        if (!wsCombined.has(n)) {
          wsCombined.set(n, skillMap.get(n)?.descriptionChars ?? 0);
        }
      }
      const wsUnmanaged = await discoverProjectUnmanagedSkills(
        wsDir,
        config.libraryPath,
        privateLibraryPath,
        config.extraLibraries,
      );
      for (const u of wsUnmanaged) {
        if (!wsCombined.has(u.name)) {
          wsCombined.set(u.name, u.info.descriptionChars ?? 0);
        }
      }
      const wsChars = [...wsCombined.values()].reduce((a, b) => a + b, 0);
      workspaceSummaries.push({
        relPath,
        dir: wsDir,
        repoCount: wsRepo.length,
        localCount: wsLocal.length,
        combinedActiveCount: wsCombined.size,
        estimatedDescriptionTokens: estimateTokens(wsChars),
        heavy:
          wsCombined.size > RECOMMENDED_MAX_PROJECT_SKILLS ||
          wsChars > RECOMMENDED_MAX_PROJECT_DESC_CHARS,
      });
    }
  }

  if (options.json) {
    const payload = {
      libraryPath: config.libraryPath,
      privateLibraryPath,
      ...(config.extraLibraries && config.extraLibraries.length > 0
        ? { extraLibraries: config.extraLibraries }
        : {}),
      ...(config.activeProfile ? { activeProfile: config.activeProfile } : {}),
      libraryCount: librarySkills.length,
      privateCount,
      targets: {
        agents: true,
        claude: config.agents.claude,
        antigravity: config.agents.antigravity,
        extraGlobal: config.extraTargets?.global ?? [],
        extraProject: config.extraTargets?.project ?? [],
      },
      global: index.global,
      globalContextBudget: {
        skillCount: index.global.length,
        descriptionChars: globalDescChars,
        estimatedDescriptionTokens: globalPromptTokens,
        heavy: globalBudgetHeavy,
      },
      project: {
        dir: projectDir,
        name: path.basename(projectDir),
        isWorktree: Boolean(gitInfo?.isWorktree),
        repoCount,
        localCount,
        unmanagedCount: unmanaged.length,
        contextBudget: {
          activeSkillCount: projectActiveCount,
          descriptionChars: projectDescChars,
          estimatedDescriptionTokens: projectPromptTokens,
          heavy: projectBudgetHeavy,
        },
      },
      ...(options.workspaces ? { workspaces: workspaceSummaries } : {}),
      raycast: config.raycast,
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const enabledTargets = [pc.cyan("~/.agents/skills")];
  if (config.agents.claude) enabledTargets.push(pc.cyan("~/.claude/skills"));
  if (config.agents.antigravity)
    enabledTargets.push(pc.cyan("~/.gemini/config/skills"));
  for (const extra of config.extraTargets?.global ?? []) {
    enabledTargets.push(pc.cyan(extra));
  }

  const projectValue =
    `${pc.bold(path.basename(projectDir))} ${pc.dim(`(${projectDir})`)}` +
    (gitInfo?.isWorktree ? ` ${badge("worktree", "yellow")}` : "");

  const projectCounts = [
    pc.green(`${repoCount} repo`),
    pc.blue(`${localCount} local`),
    unmanaged.length > 0
      ? pc.yellow(`${unmanaged.length} unmanaged`)
      : pc.dim("0 unmanaged"),
  ].join(pc.dim(" · "));

  const raycastValue = [
    `active: ${config.raycast.activeProject ? pc.cyan(path.basename(config.raycast.activeProject)) : pc.dim("none")}`,
    `pinned: ${config.raycast.pinned.length > 0 ? pc.magenta(String(config.raycast.pinned.length)) : pc.dim("0")}`,
  ].join(pc.dim(" · "));

  const globalBudgetValue =
    index.global.length > 0
      ? `${globalBudgetHeavy ? pc.yellow(`~${globalPromptTokens} desc tokens`) : pc.green(`~${globalPromptTokens} desc tokens`)} ${pc.dim(`(${index.global.length} always-on)`)}`
      : pc.dim("~0 tokens");

  const projectBudgetValue =
    projectActiveCount > 0
      ? `${projectBudgetHeavy ? pc.yellow(`~${projectPromptTokens} desc tokens`) : pc.green(`~${projectPromptTokens} desc tokens`)} ${pc.dim(`(${projectActiveCount} active total)`)}`
      : pc.dim("~0 tokens");

  const libraryCounts =
    privateCount > 0
      ? `${librarySkills.length} skills · ${privateCount} private`
      : `${librarySkills.length} skills`;

  const rows: Array<[string, string]> = [
    ...(config.activeProfile
      ? [["Profile", badge(config.activeProfile, "cyan")] as [string, string]]
      : []),
    [
      "Library",
      `${pc.cyan(config.libraryPath)} ${pc.dim(`(${libraryCounts})`)}`,
    ],
    ...(config.extraLibraries && config.extraLibraries.length > 0
      ? [
          [
            "Overlays",
            config.extraLibraries.map((l) => pc.blue(sanitizeTerminalText(l))).join(pc.dim(", ")),
          ] as [string, string],
        ]
      : []),
    ...(privateCount > 0
      ? [["Private", `${pc.yellow(privateLibraryPath)} ${pc.dim("(git-ignored)")}`] as [string, string]]
      : []),
    ["Targets", enabledTargets.join(pc.dim(", "))],
    ...(config.extraTargets?.project?.length
      ? [
          [
            "Extra project",
            config.extraTargets.project.map((t) => pc.cyan(t)).join(pc.dim(", ")),
          ] as [string, string],
        ]
      : []),
    [
      "Global",
      index.global.length > 0
        ? index.global.map((g) => pc.cyan(g)).join(pc.dim(", "))
        : pc.dim("(none)"),
    ],
    ["Global budget", globalBudgetValue],
    ["Project", projectValue],
    ["Project skills", projectCounts],
    ["Project budget", projectBudgetValue],
    ["Raycast", raycastValue],
  ];

  console.log("");
  console.log(renderCard("skillctl status", rows));

  if (options.workspaces) {
    console.log(
      sectionHeader(
        "Monorepo Workspaces",
        `${workspaceSummaries.length} workspace manifest(s)`,
      ),
    );
    if (workspaceSummaries.length === 0) {
      console.log(
        pc.dim(
          "  No workspace-scoped skill manifests found. Use `skillctl init --workspace <relPath>` or `skillctl add <skill> --workspace <relPath>`.",
        ),
      );
    } else {
      for (const ws of workspaceSummaries) {
        if (ws.error) {
          console.log(
            `  • ${pc.bold(sanitizeTerminalText(ws.relPath))} ${pc.red(`error: ${sanitizeTerminalText(ws.error)}`)}`,
          );
          continue;
        }
        const budgetColor = ws.heavy ? pc.yellow : pc.green;
        console.log(
          `  • ${pc.bold(sanitizeTerminalText(ws.relPath))} ${pc.dim(`(${ws.repoCount} repo · ${ws.localCount} local)`)} · combined ${budgetColor(`~${ws.estimatedDescriptionTokens}t`)} ${pc.dim(`(${ws.combinedActiveCount} active)`)}`,
        );
      }
    }
  }
  console.log("");
}
