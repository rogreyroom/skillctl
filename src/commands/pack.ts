import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { type ArchiveFormat, detectArchiveFormatFromPath, packSkillArchive } from "../archive.js";
import { auditSkillDir, extractBlockedReasons } from "../audit.js";
import { loadConfig } from "../config.js";
import {
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
  resolveSkillSourceDir,
  VALIDATION_WARN_CODES,
} from "../library.js";
import { getPrivateLibraryPath, isSafeSkillSegment } from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText } from "../ui.js";

export interface PackCommandOptions {
  out?: string;
  format?: string;
  includePrivate?: boolean;
  allowUnsafe?: boolean;
  json?: boolean;
}

const VALID_FORMATS = new Set<ArchiveFormat>(["skill", "zip", "tar.gz"]);

function resolvePackFormat(
  explicitFormat: string | undefined,
  outPath: string | undefined,
): ArchiveFormat | null {
  if (explicitFormat) {
    const cleaned = explicitFormat.trim().toLowerCase();
    if (cleaned === "tgz") return "tar.gz";
    return VALID_FORMATS.has(cleaned as ArchiveFormat) ? (cleaned as ArchiveFormat) : null;
  }
  if (outPath) {
    const inferred = detectArchiveFormatFromPath(outPath);
    if (inferred) return inferred;
  }
  return "skill";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function runPackCommand(
  rawSkill: string | undefined,
  options: PackCommandOptions = {},
): Promise<void> {
  const emitPackError = (msg: string, skill?: string): void => {
    if (options.json) {
      console.log(
        JSON.stringify({ packed: false, ...(skill ? { skill } : {}), error: msg }, null, 2),
      );
    } else {
      console.error(pc.red(sanitizeTerminalText(msg)));
    }
    process.exitCode = 1;
  };

  const format = resolvePackFormat(options.format, options.out);
  if (!format) {
    emitPackError(`Invalid --format "${options.format ?? ""}". Use one of: skill, zip, tar.gz.`);
    return;
  }
  if (options.format && options.out) {
    const outFormat = detectArchiveFormatFromPath(options.out);
    if (outFormat && (format === "tar.gz") !== (outFormat === "tar.gz")) {
      emitPackError(
        `Format mismatch: --format "${format}" is incompatible with output file extension "${options.out}".`,
      );
      return;
    }
  }

  const config = await loadConfig();
  const privateLibraryDir = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);

  let skillName = rawSkill?.trim();
  if (!skillName) {
    if (!isInteractiveTty() || options.json) {
      emitPackError(
        "Specify a skill name to pack: `skillctl pack <skill> [--out <path>] [--format skill|zip|tar.gz]`.",
      );
      return;
    }

    const skills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryDir,
      config.extraLibraries,
    );
    const selectable = options.includePrivate
      ? skills
      : skills.filter((s) => !s.isPrivate && !index.skills[s.name]?.private);

    if (selectable.length === 0) {
      console.error(pc.yellow("No packable skills found in your library."));
      process.exitCode = 1;
      return;
    }

    const chosen = await p.select({
      message: "Select a skill to pack:",
      options: selectable.map((s) => ({
        value: s.name,
        label: sanitizeTerminalText(s.name),
        hint: s.description ? sanitizeTerminalText(s.description.slice(0, 72)) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    skillName = String(chosen);
  }

  if (!isSafeSkillSegment(skillName)) {
    emitPackError(`Invalid skill name "${skillName}".`, skillName);
    return;
  }

  const location = await resolveSkillSourceDir(config, skillName);
  if (!location) {
    emitPackError(`Skill "${skillName}" was not found in your library.`, skillName);
    return;
  }

  const isPrivate = Boolean(location.isPrivate || index.skills[skillName]?.private);
  if (isPrivate && !options.includePrivate) {
    const msg = `Skill "${skillName}" is marked private. Pass --include-private to explicitly pack a private skill.`;
    if (options.json) {
      console.log(JSON.stringify({ packed: false, skill: skillName, error: msg }, null, 2));
    } else {
      console.error(`${badge("private", "magenta")} ${pc.red(sanitizeTerminalText(msg))}`);
    }
    process.exitCode = 1;
    return;
  }

  // Validate skill structure & frontmatter
  const info = await inspectSkillDir(location.dir);
  const validationErrors = info.issues.filter((i) => !VALIDATION_WARN_CODES.has(i.code));
  if (validationErrors.length > 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            packed: false,
            skill: skillName,
            error: "Skill failed validation.",
            validationErrors,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(
        `${badge("INVALID", "red")} ${pc.red(`Cannot pack "${sanitizeTerminalText(skillName)}" — validation failed:`)}`,
      );
      for (const issue of validationErrors) {
        console.error(`  ${pc.red("•")} [${issue.code}] ${sanitizeTerminalText(issue.message)}`);
      }
    }
    process.exitCode = 1;
    return;
  }

  // Run static security audit before packing (honors config.audit.blockOnWarn)
  const audit = await auditSkillDir(location.dir, skillName);
  const blockOnWarn = Boolean(config.audit?.blockOnWarn);
  const auditBlocked = audit.criticalCount > 0 || (blockOnWarn && audit.warnCount > 0);
  if (auditBlocked && !options.allowUnsafe) {
    const reasons = extractBlockedReasons(audit, blockOnWarn);
    const errMsg =
      audit.criticalCount > 0
        ? "Security audit blocked packing due to critical findings."
        : "Security audit blocked packing due to warning findings (audit.blockOnWarn is enabled).";
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            packed: false,
            skill: skillName,
            error: errMsg,
            audit: {
              criticalCount: audit.criticalCount,
              warnCount: audit.warnCount,
              reasons,
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.error(
        `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked packing "${sanitizeTerminalText(skillName)}":`)}`,
      );
      for (const r of reasons) {
        console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
        if (r.snippet) {
          console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
        }
      }
      console.error(pc.dim("  Fix these issues, or pass --allow-unsafe to pack anyway."));
    }
    process.exitCode = 1;
    return;
  }

  const ext = format === "tar.gz" ? "tar.gz" : format;
  const outPath = options.out ? path.resolve(options.out) : path.resolve(`${skillName}.${ext}`);

  let result;
  try {
    result = await packSkillArchive(location.dir, skillName, outPath, format);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) {
      console.log(JSON.stringify({ packed: false, skill: skillName, error: msg }, null, 2));
    } else {
      console.error(
        pc.red(`Failed to pack "${sanitizeTerminalText(skillName)}": ${sanitizeTerminalText(msg)}`),
      );
    }
    process.exitCode = 1;
    return;
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          packed: true,
          skill: skillName,
          isPrivate,
          ...result,
          auditWarnings: audit.warnCount,
          auditCritical: audit.criticalCount,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`Packed "${sanitizeTerminalText(skillName)}"`)} → ${pc.cyan(result.archivePath)}`,
  );
  console.log(
    pc.dim(
      `  Format: ${result.format} · ${result.fileCount} file(s) · ${formatBytes(result.archiveBytes)} (${formatBytes(result.totalBytes)} uncompressed)`,
    ),
  );
  console.log(pc.dim(`  SHA-256: ${result.sha256}`));
  if (result.skippedSymlinks.length > 0) {
    console.log(
      pc.yellow(
        `  ${icons.warn} Stripped ${result.skippedSymlinks.length} symlink(s): ${result.skippedSymlinks.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
  }
  if (result.skippedJunk.length > 0) {
    console.log(
      pc.dim(
        `  Skipped ${result.skippedJunk.length} OS/VCS junk file(s): ${result.skippedJunk.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
  }
  if (audit.warnCount > 0) {
    console.log(
      pc.yellow(
        `  ${icons.warn} Note: security audit reported ${audit.warnCount} warning(s). Run \`skillctl audit ${sanitizeTerminalText(skillName)}\` to inspect.`,
      ),
    );
  }
}
