import fs from "node:fs/promises";
import path from "node:path";
import pc from "picocolors";
import { stringify as stringifyYaml } from "yaml";
import { auditSkillDir } from "../audit.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  inspectSkillDir,
  loadLibraryIndex,
  parseSkillFrontmatter,
  resolveSkillSourceDir,
} from "../library.js";
import {
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolvePathThroughExistingAncestorSync,
  resolveProjectDir,
  resolveSafeChildPath,
  writeFileAtomic,
} from "../paths.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

export type ExportFormat = "cursor-mdc" | "copilot-instructions";

export interface ExportCommandOptions {
  format?: string;
  out?: string;
  project?: boolean;
  dir?: string;
  includePrivate?: boolean;
  allowUnsafe?: boolean;
  overwrite?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

const VALID_EXPORT_FORMATS = new Set<ExportFormat>(["cursor-mdc", "copilot-instructions"]);

function buildExportMarkerLine(skillName: string): string {
  const safeMarkerName = skillName.replace(/-+/g, "-").replace(/[<>]/g, "");
  return `<!-- Exported by skillctl from skill "${safeMarkerName}" (one-way export). Do not edit directly; update SKILL.md and re-export. -->`;
}

function isSkillctlExportedFileFor(content: string, skillName: string): boolean {
  const expectedLine = buildExportMarkerLine(skillName);
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([^\r\n]+)/);
  return match?.[1] === expectedLine;
}

async function assertNoSymlinkAncestorsBetween(rootDir: string, targetDir: string): Promise<void> {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetDir);
  const isInsideRoot = pathsEqual(absTarget, absRoot) || isPathInside(absTarget, absRoot);

  if (!isInsideRoot) {
    // Walk all existing ancestors of absTarget up to root (skipping macOS /tmp & /var system symlinks)
    let cur = absTarget;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      const isMacOsSystemLink = process.platform === "darwin" && (cur === "/tmp" || cur === "/var");
      if (!isMacOsSystemLink) {
        try {
          const st = await fs.lstat(cur);
          if (st.isSymbolicLink()) {
            throw new Error(`Refusing to export through symlinked directory "${cur}".`);
          }
          if (!st.isDirectory()) {
            throw new Error(`Output path component "${cur}" is not a directory.`);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }
      }
      cur = parent;
    }
    return;
  }

  const rel = path.relative(absRoot, absTarget);
  const segments = rel.split(path.sep).filter(Boolean);
  let cur = absRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to export through symlinked directory "${cur}".`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Output path component "${cur}" is not a directory.`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
  const realRoot = await fs.realpath(absRoot).catch(() => absRoot);
  const resolvedOut = resolvePathThroughExistingAncestorSync(absTarget);
  if (!pathsEqual(resolvedOut, realRoot) && !isPathInside(resolvedOut, realRoot)) {
    throw new Error(`Output directory "${absTarget}" resolves outside "${absRoot}".`);
  }
}

export function renderExportedRuleFile(
  format: ExportFormat,
  skillName: string,
  description: string,
  body: string,
): { fileName: string; content: string } {
  const cleanDesc = description.trim() || `Skill ${skillName}`;
  const cleanBody = body.replace(/^(?:\r?\n)+/, "").trimEnd();
  const headerComment = buildExportMarkerLine(skillName);

  if (format === "cursor-mdc") {
    const frontmatter = stringifyYaml({
      description: cleanDesc,
      alwaysApply: false,
    }).trimEnd();
    return {
      fileName: `${skillName}.mdc`,
      content: `---\n${frontmatter}\n---\n${headerComment}\n\n${cleanBody}\n`,
    };
  }

  const frontmatter = stringifyYaml({
    applyTo: "**",
    description: cleanDesc,
  }).trimEnd();
  return {
    fileName: `${skillName}.instructions.md`,
    content: `---\n${frontmatter}\n---\n${headerComment}\n\n${cleanBody}\n`,
  };
}

export async function runExportCommand(
  rawSkills: string[] | undefined,
  options: ExportCommandOptions = {},
): Promise<void> {
  const formatRaw = options.format?.trim().toLowerCase() ?? "";
  if (!VALID_EXPORT_FORMATS.has(formatRaw as ExportFormat)) {
    const msg = `Invalid or missing --format "${options.format ?? ""}". Use "cursor-mdc" or "copilot-instructions".`;
    if (options.json) {
      console.log(JSON.stringify({ exported: [], error: msg }, null, 2));
    } else {
      console.error(pc.red(sanitizeTerminalText(msg)));
    }
    process.exitCode = 1;
    return;
  }
  const format = formatRaw as ExportFormat;

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const projectDir = await resolveProjectDir(options.dir);

  const cleanedSkills = [...new Set((rawSkills ?? []).map((s) => s.trim()).filter(Boolean))];
  if (cleanedSkills.length > 0 && options.project) {
    const msg = "Cannot combine explicit [skills...] with --project on `skillctl export`.";
    if (options.json) {
      console.log(JSON.stringify({ format, exported: [], skipped: [], error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }
  if (rawSkills && rawSkills.length > 0 && cleanedSkills.length === 0) {
    const msg = "Skill name arguments cannot be empty.";
    if (options.json) {
      console.log(JSON.stringify({ format, exported: [], skipped: [], error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  let targetSkills: string[] = [];
  if (cleanedSkills.length > 0) {
    targetSkills = cleanedSkills;
  } else {
    // Default to active project skills when no explicit skill names are provided
    const merged = await loadMergedProjectManifest(projectDir);
    if (!merged.merged || Object.keys(merged.merged.skills).length === 0) {
      const msg = options.project
        ? `No active skills found in project "${projectDir}".`
        : `Specify skill name(s) or run inside a project with .skillctl.json (e.g. \`skillctl export --format ${format} --project\`).`;
      if (options.json) {
        console.log(JSON.stringify({ format, exported: [], skipped: [], error: msg }, null, 2));
      } else {
        console.error(pc.red(sanitizeTerminalText(msg)));
      }
      process.exitCode = 1;
      return;
    }
    targetSkills = Object.keys(merged.merged.skills).sort();
  }

  const defaultOutDir =
    format === "cursor-mdc"
      ? path.join(projectDir, ".cursor", "rules")
      : path.join(projectDir, ".github", "instructions");
  const outDir = options.out ? path.resolve(options.out) : defaultOutDir;

  // Reject symlinked output directory, non-directory leaf, or symlinked ancestors inside projectDir
  try {
    await assertNoSymlinkAncestorsBetween(projectDir, outDir);
    const outStat = await fs.lstat(outDir);
    if (outStat.isSymbolicLink()) {
      throw new Error(`Refusing to export into symlinked output directory "${outDir}".`);
    }
    if (!outStat.isDirectory()) {
      throw new Error(`Output path "${outDir}" already exists and is not a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      const msg = err instanceof Error ? err.message : String(err);
      if (options.json) {
        console.log(JSON.stringify({ format, exported: [], error: msg }, null, 2));
      } else {
        console.error(pc.red(sanitizeTerminalText(msg)));
      }
      process.exitCode = 1;
      return;
    }
  }

  const exported: Array<{ skill: string; path: string; bytes: number }> = [];
  const skipped: Array<{ skill: string; reason: string }> = [];

  for (const skillName of targetSkills) {
    if (!isSafeSkillSegment(skillName)) {
      skipped.push({ skill: skillName, reason: "invalid skill name" });
      continue;
    }

    const location = await resolveSkillSourceDir(config, skillName);
    if (!location) {
      skipped.push({ skill: skillName, reason: "not found in library" });
      continue;
    }

    const isPrivate = Boolean(location.isPrivate || index.skills[skillName]?.private);
    if (isPrivate && !options.includePrivate) {
      skipped.push({
        skill: skillName,
        reason: "private skill (pass --include-private to export)",
      });
      continue;
    }

    const audit = await auditSkillDir(location.dir, skillName);
    const blockOnWarn = Boolean(config.audit?.blockOnWarn);
    const auditBlocked = audit.criticalCount > 0 || (blockOnWarn && audit.warnCount > 0);
    if (auditBlocked && !options.allowUnsafe) {
      skipped.push({
        skill: skillName,
        reason:
          audit.criticalCount > 0
            ? `blocked by security audit (${audit.criticalCount} critical finding(s); pass --allow-unsafe to override)`
            : `blocked by security audit (${audit.warnCount} warning finding(s) under audit.blockOnWarn; pass --allow-unsafe to override)`,
      });
      continue;
    }

    const info = await inspectSkillDir(location.dir);
    let rawMd: string;
    try {
      const mdStat = await fs.lstat(info.skillMdPath);
      if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
        skipped.push({
          skill: skillName,
          reason: "SKILL.md is a symlink or non-regular file (refusing to export)",
        });
        continue;
      }
      const [realSkillDir, realMdPath] = await Promise.all([
        fs.realpath(location.dir),
        fs.realpath(info.skillMdPath),
      ]);
      if (!isPathInside(realMdPath, realSkillDir)) {
        skipped.push({
          skill: skillName,
          reason: "SKILL.md resolves outside skill directory",
        });
        continue;
      }
      rawMd = await fs.readFile(info.skillMdPath, "utf8");
    } catch {
      skipped.push({ skill: skillName, reason: "missing SKILL.md" });
      continue;
    }

    const parsed = parseSkillFrontmatter(rawMd);
    const body = parsed.body ?? rawMd;
    const description = info.description ?? parsed.description ?? `Skill ${skillName}`;
    const rendered = renderExportedRuleFile(format, skillName, description, body);

    const destPath = resolveSafeChildPath(outDir, rendered.fileName);

    // Check existing target for symlinks or non-skillctl user files
    try {
      const st = await fs.lstat(destPath);
      if (st.isSymbolicLink()) {
        skipped.push({
          skill: skillName,
          reason: "destination is a symlink (refusing to overwrite)",
        });
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ skill: skillName, reason: "destination is not a regular file" });
        continue;
      }
      if (!options.overwrite) {
        const existingContent = await fs.readFile(destPath, "utf8").catch(() => "");
        if (!isSkillctlExportedFileFor(existingContent, skillName)) {
          skipped.push({
            skill: skillName,
            reason: "existing non-skillctl file (pass --overwrite to replace)",
          });
          continue;
        }
      }
    } catch {
      // File does not exist yet — safe to create
    }

    if (!options.dryRun) {
      await fs.mkdir(outDir, { recursive: true });
      await writeFileAtomic(destPath, rendered.content);
    }

    exported.push({
      skill: skillName,
      path: destPath,
      bytes: Buffer.byteLength(rendered.content, "utf8"),
    });
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          format,
          outDir,
          dryRun: Boolean(options.dryRun),
          exported,
          skipped,
        },
        null,
        2,
      ),
    );
    if (exported.length === 0 && skipped.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  console.log(
    sectionHeader(
      `${options.dryRun ? "Dry-run export" : "Exported"} (${format})`,
      `${exported.length} file(s) → ${outDir}`,
    ),
  );

  for (const item of exported) {
    console.log(
      `  ${icons.ok} ${pc.green(sanitizeTerminalText(item.skill))} → ${pc.cyan(sanitizeTerminalText(item.path))} ${pc.dim(`(${item.bytes} B)`)}`,
    );
  }
  for (const s of skipped) {
    console.log(
      `  ${badge("SKIP", "yellow")} ${pc.yellow(sanitizeTerminalText(s.skill))}: ${sanitizeTerminalText(s.reason)}`,
    );
  }
  if (exported.length === 0 && skipped.length > 0) {
    process.exitCode = 1;
  }
  console.log("");
}
