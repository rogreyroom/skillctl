import path from "node:path";
import pc from "picocolors";
import { auditSkillDir, type SkillAuditResult } from "../audit.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  discoverProjectUnmanagedSkills,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import { getPrivateLibraryPath, resolveProjectDir } from "../paths.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

export interface AuditCommandOptions {
  project?: boolean;
  strict?: boolean;
  ci?: boolean;
  dir?: string;
  json?: boolean;
}

export async function runAuditCommand(
  skillNames: string[],
  options: AuditCommandOptions = {},
): Promise<void> {
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const isStrict = Boolean(options.strict || options.ci);

  const targets: Array<{ name: string; dirPath: string }> = [];
  const missing: string[] = [];

  if (skillNames.length > 0) {
    for (const name of skillNames) {
      const found = skillByName.get(name);
      if (found) {
        targets.push({ name: found.name, dirPath: found.dirPath });
      } else {
        missing.push(name);
      }
    }
  } else if (options.project) {
    const projectDir = await resolveProjectDir(options.dir);
    const index = await loadLibraryIndex(config.libraryPath);
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
    );

    const seen = new Set<string>();
    const addFromLibrary = (name: string): void => {
      if (seen.has(name)) return;
      const found = skillByName.get(name);
      if (found) {
        seen.add(name);
        targets.push({ name: found.name, dirPath: found.dirPath });
      }
    };

    for (const name of Object.keys(existing.shared?.skills ?? {})) {
      addFromLibrary(name);
    }
    for (const name of Object.keys(existing.local?.skills ?? {})) {
      addFromLibrary(name);
    }
    for (const name of index.global) {
      addFromLibrary(name);
    }
    for (const u of unmanaged) {
      if (!seen.has(u.name)) {
        seen.add(u.name);
        targets.push({ name: u.name, dirPath: u.sourcePath });
      }
    }
  } else {
    for (const s of librarySkills) {
      targets.push({ name: s.name, dirPath: s.dirPath });
    }
  }

  targets.sort((a, b) => a.name.localeCompare(b.name));

  const results: SkillAuditResult[] = [];
  for (const target of targets) {
    results.push(await auditSkillDir(target.dirPath, target.name));
  }

  const totalCritical = results.reduce((sum, r) => sum + r.criticalCount, 0);
  const totalWarn = results.reduce((sum, r) => sum + r.warnCount, 0);
  const totalInfo = results.reduce((sum, r) => sum + r.infoCount, 0);
  const totalFiles = results.reduce((sum, r) => sum + r.filesScanned, 0);
  const failed =
    missing.length > 0 ||
    totalCritical > 0 ||
    (isStrict && totalWarn > 0);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          passed: !failed,
          strict: isStrict,
          scope: options.project
            ? "project"
            : skillNames.length > 0
              ? "selected"
              : "library",
          skillsScanned: results.length,
          filesScanned: totalFiles,
          missing,
          criticalCount: totalCritical,
          warnCount: totalWarn,
          infoCount: totalInfo,
          findings: results.flatMap((r) => r.findings),
        },
        null,
        2,
      ),
    );
    if (failed) process.exitCode = 1;
    return;
  }

  const scopeLabel = options.project
    ? path.basename(await resolveProjectDir(options.dir))
    : skillNames.length > 0
      ? `${targets.length} selected`
      : `${targets.length} library skill(s)`;
  console.log(sectionHeader("skillctl audit", `${scopeLabel} · ${totalFiles} file(s)`));

  if (missing.length > 0) {
    console.log(
      `  ${icons.err} ${pc.red(`Skill(s) not found in library: ${missing.join(", ")}`)}`,
    );
  }

  const flagged = results.filter((r) => r.findings.length > 0);
  if (flagged.length === 0 && missing.length === 0) {
    console.log(
      `  ${icons.ok} ${pc.green(`No security findings across ${results.length} skill(s).`)}\n`,
    );
    return;
  }

  for (const res of flagged) {
    console.log(`\n  ${pc.bold(sanitizeTerminalText(res.skill))}`);
    for (const f of res.findings) {
      const sevBadge =
        f.severity === "critical"
          ? badge("CRITICAL", "red")
          : f.severity === "warn"
            ? badge("WARN", "yellow")
            : badge("INFO", "blue");
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      console.log(
        `    ${sevBadge} ${pc.dim(`[${f.code}]`)} ${pc.dim(sanitizeTerminalText(loc))} — ${sanitizeTerminalText(f.message)}`,
      );
      if (f.snippet) {
        console.log(`      ${pc.dim(sanitizeTerminalText(f.snippet))}`);
      }
    }
  }

  console.log("");
  const summaryParts = [
    totalCritical > 0
      ? pc.red(`${totalCritical} critical`)
      : pc.dim("0 critical"),
    totalWarn > 0 ? pc.yellow(`${totalWarn} warning(s)`) : pc.dim("0 warnings"),
    totalInfo > 0 ? pc.cyan(`${totalInfo} info`) : pc.dim("0 info"),
  ];
  console.log(`  ${summaryParts.join(pc.dim(" · "))}\n`);

  if (failed) {
    process.exitCode = 1;
  }
}
