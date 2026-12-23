import path from "node:path";
import pc from "picocolors";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import { listLibrarySkills, loadLibraryIndex } from "../library.js";
import { pathExists } from "../linker.js";
import { getPrivateLibraryPath } from "../paths.js";
import {
  badge,
  formatSkillRow,
  icons,
  renderCard,
  sectionHeader,
} from "../ui.js";

export interface SkillUsageStat {
  name: string;
  isPrivate: boolean;
  isGlobal: boolean;
  isRaycastPinned: boolean;
  projectCount: number;
  projects: string[];
  estimatedTokens: number;
  description?: string;
}

export interface LibraryStatsReport {
  libraryPath: string;
  totalSkills: number;
  publicSkills: number;
  privateSkills: number;
  globalCount: number;
  raycastPinnedCount: number;
  trackedProjectCount: number;
  activeTrackedProjectCount: number;
  staleTrackedProjectCount: number;
  totalLibraryTokens: number;
  unused: SkillUsageStat[];
  promoteCandidates: SkillUsageStat[];
  demoteCandidates: Array<{
    name: string;
    reason: string;
  }>;
  usage: SkillUsageStat[];
}

export async function collectLibraryStats(): Promise<LibraryStatsReport> {
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );

  const globalSet = new Set(index.global);
  const raycastSet = new Set(config.raycast.pinned);
  const projectUsage = new Map<string, Set<string>>();

  let activeTrackedProjectCount = 0;
  let staleTrackedProjectCount = 0;

  for (const projectDir of config.trackedProjects) {
    if (!(await pathExists(projectDir))) {
      staleTrackedProjectCount++;
      continue;
    }
    const { merged } = await loadMergedProjectManifest(projectDir);
    if (!merged) continue;
    activeTrackedProjectCount++;
    for (const skillName of Object.keys(merged.skills)) {
      const set = projectUsage.get(skillName) ?? new Set<string>();
      set.add(projectDir);
      projectUsage.set(skillName, set);
    }
  }

  const usage: SkillUsageStat[] = librarySkills.map((skill) => {
    const projects = [...(projectUsage.get(skill.name) ?? [])].sort();
    return {
      name: skill.name,
      isPrivate: Boolean(skill.isPrivate),
      isGlobal: globalSet.has(skill.name),
      isRaycastPinned: raycastSet.has(skill.name),
      projectCount: projects.length,
      projects,
      estimatedTokens: skill.estimatedTokens ?? 0,
      description: skill.description,
    };
  });

  const unused = usage
    .filter((u) => !u.isGlobal && !u.isRaycastPinned && u.projectCount === 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  // Skills used across >= 2 projects AND >= 60% of existing tracked projects
  const promoteCandidates =
    activeTrackedProjectCount >= 2
      ? usage
          .filter(
            (u) =>
              !u.isGlobal &&
              u.projectCount >= 2 &&
              u.projectCount / activeTrackedProjectCount >= 0.6,
          )
          .sort((a, b) => b.projectCount - a.projectCount || a.name.localeCompare(b.name))
      : [];

  // Global skills with stack-specific match rules in index.yaml
  const demoteCandidates: Array<{ name: string; reason: string }> = [];
  for (const gName of index.global) {
    const match = index.skills[gName]?.match;
    if (!match) continue;
    const parts: string[] = [];
    if (match.deps?.length) parts.push(`deps=[${match.deps.join(", ")}]`);
    if (match.files?.length) parts.push(`files=[${match.files.join(", ")}]`);
    if (parts.length > 0) {
      demoteCandidates.push({
        name: gName,
        reason: `Has stack-specific match rules (${parts.join(" ")}); moving to per-project manifests saves global prompt tokens.`,
      });
    }
  }

  const privateSkills = librarySkills.filter((s) => s.isPrivate).length;
  const totalLibraryTokens = librarySkills.reduce(
    (sum, s) => sum + (s.estimatedTokens ?? 0),
    0,
  );

  return {
    libraryPath: config.libraryPath,
    totalSkills: librarySkills.length,
    publicSkills: librarySkills.length - privateSkills,
    privateSkills,
    globalCount: index.global.length,
    raycastPinnedCount: config.raycast.pinned.length,
    trackedProjectCount: config.trackedProjects.length,
    activeTrackedProjectCount,
    staleTrackedProjectCount,
    totalLibraryTokens,
    unused,
    promoteCandidates,
    demoteCandidates,
    usage: [...usage].sort(
      (a, b) => b.projectCount - a.projectCount || a.name.localeCompare(b.name),
    ),
  };
}

export async function runUnusedCommand(options: {
  json?: boolean;
} = {}): Promise<void> {
  const report = await collectLibraryStats();

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          totalSkills: report.totalSkills,
          activeTrackedProjectCount: report.activeTrackedProjectCount,
          staleTrackedProjectCount: report.staleTrackedProjectCount,
          unusedCount: report.unused.length,
          unused: report.unused.map((u) => ({
            name: u.name,
            isPrivate: u.isPrivate,
            estimatedTokens: u.estimatedTokens,
            description: u.description ?? null,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    sectionHeader(
      "skillctl unused",
      `${report.unused.length} of ${report.totalSkills} library skill(s)`,
    ),
  );

  if (report.unused.length === 0) {
    console.log(
      `  ${icons.ok} ${pc.green("Every skill in your library is active globally, pinned in Raycast, or used in a tracked project.")}\n`,
    );
    return;
  }

  const nameWidth = Math.min(
    30,
    Math.max(14, ...report.unused.map((s) => s.name.length)),
  );
  for (const item of report.unused) {
    const badges: string[] = [];
    if (item.isPrivate) badges.push(badge("private", "yellow"));
    badges.push(badge(`~${item.estimatedTokens}t`, "dim"));
    console.log(
      formatSkillRow({
        name: item.name,
        nameWidth,
        badges,
        description: item.description,
      }),
    );
  }

  if (report.staleTrackedProjectCount > 0) {
    console.log(
      `\n  ${pc.dim(`Note: ${report.staleTrackedProjectCount} tracked project directory(s) no longer exist — run \`skillctl prune\` to clean up.`)}`,
    );
  }
  console.log("");
}

export async function runStatsCommand(options: {
  unused?: boolean;
  json?: boolean;
} = {}): Promise<void> {
  if (options.unused) {
    await runUnusedCommand({ json: options.json });
    return;
  }

  const report = await collectLibraryStats();

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const rows: Array<[string, string]> = [
    [
      "Library",
      `${pc.bold(String(report.totalSkills))} skills ${pc.dim(`(${report.publicSkills} public, ${report.privateSkills} private · ~${report.totalLibraryTokens} total tokens)`)}`,
    ],
    [
      "Active scopes",
      `${pc.cyan(`${report.globalCount} global`)} ${pc.dim("·")} ${pc.magenta(`${report.raycastPinnedCount} raycast pinned`)}`,
    ],
    [
      "Tracked repos",
      `${pc.green(`${report.activeTrackedProjectCount} active`)}${report.staleTrackedProjectCount > 0 ? pc.yellow(` · ${report.staleTrackedProjectCount} deleted (run \`skillctl prune\`)`) : ""}`,
    ],
    [
      "Unused skills",
      report.unused.length > 0
        ? pc.yellow(`${report.unused.length} unused`)
        : pc.green("0 unused"),
    ],
  ];

  console.log("");
  console.log(renderCard("skillctl stats", rows));

  const usedInProjects = report.usage.filter((u) => u.projectCount > 0);
  if (usedInProjects.length > 0) {
    console.log(`\n  ${pc.bold("Most used across tracked projects")}`);
    for (const item of usedInProjects.slice(0, 10)) {
      const repoNames = item.projects.map((p) => path.basename(p)).join(", ");
      console.log(
        `    ${icons.bullet} ${pc.bold(item.name)} ${pc.cyan(`(${item.projectCount} project${item.projectCount === 1 ? "" : "s"})`)} ${pc.dim(repoNames)}`,
      );
    }
  }

  if (report.promoteCandidates.length > 0) {
    console.log(`\n  ${pc.bold("Consider promoting to global")}`);
    for (const item of report.promoteCandidates) {
      console.log(
        `    ${icons.arrow} ${pc.cyan(item.name)} ${pc.dim(`used in ${item.projectCount}/${report.activeTrackedProjectCount} tracked projects — run \`skillctl global add ${item.name} --clean-project-duplicates\``)}`,
      );
    }
  }

  if (report.demoteCandidates.length > 0) {
    console.log(`\n  ${pc.bold("Consider moving from global to per-project")}`);
    for (const item of report.demoteCandidates) {
      console.log(
        `    ${icons.warn} ${pc.yellow(item.name)} ${pc.dim(`— ${item.reason}`)}`,
      );
    }
  }

  if (report.unused.length > 0) {
    console.log(
      `\n  ${pc.dim(`Tip: run \`skillctl unused\` to inspect all ${report.unused.length} unused library skill(s).`)}`,
    );
  }
  console.log("");
}
