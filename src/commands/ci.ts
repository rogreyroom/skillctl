import fs from "node:fs/promises";
import path from "node:path";
import pc from "picocolors";
import { discoverAuditPolicy, loadAuditPolicy, type LoadedAuditPolicy } from "../audit-policy.js";
import {
  applyAuditIgnore,
  auditSkillDir,
  formatAuditSarif,
  type SkillAuditResult,
} from "../audit.js";
import { loadConfig } from "../config.js";
import { runDoctor } from "../doctor.js";
import { computeDirHash, loadLibraryIndex } from "../library.js";
import { findEnclosingGitRepo } from "../linker.js";
import {
  discoverProjectLockSkills,
  LockfileUsageError,
  resolveLockfilePath,
  verifyLockfile,
  type LockfileVerifyResult,
} from "../lockfile.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { icons, sanitizeTerminalText, sectionHeader } from "../ui.js";
import { computeBudgetReport } from "./budget.js";

export type CiOutputFormat = "text" | "json" | "sarif";

export interface CiCommandOptions {
  dir?: string;
  limitResident?: number;
  requireLock?: boolean;
  skipLock?: boolean;
  policy?: string;
  format?: string;
  json?: boolean;
  noAllowlist?: boolean;
  allowlist?: boolean;
  offline?: boolean;
}

export interface CiStepResult {
  step: "doctor" | "audit" | "lock" | "budget";
  status: "passed" | "failed" | "skipped";
  exitCode: number;
  summary: string;
  details?: unknown;
}

export interface CiReport {
  passed: boolean;
  exitCode: number;
  projectDir: string;
  steps: CiStepResult[];
}

function parseLimitResident(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error("Invalid --limit-resident value: expected a non-negative integer.");
    }
    return raw;
  }
  if (typeof raw === "string") {
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error("Invalid --limit-resident value: expected a non-negative decimal integer.");
    }
    const num = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error("Invalid --limit-resident value: integer out of range.");
    }
    return num;
  }
  throw new Error("Invalid --limit-resident value: expected a non-negative integer.");
}

async function isTrustedLibraryMatch(
  targetDir: string,
  skillName: string,
  librarySkillsDir?: string,
  privateSkillsDir?: string,
): Promise<boolean> {
  const candidates: string[] = [];
  if (librarySkillsDir) {
    const pub = resolveSafeChildPath(librarySkillsDir, skillName);
    if (pub) candidates.push(pub);
  }
  if (privateSkillsDir) {
    const priv = resolveSafeChildPath(privateSkillsDir, skillName);
    if (priv) candidates.push(priv);
  }
  if (candidates.length === 0) return false;

  let realTarget: string;
  try {
    realTarget = await fs.realpath(targetDir);
  } catch {
    return false;
  }

  for (const libDir of candidates) {
    try {
      const realLib = await fs.realpath(libDir);
      if (pathsEqual(realTarget, realLib)) {
        return true;
      }
      const [targetHash, libHash] = await Promise.all([
        computeDirHash(realTarget),
        computeDirHash(realLib),
      ]);
      if (targetHash === libHash) {
        return true;
      }
    } catch {
      // Candidate does not exist in this library root
    }
  }
  return false;
}

export async function runCiCommand(options: CiCommandOptions = {}): Promise<void> {
  let format: CiOutputFormat = "text";
  if (options.format !== undefined) {
    const normalized = String(options.format).toLowerCase();
    if (normalized !== "text" && normalized !== "json" && normalized !== "sarif") {
      const msg = `Invalid --format "${sanitizeTerminalText(String(options.format))}". Expected: text, json, sarif.`;
      console.error(pc.red(`${icons.err} ${msg}`));
      process.exitCode = 2;
      return;
    }
    if (options.json && normalized !== "json") {
      const msg = `Cannot combine --json with --format ${normalized}.`;
      console.error(pc.red(`${icons.err} ${msg}`));
      process.exitCode = 2;
      return;
    }
    format = normalized;
  } else if (options.json) {
    format = "json";
  }

  let limitResident: number | undefined;
  try {
    limitResident = parseLimitResident(options.limitResident);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (format === "json") {
      console.log(JSON.stringify({ passed: false, exitCode: 2, error: msg }, null, 2));
    } else {
      console.error(pc.red(`${icons.err} ${msg}`));
    }
    process.exitCode = 2;
    return;
  }

  if (options.requireLock && options.skipLock) {
    const msg = "Cannot combine --require-lock and --skip-lock.";
    if (format === "json") {
      console.log(JSON.stringify({ passed: false, exitCode: 2, error: msg }, null, 2));
    } else {
      console.error(pc.red(`${icons.err} ${msg}`));
    }
    process.exitCode = 2;
    return;
  }

  if (options.policy !== undefined && options.policy.includes("\0")) {
    const msg = "Invalid --policy path: NUL byte is not allowed.";
    if (format === "json") {
      console.log(JSON.stringify({ passed: false, exitCode: 2, error: msg }, null, 2));
    } else {
      console.error(pc.red(`${icons.err} ${msg}`));
    }
    process.exitCode = 2;
    return;
  }

  const projectDir = await resolveProjectDir(options.dir);
  // Strict by default in CI: ignore local index.yaml allowlists unless explicitly opted in via --allowlist
  const useAllowlist = options.allowlist === true && options.noAllowlist !== true;
  const steps: CiStepResult[] = [];
  let exitCode = 0;
  // Highest-precedence exit code wins: usage/config error (2) > check failure (1) > pass (0)
  const recordExit = (rc: number): void => {
    if (rc > exitCode) {
      exitCode = rc;
    }
  };

  const config = await loadConfig();

  // 1. Doctor (--strict, scoped strictly to project issues so developer global/Raycast issues never fail repo CI)
  try {
    const allIssues = await runDoctor(config, projectDir, { noAllowlist: !useAllowlist });
    const projectIssues = allIssues.filter((i) => i.scope === "project");
    const errors = projectIssues.filter((i) => i.severity === "error");
    const warnings = projectIssues.filter((i) => i.severity === "warn");
    const failed = errors.length > 0 || warnings.length > 0;
    const rc = failed ? 1 : 0;
    recordExit(rc);
    steps.push({
      step: "doctor",
      status: failed ? "failed" : "passed",
      exitCode: rc,
      summary: failed
        ? `${errors.length} error(s), ${warnings.length} warning(s)`
        : "0 errors, 0 warnings",
      details: {
        errors: errors.length,
        warnings: warnings.length,
        issues: projectIssues.map((i) => ({
          severity: i.severity,
          code: i.code,
          skill: i.skill,
          message: i.message,
        })),
      },
    });
  } catch (err) {
    recordExit(2);
    steps.push({
      step: "doctor",
      status: "failed",
      exitCode: 2,
      summary: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Audit (--project --strict)
  const auditResults: SkillAuditResult[] = [];
  let auditExecutionFailed = false;
  try {
    let auditPolicy: LoadedAuditPolicy | undefined;
    if (options.policy) {
      auditPolicy = await loadAuditPolicy(path.resolve(projectDir, options.policy));
    } else {
      const searchDirs = [projectDir];
      const enclosing = await findEnclosingGitRepo(projectDir);
      if (enclosing && !pathsEqual(enclosing.repoRoot, projectDir)) {
        searchDirs.push(enclosing.repoRoot);
      }
      const discovered = await discoverAuditPolicy(searchDirs);
      if (discovered) auditPolicy = discovered;
    }

    const auditIgnoreMap = new Map<string, string[]>();
    const librarySkillsDir = config.libraryPath
      ? getLibrarySkillsDir(config.libraryPath)
      : undefined;
    const privateSkillsDir = config.libraryPath ? getPrivateLibraryPath(config) : undefined;
    if (useAllowlist && config.libraryPath) {
      try {
        const index = await loadLibraryIndex(config.libraryPath);
        for (const [skillName, entry] of Object.entries(index.skills)) {
          if (entry.auditIgnore && entry.auditIgnore.length > 0) {
            auditIgnoreMap.set(skillName, entry.auditIgnore);
          }
        }
      } catch {
        // Optional library index
      }
    }

    const { skills, violations: discoveryViolations } = await discoverProjectLockSkills(projectDir);
    let totalCritical = 0;
    let totalWarn = 0;
    let totalIgnored = 0;

    for (const s of skills) {
      const dirsToAudit = [s.dirPath, ...(s.shadowDirs ?? [])];
      for (const targetDir of dirsToAudit) {
        let res = await auditSkillDir(targetDir, s.name, { policy: auditPolicy });
        if (useAllowlist && auditIgnoreMap.has(s.name)) {
          const trusted = await isTrustedLibraryMatch(
            targetDir,
            s.name,
            librarySkillsDir,
            privateSkillsDir,
          );
          if (trusted) {
            res = applyAuditIgnore(res, auditIgnoreMap.get(s.name));
          }
        }
        auditResults.push(res);
        totalCritical += res.criticalCount;
        totalWarn += res.warnCount;
        totalIgnored += res.ignoredCount;
      }
    }

    // Surface discovery symlink/path violations in SARIF as critical findings so Code Scanning never misses them
    for (const v of discoveryViolations) {
      totalCritical++;
      auditResults.push({
        skill: v.skill,
        dirPath: path.join(projectDir, ".agents", "skills", v.skill),
        filesScanned: 0,
        findings: [
          {
            skill: v.skill,
            severity: "critical",
            code: "symlink-in-skill",
            file: v.path === "." ? "SKILL.md" : v.path,
            line: 1,
            message: v.reason,
          },
        ],
        ignoredFindings: [],
        domains: [],
        criticalCount: 1,
        warnCount: 0,
        infoCount: 0,
        ignoredCount: 0,
      });
    }

    const failed = totalCritical > 0 || totalWarn > 0 || discoveryViolations.length > 0;
    const rc = failed ? 1 : 0;
    recordExit(rc);
    steps.push({
      step: "audit",
      status: failed ? "failed" : "passed",
      exitCode: rc,
      summary: `${skills.length} skill(s) audited: ${totalCritical} critical, ${totalWarn} warning(s)${totalIgnored > 0 ? `, ${totalIgnored} suppressed` : ""}${discoveryViolations.length > 0 ? `, ${discoveryViolations.length} symlink/path violation(s)` : ""}`,
      details: {
        skillsAudited: skills.length,
        criticalCount: totalCritical,
        warnCount: totalWarn,
        ignoredCount: totalIgnored,
        violations: discoveryViolations,
      },
    });
  } catch (err) {
    auditExecutionFailed = true;
    recordExit(2);
    steps.push({
      step: "audit",
      status: "failed",
      exitCode: 2,
      summary: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. Lockfile verification
  if (options.skipLock) {
    steps.push({
      step: "lock",
      status: "skipped",
      exitCode: 0,
      summary: "Skipped via --skip-lock",
    });
  } else {
    let lockExists = false;
    try {
      const lockPath = await resolveLockfilePath(projectDir);
      await fs.lstat(lockPath);
      lockExists = true;
    } catch {
      lockExists = false;
    }

    if (!lockExists && !options.requireLock) {
      steps.push({
        step: "lock",
        status: "skipped",
        exitCode: 0,
        summary: "No skillctl.lock found (run `skillctl lock` or pass `--require-lock` to enforce)",
      });
    } else {
      try {
        const lockResult: LockfileVerifyResult = await verifyLockfile(projectDir);
        const rc = lockResult.ok ? 0 : 1;
        recordExit(rc);
        steps.push({
          step: "lock",
          status: lockResult.ok ? "passed" : "failed",
          exitCode: rc,
          summary: lockResult.ok
            ? `${lockResult.skillCount} skill(s) match ${lockResult.lockfile}`
            : `Drift detected (${lockResult.added.length} added, ${lockResult.removed.length} removed, ${lockResult.modified.length} modified, ${lockResult.violations.length} violation(s))`,
          details: lockResult,
        });
      } catch (err) {
        const rc = err instanceof LockfileUsageError ? 2 : 1;
        recordExit(rc);
        steps.push({
          step: "lock",
          status: "failed",
          exitCode: rc,
          summary: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 4. Resident token budget gate (optional unless --limit-resident is passed)
  if (limitResident === undefined) {
    steps.push({
      step: "budget",
      status: "skipped",
      exitCode: 0,
      summary: "No --limit-resident configured",
    });
  } else {
    try {
      const budgetReport = await computeBudgetReport({
        scope: "project",
        dir: projectDir,
      });
      const residentTokens = budgetReport.summary.estimatedDescriptionTokens;
      const exceeded = residentTokens > limitResident;
      const rc = exceeded ? 1 : 0;
      recordExit(rc);
      steps.push({
        step: "budget",
        status: exceeded ? "failed" : "passed",
        exitCode: rc,
        summary: exceeded
          ? `Resident tokens ~${residentTokens} > limit ${limitResident}`
          : `Resident tokens ~${residentTokens} <= limit ${limitResident}`,
        details: {
          estimatedResidentTokens: residentTokens,
          limitResident,
          exceeded,
        },
      });
    } catch (err) {
      recordExit(2);
      steps.push({
        step: "budget",
        status: "failed",
        exitCode: 2,
        summary: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const report: CiReport = {
    passed: exitCode === 0,
    exitCode,
    projectDir: path.basename(projectDir),
    steps,
  };

  if (format === "sarif") {
    for (const s of steps) {
      const icon = s.status === "passed" ? "PASS" : s.status === "skipped" ? "SKIP" : "FAIL";
      console.error(`[skillctl ci] ${icon} ${s.step}: ${sanitizeTerminalText(s.summary)}`);
    }
    if (!auditExecutionFailed) {
      const sarif = formatAuditSarif(auditResults, { baseDir: projectDir });
      console.log(JSON.stringify(sarif, null, 2));
    }
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }

  if (format === "json") {
    console.log(JSON.stringify(report, null, 2));
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }

  console.log(sectionHeader("skillctl ci", sanitizeTerminalText(path.basename(projectDir))));
  for (const s of steps) {
    const badgeText =
      s.status === "passed"
        ? `${icons.ok} ${pc.green("PASS")}`
        : s.status === "skipped"
          ? `${icons.bullet} ${pc.dim("SKIP")}`
          : `${icons.err} ${pc.red("FAIL")}`;
    console.log(`  ${badgeText}  ${pc.bold(s.step.padEnd(7))} ${sanitizeTerminalText(s.summary)}`);
  }
  console.log(
    `\n  ${exitCode === 0 ? pc.green("All CI checks passed.") : pc.red(`CI failed with exit code ${exitCode}.`)}\n`,
  );
  if (exitCode !== 0) process.exitCode = exitCode;
}
