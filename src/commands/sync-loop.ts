import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { auditSkillDir, extractBlockedReasons } from "../audit.js";
import { createSkillBackup } from "../backups.js";
import {
  loadConfig,
  loadMergedProjectManifest,
  normalizeProjectTargetPath,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "../config.js";
import {
  computeDirHash,
  loadLibraryIndex,
  refreshRecordedSkillHash,
  resolveSkillSourceDir,
} from "../library.js";
import { copySkillDir, pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalMultiline,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

const execFileAsync = promisify(execFile);

async function diffDirs(libDir: string, projDir: string): Promise<string> {
  try {
    await execFileAsync(
      "git",
      ["diff", "--no-index", "--", libDir, projDir],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    return "";
  } catch (err) {
    const e = err as { stdout?: string; code?: number | string };
    // git diff --no-index exits with 1 when differences exist
    if (e.code === 1 && typeof e.stdout === "string") {
      return e.stdout;
    }
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return "(diff output exceeded 8 MB and was truncated)\n";
    }
    return "";
  }
}

export async function runDiffCommand(
  skillName?: string,
  options: { dir?: string; json?: boolean; exitCode?: boolean } = {},
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const existing = await loadMergedProjectManifest(projectDir);

  if (!existing.merged) {
    if (skillName) {
      console.error(
        pc.red(
          `Skill "${sanitizeTerminalText(skillName)}" is not configured in this project (no project manifest found in ${projectDir}).`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            projectDir,
            driftedCount: 0,
            inSyncCount: 0,
            missingCount: 0,
            skills: [],
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      pc.yellow(`No project manifest found in ${projectDir}.`),
    );
    return;
  }

  const copySkills = Object.entries(existing.merged.skills)
    .filter(([, entry]) => entry.mode === "copy")
    .map(([name]) => name);

  if (skillName) {
    if (!isSafeSkillSegment(skillName)) {
      console.error(
        pc.red(`Unsafe skill name "${sanitizeTerminalText(skillName)}".`),
      );
      process.exitCode = 1;
      return;
    }
    const entry = Object.hasOwn(existing.merged.skills, skillName)
      ? existing.merged.skills[skillName]
      : undefined;
    if (!entry) {
      console.error(
        pc.red(
          `Skill "${sanitizeTerminalText(skillName)}" is not configured in this project.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (entry.mode !== "copy") {
      console.error(
        pc.red(
          `Skill "${sanitizeTerminalText(skillName)}" uses symlink mode (--link), not --copy mode, so there is no separate copy to diff.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const targets = skillName ? [skillName] : copySkills;
  if (targets.length === 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            projectDir,
            driftedCount: 0,
            inSyncCount: 0,
            missingCount: 0,
            skills: [],
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(pc.dim("No copied (--copy) skills in this project to diff."));
    return;
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const projectSkillsDir = getProjectAgentsSkillsDir(projectDir);
  let driftedCount = 0;
  let inSyncCount = 0;
  let missingCount = 0;
  const jsonEntries: Array<{
    name: string;
    status: "in-sync" | "drifted" | "missing-in-project" | "missing-in-library";
    libraryHash: string | null;
    projectHash: string | null;
    diff: string | null;
  }> = [];

  if (!options.json) {
    console.log(sectionHeader("skillctl diff", projectDir));
  }

  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      console.error(pc.red(`Unsafe skill name "${sanitizeTerminalText(name)}".`));
      process.exitCode = 1;
      continue;
    }
    const resolvedSource = await resolveSkillSourceDir(config, name);
    const libPath =
      resolvedSource?.dir ?? resolveSafeChildPath(librarySkillsDir, name);
    const projPath = resolveSafeChildPath(projectSkillsDir, name);

    if (!(await pathExists(projPath))) {
      missingCount++;
      jsonEntries.push({
        name,
        status: "missing-in-project",
        libraryHash: (await pathExists(libPath)) ? await computeDirHash(libPath) : null,
        projectHash: null,
        diff: null,
      });
      if (!options.json) {
        console.log(`  ${icons.warn} ${pc.bold(sanitizeTerminalText(name))} ${badge("missing in project", "yellow")}`);
      }
      continue;
    }
    if (!(await pathExists(libPath))) {
      missingCount++;
      jsonEntries.push({
        name,
        status: "missing-in-library",
        libraryHash: null,
        projectHash: await computeDirHash(projPath),
        diff: null,
      });
      if (!options.json) {
        console.log(`  ${icons.warn} ${pc.bold(sanitizeTerminalText(name))} ${badge("missing in library", "yellow")}`);
      }
      continue;
    }

    const [libHash, projHash] = await Promise.all([
      computeDirHash(libPath),
      computeDirHash(projPath),
    ]);

    if (libHash === projHash) {
      inSyncCount++;
      jsonEntries.push({
        name,
        status: "in-sync",
        libraryHash: libHash,
        projectHash: projHash,
        diff: null,
      });
      if (!options.json) {
        console.log(`  ${icons.ok} ${pc.bold(sanitizeTerminalText(name))} ${pc.dim("(in sync)")}`);
      }
      continue;
    }

    driftedCount++;
    const diffOut = await diffDirs(libPath, projPath);
    jsonEntries.push({
      name,
      status: "drifted",
      libraryHash: libHash,
      projectHash: projHash,
      diff: diffOut.trim() ? diffOut : "",
    });
    if (!options.json) {
      console.log(
        `  ${icons.warn} ${pc.bold(sanitizeTerminalText(name))} ${badge("drifted", "yellow")} ${pc.dim(`lib:${libHash} ≠ proj:${projHash}`)}`,
      );
      if (diffOut.trim()) {
        console.log(pc.dim(sanitizeTerminalMultiline(diffOut).trimEnd()));
      }
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          projectDir,
          driftedCount,
          inSyncCount,
          missingCount,
          skills: jsonEntries,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("");
    if (driftedCount > 0) {
      console.log(
        pc.dim(
          `  Tip: run \`skillctl promote <skill>\` to push project edits up to your library, or \`skillctl sync --force\` to overwrite from library.\n`,
        ),
      );
    }
  }

  if (options.exitCode && (driftedCount > 0 || missingCount > 0)) {
    process.exitCode = 1;
  }
}

export async function runPromoteCommand(
  skillName?: string,
  options: { dir?: string; yes?: boolean; allowUnsafe?: boolean } = {},
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const existing = await loadMergedProjectManifest(projectDir);

  if (!existing.merged) {
    console.error(pc.red(`No project manifest found in ${projectDir}.`));
    process.exitCode = 1;
    return;
  }

  const copySkills = Object.entries(existing.merged.skills)
    .filter(([, entry]) => entry.mode === "copy")
    .map(([name]) => name);

  let targets = skillName ? [skillName] : copySkills;
  if (targets.length === 0) {
    console.log(pc.yellow("No copied (--copy) skills found to promote."));
    return;
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const projectSkillsDir = getProjectAgentsSkillsDir(projectDir);
  const index = await loadLibraryIndex(config.libraryPath);
  const useClaude = existing.merged.claude ?? config.agents.claude;

  // In interactive TTY without an explicit skill name, scan for drifted skills and let the user pick
  if (!skillName && !options.yes && copySkills.length >= 1 && isInteractiveTty()) {
    const drifted: Array<{ name: string; hint: string }> = [];
    const missingOnDisk: string[] = [];
    for (const name of copySkills) {
      if (!isSafeSkillSegment(name)) continue;
      const projPath = resolveSafeChildPath(projectSkillsDir, name);
      if (!(await pathExists(projPath))) {
        missingOnDisk.push(name);
        continue;
      }
      const libPath = resolveSafeChildPath(librarySkillsDir, name);
      if (!(await pathExists(libPath))) {
        drifted.push({ name, hint: "new in project (missing in library)" });
        continue;
      }
      const [libHash, projHash] = await Promise.all([
        computeDirHash(libPath),
        computeDirHash(projPath),
      ]);
      if (libHash !== projHash) {
        drifted.push({ name, hint: `lib:${libHash} → proj:${projHash}` });
      }
    }

    if (missingOnDisk.length > 0) {
      for (const name of missingOnDisk) {
        console.error(
          pc.red(
            `Skill "${sanitizeTerminalText(name)}" not found in ${projectSkillsDir}.`,
          ),
        );
      }
      process.exitCode = 1;
    }

    if (drifted.length === 0) {
      if (missingOnDisk.length === 0) {
        console.log(
          pc.green("All copied (--copy) skills are already in sync with your library."),
        );
      }
      return;
    }

    if (drifted.length > 1) {
      const chosen = await p.multiselect({
        message: "Select drifted copied skill(s) to promote back to your library:",
        options: drifted.map((d) => ({
          value: d.name,
          label: sanitizeTerminalText(d.name),
          hint: d.hint,
        })),
        initialValues: drifted.map((d) => d.name),
        required: false,
      });
      if (p.isCancel(chosen)) {
        p.cancel("Cancelled.");
        return;
      }
      targets = chosen as string[];
      if (targets.length === 0) {
        console.log(pc.dim("No skills selected."));
        return;
      }
    } else {
      targets = [drifted[0]!.name];
    }
  }

  const promoted: string[] = [];

  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      console.error(pc.red(`Unsafe skill name "${sanitizeTerminalText(name)}".`));
      process.exitCode = 1;
      continue;
    }

    const entry = existing.merged.skills[name];
    if (!entry || entry.mode !== "copy") {
      console.error(
        pc.red(
          `Refusing to promote "${sanitizeTerminalText(name)}": only copied (--copy) project skills can be promoted (symlinked skills already edit the library directly).`,
        ),
      );
      process.exitCode = 1;
      continue;
    }

    const isPrivateSkill = Boolean(
      entry.private ||
        index.skills[name]?.private ||
        (await pathExists(resolveSafeChildPath(privateLibraryDir, name))),
    );
    if (isPrivateSkill) {
      console.error(
        pc.red(
          `Refusing to promote private skill "${sanitizeTerminalText(name)}" into the public library (${librarySkillsDir}).`,
        ),
      );
      process.exitCode = 1;
      continue;
    }

    const projPath = resolveSafeChildPath(projectSkillsDir, name);
    if (!(await pathExists(projPath))) {
      console.error(
        pc.red(`Skill "${sanitizeTerminalText(name)}" not found in ${projectSkillsDir}.`),
      );
      process.exitCode = 1;
      continue;
    }

    // Extra defense-in-depth: never promote a symlink or self-pointing directory
    const projLstat = await fs.lstat(projPath);
    if (projLstat.isSymbolicLink() || !projLstat.isDirectory()) {
      console.error(
        pc.red(
          `Refusing to promote "${sanitizeTerminalText(name)}": ${projPath} is a symlink, not a copied directory.`,
        ),
      );
      process.exitCode = 1;
      continue;
    }

    const resolvedForPromote = await resolveSkillSourceDir(config, name);
    if (resolvedForPromote?.isReadOnly) {
      console.error(
        pc.red(
          `Refusing to promote "${sanitizeTerminalText(name)}": skill comes from read-only extra library (${sanitizeTerminalText(resolvedForPromote.sourceLibrary ?? "")}).`,
        ),
      );
      process.exitCode = 1;
      continue;
    }

    const libPath = resolveSafeChildPath(librarySkillsDir, name);
    if (await pathExists(libPath)) {
      try {
        const [realProj, realLib] = await Promise.all([
          fs.realpath(projPath),
          fs.realpath(libPath),
        ]);
        if (pathsEqual(realProj, realLib)) {
          console.error(
            pc.red(
              `Refusing to promote "${sanitizeTerminalText(name)}": project path and library path resolve to the same directory.`,
            ),
          );
          process.exitCode = 1;
          continue;
        }
      } catch {
        // ignore realpath error on broken dest
      }
    }

    // Security audit gate before promoting repo edits into central library
    const audit = await auditSkillDir(projPath, name);
    if (audit.criticalCount > 0 && !options.allowUnsafe) {
      console.error(
        `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked promoting "${sanitizeTerminalText(name)}" to your central library:`)}`,
      );
      for (const r of extractBlockedReasons(audit)) {
        console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
        if (r.snippet) {
          console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
        }
      }
      console.error(
        pc.dim("  Review the project copy before promoting, or pass --allow-unsafe to override."),
      );
      process.exitCode = 1;
      continue;
    }

    if (await pathExists(libPath)) {
      await createSkillBackup(libPath, {
        skill: name,
        reason: "promote",
        isPrivate: false,
        commit: index.skills[name]?.commit,
        source: index.skills[name]?.source,
      });
    }

    const newHash = await copySkillDir(projPath, libPath);
    await refreshRecordedSkillHash(config.libraryPath, name, libPath, {
      onlyIfTracked: true,
    });

    // Keep secondary project targets (.claude/skills and extraTargets.project) in sync with promoted edits
    if (useClaude) {
      await copySkillDir(
        libPath,
        resolveSafeChildPath(getProjectClaudeSkillsDir(projectDir), name),
      );
    }
    for (const extraRel of config.extraTargets?.project ?? []) {
      const normalizedRel = normalizeProjectTargetPath(extraRel);
      if (!normalizedRel) continue;
      const resolvedExtra = path.resolve(projectDir, normalizedRel);
      if (isPathInside(resolvedExtra, projectDir)) {
        await copySkillDir(libPath, resolveSafeChildPath(resolvedExtra, name));
      }
    }

    if (existing.local?.skills[name]) {
      existing.local.skills[name].hash = newHash;
      await saveProjectLocalManifest(projectDir, existing.local);
    } else if (existing.shared?.skills[name]) {
      existing.shared.skills[name].hash = newHash;
      await saveProjectManifest(projectDir, existing.shared);
    }
    promoted.push(name);
  }

  if (promoted.length > 0) {
    console.log(
      `${icons.ok} ${pc.green(`Promoted ${promoted.length} skill(s) to library:`)} ${promoted.map(sanitizeTerminalText).join(", ")}`,
    );
    console.log(
      pc.dim(
        "  Tip: run `skillctl sync --all` to update other tracked projects using --copy mode.",
      ),
    );
  }
}
