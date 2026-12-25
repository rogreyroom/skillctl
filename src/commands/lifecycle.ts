import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import YAML from "yaml";
import { createSkillBackup } from "../backups.js";
import {
  loadConfig,
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  saveConfig,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "../config.js";
import {
  computeDirHash,
  isValidSkillName,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  saveLibraryIndex,
  skipLeadingPreamble,
} from "../library.js";
import { pathExists, syncGlobal, syncProject, syncRaycast } from "../linker.js";
import {
  expandHome,
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectTempSkillsDir,
  getRaycastSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  resolveSafeChildPath,
  writeFileAtomic,
} from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText } from "../ui.js";

export interface UninstallCommandOptions {
  yes?: boolean;
  json?: boolean;
}

export interface ReferencedProjectInfo {
  projectDir: string;
  skill: string;
  scope: "repo:copy" | "repo:link" | "local:link" | "local:copy";
}

/**
 * Check whether an exact-case skill directory (or symlink) exists inside `parentDir`.
 * Uses `readdir` + `lstat` so:
 * 1) regular files like `README.md` inside `skills/` are never deleted as skills, and
 * 2) case-insensitive filesystems (APFS/NTFS) cannot delete a directory under a mismatched case
 *    while leaving orphaned metadata in `index.yaml`.
 */
async function hasExactSkillEntry(parentDir: string, skillName: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(parentDir);
    if (!entries.includes(skillName)) return false;
    const st = await fs.lstat(resolveSafeChildPath(parentDir, skillName));
    return st.isDirectory() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function runUninstallSkillCommand(
  skillNames: string[],
  options: UninstallCommandOptions = {},
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);

  const emitJson = (payload: {
    error?: string;
    wouldRemove?: string[];
    removed: string[];
    missing: string[];
    removedFromGlobal: string[];
    removedFromGroups: string[];
    removedFromRaycast: string[];
    referencedProjects: ReferencedProjectInfo[];
  }) => {
    console.log(JSON.stringify(payload, null, 2));
  };

  let rawTargets = [...new Set(skillNames.map((s) => s.trim()).filter(Boolean))];
  if (rawTargets.length === 0) {
    if (!options.json && isInteractiveTty()) {
      const librarySkills = await listLibrarySkills(config.libraryPath, privateLibraryDir);
      if (librarySkills.length === 0) {
        console.log(pc.dim("No skills in library to uninstall."));
        return;
      }
      const chosen = await p.multiselect({
        message: "Select skill(s) to uninstall from your central library:",
        options: librarySkills.map((s) => {
          const hints: string[] = [];
          if (s.isPrivate) hints.push("private-skills/");
          if (index.global.includes(s.name)) hints.push("global");
          return {
            value: s.name,
            label: sanitizeTerminalText(s.name),
            hint: hints.length > 0 ? hints.join(", ") : undefined,
          };
        }),
        required: false,
      });
      if (p.isCancel(chosen)) {
        p.cancel("Cancelled.");
        return;
      }
      rawTargets = chosen as string[];
      if (rawTargets.length === 0) {
        console.log(pc.dim("No skills selected."));
        return;
      }
    } else {
      const msg = "Specify skill name(s) to uninstall: `skillctl uninstall <skill...> --yes`";
      if (options.json) {
        emitJson({
          error: msg,
          removed: [],
          missing: [],
          removedFromGlobal: [],
          removedFromGroups: [],
          removedFromRaycast: [],
          referencedProjects: [],
        });
      } else {
        console.error(pc.red(msg));
      }
      process.exitCode = 1;
      return;
    }
  }

  // Explicitly reject @group targets on destructive uninstall to avoid accidental bulk deletion
  const groupArgs = rawTargets.filter((t) => t.startsWith("@"));
  if (groupArgs.length > 0) {
    const msg = `@group expansion is not supported by \`skillctl uninstall\` (${groupArgs.map(sanitizeTerminalText).join(", ")}). Pass individual skill names, or run \`skillctl group rm <group>\` to delete the group.`;
    if (options.json) {
      emitJson({
        error: msg,
        removed: [],
        missing: groupArgs.sort(),
        removedFromGlobal: [],
        removedFromGroups: [],
        removedFromRaycast: [],
        referencedProjects: [],
      });
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const found: Array<{
    name: string;
    pubDir: string;
    privDir: string;
    hasPub: boolean;
    hasPriv: boolean;
  }> = [];
  const missing: string[] = [];

  for (const name of rawTargets) {
    if (!isSafeSkillSegment(name)) {
      missing.push(name);
      continue;
    }
    const pubDir = resolveSafeChildPath(librarySkillsDir, name);
    const privDir = resolveSafeChildPath(privateLibraryDir, name);
    const [hasPub, hasPriv] = await Promise.all([
      hasExactSkillEntry(librarySkillsDir, name),
      hasExactSkillEntry(privateLibraryDir, name),
    ]);
    // Do not treat starter match-rule-only entries in index.yaml as installed skills
    const skillMeta = Object.hasOwn(index.skills, name) ? index.skills[name] : undefined;
    const hasActiveMetadata = Boolean(
      skillMeta?.source ||
      skillMeta?.private ||
      skillMeta?.pinned ||
      skillMeta?.commit ||
      skillMeta?.defaultMode ||
      (skillMeta?.tags && skillMeta.tags.length > 0) ||
      (skillMeta?.auditIgnore && skillMeta.auditIgnore.length > 0) ||
      (skillMeta?.doctorIgnore && skillMeta.doctorIgnore.length > 0) ||
      index.global.includes(name) ||
      config.raycast.pinned.includes(name) ||
      Object.values(index.groups ?? {}).some(
        (members) => Array.isArray(members) && members.includes(name),
      ),
    );
    if (!hasPub && !hasPriv && !hasActiveMetadata) {
      missing.push(name);
      continue;
    }
    found.push({ name, pubDir, privDir, hasPub, hasPriv });
  }

  if (found.length === 0) {
    const msg = `Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`;
    if (options.json) {
      emitJson({
        error: msg,
        removed: [],
        missing: missing.sort(),
        removedFromGlobal: [],
        removedFromGroups: [],
        removedFromRaycast: [],
        referencedProjects: [],
      });
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  // Inspect tracked projects for references (never mutate external repo --copy files)
  const foundSet = new Set(found.map((f) => f.name));
  const referencedProjects: ReferencedProjectInfo[] = [];
  for (const projectDir of config.trackedProjects) {
    let existing;
    try {
      existing = await loadMergedProjectManifest(projectDir);
    } catch {
      continue;
    }
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    for (const name of foundSet) {
      if (existing.shared && Object.hasOwn(existing.shared.skills, name)) {
        const entry = existing.shared.skills[name]!;
        referencedProjects.push({
          projectDir,
          skill: name,
          scope: entry.mode === "copy" ? "repo:copy" : "repo:link",
        });
      }
      if (existing.local && Object.hasOwn(existing.local.skills, name)) {
        const entry = existing.local.skills[name]!;
        // Skip ephemeral `skillctl try` skills stored independently in projectTempDir
        if (entry.temp && (await pathExists(resolveSafeChildPath(projectTempDir, name)))) {
          continue;
        }
        referencedProjects.push({
          projectDir,
          skill: name,
          scope: entry.mode === "copy" ? "local:copy" : "local:link",
        });
      }
    }
  }
  referencedProjects.sort(
    (a, b) =>
      a.projectDir.localeCompare(b.projectDir) ||
      a.skill.localeCompare(b.skill) ||
      a.scope.localeCompare(b.scope),
  );

  // Require confirmation unless --yes was passed
  if (!options.yes) {
    if (!options.json && isInteractiveTty()) {
      const namesPreview = found
        .map((f) => {
          const safe = sanitizeTerminalText(f.name);
          if (f.hasPub && f.hasPriv) return `${safe} (public + private)`;
          if (f.hasPriv) return `${safe} (private)`;
          if (!f.hasPub && !f.hasPriv) return `${safe} (metadata only)`;
          return safe;
        })
        .join(", ");
      const refNote =
        referencedProjects.length > 0
          ? ` (${referencedProjects.length} tracked project reference(s) exist; repo --copy files will NOT be deleted)`
          : "";
      const confirmed = await p.confirm({
        message: `Permanently delete ${found.length} skill(s) from your central library: ${namesPreview}?${refNote}`,
        initialValue: false,
      });
      if (p.isCancel(confirmed) || !confirmed) {
        p.cancel("Uninstall cancelled.");
        return;
      }
    } else {
      const msg =
        "Pass --yes to confirm removing skill(s) from your central library non-interactively.";
      if (options.json) {
        emitJson({
          error: msg,
          wouldRemove: found.map((f) => f.name).sort(),
          removed: [],
          missing: missing.sort(),
          removedFromGlobal: [],
          removedFromGroups: [],
          removedFromRaycast: [],
          referencedProjects,
        });
      } else {
        console.error(pc.red(msg));
      }
      process.exitCode = 1;
      return;
    }
  }

  // Delete skill directories; clean metadata for every skill actually removed even if a later rm fails
  const removed: string[] = [];
  let deleteError: unknown = null;
  try {
    for (const item of found) {
      if (item.hasPub) {
        await fs.rm(item.pubDir, { recursive: true, force: true });
      }
      if (item.hasPriv) {
        await fs.rm(item.privDir, { recursive: true, force: true });
      }
      removed.push(item.name);
    }
  } catch (err) {
    deleteError = err;
  }

  const removedSet = new Set(removed);
  const removedFromGlobal = index.global.filter((g) => removedSet.has(g));
  const removedFromGroups: string[] = [];
  const removedFromRaycast = config.raycast.pinned.filter((n) => removedSet.has(n));

  if (removed.length > 0) {
    let indexDirty = false;
    if (removedFromGlobal.length > 0) {
      index.global = index.global.filter((g) => !removedSet.has(g));
      indexDirty = true;
    }

    for (const name of removed) {
      if (Object.hasOwn(index.skills, name)) {
        delete index.skills[name];
        indexDirty = true;
      }
    }

    if (index.groups) {
      for (const [groupName, members] of Object.entries(index.groups)) {
        if (!Array.isArray(members)) continue;
        const next = members.filter((m) => !removedSet.has(m));
        if (next.length !== members.length) {
          removedFromGroups.push(groupName);
          indexDirty = true;
          if (next.length === 0) {
            delete index.groups[groupName];
            if (index.groupMatch) {
              delete index.groupMatch[groupName];
              if (Object.keys(index.groupMatch).length === 0) {
                delete index.groupMatch;
              }
            }
          } else {
            index.groups[groupName] = next;
          }
        }
      }
      if (Object.keys(index.groups).length === 0) {
        delete index.groups;
        delete index.groupMatch;
        indexDirty = true;
      }
    }

    if (indexDirty) {
      await saveLibraryIndex(config.libraryPath, index);
    }

    if (removedFromRaycast.length > 0) {
      config.raycast.pinned = config.raycast.pinned.filter((n) => !removedSet.has(n));
      await saveConfig(config);
    }

    // Re-sync only targets that exist or were affected, guarding against symlinked target dirs
    if (removedFromGlobal.length > 0 || (await pathExists(getGlobalAgentsSkillsDir()))) {
      try {
        await syncGlobal(config, index);
      } catch {
        // Do not abort summary/JSON output if a global target dir is unmigrated
      }
    }
    if (
      removedFromRaycast.length > 0 ||
      Boolean(config.raycast.activeProject) ||
      (await pathExists(getRaycastSkillsDir()))
    ) {
      try {
        await syncRaycast(config, index);
      } catch {
        // Do not abort summary/JSON output if Raycast target dir is unmigrated
      }
    }
  }

  if (deleteError) {
    throw deleteError;
  }

  if (options.json) {
    emitJson({
      ...(missing.length > 0
        ? {
            error: `Skill(s) not found in library: ${missing.sort().join(", ")}`,
          }
        : {}),
      removed: removed.sort(),
      missing: missing.sort(),
      removedFromGlobal: removedFromGlobal.sort(),
      removedFromGroups: removedFromGroups.sort(),
      removedFromRaycast: removedFromRaycast.sort(),
      referencedProjects,
    });
    if (missing.length > 0) process.exitCode = 1;
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`Uninstalled ${removed.length} skill(s) from central library:`)} ${removed.sort().map(sanitizeTerminalText).join(", ")}`,
  );
  if (removedFromGlobal.length > 0) {
    console.log(
      `  ${pc.dim(`Removed from global targets: ${removedFromGlobal.sort().map(sanitizeTerminalText).join(", ")}`)}`,
    );
  }
  if (removedFromGroups.length > 0) {
    console.log(
      `  ${pc.dim(
        `Cleaned @group(s): ${removedFromGroups
          .sort()
          .map((g) => `@${sanitizeTerminalText(g)}`)
          .join(", ")}`,
      )}`,
    );
  }
  if (removedFromRaycast.length > 0) {
    console.log(
      `  ${pc.dim(`Unpinned from Raycast: ${removedFromRaycast.sort().map(sanitizeTerminalText).join(", ")}`)}`,
    );
  }
  if (referencedProjects.length > 0) {
    const linkedRefs = referencedProjects.filter((r) => r.scope.endsWith(":link"));
    const copyRefs = referencedProjects.filter((r) => r.scope.endsWith(":copy"));
    if (linkedRefs.length > 0) {
      console.log(
        `  ${badge("WARN", "yellow")} ${pc.yellow(`${linkedRefs.length} tracked project link(s) still reference uninstalled skill(s). Run \`skillctl rm <skill>\` in those projects:`)}`,
      );
      for (const ref of linkedRefs) {
        console.log(
          `    ${icons.bullet} ${sanitizeTerminalText(ref.skill)} ${pc.dim(`(${ref.scope})`)} in ${pc.dim(sanitizeTerminalText(ref.projectDir))}`,
        );
      }
    }
    if (copyRefs.length > 0) {
      console.log(
        `  ${pc.dim(`Note: ${copyRefs.length} tracked project(s) have committed --copy files (left untouched): ${copyRefs.map((r) => `${sanitizeTerminalText(r.skill)} @ ${sanitizeTerminalText(r.projectDir)}`).join(", ")}`)}`,
      );
    }
  }
  if (missing.length > 0) {
    console.error(
      pc.red(`Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`),
    );
    process.exitCode = 1;
  }
}

const FORBIDDEN_SKILL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface RenameCommandOptions {
  json?: boolean;
}

/**
 * Format a skill name safely as a YAML string scalar (quoting values like
 * `123`, `true`, `false`, `null`, `0x10`, `1e5` that YAML would coerce to non-strings).
 */
function formatYamlSkillName(name: string): string {
  try {
    const parsed = YAML.parse(name);
    if (typeof parsed === "string" && parsed === name) {
      return name;
    }
  } catch {
    // fall through to quoted form
  }
  return JSON.stringify(name);
}

/**
 * Update the top-level (column-0) `name:` field inside SKILL.md YAML frontmatter
 * while preserving BOM, leading HTML comments, line endings (CRLF/LF), inline comments,
 * other YAML keys (including nested `metadata.name`), empty frontmatter, `...` closers,
 * and body text.
 */
function updateFrontmatterSkillName(content: string, newName: string): string {
  const yamlVal = formatYamlSkillName(newName);
  const preamble = skipLeadingPreamble(content);
  const hasBom = content.startsWith("\uFEFF");
  const raw = hasBom ? content.slice(1) : content;

  if (preamble.error) {
    const fallbackEol = raw.includes("\r\n") ? "\r\n" : "\n";
    return `${hasBom ? "\uFEFF" : ""}---${fallbackEol}name: ${yamlVal}${fallbackEol}---${fallbackEol}${fallbackEol}${raw}`;
  }

  const prefix = content.slice(0, preamble.offset);
  const rest = content.slice(preamble.offset);

  // Support both empty frontmatter (`---\n---`) and `---` or `...` closing delimiters
  const fmMatch = rest.match(
    /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(---|\.\.\.)(?=[ \t]*(?:\r?\n|$))/,
  );
  if (!fmMatch) {
    const fallbackEol = raw.includes("\r\n") ? "\r\n" : "\n";
    return `${hasBom ? "\uFEFF" : ""}---${fallbackEol}name: ${yamlVal}${fallbackEol}---${fallbackEol}${fallbackEol}${raw}`;
  }

  // Detect EOL from the frontmatter block itself so a stray CRLF in the body doesn't convert LF frontmatter
  const eol = fmMatch[0].includes("\r\n") ? "\r\n" : "\n";
  const fmBody = fmMatch[1];
  const closer = fmMatch[2]!;
  const afterFm = rest.slice(fmMatch[0].length);

  if (fmBody === undefined || fmBody === "") {
    return `${prefix}---${eol}name: ${yamlVal}${eol}${closer}${afterFm}`;
  }

  const fmLines = fmBody.split(/\r?\n/);
  const nameLineIdx = fmLines.findIndex((line) => /^name[ \t]*:/.test(line));
  if (nameLineIdx === -1) {
    return `${prefix}---${eol}name: ${yamlVal}${eol}${fmBody}${eol}${closer}${afterFm}`;
  }

  const origLine = fmLines[nameLineIdx]!;
  const colonIdx = origLine.indexOf(":");
  const rawRest = origLine.slice(colonIdx + 1);
  // Extract optional trailing `# comment` outside quotes on single-line scalars
  let trailingComment = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < rawRest.length; i++) {
    const ch = rawRest[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inDouble && ch === "#" && (i === 0 || /\s/.test(rawRest[i - 1]!))) {
      trailingComment = ` ${rawRest.slice(i).trimEnd()}`;
      break;
    }
  }
  const valuePart = (
    trailingComment ? rawRest.slice(0, rawRest.length - trailingComment.length) : rawRest
  ).trim();
  const isMultilineValue = valuePart === "" || /^[|>][-+]?\d*$/.test(valuePart);

  // Drop indented continuation lines belonging to a multiline `name:` value
  let endIdx = nameLineIdx + 1;
  if (isMultilineValue) {
    while (endIdx < fmLines.length) {
      const nextLine = fmLines[endIdx]!;
      if (/^[ \t]+/.test(nextLine) || nextLine.trim() === "") {
        endIdx++;
      } else {
        break;
      }
    }
  } else {
    // Plain folded multi-line scalar continuation (indented lines right after `name: foo`)
    while (endIdx < fmLines.length && /^[ \t]+\S/.test(fmLines[endIdx]!)) {
      endIdx++;
    }
  }

  const nextFmLines = [
    ...fmLines.slice(0, nameLineIdx),
    `name: ${yamlVal}${trailingComment}`,
    ...fmLines.slice(endIdx),
  ];

  return `${prefix}---${eol}${nextFmLines.join(eol)}${eol}${closer}${afterFm}`;
}

async function renameDirSafe(
  baseDir: string,
  oldDir: string,
  newDir: string,
  isCaseOnlyRename: boolean,
): Promise<void> {
  if (!isCaseOnlyRename) {
    await fs.rename(oldDir, newDir);
    return;
  }
  const tmpName = `.skillctl-rename-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDir = path.join(baseDir, tmpName);
  if (!isPathInside(tmpDir, baseDir)) {
    throw new Error("Refusing to create rename temp path outside parent directory.");
  }
  await fs.rename(oldDir, tmpDir);
  try {
    await fs.rename(tmpDir, newDir);
  } catch (err) {
    try {
      await fs.rename(tmpDir, oldDir);
    } catch {
      // best-effort rollback
    }
    throw err;
  }
}

async function rewriteSkillMdName(
  skillDir: string,
  newName: string,
): Promise<{ updated: boolean; warning?: string }> {
  for (const candidate of ["SKILL.md", "skill.md"]) {
    const filePath = path.join(skillDir, candidate);
    let st;
    try {
      st = await fs.lstat(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      return {
        updated: false,
        warning: `${candidate} is a symbolic link and was not rewritten`,
      };
    }
    if (!st.isFile()) continue;
    const content = await fs.readFile(filePath, "utf8");
    const updated = updateFrontmatterSkillName(content, newName);
    if (updated !== content) {
      await writeFileAtomic(filePath, updated);
    }
    return { updated: true };
  }
  return { updated: false, warning: "SKILL.md not found in renamed directory" };
}

export async function runRenameSkillCommand(
  rawOldName: string,
  rawNewName: string,
  options: RenameCommandOptions = {},
): Promise<void> {
  const oldName = rawOldName.trim();
  const newName = rawNewName.trim();

  const fail = (msg: string): void => {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            error: msg,
            oldName,
            newName,
            renamed: false,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
  };

  if (!oldName || !isSafeSkillSegment(oldName)) {
    fail(`Invalid source skill name "${sanitizeTerminalText(oldName)}".`);
    return;
  }
  if (
    !newName ||
    !isValidSkillName(newName) ||
    !isSafeSkillSegment(newName) ||
    newName.length > MAX_SKILL_NAME_LENGTH ||
    FORBIDDEN_SKILL_KEYS.has(newName)
  ) {
    fail(
      `Invalid target skill name "${sanitizeTerminalText(newName)}". Use kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars, e.g. "my-skill").`,
    );
    return;
  }
  if (oldName === newName) {
    fail(`Source and target skill names are identical ("${sanitizeTerminalText(oldName)}").`);
    return;
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);

  const [hasPubOld, hasPrivOld] = await Promise.all([
    hasExactSkillEntry(librarySkillsDir, oldName),
    hasExactSkillEntry(privateLibraryDir, oldName),
  ]);

  if (!hasPubOld && !hasPrivOld) {
    fail(`Skill "${sanitizeTerminalText(oldName)}" not found in library.`);
    return;
  }
  if (hasPubOld && hasPrivOld) {
    fail(
      `Skill "${sanitizeTerminalText(oldName)}" exists in both public and private libraries. Remove the duplicate copy first before renaming.`,
    );
    return;
  }

  const isPrivate = hasPrivOld;
  const baseDir = isPrivate ? privateLibraryDir : librarySkillsDir;
  const otherBaseDir = isPrivate ? librarySkillsDir : privateLibraryDir;
  const oldDir = resolveSafeChildPath(baseDir, oldName);
  const newDir = resolveSafeChildPath(baseDir, newName);

  // Refuse renaming symlinked skill entries so we never follow symlinks to mutate external repos
  try {
    const oldStat = await fs.lstat(oldDir);
    if (oldStat.isSymbolicLink()) {
      fail(
        `Refusing to rename symlinked skill "${sanitizeTerminalText(oldName)}" in ${baseDir} (rename the symlink target manually).`,
      );
      return;
    }
  } catch {
    fail(`Skill "${sanitizeTerminalText(oldName)}" could not be accessed.`);
    return;
  }

  // Collision checks across BOTH libraries (including case-only renames on Linux and cross-library shadows)
  const isCaseOnlyRename = oldName.toLowerCase() === newName.toLowerCase();
  if (await pathExists(resolveSafeChildPath(otherBaseDir, newName))) {
    fail(`A skill named "${sanitizeTerminalText(newName)}" already exists in ${otherBaseDir}.`);
    return;
  }
  if (isCaseOnlyRename) {
    if (await hasExactSkillEntry(baseDir, newName)) {
      fail(`A skill named "${sanitizeTerminalText(newName)}" already exists in your library.`);
      return;
    }
  } else if (await pathExists(newDir)) {
    fail(`A skill named "${sanitizeTerminalText(newName)}" already exists in your library.`);
    return;
  }

  // Metadata collision checks (case-insensitive for global/raycast to protect macOS/Windows targets)
  const newLower = newName.toLowerCase();
  const hasGlobalCollision = index.global.some(
    (g) => g !== oldName && g.toLowerCase() === newLower,
  );
  const hasRaycastCollision = config.raycast.pinned.some(
    (r) => r !== oldName && r.toLowerCase() === newLower,
  );
  if (hasGlobalCollision || hasRaycastCollision) {
    fail(
      `Target name "${sanitizeTerminalText(newName)}" is already referenced in global skills or Raycast pins.`,
    );
    return;
  }

  const existingNewMeta = Object.hasOwn(index.skills, newName) ? index.skills[newName] : undefined;
  const hasActiveNewMeta = Boolean(
    existingNewMeta &&
    (existingNewMeta.source ||
      existingNewMeta.private ||
      existingNewMeta.pinned ||
      existingNewMeta.commit ||
      existingNewMeta.defaultMode ||
      (existingNewMeta.tags && existingNewMeta.tags.length > 0) ||
      (existingNewMeta.auditIgnore && existingNewMeta.auditIgnore.length > 0) ||
      (existingNewMeta.doctorIgnore && existingNewMeta.doctorIgnore.length > 0)),
  );
  if (hasActiveNewMeta) {
    fail(
      `Target name "${sanitizeTerminalText(newName)}" already has active metadata in index.yaml.`,
    );
    return;
  }

  const hasGroupCollision = Object.values(index.groups ?? {}).some(
    (members) =>
      Array.isArray(members) && members.some((m) => m !== oldName && m.toLowerCase() === newLower),
  );
  if (hasGroupCollision) {
    fail(
      `Target name "${sanitizeTerminalText(newName)}" is already referenced in a @group in index.yaml.`,
    );
    return;
  }

  // Capture pre-rename library hash so we can distinguish clean vs drifted `--copy` project skills
  const preLibHash = await computeDirHash(oldDir);

  // Create pre-mutation snapshot under oldName before renaming
  await createSkillBackup(oldDir, {
    skill: oldName,
    reason: "rename",
    isPrivate,
    commit: index.skills[oldName]?.commit,
    source: index.skills[oldName]?.source,
    renamedTo: newName,
  });

  await renameDirSafe(baseDir, oldDir, newDir, isCaseOnlyRename);

  const warnings: string[] = [];
  const rewriteRes = await rewriteSkillMdName(newDir, newName);
  if (!rewriteRes.updated && rewriteRes.warning) {
    warnings.push(rewriteRes.warning);
  }
  const newLibHash = await computeDirHash(newDir);

  // Update index.yaml (skills, global, groups)
  let indexDirty = false;
  if (Object.hasOwn(index.skills, oldName)) {
    const prevEntry = index.skills[oldName]!;
    delete index.skills[oldName];
    index.skills[newName] = prevEntry.hash ? { ...prevEntry, hash: newLibHash } : prevEntry;
    indexDirty = true;
  } else if (Object.hasOwn(index.skills, newName)) {
    // Do not silently inherit unrelated starter metadata when old skill had none
    delete index.skills[newName];
    indexDirty = true;
  }

  let updatedGlobal = false;
  if (index.global.includes(oldName)) {
    index.global = [...new Set(index.global.map((g) => (g === oldName ? newName : g)))].sort();
    updatedGlobal = true;
    indexDirty = true;
  }

  const updatedGroups: string[] = [];
  if (index.groups) {
    for (const [groupName, members] of Object.entries(index.groups)) {
      if (!Array.isArray(members) || !members.includes(oldName)) continue;
      index.groups[groupName] = [
        ...new Set(members.map((m) => (m === oldName ? newName : m))),
      ].sort();
      updatedGroups.push(groupName);
      indexDirty = true;
    }
  }

  if (indexDirty) {
    await saveLibraryIndex(config.libraryPath, index);
  }

  // Update config.raycast.pinned
  let updatedRaycast = false;
  if (config.raycast.pinned.includes(oldName)) {
    config.raycast.pinned = [
      ...new Set(config.raycast.pinned.map((n) => (n === oldName ? newName : n))),
    ].sort();
    updatedRaycast = true;
    await saveConfig(config);
  }

  // Update tracked projects referencing oldName (isolated per project so one failure never aborts the rest)
  const updatedProjects: string[] = [];
  const skippedProjects: Array<{ projectDir: string; reason: string }> = [];

  for (const projectDir of config.trackedProjects) {
    if (!(await pathExists(projectDir))) {
      skippedProjects.push({ projectDir, reason: "directory missing" });
      continue;
    }
    let existing;
    try {
      existing = await loadMergedProjectManifest(projectDir);
    } catch (err) {
      skippedProjects.push({
        projectDir,
        reason: `invalid manifest (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }

    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const hasShared = Boolean(existing.shared && Object.hasOwn(existing.shared.skills, oldName));
    const hasLocalRaw = Boolean(existing.local && Object.hasOwn(existing.local.skills, oldName));
    const localIsTryTemp =
      hasLocalRaw &&
      Boolean(existing.local?.skills[oldName]?.temp) &&
      (await pathExists(resolveSafeChildPath(projectTempDir, oldName)));
    const hasLocal = hasLocalRaw && !localIsTryTemp;

    if (!hasShared && !hasLocal) continue;

    // Guard against clobbering an existing entry named newName in this project
    if (
      (existing.shared && Object.hasOwn(existing.shared.skills, newName)) ||
      (existing.local && Object.hasOwn(existing.local.skills, newName))
    ) {
      skippedProjects.push({
        projectDir,
        reason: `already references "${newName}"`,
      });
      continue;
    }

    const claudeDir = getProjectClaudeSkillsDir(projectDir);
    const useClaude =
      Boolean(existing.merged?.claude ?? config.agents.claude) ||
      Boolean(existing.shared?.claude) ||
      Boolean(existing.local?.claude) ||
      (await pathExists(resolveSafeChildPath(claudeDir, oldName)));
    const realProjectDir = await fs.realpath(projectDir).catch(() => path.resolve(projectDir));
    const rawTargetDirs = [getProjectAgentsSkillsDir(projectDir)];
    if (useClaude) rawTargetDirs.push(claudeDir);
    for (const extraRel of config.extraTargets?.project ?? []) {
      const norm = normalizeProjectTargetPath(extraRel);
      if (!norm) continue;
      const resolvedExtra = path.resolve(projectDir, norm);
      if (isPathInside(resolvedExtra, projectDir)) {
        rawTargetDirs.push(resolvedExtra);
      }
    }
    // Filter out any targetDir with symlinked ancestors escaping realProjectDir
    const targetDirs: string[] = [];
    for (const tDir of rawTargetDirs) {
      const rel = path.relative(path.resolve(projectDir), tDir);
      const segs = rel.split(path.sep).filter(Boolean);
      let cur = path.resolve(projectDir);
      let safe = true;
      for (const seg of segs) {
        cur = path.join(cur, seg);
        try {
          const st = await fs.lstat(cur);
          if (st.isSymbolicLink()) {
            safe = false;
            break;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
          safe = false;
          break;
        }
      }
      if (safe) {
        const realTDir = await fs.realpath(tDir).catch(() => null);
        if (realTDir && !isPathInside(realTDir, realProjectDir)) {
          safe = false;
        }
      }
      if (safe) {
        targetDirs.push(tDir);
      }
    }

    const sharedEntry = hasShared ? existing.shared!.skills[oldName]! : undefined;
    const localEntry = hasLocal ? existing.local!.skills[oldName]! : undefined;
    const isCopyInProject = sharedEntry?.mode === "copy" || localEntry?.mode === "copy";
    const baselineHash =
      (localEntry?.mode === "copy" ? localEntry.hash : undefined) ??
      (sharedEntry?.mode === "copy" ? sharedEntry.hash : undefined);

    try {
      // Check on-disk collisions for newName across ALL targets (both --copy and --link modes)
      let targetCollision = false;
      for (const tDir of targetDirs) {
        if (isCaseOnlyRename) {
          if (await hasExactSkillEntry(tDir, newName)) {
            targetCollision = true;
            break;
          }
        } else if (await pathExists(resolveSafeChildPath(tDir, newName))) {
          targetCollision = true;
          break;
        }
      }
      if (targetCollision) {
        skippedProjects.push({
          projectDir,
          reason: `target "${newName}" already exists on disk`,
        });
        continue;
      }

      if (isCopyInProject) {
        // Determine whether ANY target copy was locally drifted before renaming
        let projectCopyDrifted = false;
        for (const tDir of targetDirs) {
          const oldCopyPath = resolveSafeChildPath(tDir, oldName);
          try {
            const st = await fs.lstat(oldCopyPath);
            if (st.isDirectory() && !st.isSymbolicLink()) {
              const curHash = await computeDirHash(oldCopyPath);
              const matchesBaseline =
                (baselineHash !== undefined && curHash === baselineHash) || curHash === preLibHash;
              if (!matchesBaseline) {
                projectCopyDrifted = true;
              }
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw err;
            }
          }
        }

        // Rename existing copied directories and rewrite their SKILL.md `name:`
        for (const tDir of targetDirs) {
          const oldCopyPath = resolveSafeChildPath(tDir, oldName);
          const newCopyPath = resolveSafeChildPath(tDir, newName);
          let st;
          try {
            st = await fs.lstat(oldCopyPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
            throw err;
          }
          if (st.isDirectory() && !st.isSymbolicLink()) {
            await renameDirSafe(tDir, oldCopyPath, newCopyPath, isCaseOnlyRename);
            await rewriteSkillMdName(newCopyPath, newName);
          }
        }

        // Only update lock hash to newLibHash when the project copy was clean;
        // if drifted, preserve baseline hash so `syncProject` does NOT overwrite user edits!
        if (hasShared && existing.shared) {
          const prev = existing.shared.skills[oldName]!;
          const nextEntry = {
            ...prev,
            ...(prev.mode === "copy" && !projectCopyDrifted ? { hash: newLibHash } : {}),
          };
          delete existing.shared.skills[oldName];
          existing.shared.skills[newName] = nextEntry;
          await saveProjectManifest(projectDir, existing.shared);
        }
        if (hasLocal && existing.local) {
          const prev = existing.local.skills[oldName]!;
          const nextEntry = {
            ...prev,
            ...(prev.mode === "copy" && !projectCopyDrifted ? { hash: newLibHash } : {}),
          };
          delete existing.local.skills[oldName];
          existing.local.skills[newName] = nextEntry;
          await saveProjectLocalManifest(projectDir, existing.local);
        }
      } else {
        // For --link mode, protect real non-symlink directories at oldName
        let realDirConflict = false;
        for (const tDir of targetDirs) {
          const oldLinkPath = resolveSafeChildPath(tDir, oldName);
          try {
            const st = await fs.lstat(oldLinkPath);
            if (!st.isSymbolicLink()) {
              realDirConflict = true;
              break;
            }
          } catch {
            // not present
          }
        }
        if (realDirConflict) {
          skippedProjects.push({
            projectDir,
            reason: `non-symlink directory exists at "${oldName}"`,
          });
          continue;
        }

        if (hasShared && existing.shared) {
          const nextEntry = { ...existing.shared.skills[oldName]! };
          delete existing.shared.skills[oldName];
          existing.shared.skills[newName] = nextEntry;
          await saveProjectManifest(projectDir, existing.shared);
        }
        if (hasLocal && existing.local) {
          const nextEntry = { ...existing.local.skills[oldName]! };
          delete existing.local.skills[oldName];
          existing.local.skills[newName] = nextEntry;
          await saveProjectLocalManifest(projectDir, existing.local);
        }

        // Remove only symlinks at oldName across all checked targets (including .claude/skills)
        for (const tDir of targetDirs) {
          const oldLinkPath = resolveSafeChildPath(tDir, oldName);
          try {
            const st = await fs.lstat(oldLinkPath);
            if (st.isSymbolicLink()) {
              await fs.unlink(oldLinkPath);
            }
          } catch {
            // ignore missing
          }
        }
      }

      await syncProject(projectDir, config);
      updatedProjects.push(projectDir);
    } catch (err) {
      skippedProjects.push({
        projectDir,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // On case-only renames, unlink old-case symlinks in global/Raycast targets first
  // so Windows/APFS case-insensitive symlinks get recreated with exact new casing.
  if (isCaseOnlyRename) {
    const globalTargetDirs = [getGlobalAgentsSkillsDir()];
    if (config.agents.claude) globalTargetDirs.push(getGlobalClaudeSkillsDir());
    if (config.agents.antigravity) {
      globalTargetDirs.push(getGlobalAntigravitySkillsDir());
    }
    for (const extra of config.extraTargets?.global ?? []) {
      if (extra.trim()) globalTargetDirs.push(expandHome(extra.trim()));
    }
    for (const dir of [...globalTargetDirs, getRaycastSkillsDir()]) {
      const oldLink = resolveSafeChildPath(dir, oldName);
      try {
        const st = await fs.lstat(oldLink);
        if (st.isSymbolicLink()) await fs.unlink(oldLink);
      } catch {
        // ignore missing
      }
    }
  }

  // Re-sync global & Raycast targets when affected or already initialized
  if (updatedGlobal || (await pathExists(getGlobalAgentsSkillsDir()))) {
    try {
      await syncGlobal(config, index);
    } catch {
      // Do not abort summary/JSON output if target is unmigrated
    }
  }
  if (
    updatedRaycast ||
    Boolean(config.raycast.activeProject) ||
    (await pathExists(getRaycastSkillsDir()))
  ) {
    try {
      await syncRaycast(config, index);
    } catch {
      // Do not abort summary/JSON output if Raycast target is unmigrated
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          oldName,
          newName,
          renamed: true,
          isPrivate,
          updatedGlobal,
          updatedGroups: updatedGroups.sort(),
          updatedRaycast,
          updatedProjects: updatedProjects.sort(),
          skippedProjects,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`Renamed "${sanitizeTerminalText(oldName)}" → "${sanitizeTerminalText(newName)}"`)}${isPrivate ? ` ${badge("private", "yellow")}` : ""}`,
  );
  for (const w of warnings) {
    console.log(`  ${badge("WARN", "yellow")} ${pc.yellow(sanitizeTerminalText(w))}`);
  }
  if (updatedGlobal) {
    console.log(`  ${pc.dim("Updated global targets.")}`);
  }
  if (updatedGroups.length > 0) {
    console.log(
      `  ${pc.dim(
        `Updated @group(s): ${updatedGroups
          .sort()
          .map((g) => `@${sanitizeTerminalText(g)}`)
          .join(", ")}`,
      )}`,
    );
  }
  if (updatedRaycast) {
    console.log(`  ${pc.dim("Updated Raycast pin.")}`);
  }
  if (updatedProjects.length > 0) {
    console.log(`  ${pc.dim(`Updated ${updatedProjects.length} tracked project(s):`)}`);
    for (const dir of updatedProjects.sort()) {
      console.log(`    ${icons.bullet} ${pc.dim(sanitizeTerminalText(dir))}`);
    }
  }
  if (skippedProjects.length > 0) {
    console.log(
      `  ${badge("WARN", "yellow")} ${pc.yellow(`Skipped ${skippedProjects.length} tracked project(s):`)}`,
    );
    for (const item of skippedProjects) {
      console.log(
        `    ${icons.bullet} ${pc.dim(sanitizeTerminalText(item.projectDir))} — ${sanitizeTerminalText(item.reason)}`,
      );
    }
  }
  console.log(
    `  ${pc.dim("Note: any untracked project checkouts referencing the old name must be updated manually.")}`,
  );
}
