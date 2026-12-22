import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { createSkillBackup } from "../backups.js";
import { loadConfig } from "../config.js";
import {
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import { pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isSafeSkillSegment,
  resolveSafeChildPath,
  writeFileAtomic,
} from "../paths.js";
import {
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";
import {
  parseMarkdownSections,
  type ParsedMarkdownSection,
} from "./extract.js";

export interface SplitCommandOptions {
  section?: string | string[];
  dryRun?: boolean;
  json?: boolean;
}

export interface SplitSectionPlan {
  heading: string;
  startLine: number;
  endLine: number;
  relPath: string;
  fileName: string;
  tokens: number;
  lines: number;
  content: string;
}

const ALREADY_SPLIT_BODY_RE =
  /^See \[references\/[^\]]+\]\(references\/[^)]+\)\.?$/;

function isAlreadySplitSection(section: ParsedMarkdownSection): boolean {
  return ALREADY_SPLIT_BODY_RE.test(section.body.trim());
}

function countBodyLines(markdown: string): number {
  const lines = markdown.split(/\r?\n/);
  let startIdx = 0;
  if (lines[0]?.replace(/^\uFEFF/, "").trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        startIdx = i + 1;
        break;
      }
    }
  }
  const trimmedBody = lines.slice(startIdx).join("\n").trim();
  return trimmedBody ? trimmedBody.split(/\r?\n/).length : 0;
}
function toReferenceSlug(heading: string): string {
  const base = heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return base || "section";
}

async function allocateUniqueRefFileName(
  referencesDir: string,
  baseSlug: string,
  reserved: Set<string>,
): Promise<string> {
  const tryName = async (slug: string): Promise<string | null> => {
    const fileName = `${slug}.md`;
    if (!isSafeSkillSegment(fileName)) return null;
    if (reserved.has(fileName.toLowerCase())) return null;
    const candidate = resolveSafeChildPath(referencesDir, fileName);
    if (await pathExists(candidate)) return null;
    reserved.add(fileName.toLowerCase());
    return fileName;
  };

  const primary = await tryName(baseSlug);
  if (primary) return primary;

  for (let i = 2; i <= 999; i++) {
    const next = await tryName(`${baseSlug}-${i}`);
    if (next) return next;
  }
  throw new Error(`Could not allocate unique reference filename for "${baseSlug}".`);
}

export async function runSplitCommand(
  skillArg?: string,
  options: SplitCommandOptions = {},
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const config = await loadConfig();
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);

  const fail = (msg: string): void => {
    if (options.json) {
      console.log(JSON.stringify({ split: false, dryRun, error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
  };

  let skillName = skillArg?.trim();
  if (!skillName) {
    if (!options.json && isInteractiveTty()) {
      const skills = await listLibrarySkills(config.libraryPath, privateLibraryDir);
      if (skills.length === 0) {
        fail("No skills found in your library.");
        return;
      }
      const sorted = [...skills].sort(
        (a, b) => (b.bodyLines ?? 0) - (a.bodyLines ?? 0),
      );
      const chosen = await p.select({
        message: "Select a skill to split sections into references/:",
        options: sorted.map((s) => ({
          value: s.name,
          label: sanitizeTerminalText(s.name),
          hint: `${s.bodyLines ?? 0} lines · ~${s.estimatedTokens ?? 0} tokens${s.isPrivate ? " · private" : ""}`,
        })),
      });
      if (p.isCancel(chosen)) {
        p.cancel("Cancelled.");
        return;
      }
      skillName = String(chosen);
    } else {
      fail('Specify a skill name: `skillctl split <skill> --section "<heading>"`.');
      return;
    }
  }

  if (!isSafeSkillSegment(skillName)) {
    fail(`Invalid skill name "${sanitizeTerminalText(skillName)}".`);
    return;
  }

  const privDir = resolveSafeChildPath(privateLibraryDir, skillName);
  const pubDir = resolveSafeChildPath(librarySkillsDir, skillName);
  const isPrivate = await pathExists(privDir);
  const skillDir = isPrivate ? privDir : pubDir;

  if (!(await pathExists(skillDir))) {
    fail(`Skill "${sanitizeTerminalText(skillName)}" not found in library.`);
    return;
  }

  const dirStat = await fs.lstat(skillDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    fail(
      `Refusing to split symlinked or non-directory skill "${sanitizeTerminalText(skillName)}".`,
    );
    return;
  }

  const beforeInfo = await inspectSkillDir(skillDir);
  const skillMdPath = beforeInfo.skillMdPath;
  let content: string;
  try {
    const mdStat = await fs.lstat(skillMdPath);
    if (mdStat.isSymbolicLink()) {
      fail(
        `Refusing to split skill "${sanitizeTerminalText(skillName)}" because SKILL.md is a symlink.`,
      );
      return;
    }
    content = await fs.readFile(skillMdPath, "utf8");
  } catch {
    fail(`SKILL.md not found in "${sanitizeTerminalText(skillName)}".`);
    return;
  }

  const h2Sections = parseMarkdownSections(content).filter(
    (s) => s.level === 2 && s.body.length > 0 && !isAlreadySplitSection(s),
  );
  if (h2Sections.length === 0) {
    fail(
      `No splittable ## sections found in ${sanitizeTerminalText(skillName)}/SKILL.md.`,
    );
    return;
  }

  const requestedSections = Array.isArray(options.section)
    ? options.section.map((s) => s.trim()).filter(Boolean)
    : options.section
      ? [options.section.trim()].filter(Boolean)
      : [];

  let chosenSections: ParsedMarkdownSection[] = [];
  if (requestedSections.length > 0) {
    const pickedByStart = new Map<number, ParsedMarkdownSection>();
    for (const needleRaw of requestedSections) {
      const needle = needleRaw.toLowerCase();
      const exact = h2Sections.filter((s) => s.heading.toLowerCase() === needle);
      const matches =
        exact.length > 0
          ? exact
          : h2Sections.filter((s) => s.heading.toLowerCase().includes(needle));
      if (matches.length === 0) {
        fail(
          `Section "${sanitizeTerminalText(needleRaw)}" not found in ${sanitizeTerminalText(skillName)}/SKILL.md. Available ## sections: ${h2Sections.map((s) => `"${sanitizeTerminalText(s.heading)}"`).join(", ")}`,
        );
        return;
      }
      const picked = matches[0]!;
      pickedByStart.set(picked.startLine, picked);
    }
    chosenSections = [...pickedByStart.values()].sort(
      (a, b) => a.startLine - b.startLine,
    );
  } else if (!options.json && isInteractiveTty()) {
    const selected = await p.multiselect({
      message: `Select ## section(s) from ${sanitizeTerminalText(skillName)}/SKILL.md to move into references/:`,
      options: h2Sections.map((s, idx) => ({
        value: idx,
        label: `## ${sanitizeTerminalText(s.heading)}`,
        hint: `~${s.tokens} tokens · ${s.endLine - s.startLine} lines`,
      })),
      required: true,
    });
    if (p.isCancel(selected)) {
      p.cancel("Cancelled.");
      return;
    }
    chosenSections = (selected as number[])
      .map((idx) => h2Sections[idx]!)
      .sort((a, b) => a.startLine - b.startLine);
  } else {
    fail(
      `Specify --section "<heading>" when running non-interactively. Available ## sections: ${h2Sections.map((s) => `"${sanitizeTerminalText(s.heading)}"`).join(", ")}`,
    );
    return;
  }

  if (chosenSections.length === 0) {
    fail("No sections selected to split.");
    return;
  }

  const referencesDir = resolveSafeChildPath(skillDir, "references");
  try {
    const refDirStat = await fs.lstat(referencesDir);
    if (refDirStat.isSymbolicLink() || !refDirStat.isDirectory()) {
      fail(
        `Refusing to write into non-directory or symlinked references/ in "${sanitizeTerminalText(skillName)}".`,
      );
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const reserved = new Set<string>();
  const plans: SplitSectionPlan[] = [];

  for (const sec of chosenSections) {
    const slug = toReferenceSlug(sec.heading);
    const fileName = await allocateUniqueRefFileName(referencesDir, slug, reserved);
    const relPath = `references/${fileName}`;
    plans.push({
      heading: sec.heading,
      startLine: sec.startLine,
      endLine: sec.endLine,
      relPath,
      fileName,
      tokens: sec.tokens,
      lines: sec.endLine - sec.startLine,
      content: `# ${sec.heading}${eol}${eol}${sec.body.replace(/\r?\n/g, eol)}${eol}`,
    });
  }

  // Rebuild SKILL.md replacing each chosen section with a relative link to references/<slug>.md
  const origLines = content.split(/\r?\n/);
  const hadTrailingNewline = content.endsWith("\n");
  const nextLines: string[] = [];
  let cursor = 0;
  for (const plan of plans) {
    nextLines.push(...origLines.slice(cursor, plan.startLine));
    const headingLine = origLines[plan.startLine]!;
    nextLines.push(headingLine);
    nextLines.push("");
    nextLines.push(`See [${plan.relPath}](${plan.relPath}).`);
    if (plan.endLine < origLines.length) {
      nextLines.push("");
    }
    cursor = plan.endLine;
  }
  nextLines.push(...origLines.slice(cursor));
  let updatedSkillMd = nextLines.join(eol);
  if (hadTrailingNewline && !updatedSkillMd.endsWith(eol)) {
    updatedSkillMd += eol;
  }

  let backupId: string | undefined;
  let afterInfo = beforeInfo;

  if (!dryRun) {
    const index = await loadLibraryIndex(config.libraryPath);
    const backup = await createSkillBackup(skillDir, {
      skill: skillName,
      reason: "split",
      isPrivate,
      commit: index.skills[skillName]?.commit,
      source: index.skills[skillName]?.source,
    });
    backupId = backup?.id;

    await fs.mkdir(referencesDir, { recursive: true });
    for (const plan of plans) {
      const refPath = resolveSafeChildPath(referencesDir, plan.fileName);
      await writeFileAtomic(refPath, plan.content);
    }
    await writeFileAtomic(skillMdPath, updatedSkillMd);
    afterInfo = await inspectSkillDir(skillDir);
  }

  const estimatedAfterLines = dryRun
    ? countBodyLines(updatedSkillMd)
    : (afterInfo.bodyLines ?? 0);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          split: !dryRun,
          dryRun,
          skill: skillName,
          skillDir,
          ...(backupId ? { backupId } : {}),
          beforeBodyLines: beforeInfo.bodyLines ?? 0,
          afterBodyLines: estimatedAfterLines,
          sections: plans.map(({ content: _c, ...rest }) => rest),
          validationIssues: dryRun ? [] : afterInfo.issues,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (dryRun) {
    console.log(
      sectionHeader(`Dry Run: Split ${sanitizeTerminalText(skillName)}`),
    );
    for (const plan of plans) {
      console.log(
        `  ${pc.cyan("→")} ## ${sanitizeTerminalText(plan.heading)} ${pc.dim(`→ ${plan.relPath} (~${plan.tokens} tokens, ${plan.lines} lines)`)}`,
      );
    }
    console.log(
      pc.dim(
        `\nBody lines: ${beforeInfo.bodyLines ?? 0} → ~${estimatedAfterLines}. Re-run without --dry-run to apply.`,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} Split ${plans.length} section(s) from ${pc.bold(sanitizeTerminalText(skillName))} into ${pc.cyan("references/")}`,
  );
  for (const plan of plans) {
    console.log(
      `  ${pc.cyan("•")} ## ${sanitizeTerminalText(plan.heading)} → ${pc.bold(plan.relPath)} ${pc.dim(`(~${plan.tokens} tokens)`)}`,
    );
  }
  console.log(
    pc.dim(
      `  SKILL.md body lines: ${beforeInfo.bodyLines ?? 0} → ${afterInfo.bodyLines ?? 0}`,
    ),
  );
  if (backupId) {
    console.log(
      pc.dim(
        `  Snapshot saved: ${backupId} (undo with \`skillctl rollback ${sanitizeTerminalText(skillName)}\`).`,
      ),
    );
  }
  if (afterInfo.issues.length > 0) {
    console.log(pc.yellow(`  Validation notes (${afterInfo.issues.length}):`));
    for (const issue of afterInfo.issues) {
      console.log(`    ${icons.warn} ${sanitizeTerminalText(issue.message)}`);
    }
  }
}
