import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import pc from "picocolors";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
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
  RECOMMENDED_MAX_SKILL_BODY_LINES,
  RECOMMENDED_MAX_SKILL_BODY_TOKENS,
} from "../library.js";
import { pathExists } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectTempSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import type { SkillInfo } from "../types.js";
import { badge, icons, padEndVisible, sanitizeTerminalText, sectionHeader } from "../ui.js";

const MAX_REF_SCAN_DEPTH = 5;
const MAX_REF_SCAN_FILES = 100;
const MAX_REF_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REF_TOTAL_BYTES = 10 * 1024 * 1024;

export interface BudgetSkillEntry {
  name: string;
  scopes: string[];
  descriptionChars: number;
  descriptionTokens: number;
  bodyLines: number;
  skillMdTokens: number;
  referencesChars: number;
  referencesTokens: number;
  referencesFileCount: number;
  totalBodyTokens: number;
  splitCandidate: boolean;
  demoteCandidate: boolean;
  demoteReason?: string;
}

export interface BudgetCommandOptions {
  global?: boolean;
  project?: boolean;
  dir?: string;
  limitResident?: number;
  json?: boolean;
}

export interface BudgetReport {
  scope: "combined" | "global" | "project";
  projectDir?: string;
  summary: {
    skillCount: number;
    recommendedMaxSkills: number;
    descriptionChars: number;
    estimatedDescriptionTokens: number;
    recommendedDescriptionTokens: number;
    residentLimit?: number;
    residentLimitExceeded?: boolean;
    heavy: boolean;
    skillMdTokens: number;
    referencesTokens: number;
    totalBodyTokens: number;
  };
  skills: BudgetSkillEntry[];
  recommendations: {
    splitCandidates: Array<{
      name: string;
      bodyLines: number;
      skillMdTokens: number;
      command: string;
    }>;
    demoteFromGlobal: Array<{
      name: string;
      descriptionTokens: number;
      reason: string | null;
      command: string;
    }>;
    potentialGlobalTokenSavings: number;
  };
}

export async function measureReferencesDir(
  skillDir: string,
): Promise<{ chars: number; fileCount: number }> {
  const refsDir = path.join(skillDir, "references");
  let rootStat;
  try {
    rootStat = await fs.lstat(refsDir);
  } catch {
    return { chars: 0, fileCount: 0 };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { chars: 0, fileCount: 0 };
  }
  try {
    const [realSkillDir, realRefsDir] = await Promise.all([
      fs.realpath(skillDir),
      fs.realpath(refsDir),
    ]);
    if (!isPathInside(realRefsDir, realSkillDir)) {
      return { chars: 0, fileCount: 0 };
    }
  } catch {
    return { chars: 0, fileCount: 0 };
  }

  let chars = 0;
  let bytesRead = 0;
  let fileCount = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (
      depth > MAX_REF_SCAN_DEPTH ||
      fileCount >= MAX_REF_SCAN_FILES ||
      bytesRead >= MAX_REF_TOTAL_BYTES
    ) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (fileCount >= MAX_REF_SCAN_FILES || bytesRead >= MAX_REF_TOTAL_BYTES) {
        break;
      }
      if (entry.name === ".DS_Store" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (!isPathInside(full, refsDir)) continue;
      let st;
      try {
        st = await fs.lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        fileCount++;
        const remaining = MAX_REF_TOTAL_BYTES - bytesRead;
        const limit = Math.min(MAX_REF_FILE_BYTES, remaining);
        if (limit <= 0) break;
        const flags =
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
        let fh;
        try {
          fh = await fs.open(full, flags);
          const fhStat = await fh.stat();
          if (!fhStat.isFile()) continue;
          const toRead = Math.min(fhStat.size, limit);
          if (toRead > 0) {
            const buf = Buffer.allocUnsafe(toRead);
            const { bytesRead: n } = await fh.read(buf, 0, toRead, 0);
            bytesRead += n;
            chars += buf.subarray(0, n).toString("utf8").length;
          }
        } catch {
          // ignore unreadable or symlink-swapped file
        } finally {
          await fh?.close().catch(() => {});
        }
      }
    }
  }

  await walk(refsDir, 0);
  return { chars, fileCount };
}

function renderBar(
  value: number,
  maxValue: number,
  width: number,
  color: "green" | "yellow" | "red" | "cyan" | "blue",
): string {
  if (width <= 0) return "";
  const ratio = maxValue > 0 ? Math.min(1, value / maxValue) : 0;
  const filled = value > 0 ? Math.max(1, Math.round(ratio * width)) : 0;
  const empty = Math.max(0, width - filled);
  const barStr = "█".repeat(filled);
  const emptyStr = pc.dim("░".repeat(empty));
  switch (color) {
    case "green":
      return pc.green(barStr) + emptyStr;
    case "yellow":
      return pc.yellow(barStr) + emptyStr;
    case "red":
      return pc.red(barStr) + emptyStr;
    case "cyan":
      return pc.cyan(barStr) + emptyStr;
    case "blue":
      return pc.blue(barStr) + emptyStr;
  }
}

export async function computeBudgetReport(
  options: {
    scope?: "combined" | "global" | "project";
    dir?: string;
    noPrivate?: boolean;
    extraPrivateNames?: Iterable<string>;
  } = {},
): Promise<BudgetReport> {
  const scopeMode: "combined" | "global" | "project" = options.scope ?? "combined";
  const noPrivate = Boolean(options.noPrivate);

  const projectDir = scopeMode === "global" ? undefined : await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const allLibrarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const realPrivateRoot = await fs.realpath(privateLibraryPath).catch(() => null);
  const privateNames = new Set(allLibrarySkills.filter((s) => s.isPrivate).map((s) => s.name));
  for (const [k, v] of Object.entries(index.skills)) {
    if (v?.private) privateNames.add(k);
  }
  for (const extra of options.extraPrivateNames ?? []) {
    privateNames.add(extra);
  }

  let existingManifest: Awaited<ReturnType<typeof loadMergedProjectManifest>> | null = null;
  if (projectDir) {
    existingManifest = await loadMergedProjectManifest(projectDir);
    for (const [k, v] of Object.entries(existingManifest.shared?.skills ?? {})) {
      if (v?.private) privateNames.add(k);
    }
    for (const [k, v] of Object.entries(existingManifest.local?.skills ?? {})) {
      if (v?.private) privateNames.add(k);
    }
  }

  const librarySkills = noPrivate
    ? allLibrarySkills.filter((s) => !privateNames.has(s.name))
    : allLibrarySkills;
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const visibleGlobal = noPrivate
    ? index.global.filter((name) => !privateNames.has(name))
    : index.global;
  const globalSet = new Set(visibleGlobal);

  const collected = new Map<string, { info: SkillInfo; scopes: Set<string> }>();

  const addSkill = (name: string, info: SkillInfo, scopeLabel: string, preferInfo = false) => {
    const existing = collected.get(name);
    if (existing) {
      if (preferInfo) existing.info = info;
      existing.scopes.add(scopeLabel);
    } else {
      collected.set(name, { info, scopes: new Set([scopeLabel]) });
    }
  };

  if (scopeMode !== "project") {
    for (const name of visibleGlobal) {
      const info = skillByName.get(name);
      if (info) {
        addSkill(name, info, "global");
      }
    }
  }

  const isSafeContainedDir = async (
    candidateDir: string,
    expectedParentDir: string,
  ): Promise<boolean> => {
    try {
      const st = await fs.lstat(candidateDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      const [realParent, realCandidate] = await Promise.all([
        fs.realpath(expectedParentDir),
        fs.realpath(candidateDir),
      ]);
      if (!isPathInside(realCandidate, realParent)) return false;
      if (
        noPrivate &&
        realPrivateRoot &&
        (pathsEqual(realCandidate, realPrivateRoot) || isPathInside(realCandidate, realPrivateRoot))
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  if (scopeMode !== "global" && projectDir && existingManifest) {
    const existing = existingManifest;
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);

    const isHiddenPrivate = (name: string, entryPrivate?: boolean): boolean =>
      noPrivate && Boolean(entryPrivate || privateNames.has(name));

    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      if (isHiddenPrivate(name, entry?.private)) continue;
      if (entry.mode === "copy" && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if ((await pathExists(diskDir)) && (await isSafeContainedDir(diskDir, projectAgentsDir))) {
          addSkill(name, await inspectSkillDir(diskDir), `repo:${entry.mode}`, true);
          continue;
        }
      }
      const libInfo = skillByName.get(name);
      if (libInfo) {
        addSkill(name, libInfo, `repo:${entry.mode}`);
      }
    }

    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      if (isHiddenPrivate(name, entry?.private)) continue;
      const label = entry.temp ? "temp" : `local:${entry.mode}`;
      if (entry.temp && isSafeSkillSegment(name)) {
        const tempDir = resolveSafeChildPath(projectTempDir, name);
        if ((await pathExists(tempDir)) && (await isSafeContainedDir(tempDir, projectTempDir))) {
          addSkill(name, await inspectSkillDir(tempDir), label, true);
          continue;
        }
      }
      if (entry.mode === "copy" && !entry.temp && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if ((await pathExists(diskDir)) && (await isSafeContainedDir(diskDir, projectAgentsDir))) {
          addSkill(name, await inspectSkillDir(diskDir), label, true);
          continue;
        }
      }
      const libInfo = skillByName.get(name);
      if (libInfo) {
        addSkill(name, libInfo, label);
      }
    }

    const realProjectDir = await fs.realpath(projectDir).catch(() => path.resolve(projectDir));
    for (const u of unmanaged) {
      if (isHiddenPrivate(u.name)) continue;
      try {
        const st = await fs.lstat(u.info.dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const realUnmanaged = await fs.realpath(u.info.dirPath);
        if (!isPathInside(realUnmanaged, realProjectDir)) continue;
        if (
          noPrivate &&
          realPrivateRoot &&
          (pathsEqual(realUnmanaged, realPrivateRoot) ||
            isPathInside(realUnmanaged, realPrivateRoot))
        ) {
          continue;
        }
      } catch {
        continue;
      }
      addSkill(u.name, u.info, "unmanaged");
    }
  }

  const globalDescCharsTotal = visibleGlobal.reduce(
    (sum, name) => sum + (skillByName.get(name)?.descriptionChars ?? 0),
    0,
  );
  const globalBudgetHeavy =
    visibleGlobal.length > RECOMMENDED_MAX_GLOBAL_SKILLS ||
    globalDescCharsTotal > RECOMMENDED_MAX_GLOBAL_DESC_CHARS;

  const entries: BudgetSkillEntry[] = [];
  for (const [name, { info, scopes }] of collected) {
    const refs = await measureReferencesDir(info.dirPath);
    const descriptionChars = info.descriptionChars ?? 0;
    const descriptionTokens = estimateTokens(descriptionChars);
    const bodyLines = info.bodyLines ?? 0;
    const skillMdTokens =
      info.estimatedTokens ?? estimateTokens(descriptionChars + (info.bodyChars ?? 0));
    const referencesTokens = estimateTokens(refs.chars);
    const totalBodyTokens = skillMdTokens + referencesTokens;
    const splitCandidate =
      bodyLines > RECOMMENDED_MAX_SKILL_BODY_LINES ||
      skillMdTokens > RECOMMENDED_MAX_SKILL_BODY_TOKENS;

    const isGlobal = globalSet.has(name) && scopes.has("global");
    const indexEntry = Object.hasOwn(index.skills, name) ? index.skills[name] : undefined;
    const hasMatchRule = Boolean(
      indexEntry?.match?.deps?.length || indexEntry?.match?.files?.length,
    );
    let demoteCandidate = false;
    let demoteReason: string | undefined;
    if (isGlobal && scopeMode !== "project") {
      if (hasMatchRule) {
        demoteCandidate = true;
        demoteReason = "has stack-specific match rules — better scoped per project";
      } else if (globalBudgetHeavy && descriptionTokens >= 80) {
        demoteCandidate = true;
        demoteReason = `heavy always-on description (~${descriptionTokens} tokens/session)`;
      }
    }

    entries.push({
      name,
      scopes: [...scopes].sort(),
      descriptionChars,
      descriptionTokens,
      bodyLines,
      skillMdTokens,
      referencesChars: refs.chars,
      referencesTokens,
      referencesFileCount: refs.fileCount,
      totalBodyTokens,
      splitCandidate,
      demoteCandidate,
      ...(demoteReason ? { demoteReason } : {}),
    });
  }

  const byDescTokens = [...entries].sort(
    (a, b) => b.descriptionTokens - a.descriptionTokens || a.name.localeCompare(b.name),
  );
  const byBodyTokens = [...entries].sort(
    (a, b) => b.totalBodyTokens - a.totalBodyTokens || a.name.localeCompare(b.name),
  );

  const totalDescChars = entries.reduce((s, e) => s + e.descriptionChars, 0);
  const totalDescTokens = entries.reduce((s, e) => s + e.descriptionTokens, 0);
  const totalSkillMdTokens = entries.reduce((s, e) => s + e.skillMdTokens, 0);
  const totalRefsTokens = entries.reduce((s, e) => s + e.referencesTokens, 0);
  const totalBodyTokens = totalSkillMdTokens + totalRefsTokens;

  const recommendedDescChars =
    scopeMode === "global" ? RECOMMENDED_MAX_GLOBAL_DESC_CHARS : RECOMMENDED_MAX_PROJECT_DESC_CHARS;
  const recommendedMaxSkills =
    scopeMode === "global" ? RECOMMENDED_MAX_GLOBAL_SKILLS : RECOMMENDED_MAX_PROJECT_SKILLS;
  const recommendedDescTokens = estimateTokens(recommendedDescChars);
  const budgetHeavy =
    entries.length > recommendedMaxSkills || totalDescChars > recommendedDescChars;

  const splitCandidates = byBodyTokens.filter((e) => e.splitCandidate);
  const demoteCandidates = byDescTokens.filter((e) => e.demoteCandidate);
  const demoteTokenSavings = demoteCandidates.reduce((s, e) => s + e.descriptionTokens, 0);

  return {
    scope: scopeMode,
    ...(projectDir ? { projectDir } : {}),
    summary: {
      skillCount: entries.length,
      recommendedMaxSkills,
      descriptionChars: totalDescChars,
      estimatedDescriptionTokens: totalDescTokens,
      recommendedDescriptionTokens: recommendedDescTokens,
      heavy: budgetHeavy,
      skillMdTokens: totalSkillMdTokens,
      referencesTokens: totalRefsTokens,
      totalBodyTokens,
    },
    skills: byDescTokens,
    recommendations: {
      splitCandidates: splitCandidates.map((s) => ({
        name: s.name,
        bodyLines: s.bodyLines,
        skillMdTokens: s.skillMdTokens,
        command: `skillctl split ${s.name}`,
      })),
      demoteFromGlobal: demoteCandidates.map((s) => ({
        name: s.name,
        descriptionTokens: s.descriptionTokens,
        reason: s.demoteReason ?? null,
        command: `skillctl global rm ${s.name}`,
      })),
      potentialGlobalTokenSavings: demoteTokenSavings,
    },
  };
}

export async function runBudgetCommand(options: BudgetCommandOptions = {}): Promise<void> {
  if (options.global && options.project) {
    console.error(
      pc.red(
        "Cannot combine --global with --project on `skillctl budget`. Omit both to view the combined active budget.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  const scopeMode: "combined" | "global" | "project" = options.global
    ? "global"
    : options.project
      ? "project"
      : "combined";

  if (options.limitResident !== undefined) {
    if (
      typeof options.limitResident !== "number" ||
      !Number.isSafeInteger(options.limitResident) ||
      options.limitResident < 0
    ) {
      const msg = "Invalid --limit-resident value: expected a non-negative integer.";
      if (options.json) {
        console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      } else {
        console.error(pc.red(`${icons.err} ${msg}`));
      }
      process.exitCode = 2;
      return;
    }
  }

  const report = await computeBudgetReport({
    scope: scopeMode,
    dir: options.dir,
  });

  const residentLimitExceeded =
    options.limitResident !== undefined &&
    report.summary.estimatedDescriptionTokens > options.limitResident;
  if (options.limitResident !== undefined) {
    report.summary.residentLimit = options.limitResident;
    report.summary.residentLimitExceeded = residentLimitExceeded;
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    if (residentLimitExceeded) {
      process.exitCode = 1;
    }
    return;
  }

  const { projectDir, summary, skills: byDescTokens, recommendations } = report;
  const entries = byDescTokens;
  const byBodyTokens = [...entries].sort(
    (a, b) => b.totalBodyTokens - a.totalBodyTokens || a.name.localeCompare(b.name),
  );
  const {
    recommendedMaxSkills,
    estimatedDescriptionTokens: totalDescTokens,
    recommendedDescriptionTokens: recommendedDescTokens,
    skillMdTokens: totalSkillMdTokens,
    referencesTokens: totalRefsTokens,
    totalBodyTokens,
  } = summary;
  const splitCandidates = byBodyTokens.filter((e) => e.splitCandidate);
  const demoteCandidates = byDescTokens.filter((e) => e.demoteCandidate);
  const demoteTokenSavings = recommendations.potentialGlobalTokenSavings;

  const subtitle =
    scopeMode === "global"
      ? "global always-on"
      : scopeMode === "project" && projectDir
        ? `project only · ${sanitizeTerminalText(path.basename(projectDir))}`
        : projectDir
          ? `global + ${sanitizeTerminalText(path.basename(projectDir))}`
          : "global";

  console.log(sectionHeader("skillctl budget", subtitle));

  if (entries.length === 0) {
    console.log(pc.dim("  (no active skills in this scope)"));
    if (options.limitResident !== undefined) {
      console.log(
        `  ${icons.ok} ${pc.green(`Resident token limit OK: ~0 <= ${options.limitResident} tokens.`)}\n`,
      );
    } else {
      console.log("");
    }
    return;
  }

  // 1. Always-on description token budget
  const pct = Math.round((totalDescTokens / Math.max(recommendedDescTokens, 1)) * 100);
  const summaryColor =
    pct > 100 || entries.length > recommendedMaxSkills ? "red" : pct >= 75 ? "yellow" : "green";
  const utilBar = renderBar(totalDescTokens, recommendedDescTokens, 24, summaryColor);
  console.log(
    `\n  ${pc.bold("Always-on description tokens")}  ${utilBar}  ${pc.bold(`~${totalDescTokens}`)} / ~${recommendedDescTokens} tokens ${pc.dim(`(${entries.length}/${recommendedMaxSkills} skills · ${pct}%)`)}`,
  );

  const nameWidth = Math.min(28, Math.max(12, ...entries.map((e) => e.name.length)));
  const maxDescTok = Math.max(1, ...byDescTokens.map((e) => e.descriptionTokens));
  for (const item of byDescTokens) {
    const safeName = padEndVisible(pc.bold(sanitizeTerminalText(item.name)), nameWidth);
    const bar = renderBar(
      item.descriptionTokens,
      maxDescTok,
      18,
      item.scopes.includes("global") ? "cyan" : "blue",
    );
    const scopeBadges = item.scopes
      .map((rawScope) => {
        const s = sanitizeTerminalText(rawScope);
        return s === "global"
          ? badge("global", "cyan")
          : s === "temp"
            ? badge("temp", "yellow")
            : s === "unmanaged"
              ? badge("unmanaged", "yellow")
              : badge(s, "dim");
      })
      .join(" ");
    console.log(
      `    ${icons.bullet} ${safeName}  ${bar}  ${padEndVisible(`~${item.descriptionTokens} tok`, 9)} ${scopeBadges}`,
    );
  }

  // 2. Full-body tokens (SKILL.md + references/)
  console.log(
    `\n  ${pc.bold("Full-body tokens (on-demand)")}  ${pc.dim(`~${totalSkillMdTokens} SKILL.md + ~${totalRefsTokens} references/ = ~${totalBodyTokens} total`)}`,
  );
  const maxBodyTok = Math.max(1, ...byBodyTokens.map((e) => e.totalBodyTokens));
  for (const item of byBodyTokens) {
    const safeName = padEndVisible(pc.bold(sanitizeTerminalText(item.name)), nameWidth);
    const bar = renderBar(
      item.totalBodyTokens,
      maxBodyTok,
      18,
      item.splitCandidate ? "yellow" : "green",
    );
    const refPart =
      item.referencesTokens > 0
        ? ` + ~${item.referencesTokens} refs (${item.referencesFileCount})`
        : "";
    const warnBadge = item.splitCandidate ? ` ${badge("SPLIT", "yellow")}` : "";
    console.log(
      `    ${icons.bullet} ${safeName}  ${bar}  ~${item.skillMdTokens} tok ${pc.dim(`(${item.bodyLines} lines${refPart})`)}${warnBadge}`,
    );
  }

  // 3. Actionable optimizations
  if (splitCandidates.length > 0 || demoteCandidates.length > 0) {
    console.log(`\n  ${pc.bold("Optimization actions")}`);
    for (const s of splitCandidates) {
      console.log(
        `    ${icons.warn} ${pc.yellow("Split heavy skill:")} ${pc.bold(sanitizeTerminalText(s.name))} ${pc.dim(`(${s.bodyLines} lines, ~${s.skillMdTokens} tokens)`)} → run ${pc.cyan(`skillctl split ${sanitizeTerminalText(s.name)}`)}`,
      );
    }
    for (const d of demoteCandidates) {
      console.log(
        `    ${icons.arrow} ${pc.cyan("Demote from global:")} ${pc.bold(sanitizeTerminalText(d.name))} ${pc.dim(`(saves ~${d.descriptionTokens} desc tokens/session — ${d.demoteReason})`)} → run ${pc.cyan(`skillctl global rm ${sanitizeTerminalText(d.name)}`)}`,
      );
    }
    if (demoteCandidates.length > 1) {
      console.log(
        `    ${pc.dim(`Total potential always-on savings: ~${demoteTokenSavings} description tokens/session.`)}`,
      );
    }
  } else {
    console.log(
      `\n  ${icons.ok} ${pc.green("Token budget looks healthy — no heavy skills or global bloat detected.")}`,
    );
  }
  if (options.limitResident !== undefined) {
    if (residentLimitExceeded) {
      console.log(
        `  ${icons.err} ${pc.red(`Resident token limit exceeded: ~${totalDescTokens} > ${options.limitResident} tokens (--limit-resident).`)}`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `  ${icons.ok} ${pc.green(`Resident token limit OK: ~${totalDescTokens} <= ${options.limitResident} tokens.`)}`,
      );
    }
  }
  console.log("");
}
