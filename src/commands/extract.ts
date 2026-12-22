import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import YAML from "yaml";
import { auditSkillDir, extractBlockedReasons } from "../audit.js";
import { createSkillBackup } from "../backups.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  computeDirHash,
  ensureLibraryScaffold,
  estimateTokens,
  isValidSkillName,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  saveLibraryIndex,
} from "../library.js";
import { pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isPathInside,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";
import { runProjectAddCommand } from "./project.js";

export interface ParsedMarkdownSection {
  heading: string;
  level: number;
  startLine: number; // 0-based inclusive
  endLine: number; // 0-based exclusive
  body: string;
  tokens: number;
}

export interface ExtractCommandOptions {
  section?: string;
  name?: string;
  description?: string;
  replace?: boolean;
  link?: boolean;
  copy?: boolean;
  overwrite?: boolean;
  allowUnsafe?: boolean;
  dryRun?: boolean;
  dir?: string;
  json?: boolean;
}

export function parseMarkdownSections(content: string): ParsedMarkdownSection[] {
  const lines = content.split(/\r?\n/);
  const headers: Array<{ heading: string; level: number; lineIdx: number }> = [];
  let inFence: { char: "`" | "~"; len: number } | null = null;
  let inHtmlComment = false;

  // Skip leading YAML frontmatter (`---` ... `---` / `...`) only if it contains a YAML key
  let startIdx = 0;
  if (lines[0]?.replace(/^\uFEFF/, "").trim() === "---") {
    let hasYamlKey = false;
    for (let j = 1; j < lines.length; j++) {
      const trimmed = lines[j]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        if (hasYamlKey) {
          startIdx = j + 1;
        }
        break;
      }
      if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
        hasYamlKey = true;
      }
    }
  }

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      if (inHtmlComment) {
        if (line.includes("-->")) inHtmlComment = false;
        continue;
      }
      if (line.trimStart().startsWith("<!--")) {
        if (!line.includes("-->")) inHtmlComment = true;
        continue;
      }
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? "";
        const char = marker[0] as "`" | "~";
        // CommonMark: backtick fence info strings cannot contain backticks (also avoids inline ```code```)
        if (char === "~" || !info.includes("`")) {
          inFence = { char, len: marker.length };
          continue;
        }
      }
      // Track all H1..H6 headings so higher-level headings (e.g. H1) properly terminate H2/H3 sections
      const match = line.match(/^(#{1,6})\s+(.+)$/);
      if (match) {
        const heading = match[2]!.replace(/\s+#+\s*$/, "").trim();
        if (heading) {
          headers.push({
            level: match[1]!.length,
            heading,
            lineIdx: i,
          });
        }
      }
    } else {
      const closeRe = new RegExp(
        `^ {0,3}${inFence.char}{${inFence.len},}\\s*$`,
      );
      if (closeRe.test(line)) {
        inFence = null;
      }
    }
  }

  const sections: ParsedMarkdownSection[] = [];
  for (let idx = 0; idx < headers.length; idx++) {
    const curr = headers[idx]!;
    if (curr.level !== 2 && curr.level !== 3) continue;
    // Section ends at the next heading of equal or higher level (smaller or equal `#` count)
    let endLine = lines.length;
    for (let next = idx + 1; next < headers.length; next++) {
      if (headers[next]!.level <= curr.level) {
        endLine = headers[next]!.lineIdx;
        break;
      }
    }
    const body = lines.slice(curr.lineIdx + 1, endLine).join("\n").trim();
    sections.push({
      heading: curr.heading,
      level: curr.level,
      startLine: curr.lineIdx,
      endLine,
      body,
      tokens: estimateTokens(body.length),
    });
  }

  return sections;
}

function toSkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SKILL_NAME_LENGTH)
    .replace(/-+$/, "");
}

export async function runExtractCommand(
  fileArg: string,
  options: ExtractCommandOptions = {},
): Promise<void> {
  if (options.link && options.copy) {
    console.error(pc.red("Cannot combine --link with --copy on `skillctl extract`."));
    process.exitCode = 1;
    return;
  }
  const projectDir = await resolveProjectDir(options.dir);
  const resolvedProjectDir = path.resolve(projectDir);
  const targetFile = path.isAbsolute(fileArg)
    ? path.resolve(fileArg)
    : path.resolve(resolvedProjectDir, fileArg);

  // Prevent accidentally reading/overwriting outside the project via traversal or symlinks
  if (!path.isAbsolute(fileArg)) {
    if (
      !pathsEqual(targetFile, resolvedProjectDir) &&
      !isPathInside(targetFile, resolvedProjectDir)
    ) {
      console.error(
        pc.red(`Refusing to extract from path outside project: "${sanitizeTerminalText(fileArg)}".`),
      );
      process.exitCode = 1;
      return;
    }
    try {
      const [realProject, realTarget] = await Promise.all([
        fs.realpath(resolvedProjectDir),
        fs.realpath(targetFile),
      ]);
      if (
        !pathsEqual(realTarget, realProject) &&
        !isPathInside(realTarget, realProject)
      ) {
        console.error(
          pc.red(
            `Refusing to extract from symlink resolving outside project: "${sanitizeTerminalText(fileArg)}".`,
          ),
        );
        process.exitCode = 1;
        return;
      }
    } catch {
      // Missing file handled cleanly below
    }
  }

  let content: string;
  try {
    content = await fs.readFile(targetFile, "utf8");
  } catch {
    console.error(
      pc.red(`File not found or unreadable: ${sanitizeTerminalText(targetFile)}`),
    );
    process.exitCode = 1;
    return;
  }

  const sections = parseMarkdownSections(content).filter((s) => s.body.length > 0);
  if (sections.length === 0) {
    console.error(
      pc.red(
        `No non-empty ## or ### sections found in ${sanitizeTerminalText(path.basename(targetFile))}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let chosenSection: ParsedMarkdownSection | undefined;
  if (options.section) {
    const needle = options.section.trim().toLowerCase();
    const exactMatches = sections.filter((s) => s.heading.toLowerCase() === needle);
    const partialMatches =
      exactMatches.length > 0
        ? exactMatches
        : sections.filter((s) => s.heading.toLowerCase().includes(needle));
    chosenSection = partialMatches[0];
    if (partialMatches.length > 1 && !options.json) {
      console.error(
        pc.yellow(
          `Note: ${partialMatches.length} sections matched "${sanitizeTerminalText(options.section)}"; extracting the first match ("${sanitizeTerminalText(chosenSection!.heading)}" at line ${chosenSection!.startLine + 1}).`,
        ),
      );
    }
    if (!chosenSection) {
      console.error(
        pc.red(
          `Section "${sanitizeTerminalText(options.section)}" not found in ${sanitizeTerminalText(path.basename(targetFile))}.`,
        ),
      );
      console.error(
        pc.dim(
          `Available sections: ${sections.map((s) => `"${sanitizeTerminalText(s.heading)}"`).join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  } else if (!options.json && isInteractiveTty()) {
    const selected = await p.select({
      message: `Select a section from ${sanitizeTerminalText(path.basename(targetFile))} to extract into a skill:`,
      options: sections.map((s, idx) => ({
        value: idx,
        label: `${"#".repeat(s.level)} ${sanitizeTerminalText(s.heading)}`,
        hint: `~${s.tokens} tokens`,
      })),
    });
    if (p.isCancel(selected)) {
      p.cancel("Cancelled.");
      return;
    }
    chosenSection = sections[Number(selected)];
  } else {
    console.error(
      pc.red(
        `Specify --section "<heading>" when running non-interactively. Available: ${sections.map((s) => sanitizeTerminalText(s.heading)).join(", ")}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  if (!chosenSection) return;

  const skillName = options.name?.trim() || toSkillName(chosenSection.heading);
  if (!isValidSkillName(skillName) || skillName.length > MAX_SKILL_NAME_LENGTH) {
    console.error(
      pc.red(
        `Invalid skill name "${sanitizeTerminalText(skillName)}". Pass --name <kebab-case-name> (<= ${MAX_SKILL_NAME_LENGTH} chars).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const description =
    options.description?.trim() ||
    `Provides ${chosenSection.heading} workflow instructions extracted from ${path.basename(targetFile)}. Use when working on ${chosenSection.heading.toLowerCase()}.`;

  const config = await loadConfig();
  const skillDir = resolveSafeChildPath(
    getLibrarySkillsDir(config.libraryPath),
    skillName,
  );
  const privateSkillDir = resolveSafeChildPath(
    getPrivateLibraryPath(config),
    skillName,
  );
  const skillMdPath = path.join(skillDir, "SKILL.md");

  if (!options.dryRun && !options.overwrite && (await pathExists(skillDir))) {
    console.error(
      pc.red(
        `Skill "${skillName}" already exists in library (${skillDir}). Pass --overwrite or a different --name.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  if (!options.dryRun && (await pathExists(privateSkillDir))) {
    console.error(
      pc.red(
        `Skill "${skillName}" already exists in private-skills/ (${privateSkillDir}) and would shadow the extracted skill. Pass a different --name.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const frontmatter = YAML.stringify({
    name: skillName,
    description,
  }).trimEnd();
  const skillMdContent = `---\n${frontmatter}\n---\n\n# ${chosenSection.heading}\n\n${chosenSection.body}\n`;

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const headingLine = lines[chosenSection.startLine]!;
  const pointerBlock = [
    headingLine,
    "",
    `See skill \`${skillName}\` (managed via \`skillctl\`).`,
    "",
  ];
  const updatedSourceContent = [
    ...lines.slice(0, chosenSection.startLine),
    ...pointerBlock,
    ...lines.slice(chosenSection.endLine),
  ].join(eol);

  if (!options.dryRun) {
    // Audit extracted markdown in a temp dir before writing into the central library
    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-extract-"));
    try {
      await fs.writeFile(path.join(stageDir, "SKILL.md"), skillMdContent, "utf8");
      const audit = await auditSkillDir(stageDir, skillName);
      if (audit.criticalCount > 0 && !options.allowUnsafe) {
        console.error(
          `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked extracting "${sanitizeTerminalText(skillName)}" from ${sanitizeTerminalText(path.basename(targetFile))}:`)}`,
        );
        for (const r of extractBlockedReasons(audit)) {
          console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
          if (r.snippet) {
            console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
          }
        }
        console.error(
          pc.dim("  Review the extracted section, or pass --allow-unsafe to override."),
        );
        process.exitCode = 1;
        return;
      }
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true });
    }

    await ensureLibraryScaffold(config.libraryPath);
    const index = await loadLibraryIndex(config.libraryPath);
    // Guard against following symlinks on --overwrite, and snapshot existing real directory
    let existingSkillDirStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try {
      existingSkillDirStat = await fs.lstat(skillDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    if (existingSkillDirStat?.isSymbolicLink()) {
      await fs.unlink(skillDir);
    } else if (existingSkillDirStat?.isDirectory()) {
      await createSkillBackup(skillDir, {
        skill: skillName,
        reason: "extract",
        isPrivate: false,
        commit: index.skills[skillName]?.commit,
        source: index.skills[skillName]?.source,
      });
    }
    await fs.mkdir(skillDir, { recursive: true });
    try {
      const mdStat = await fs.lstat(skillMdPath);
      if (mdStat.isSymbolicLink()) {
        await fs.unlink(skillMdPath);
      }
    } catch {
      // does not exist
    }
    await fs.writeFile(skillMdPath, skillMdContent, "utf8");

    const prevEntry = index.skills[skillName] ?? {};
    if (prevEntry.hash) {
      const updatedHash = await computeDirHash(skillDir);
      index.skills[skillName] = { ...prevEntry, hash: updatedHash };
    } else {
      index.skills[skillName] = { ...prevEntry };
    }
    await saveLibraryIndex(config.libraryPath, index);

    if (options.replace) {
      await fs.writeFile(targetFile, updatedSourceContent, "utf8");
    }

    if (options.link || options.copy) {
      await runProjectAddCommand([skillName], {
        dir: projectDir,
        quiet: Boolean(options.json),
        ...(options.copy ? { copy: true } : { link: true }),
      });
    }
  }

  let attachedMode: "copy" | "link" | null = null;
  if (!options.dryRun && (options.link || options.copy)) {
    const afterAdd = await loadMergedProjectManifest(projectDir);
    const addedEntry = afterAdd.merged?.skills[skillName];
    if (addedEntry) {
      attachedMode = addedEntry.mode;
    }
  } else if (options.dryRun && (options.link || options.copy)) {
    attachedMode = options.copy ? "copy" : "link";
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: Boolean(options.dryRun),
          sourceFile: targetFile,
          section: chosenSection.heading,
          savedTokens: chosenSection.tokens,
          skill: skillName,
          skillMdPath,
          replacedInSource: Boolean(options.replace && !options.dryRun),
          attachedToProject: attachedMode,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    sectionHeader(
      options.dryRun ? "skillctl extract (dry-run)" : "skillctl extract",
      `${path.basename(targetFile)} → ${skillName}`,
    ),
  );
  console.log(
    `  ${icons.ok} ${pc.green(`${options.dryRun ? "Would extract" : "Extracted"} "${sanitizeTerminalText(chosenSection.heading)}" (~${chosenSection.tokens} tokens) → ${skillMdPath}`)}`,
  );
  if (options.replace) {
    console.log(
      `  ${icons.ok} ${pc.dim(`${options.dryRun ? "Would replace" : "Replaced"} section in ${path.basename(targetFile)} with a concise pointer.`)}`,
    );
  }
  if (!options.link && !options.copy) {
    console.log(
      `  ${pc.dim(`Tip: attach to this project with \`skillctl add ${skillName}\` (or pass --link / --copy).`)}`,
    );
  }
  console.log("");
}
