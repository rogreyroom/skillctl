import { constants as fsConstants, watch as fsWatch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { applyAuditIgnore, auditSkillDir, type SkillAuditResult } from "../audit.js";
import {
  loadConfig,
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  saveProjectManifest,
} from "../config.js";
import {
  evaluateTriggersHeuristic,
  loadSkillEvals,
  type TriggerHeuristicCheck,
} from "../evals.js";
import {
  computeDirHash,
  DOCTOR_IGNORE_CODES,
  estimateTokens,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import { copySkillDir, ensureRealDirectory, pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  normalizePathForCompare,
  pathsEqual,
  resolvePathThroughExistingAncestor,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import type { AppConfig, SkillInfo } from "../types.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";
import { measureReferencesDir } from "./budget.js";

const MAX_WATCH_DEPTH = 5;
const MAX_WATCHERS = 50;
const IGNORED_WATCH_DIRS = new Set([".git", "node_modules"]);
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;

export interface WatchTokenSnapshot {
  descriptionTokens: number;
  bodyTokens: number;
  referencesTokens: number;
  totalBodyTokens: number;
  bodyLines: number;
}

export interface WatchSyncResult {
  status: "synced" | "skipped" | "blocked" | "error";
  message: string;
}

export interface WatchEvaluationSnapshot {
  skillName: string;
  skillDir: string;
  timestamp: string;
  changedFile?: string;
  info: SkillInfo;
  tokens: WatchTokenSnapshot;
  descDelta: number | null;
  bodyDelta: number | null;
  audit: SkillAuditResult;
  evalStatus: "disabled" | "missing" | "invalid" | "evaluated";
  evalErrors: string[];
  triggerChecks: TriggerHeuristicCheck[];
  syncResult?: WatchSyncResult;
}

export interface WatchCommandOptions {
  dir?: string;
  sync?: boolean;
  eval?: boolean; // Commander `--no-eval` sets `eval: false`
  debounceMs?: number;
  /** Internal/test hook: allow running in non-TTY tests with an AbortSignal or `once`. */
  allowNonTty?: boolean;
  /** Internal/test hook: run a single evaluation pass and exit without opening watchers. */
  once?: boolean;
  /** Internal/test hook: cleanly stop the watch loop when aborted. */
  signal?: AbortSignal;
  /** Internal/test hook: callback invoked after each evaluation snapshot. */
  onSnapshot?: (snapshot: WatchEvaluationSnapshot) => void;
}

/**
 * Determine whether a filename reported by `fs.watch` should be ignored
 * (OS junk, editor swap files, `.git`, `node_modules`).
 */
export function isIgnoredWatchFilename(filename: string | null | undefined): boolean {
  if (!filename) return false;
  const normalized = filename.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    if (IGNORED_WATCH_DIRS.has(seg)) return true;
    if (seg === ".DS_Store" || seg === "Thumbs.db") return true;
    if (
      seg.endsWith("~") ||
      seg.endsWith(".swp") ||
      seg.endsWith(".swo") ||
      seg.endsWith(".tmp") ||
      seg.startsWith(".#") ||
      seg === "4913"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Return true if a root-level filename inside a skill directory is relevant
 * to live authoring re-evaluation.
 */
export function isRelevantRootWatchEntry(filename: string | null | undefined): boolean {
  if (!filename) return true; // platform may omit filename; re-evaluate conservatively
  if (isIgnoredWatchFilename(filename)) return false;
  const firstSegment = filename.replace(/\\/g, "/").split("/").filter(Boolean)[0] ?? "";
  const lower = firstSegment.toLowerCase();
  return (
    lower === "skill.md" ||
    lower === "evals.yaml" ||
    lower === "evals.yml" ||
    lower === "references" ||
    lower === "scripts"
  );
}

async function readSkillMdCharsSafe(skillDir: string): Promise<number> {
  const full = path.join(skillDir, "SKILL.md");
  try {
    const lst = await fs.lstat(full);
    if (lst.isSymbolicLink() || !lst.isFile()) return 0;
  } catch {
    return 0;
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh;
  try {
    fh = await fs.open(full, flags);
    const st = await fh.stat();
    if (!st.isFile()) return 0;
    const toRead = Math.min(st.size, MAX_SKILL_MD_BYTES);
    if (toRead <= 0) return 0;
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8").length;
  } catch {
    return 0;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function hasSymlinkSegmentInside(
  rootDir: string,
  targetDir: string,
): Promise<boolean> {
  const rel = path.relative(rootDir, targetDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return true;
  const parts = rel.split(path.sep).filter(Boolean);
  let current = rootDir;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) return true;
    } catch {
      // Non-existent segment — safe to stop checking deeper segments
      break;
    }
  }
  return false;
}

/**
 * Scoped sync of a single watched `--copy` skill into a target project directory
 * without touching any other skills in that project.
 */
export async function syncWatchedCopySkillToProject(opts: {
  skillName: string;
  skillDir: string;
  isPrivate: boolean;
  auditCriticalCount: number;
  auditWarnCount?: number;
  projectDir: string;
  config: AppConfig;
}): Promise<WatchSyncResult> {
  if (opts.isPrivate) {
    return {
      status: "blocked",
      message: "Private skills cannot be synced as --copy into a project repo.",
    };
  }
  if (opts.auditCriticalCount > 0) {
    return {
      status: "blocked",
      message: `Skipped --sync: ${opts.auditCriticalCount} critical security audit finding(s).`,
    };
  }
  if (
    opts.config.audit?.blockOnWarn &&
    (opts.auditWarnCount === undefined || opts.auditWarnCount > 0)
  ) {
    return {
      status: "blocked",
      message:
        opts.auditWarnCount === undefined
          ? "Skipped --sync: warning-level audit count unavailable while audit.blockOnWarn is enabled."
          : `Skipped --sync: ${opts.auditWarnCount} warning-level security finding(s) (audit.blockOnWarn is enabled).`,
    };
  }
  if (isHomeDirectory(opts.projectDir)) {
    return {
      status: "skipped",
      message: "Skipped --sync in home directory.",
    };
  }
  if (!isSafeSkillSegment(opts.skillName)) {
    return {
      status: "error",
      message: "Unsafe skill name.",
    };
  }
  // Re-verify watched skillDir is a real directory (not swapped to a symlink)
  try {
    const srcStat = await fs.lstat(opts.skillDir);
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
      return {
        status: "blocked",
        message: "Refusing --sync: watched skill directory is a symlink or no longer a directory.",
      };
    }
  } catch {
    return {
      status: "error",
      message: "Watched skill directory is no longer accessible.",
    };
  }

  const existing = await loadMergedProjectManifest(opts.projectDir);
  const sharedEntry = existing.shared?.skills?.[opts.skillName];
  const localEntry = existing.local?.skills?.[opts.skillName];
  const mergedEntry = existing.merged?.skills?.[opts.skillName];
  if (sharedEntry?.private || localEntry?.private) {
    return {
      status: "blocked",
      message: "Private skills cannot be synced as --copy into a project repo.",
    };
  }
  if (
    !sharedEntry ||
    sharedEntry.mode !== "copy" ||
    mergedEntry?.mode !== "copy" ||
    localEntry?.temp
  ) {
    return {
      status: "skipped",
      message: `"${opts.skillName}" is not an active --copy skill in ${path.basename(opts.projectDir)}.`,
    };
  }

  const useClaude = existing.merged?.claude ?? opts.config.agents.claude;
  const candidateBaseDirs: string[] = [
    getProjectAgentsSkillsDir(opts.projectDir),
  ];
  if (useClaude) {
    candidateBaseDirs.push(getProjectClaudeSkillsDir(opts.projectDir));
  }
  for (const relTarget of opts.config.extraTargets?.project ?? []) {
    const normalizedRel = normalizeProjectTargetPath(relTarget);
    if (!normalizedRel) continue;
    const base = path.resolve(opts.projectDir, normalizedRel);
    if (!isPathInside(base, opts.projectDir)) continue;
    candidateBaseDirs.push(base);
  }

  const realProjectDir = await fs.realpath(opts.projectDir);
  const verifiedTargetDirs: string[] = [];
  const seenBaseDirs = new Set<string>();

  for (const base of candidateBaseDirs) {
    // Reject symlinked ancestors or targets resolving outside projectDir BEFORE mkdir
    if (await hasSymlinkSegmentInside(opts.projectDir, base)) {
      return {
        status: "blocked",
        message: `Refusing --sync: target directory "${path.relative(opts.projectDir, base) || base}" contains a symlink segment.`,
      };
    }
    const resolvedThroughAncestor = await resolvePathThroughExistingAncestor(base);
    if (!isPathInside(resolvedThroughAncestor, realProjectDir)) {
      return {
        status: "blocked",
        message: `Refusing --sync: target directory "${path.relative(opts.projectDir, base) || base}" resolves outside project root.`,
      };
    }

    await ensureRealDirectory(base);
    const realBase = await fs.realpath(base);
    if (!isPathInside(realBase, realProjectDir)) {
      return {
        status: "blocked",
        message: `Refusing --sync: target directory "${path.relative(opts.projectDir, base) || base}" resolves outside project root.`,
      };
    }
    const normKey = normalizePathForCompare(realBase);
    if (seenBaseDirs.has(normKey)) continue;
    seenBaseDirs.add(normKey);

    const dest = resolveSafeChildPath(base, opts.skillName);
    // Verify destination itself is not a symlink or non-directory file
    try {
      const destStat = await fs.lstat(dest);
      if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
        return {
          status: "blocked",
          message: `Refusing --sync: destination "${opts.skillName}" is a symlink or non-directory file.`,
        };
      }
    } catch {
      // ENOENT is fine
    }
    verifiedTargetDirs.push(dest);
  }

  // Guard against overwriting uncommitted local edits in the repo copy
  const libHash = await computeDirHash(opts.skillDir);
  for (const dest of verifiedTargetDirs) {
    let destStat;
    try {
      destStat = await fs.lstat(dest);
    } catch {
      continue;
    }
    if (!destStat.isDirectory() || destStat.isSymbolicLink()) continue;
    const currentHash = await computeDirHash(dest);
    if (
      currentHash !== libHash &&
      sharedEntry.hash &&
      currentHash !== sharedEntry.hash
    ) {
      return {
        status: "skipped",
        message: `Skipped --sync: local drift detected in ${path.basename(opts.projectDir)} copy (run \`skillctl diff\` or \`skillctl promote\`).`,
      };
    }
  }

  let newHash = "";
  for (const dest of verifiedTargetDirs) {
    newHash = await copySkillDir(opts.skillDir, dest);
  }

  if (
    existing.shared &&
    newHash &&
    existing.shared.skills[opts.skillName] &&
    existing.shared.skills[opts.skillName]!.hash !== newHash
  ) {
    existing.shared.skills[opts.skillName] = {
      ...existing.shared.skills[opts.skillName]!,
      hash: newHash,
    };
    await saveProjectManifest(opts.projectDir, existing.shared);
  }

  return {
    status: "synced",
    message: `Synced --copy to ${path.basename(opts.projectDir)} (${verifiedTargetDirs.length} target${verifiedTargetDirs.length === 1 ? "" : "s"}).`,
  };
}

/**
 * Evaluate a watched skill directory: quality lints, description & body token
 * counts/deltas, static security audit, offline trigger heuristics from
 * `evals.yaml`, and optional scoped `--copy` sync into a project directory.
 */
export async function evaluateWatchedSkill(opts: {
  skillName: string;
  skillDir: string;
  isPrivate?: boolean;
  noEval?: boolean;
  auditIgnore?: string[];
  prevTokens?: WatchTokenSnapshot;
  changedFile?: string;
  syncProjectDir?: string;
  config?: AppConfig;
}): Promise<WatchEvaluationSnapshot> {
  const [info, skillMdChars, refsMeasured, rawAudit] = await Promise.all([
    inspectSkillDir(opts.skillDir),
    readSkillMdCharsSafe(opts.skillDir),
    measureReferencesDir(opts.skillDir),
    auditSkillDir(opts.skillDir, opts.skillName),
  ]);

  const audit = applyAuditIgnore(rawAudit, opts.auditIgnore);
  const descriptionTokens = estimateTokens(info.descriptionChars ?? 0);
  const bodyTokens = estimateTokens(skillMdChars);
  const referencesTokens = estimateTokens(refsMeasured.chars);
  const totalBodyTokens = bodyTokens + referencesTokens;

  const tokens: WatchTokenSnapshot = {
    descriptionTokens,
    bodyTokens,
    referencesTokens,
    totalBodyTokens,
    bodyLines: info.bodyLines ?? 0,
  };

  const descDelta = opts.prevTokens
    ? descriptionTokens - opts.prevTokens.descriptionTokens
    : null;
  const bodyDelta = opts.prevTokens
    ? totalBodyTokens - opts.prevTokens.totalBodyTokens
    : null;

  let evalStatus: WatchEvaluationSnapshot["evalStatus"] = "disabled";
  let evalErrors: string[] = [];
  let triggerChecks: TriggerHeuristicCheck[] = [];

  if (!opts.noEval) {
    const loaded = await loadSkillEvals(opts.skillDir);
    if (!loaded.filePath) {
      evalStatus = "missing";
    } else if (loaded.errors.length > 0 || !loaded.evals) {
      evalStatus = "invalid";
      evalErrors = loaded.errors;
    } else {
      evalStatus = "evaluated";
      triggerChecks = evaluateTriggersHeuristic(
        { name: opts.skillName, description: info.description },
        loaded.evals,
      );
    }
  }

  let syncResult: WatchSyncResult | undefined;
  if (opts.syncProjectDir && opts.config) {
    try {
      syncResult = await syncWatchedCopySkillToProject({
        skillName: opts.skillName,
        skillDir: opts.skillDir,
        isPrivate: Boolean(opts.isPrivate),
        auditCriticalCount: audit.criticalCount,
        auditWarnCount: audit.warnCount,
        projectDir: opts.syncProjectDir,
        config: opts.config,
      });
    } catch (err) {
      syncResult = {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    skillName: opts.skillName,
    skillDir: opts.skillDir,
    timestamp: new Date().toLocaleTimeString(),
    ...(opts.changedFile ? { changedFile: opts.changedFile } : {}),
    info,
    tokens,
    descDelta,
    bodyDelta,
    audit,
    evalStatus,
    evalErrors,
    triggerChecks,
    ...(syncResult ? { syncResult } : {}),
  };
}

function formatDeltaTag(delta: number | null): string {
  if (delta === null || delta === 0) return "";
  if (delta > 0) return ` ${pc.yellow(`(+${delta}t)`)}`;
  return ` ${pc.green(`(${delta}t)`)}`;
}

export function renderWatchPanel(snapshot: WatchEvaluationSnapshot): string {
  const lines: string[] = [];
  const triggerNote = snapshot.changedFile
    ? ` · saved ${sanitizeTerminalText(snapshot.changedFile)}`
    : "";
  lines.push(
    sectionHeader(
      `watch: ${sanitizeTerminalText(snapshot.skillName)}`,
      `${snapshot.timestamp}${triggerNote}`,
    ),
  );

  // Tokens
  const refsNote =
    snapshot.tokens.referencesTokens > 0
      ? ` + ~${snapshot.tokens.referencesTokens}t refs`
      : "";
  lines.push(
    `  ${pc.dim("Tokens:")}  desc ~${snapshot.tokens.descriptionTokens}t${formatDeltaTag(snapshot.descDelta)} · body ~${snapshot.tokens.totalBodyTokens}t${formatDeltaTag(snapshot.bodyDelta)} (${snapshot.tokens.bodyLines} lines${refsNote})`,
  );

  // Quality / Lint
  const warningCodes = new Set<string>(DOCTOR_IGNORE_CODES);
  const errors = snapshot.info.issues.filter((i) => !warningCodes.has(i.code));
  const warnings = snapshot.info.issues.filter((i) => warningCodes.has(i.code));
  if (errors.length === 0 && warnings.length === 0) {
    lines.push(`  ${pc.dim("Lint:")}    ${icons.ok} ${pc.green("Clean")}`);
  } else {
    lines.push(
      `  ${pc.dim("Lint:")}    ${errors.length > 0 ? pc.red(`${errors.length} error(s)`) : ""}${errors.length > 0 && warnings.length > 0 ? ", " : ""}${warnings.length > 0 ? pc.yellow(`${warnings.length} warning(s)`) : ""}`,
    );
    for (const issue of snapshot.info.issues.slice(0, 5)) {
      const icon = warningCodes.has(issue.code) ? icons.warn : icons.err;
      lines.push(
        `           ${icon} [${sanitizeTerminalText(issue.code)}] ${sanitizeTerminalText(issue.message)}`,
      );
    }
    if (snapshot.info.issues.length > 5) {
      lines.push(
        `           ${pc.dim(`...and ${snapshot.info.issues.length - 5} more`)}`,
      );
    }
  }

  // Security Audit
  if (snapshot.audit.criticalCount === 0 && snapshot.audit.warnCount === 0) {
    lines.push(
      `  ${pc.dim("Audit:")}   ${icons.ok} ${pc.green("Clean (0 critical, 0 warn)")}`,
    );
  } else {
    const parts: string[] = [];
    if (snapshot.audit.criticalCount > 0) {
      parts.push(pc.red(`${snapshot.audit.criticalCount} critical`));
    }
    if (snapshot.audit.warnCount > 0) {
      parts.push(pc.yellow(`${snapshot.audit.warnCount} warn`));
    }
    lines.push(`  ${pc.dim("Audit:")}   ${badge("ALERT", snapshot.audit.criticalCount > 0 ? "red" : "yellow")} ${parts.join(", ")}`);
    const surfaced = snapshot.audit.findings.filter(
      (f) => f.severity === "critical" || f.severity === "warn",
    );
    for (const f of surfaced.slice(0, 5)) {
      const loc = `${sanitizeTerminalText(f.file)}${f.line ? `:${f.line}` : ""}`;
      lines.push(
        `           ${f.severity === "critical" ? icons.err : icons.warn} [${sanitizeTerminalText(f.code)}] ${loc}: ${sanitizeTerminalText(f.message)}`,
      );
    }
    if (surfaced.length > 5) {
      lines.push(
        `           ${pc.dim(`...and ${surfaced.length - 5} more`)}`,
      );
    }
  }

  // Evals
  if (snapshot.evalStatus === "disabled") {
    lines.push(`  ${pc.dim("Evals:")}   ${pc.dim("Skipped (--no-eval)")}`);
  } else if (snapshot.evalStatus === "missing") {
    lines.push(
      `  ${pc.dim("Evals:")}   ${pc.dim(`No evals.yaml (run \`skillctl eval init ${sanitizeTerminalText(snapshot.skillName)}\`)`)}`,
    );
  } else if (snapshot.evalStatus === "invalid") {
    lines.push(
      `  ${pc.dim("Evals:")}   ${icons.err} ${pc.red(`Invalid evals.yaml (${snapshot.evalErrors.length} error(s))`)}`,
    );
    for (const err of snapshot.evalErrors.slice(0, 3)) {
      lines.push(`           ${pc.red("•")} ${sanitizeTerminalText(err)}`);
    }
  } else {
    const passed = snapshot.triggerChecks.filter((c) => c.passed).length;
    const total = snapshot.triggerChecks.length;
    if (total === 0) {
      lines.push(`  ${pc.dim("Evals:")}   ${pc.dim("No trigger prompts defined in evals.yaml")}`);
    } else if (passed === total) {
      lines.push(
        `  ${pc.dim("Evals:")}   ${icons.ok} ${pc.green(`${passed}/${total} trigger heuristics passed`)}`,
      );
    } else {
      lines.push(
        `  ${pc.dim("Evals:")}   ${icons.warn} ${pc.yellow(`${passed}/${total} trigger heuristics passed`)}`,
      );
      for (const fail of snapshot.triggerChecks.filter((c) => !c.passed).slice(0, 4)) {
        const label =
          fail.expected === "trigger" ? "missed trigger" : "false trigger risk";
        lines.push(
          `           ${icons.warn} ${label}: "${sanitizeTerminalText(fail.prompt).slice(0, 60)}"`,
        );
      }
    }
  }

  // Optional --sync status
  if (snapshot.syncResult) {
    if (snapshot.syncResult.status === "synced") {
      lines.push(
        `  ${pc.dim("Sync:")}    ${icons.ok} ${pc.green(sanitizeTerminalText(snapshot.syncResult.message))}`,
      );
    } else if (snapshot.syncResult.status === "blocked") {
      lines.push(
        `  ${pc.dim("Sync:")}    ${icons.warn} ${pc.red(sanitizeTerminalText(snapshot.syncResult.message))}`,
      );
    } else if (snapshot.syncResult.status === "error") {
      lines.push(
        `  ${pc.dim("Sync:")}    ${icons.err} ${pc.red(sanitizeTerminalText(snapshot.syncResult.message))}`,
      );
    } else {
      lines.push(
        `  ${pc.dim("Sync:")}    ${pc.dim(sanitizeTerminalText(snapshot.syncResult.message))}`,
      );
    }
  }

  return lines.join("\n");
}

async function collectWatchableSubdirs(
  skillDir: string,
  realSkillDir: string,
): Promise<string[]> {
  const dirs: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_WATCH_DEPTH || dirs.length >= MAX_WATCHERS - 1) return;
    let st;
    try {
      st = await fs.lstat(dir);
    } catch {
      return;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    try {
      const real = await fs.realpath(dir);
      if (!pathsEqual(real, realSkillDir) && !isPathInside(real, realSkillDir)) {
        return;
      }
    } catch {
      return;
    }
    dirs.push(dir);

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (dirs.length >= MAX_WATCHERS - 1) break;
      if (IGNORED_WATCH_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  for (const sub of ["references", "scripts"]) {
    await walk(path.join(skillDir, sub), 0);
  }
  return dirs;
}

export async function runWatchCommand(
  skillNameArg: string | undefined,
  options: WatchCommandOptions = {},
): Promise<void> {
  if (!options.allowNonTty && !options.once && !isInteractiveTty()) {
    console.error(
      pc.red(
        "`skillctl watch` requires an interactive terminal (TTY). Use `skillctl doctor`, `skillctl audit`, or `skillctl eval` in non-interactive shells.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
  );

  let skillName = skillNameArg?.trim();
  if (!skillName) {
    if (librarySkills.length === 0) {
      console.error(
        pc.yellow(
          "No skills found in your library. Create one with `skillctl new <name>` first.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (!isInteractiveTty()) {
      console.error(
        pc.red("Missing <skill> argument. Usage: `skillctl watch <skill>`."),
      );
      process.exitCode = 1;
      return;
    }
    const picked = await p.select({
      message: "Select a library skill to watch:",
      options: librarySkills.map((s) => ({
        value: s.name,
        label: sanitizeTerminalText(s.name),
        hint: `~${estimateTokens(s.descriptionChars ?? 0)}t${s.description ? ` — ${sanitizeTerminalText(s.description).slice(0, 48)}` : ""}`,
      })),
    });
    if (p.isCancel(picked)) return;
    skillName = String(picked);
  }

  if (!isSafeSkillSegment(skillName)) {
    console.error(
      pc.red(`Invalid skill name "${sanitizeTerminalText(skillName)}".`),
    );
    process.exitCode = 1;
    return;
  }

  const matchedSkill = librarySkills.find((s) => s.name === skillName);
  if (!matchedSkill) {
    console.error(
      pc.red(
        `Skill "${sanitizeTerminalText(skillName)}" not found in library.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const isPrivate = Boolean(matchedSkill.isPrivate || index.skills[skillName]?.private);
  const baseLibraryDir = isPrivate
    ? privateLibraryPath
    : getLibrarySkillsDir(config.libraryPath);
  const skillDir = resolveSafeChildPath(baseLibraryDir, skillName);

  if (!(await pathExists(skillDir))) {
    console.error(
      pc.red(
        `Skill directory not found: ${sanitizeTerminalText(skillDir)}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Verify the skill directory is not a symlink escaping the library root
  let realBaseDir: string;
  let realSkillDir: string;
  try {
    const lstat = await fs.lstat(skillDir);
    if (!lstat.isDirectory() || lstat.isSymbolicLink()) {
      console.error(
        pc.red(
          `Refusing to watch symlinked or non-directory skill path: ${sanitizeTerminalText(skillDir)}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    const [realBase, realDir] = await Promise.all([
      fs.realpath(baseLibraryDir),
      fs.realpath(skillDir),
    ]);
    if (!isPathInside(realDir, realBase)) {
      console.error(
        pc.red(
          `Skill path resolves outside library root: ${sanitizeTerminalText(skillDir)}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    realBaseDir = realBase;
    realSkillDir = realDir;
  } catch (err) {
    console.error(
      pc.red(
        `Failed to inspect skill directory: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  if (options.signal?.aborted) {
    return;
  }

  const syncProjectDir = options.sync
    ? await resolveProjectDir(options.dir)
    : undefined;
  const noEval = options.eval === false;
  const debounceMs = Math.max(50, options.debounceMs ?? 200);

  let prevTokens: WatchTokenSnapshot | undefined;
  let closed = false;

  const runOnce = async (changedFile?: string): Promise<void> => {
    if (closed) return;
    // Re-verify watched skillDir is still a real directory inside the library root (prevents mid-watch symlink swap)
    try {
      const st = await fs.lstat(skillDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        console.error(
          pc.red(
            `Refusing evaluation: watched skill path is now a symlink or non-directory.`,
          ),
        );
        return;
      }
      const curReal = await fs.realpath(skillDir);
      if (!isPathInside(curReal, realBaseDir)) {
        console.error(
          pc.red(
            `Refusing evaluation: watched skill path resolves outside library root.`,
          ),
        );
        return;
      }
    } catch {
      return;
    }
    const freshIndex = await loadLibraryIndex(config.libraryPath);
    const currentlyPrivate =
      isPrivate || Boolean(freshIndex.skills[skillName]?.private);
    const snapshot = await evaluateWatchedSkill({
      skillName,
      skillDir,
      isPrivate: currentlyPrivate,
      noEval,
      auditIgnore: freshIndex.skills[skillName]?.auditIgnore,
      prevTokens,
      changedFile,
      syncProjectDir: closed ? undefined : syncProjectDir,
      config,
    });
    if (closed) return;
    prevTokens = snapshot.tokens;
    console.log(renderWatchPanel(snapshot));
    options.onSnapshot?.(snapshot);
  };

  if (options.once) {
    await runOnce();
    return;
  }

  const watchers = new Map<
    string,
    { watcher: FSWatcher; dev: number; ino: number }
  >();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pendingFile: string | undefined;
  let pendingRefreshSubWatchers = false;

  const scheduleEval = (changedFile?: string, refreshSubWatchers = false): void => {
    if (closed) return;
    pendingFile = changedFile ?? pendingFile;
    if (refreshSubWatchers) {
      pendingRefreshSubWatchers = true;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void triggerEval();
    }, debounceMs);
  };

  const triggerEval = async (): Promise<void> => {
    if (closed) return;
    if (inFlight) {
      pendingFile = pendingFile ?? "change";
      return;
    }
    inFlight = true;
    const fileForRun = pendingFile;
    const shouldRefresh = pendingRefreshSubWatchers;
    pendingFile = undefined;
    pendingRefreshSubWatchers = false;
    try {
      if (shouldRefresh) {
        await syncSubWatchers();
      }
      await runOnce(fileForRun);
    } catch (err) {
      console.error(
        pc.red(
          `Watch evaluation error: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`,
        ),
      );
    } finally {
      inFlight = false;
      if ((pendingFile !== undefined || pendingRefreshSubWatchers) && !closed) {
        const nextFile = pendingFile;
        const nextRefresh = pendingRefreshSubWatchers;
        pendingFile = undefined;
        pendingRefreshSubWatchers = false;
        scheduleEval(nextFile, nextRefresh);
      }
    }
  };

  const attachDirWatcher = async (dir: string, isRoot: boolean): Promise<void> => {
    if (closed) return;
    let st;
    try {
      st = await fs.lstat(dir);
    } catch {
      return;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return;

    const existing = watchers.get(dir);
    if (existing) {
      if (existing.dev === st.dev && existing.ino === st.ino) {
        return;
      }
      // Directory was deleted and recreated at the same path; rebind watcher to new inode
      watchers.delete(dir);
      try {
        existing.watcher.close();
      } catch {
        // ignore
      }
    }

    try {
      const watcher = fsWatch(dir, (_eventType, rawFilename) => {
        if (closed) return;
        const filename = rawFilename ? String(rawFilename) : undefined;
        if (isIgnoredWatchFilename(filename)) return;
        if (isRoot) {
          if (!isRelevantRootWatchEntry(filename)) return;
          const firstSeg = (filename ?? "")
            .replace(/\\/g, "/")
            .split("/")
            .filter(Boolean)[0]
            ?.toLowerCase();
          const shouldRefresh =
            !firstSeg || firstSeg === "references" || firstSeg === "scripts";
          scheduleEval(filename, shouldRefresh);
        } else {
          const rel = filename
            ? path.relative(skillDir, path.join(dir, filename)).split(path.sep).join("/")
            : path.relative(skillDir, dir).split(path.sep).join("/");
          scheduleEval(rel, true);
        }
      });
      watcher.on("error", () => {
        // Directory may have been removed; detach cleanly
        const current = watchers.get(dir);
        if (current?.watcher === watcher) {
          watchers.delete(dir);
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
      });
      watchers.set(dir, { watcher, dev: st.dev, ino: st.ino });
    } catch {
      // ignore unwatched directory
    }
  };

  const syncSubWatchers = async (): Promise<void> => {
    if (closed) return;
    const subdirs = await collectWatchableSubdirs(skillDir, realSkillDir);
    const desired = new Set([skillDir, ...subdirs]);

    for (const [watchedDir, entry] of watchers) {
      if (!desired.has(watchedDir)) {
        watchers.delete(watchedDir);
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
      }
    }
    for (const sub of subdirs) {
      await attachDirWatcher(sub, false);
    }
  };

  // Attach watchers before the initial evaluation so saves made right away are never missed
  try {
    await attachDirWatcher(skillDir, true);
    await syncSubWatchers();
    await runOnce();
  } catch (err) {
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const entry of watchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
    }
    watchers.clear();
    throw err;
  }

  console.log(
    pc.dim(
      `\nWatching ${sanitizeTerminalText(skillDir)} (SKILL.md, references/, scripts/, evals.yaml) — press Ctrl+C to stop.`,
    ),
  );

  await new Promise<void>((resolve) => {
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const entry of watchers.values()) {
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
      }
      watchers.clear();
      process.off("SIGINT", cleanup);
      process.off("SIGTERM", cleanup);
      options.signal?.removeEventListener("abort", cleanup);
      console.log(
        pc.dim(`\nStopped watching ${sanitizeTerminalText(skillName!)}.`),
      );
      resolve();
    };

    if (options.signal?.aborted) {
      cleanup();
      return;
    }

    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    options.signal?.addEventListener("abort", cleanup, { once: true });
  });
}
