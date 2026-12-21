import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import YAML from "yaml";
import { loadConfig } from "../config.js";
import {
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
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { icons, sanitizeTerminalText, sectionHeader } from "../ui.js";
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
  dryRun?: boolean;
  dir?: string;
  json?: boolean;
}

export function parseMarkdownSections(content: string): ParsedMarkdownSection[] {
  const lines = content.split(/\r?\n/);
  const headers: Array<{ heading: string; level: number; lineIdx: number }> = [];
  let inFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    if (!inFence) {
      if (trimmed.startsWith("```")) {
        inFence = "```";
        continue;
      }
      if (trimmed.startsWith("~~~")) {
        inFence = "~~~";
        continue;
      }
      const match = line.match(/^(#{2,3})\s+(.+)$/);
      if (match) {
        headers.push({
          level: match[1]!.length,
          heading: match[2]!.replace(/\s+#+$/, "").trim(),
          lineIdx: i,
        });
      }
    } else if (trimmed.startsWith(inFence)) {
      inFence = null;
    }
  }

  const sections: ParsedMarkdownSection[] = [];
  for (let idx = 0; idx < headers.length; idx++) {
    const curr = headers[idx]!;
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
    .slice(0, MAX_SKILL_NAME_LENGTH);
}

export async function runExtractCommand(
  fileArg: string,
  options: ExtractCommandOptions = {},
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const resolvedProjectDir = path.resolve(projectDir);
  const targetFile = path.isAbsolute(fileArg)
    ? path.resolve(fileArg)
    : path.resolve(resolvedProjectDir, fileArg);

  // Prevent accidentally reading outside the project when passed a relative traversal path
  if (
    !path.isAbsolute(fileArg) &&
    targetFile !== resolvedProjectDir &&
    !targetFile.startsWith(resolvedProjectDir + path.sep)
  ) {
    console.error(
      pc.red(`Refusing to extract from path outside project: "${sanitizeTerminalText(fileArg)}".`),
    );
    process.exitCode = 1;
    return;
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
    chosenSection =
      sections.find((s) => s.heading.toLowerCase() === needle) ??
      sections.find((s) => s.heading.toLowerCase().includes(needle));
    if (!chosenSection) {
      console.error(
        pc.red(
          `Section "${sanitizeTerminalText(options.section)}" not found in ${path.basename(targetFile)}.`,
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
  } else if (!options.json && process.stdout.isTTY && process.stdin.isTTY) {
    const selected = await p.select({
      message: `Select a section from ${path.basename(targetFile)} to extract into a skill:`,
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
        `Specify --section "<heading>" when running non-interactively. Available: ${sections.map((s) => s.heading).join(", ")}`,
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

  const frontmatter = YAML.stringify({
    name: skillName,
    description,
  }).trimEnd();
  const skillMdContent = `---\n${frontmatter}\n---\n\n# ${chosenSection.heading}\n\n${chosenSection.body}\n`;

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
  ].join("\n");

  if (!options.dryRun) {
    await ensureLibraryScaffold(config.libraryPath);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(skillMdPath, skillMdContent, "utf8");

    const index = await loadLibraryIndex(config.libraryPath);
    index.skills[skillName] = { ...(index.skills[skillName] ?? {}) };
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
          attachedToProject: options.copy
            ? "copy"
            : options.link
              ? "link"
              : null,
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
