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

const MAX_MATCH_ITEM_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

function parseValidatedMatchList(
  raw: string,
  kind: "deps" | "files",
): { items: string[]; error?: string } {
  const items = [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (items.length === 0) {
    return {
      items: [],
      error: `--${kind} cannot be empty. Use --clear-match / --clear to remove match rules.`,
    };
  }
  for (const item of items) {
    if (item.length > MAX_MATCH_ITEM_LENGTH) {
      return {
        items: [],
        error: `Invalid --${kind} entry "${sanitizeTerminalText(item.slice(0, 40))}…" (exceeds ${MAX_MATCH_ITEM_LENGTH} chars).`,
      };
    }
    if (CONTROL_CHAR_RE.test(item)) {
      return {
        items: [],
        error: `Invalid --${kind} entry: control characters are not allowed.`,
      };
    }
    if (kind === "deps" && /\s/.test(item)) {
      return {
        items: [],
        error: `Invalid --deps entry "${sanitizeTerminalText(item)}": dependency names cannot contain whitespace.`,
      };
    }
    if (
      kind === "files" &&
      (item.startsWith("/") ||
        item.startsWith("\\") ||
        item.split(/[\\/]/).includes(".."))
    ) {
      return {
        items: [],
        error: `Invalid --files pattern "${sanitizeTerminalText(item)}": must be a relative path/glob without ".." or leading slash.`,
      };
    }
  }
  return { items };
}

export async function runGroupListCommand(
  options: { json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const groups = Object.entries(index.groups ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          count: groups.length,
          groups: groups.map(([name, skills]) => ({
            name,
            skills,
            match:
              index.groupMatch && Object.hasOwn(index.groupMatch, name)
                ? index.groupMatch[name] ?? null
                : null,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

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
    const rule =
      index.groupMatch && Object.hasOwn(index.groupMatch, groupName)
        ? index.groupMatch[groupName]
        : undefined;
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
  options: { deps?: string; files?: string; clearMatch?: boolean } = {},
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

  const hasMatchMutation =
    options.deps !== undefined ||
    options.files !== undefined ||
    Boolean(options.clearMatch);

  if (
    options.clearMatch &&
    (options.deps !== undefined || options.files !== undefined)
  ) {
    console.error(
      pc.red("Cannot combine --clear-match with --deps or --files."),
    );
    process.exitCode = 1;
    return;
  }

  let parsedDeps: string[] | undefined;
  let parsedFiles: string[] | undefined;
  if (options.deps !== undefined) {
    const res = parseValidatedMatchList(options.deps, "deps");
    if (res.error) {
      console.error(pc.red(res.error));
      process.exitCode = 1;
      return;
    }
    parsedDeps = res.items;
  }
  if (options.files !== undefined) {
    const res = parseValidatedMatchList(options.files, "files");
    if (res.error) {
      console.error(pc.red(res.error));
      process.exitCode = 1;
      return;
    }
    parsedFiles = res.items;
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const available = new Set(librarySkills.map((s) => s.name));
  const existingMembers = getGroupMembers(index.groups, groupName);
  const currentMembers = new Set(existingMembers ?? []);

  let targets = skillNames;
  if (targets.length === 0 && !(existingMembers && hasMatchMutation)) {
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
      if (!existingMembers || !hasMatchMutation) {
        console.log(
          pc.yellow(
            existingMembers
              ? `All library skills are already in @${groupName}.`
              : "No skills in library to add to the new group.",
          ),
        );
        if (!existingMembers) process.exitCode = 1;
        return;
      }
    } else {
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
  index.groups[groupName] = [
    ...new Set([...(existingMembers ?? []), ...targets]),
  ].sort();

  if (options.clearMatch) {
    if (index.groupMatch) {
      delete index.groupMatch[groupName];
      if (Object.keys(index.groupMatch).length === 0) {
        delete index.groupMatch;
      }
    }
  } else if (parsedDeps !== undefined || parsedFiles !== undefined) {
    const prevRule =
      index.groupMatch && Object.hasOwn(index.groupMatch, groupName)
        ? index.groupMatch[groupName]
        : undefined;
    const nextDeps = parsedDeps ?? prevRule?.deps ?? [];
    const nextFiles = parsedFiles ?? prevRule?.files ?? [];

    if (nextDeps.length === 0 && nextFiles.length === 0) {
      if (index.groupMatch) {
        delete index.groupMatch[groupName];
        if (Object.keys(index.groupMatch).length === 0) {
          delete index.groupMatch;
        }
      }
    } else {
      index.groupMatch = index.groupMatch ?? {};
      index.groupMatch[groupName] = {
        ...(nextDeps.length > 0 ? { deps: nextDeps } : {}),
        ...(nextFiles.length > 0 ? { files: nextFiles } : {}),
      };
    }
  }

  await saveLibraryIndex(config.libraryPath, index);
  const savedRule =
    index.groupMatch && Object.hasOwn(index.groupMatch, groupName)
      ? index.groupMatch[groupName]
      : undefined;
  const matchParts: string[] = [];
  if (savedRule?.deps?.length) matchParts.push(`deps=${savedRule.deps.join(",")}`);
  if (savedRule?.files?.length) matchParts.push(`files=${savedRule.files.join(",")}`);
  const matchSummary =
    matchParts.length > 0
      ? ` ${pc.cyan(`[match: ${sanitizeTerminalText(matchParts.join("; "))}]`)}`
      : options.clearMatch
        ? ` ${pc.dim("[match cleared]")}`
        : "";
  console.log(
    `${icons.ok} ${pc.green(`Group @${groupName} now has ${index.groups[groupName].length} skill(s):`)} ${pc.dim(index.groups[groupName].join(", "))}${matchSummary}`,
  );
}

export async function runGroupMatchCommand(
  rawGroupName: string,
  options: {
    deps?: string;
    files?: string;
    clear?: boolean;
    clearMatch?: boolean;
    json?: boolean;
  } = {},
): Promise<void> {
  const groupName = rawGroupName.replace(/^@/, "");
  if (
    !isValidSkillName(groupName) ||
    groupName.length > MAX_SKILL_NAME_LENGTH ||
    FORBIDDEN_GROUP_NAMES.has(groupName)
  ) {
    console.error(
      pc.red(
        `Invalid group name "${sanitizeTerminalText(groupName)}". Use kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const doClear = Boolean(options.clear || options.clearMatch);
  if (doClear && (options.deps !== undefined || options.files !== undefined)) {
    console.error(
      pc.red("Cannot combine --clear / --clear-match with --deps or --files."),
    );
    process.exitCode = 1;
    return;
  }

  let parsedDeps: string[] | undefined;
  let parsedFiles: string[] | undefined;
  if (options.deps !== undefined) {
    const res = parseValidatedMatchList(options.deps, "deps");
    if (res.error) {
      console.error(pc.red(res.error));
      process.exitCode = 1;
      return;
    }
    parsedDeps = res.items;
  }
  if (options.files !== undefined) {
    const res = parseValidatedMatchList(options.files, "files");
    if (res.error) {
      console.error(pc.red(res.error));
      process.exitCode = 1;
      return;
    }
    parsedFiles = res.items;
  }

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

  const isMutation =
    doClear || parsedDeps !== undefined || parsedFiles !== undefined;

  if (doClear) {
    if (index.groupMatch) {
      delete index.groupMatch[groupName];
      if (Object.keys(index.groupMatch).length === 0) {
        delete index.groupMatch;
      }
    }
    await saveLibraryIndex(config.libraryPath, index);
  } else if (parsedDeps !== undefined || parsedFiles !== undefined) {
    const prevRule =
      index.groupMatch && Object.hasOwn(index.groupMatch, groupName)
        ? index.groupMatch[groupName]
        : undefined;
    const nextDeps = parsedDeps ?? prevRule?.deps ?? [];
    const nextFiles = parsedFiles ?? prevRule?.files ?? [];

    if (nextDeps.length === 0 && nextFiles.length === 0) {
      if (index.groupMatch) {
        delete index.groupMatch[groupName];
        if (Object.keys(index.groupMatch).length === 0) {
          delete index.groupMatch;
        }
      }
    } else {
      index.groupMatch = index.groupMatch ?? {};
      index.groupMatch[groupName] = {
        ...(nextDeps.length > 0 ? { deps: nextDeps } : {}),
        ...(nextFiles.length > 0 ? { files: nextFiles } : {}),
      };
    }
    await saveLibraryIndex(config.libraryPath, index);
  }

  const rule =
    index.groupMatch && Object.hasOwn(index.groupMatch, groupName)
      ? index.groupMatch[groupName] ?? null
      : null;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          group: groupName,
          skills: members,
          match: rule,
          updated: isMutation,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (doClear) {
    console.log(
      `${icons.ok} ${pc.green(`Cleared auto-detection match rules for @${groupName}.`)}`,
    );
    return;
  }

  const matchParts: string[] = [];
  if (rule?.deps?.length) matchParts.push(`deps=[${rule.deps.join(", ")}]`);
  if (rule?.files?.length) matchParts.push(`files=[${rule.files.join(", ")}]`);

  if (isMutation) {
    console.log(
      matchParts.length > 0
        ? `${icons.ok} ${pc.green(`Updated match rules for @${groupName}:`)} ${pc.cyan(sanitizeTerminalText(matchParts.join(" ")))}`
        : `${icons.ok} ${pc.green(`Cleared match rules for @${groupName}.`)}`,
    );
  } else if (matchParts.length > 0) {
    console.log(
      `${icons.bullet} ${pc.bold(pc.magenta(`@${groupName}`))} ${pc.cyan(sanitizeTerminalText(matchParts.join(" ")))}`,
    );
  } else {
    console.log(
      pc.dim(
        `Group @${groupName} has no match rules configured. Set with \`skillctl group match ${groupName} --deps <list> --files <list>\`.`,
      ),
    );
  }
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
