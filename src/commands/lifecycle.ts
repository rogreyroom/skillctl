import fs from "node:fs/promises";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  saveConfig,
} from "../config.js";
import {
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import { pathExists, syncGlobal, syncRaycast } from "../linker.js";
import {
  getGlobalAgentsSkillsDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectTempSkillsDir,
  getRaycastSkillsDir,
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
} from "../ui.js";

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
async function hasExactSkillEntry(
  parentDir: string,
  skillName: string,
): Promise<boolean> {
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
      const librarySkills = await listLibrarySkills(
        config.libraryPath,
        privateLibraryDir,
      );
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
      const msg =
        "Specify skill name(s) to uninstall: `skillctl uninstall <skill...> --yes`";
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
    const skillMeta = Object.hasOwn(index.skills, name)
      ? index.skills[name]
      : undefined;
    const hasActiveMetadata = Boolean(
      skillMeta?.source ||
        skillMeta?.private ||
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
        if (
          entry.temp &&
          (await pathExists(resolveSafeChildPath(projectTempDir, name)))
        ) {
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
  const removedFromRaycast = config.raycast.pinned.filter((n) =>
    removedSet.has(n),
  );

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
          } else {
            index.groups[groupName] = next;
          }
        }
      }
      if (Object.keys(index.groups).length === 0) {
        delete index.groups;
        indexDirty = true;
      }
    }

    if (indexDirty) {
      await saveLibraryIndex(config.libraryPath, index);
    }

    if (removedFromRaycast.length > 0) {
      config.raycast.pinned = config.raycast.pinned.filter(
        (n) => !removedSet.has(n),
      );
      await saveConfig(config);
    }

    // Re-sync only targets that exist or were affected, guarding against symlinked target dirs
    if (
      removedFromGlobal.length > 0 ||
      (await pathExists(getGlobalAgentsSkillsDir()))
    ) {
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
      `  ${pc.dim(`Cleaned @group(s): ${removedFromGroups.sort().map((g) => `@${sanitizeTerminalText(g)}`).join(", ")}`)}`,
    );
  }
  if (removedFromRaycast.length > 0) {
    console.log(
      `  ${pc.dim(`Unpinned from Raycast: ${removedFromRaycast.sort().map(sanitizeTerminalText).join(", ")}`)}`,
    );
  }
  if (referencedProjects.length > 0) {
    const linkedRefs = referencedProjects.filter((r) =>
      r.scope.endsWith(":link"),
    );
    const copyRefs = referencedProjects.filter((r) =>
      r.scope.endsWith(":copy"),
    );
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
      pc.red(
        `Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
    process.exitCode = 1;
  }
}
