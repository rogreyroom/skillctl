import * as p from "@clack/prompts";
import pc from "picocolors";
import { loadConfig } from "../config.js";
import {
  isValidSkillName,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  saveLibraryIndex,
} from "../library.js";
import { getPrivateLibraryPath } from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  padEndVisible,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

const FORBIDDEN_GROUP_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function getGroupMembers(
  groups: Record<string, string[]> | undefined,
  groupName: string,
): string[] | undefined {
  if (!groups || FORBIDDEN_GROUP_NAMES.has(groupName)) return undefined;
  if (!Object.hasOwn(groups, groupName)) return undefined;
  const val = groups[groupName];
  return Array.isArray(val) ? val : undefined;
}

export async function runGroupListCommand(): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const groups = Object.entries(index.groups ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  console.log(sectionHeader(`Skill groups (${groups.length})`, "index.yaml"));
  if (groups.length === 0) {
    console.log(
      pc.dim(
        "  (none — create one with `skillctl group add <name> <skills...>`)\n",
      ),
    );
    return;
  }

  const nameWidth = Math.max(12, ...groups.map(([g]) => g.length + 1));
  for (const [groupName, members] of groups) {
    const label = padEndVisible(
      pc.bold(pc.magenta(`@${sanitizeTerminalText(groupName)}`)),
      nameWidth,
    );
    const rule = index.groupMatch?.[groupName];
    const matchParts: string[] = [];
    if (rule?.deps?.length) matchParts.push(`deps=${rule.deps.join(",")}`);
    if (rule?.files?.length) matchParts.push(`files=${rule.files.join(",")}`);
    const matchHint =
      matchParts.length > 0
        ? ` ${pc.cyan(`[match: ${sanitizeTerminalText(matchParts.join("; "))}]`)}`
        : "";
    console.log(
      `  ${icons.bullet} ${label} ${badge(`${members.length}`, "dim")}  ${pc.dim(members.map(sanitizeTerminalText).join(", "))}${matchHint}`,
    );
  }
  console.log("");
}

export async function runGroupAddCommand(
  rawGroupName: string,
  skillNames: string[],
): Promise<void> {
  const groupName = rawGroupName.replace(/^@/, "");
  if (
    !isValidSkillName(groupName) ||
    groupName.length > MAX_SKILL_NAME_LENGTH ||
    FORBIDDEN_GROUP_NAMES.has(groupName)
  ) {
    console.error(
      pc.red(
        `Invalid group name "${sanitizeTerminalText(groupName)}". Use kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars, e.g. "nuxt", "ui-kit").`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
  );
  const available = new Set(librarySkills.map((s) => s.name));
  const existingMembers = getGroupMembers(index.groups, groupName) ?? [];
  const currentMembers = new Set(existingMembers);

  let targets = skillNames;
  if (targets.length === 0) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          `Provide at least one skill name (\`skillctl group add ${sanitizeTerminalText(groupName)} <skill>\`) in non-interactive mode.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    const candidates = librarySkills.filter((s) => !currentMembers.has(s.name));
    if (candidates.length === 0) {
      console.log(pc.yellow(`All library skills are already in @${groupName}.`));
      return;
    }
    const chosen = await p.multiselect({
      message: `Select skills to add to @${groupName}:`,
      options: candidates.map((s) => ({
        value: s.name,
        label: s.name,
        hint: s.description ? sanitizeTerminalText(s.description) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targets = chosen as string[];
  }

  const missing = targets.filter((n) => !available.has(n));
  if (missing.length > 0) {
    console.error(
      pc.red(
        `Unknown skill(s) not in library: ${missing.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  index.groups = index.groups ?? {};
  index.groups[groupName] = [...new Set([...existingMembers, ...targets])].sort();

  await saveLibraryIndex(config.libraryPath, index);
  console.log(
    `${icons.ok} ${pc.green(`Group @${groupName} now has ${index.groups[groupName].length} skill(s):`)} ${pc.dim(index.groups[groupName].join(", "))}`,
  );
}

export async function runGroupRmCommand(
  rawGroupName: string,
  skillNames: string[],
): Promise<void> {
  const groupName = rawGroupName.replace(/^@/, "");
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const members = getGroupMembers(index.groups, groupName);

  if (!members) {
    console.error(
      pc.red(
        `Group "@${sanitizeTerminalText(groupName)}" not found in index.yaml.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  if (skillNames.length === 0) {
    delete index.groups![groupName];
    if (index.groupMatch) {
      delete index.groupMatch[groupName];
      if (Object.keys(index.groupMatch).length === 0) {
        delete index.groupMatch;
      }
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(`${icons.ok} ${pc.green(`Deleted group @${groupName}.`)}`);
    return;
  }

  const removeSet = new Set(skillNames);
  const nextMembers = members.filter((m) => !removeSet.has(m));
  if (nextMembers.length === members.length) {
    console.log(
      pc.yellow(
        `None of the specified skill(s) were in @${sanitizeTerminalText(groupName)}.`,
      ),
    );
    return;
  }
  if (nextMembers.length === 0) {
    delete index.groups![groupName];
    if (index.groupMatch) {
      delete index.groupMatch[groupName];
      if (Object.keys(index.groupMatch).length === 0) {
        delete index.groupMatch;
      }
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(
      `${icons.ok} ${pc.green(`Removed all skills and deleted empty group @${groupName}.`)}`,
    );
    return;
  }

  index.groups![groupName] = nextMembers;
  await saveLibraryIndex(config.libraryPath, index);
  console.log(
    `${icons.ok} ${pc.green(`Updated @${groupName} (${nextMembers.length} remaining):`)} ${pc.dim(nextMembers.join(", "))}`,
  );
}
