import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "../config.js";
import { computeDirHash } from "../library.js";
import { copySkillDir, pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getProjectAgentsSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

const execFileAsync = promisify(execFile);

async function diffDirs(libDir: string, projDir: string): Promise<string> {
  try {
    await execFileAsync("git", [
      "diff",
      "--no-index",
      "--",
      libDir,
      projDir,
    ]);
    return "";
  } catch (err) {
    const e = err as { stdout?: string; code?: number };
    // git diff --no-index exits with 1 when differences exist
    if (e.code === 1 && typeof e.stdout === "string") {
      return e.stdout;
    }
    return "";
  }
}

export async function runDiffCommand(
  skillName?: string,
  options: { dir?: string } = {},
): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const existing = await loadMergedProjectManifest(projectDir);

  if (!existing.merged) {
    console.log(
      pc.yellow(`No project manifest found in ${projectDir}.`),
    );
    return;
  }

  const copySkills = Object.entries(existing.merged.skills)
    .filter(([, entry]) => entry.mode === "copy")
    .map(([name]) => name);

  const targets = skillName ? [skillName] : copySkills;
  if (targets.length === 0) {
    console.log(pc.dim("No copied (--copy) skills in this project to diff."));
    return;
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const projectSkillsDir = getProjectAgentsSkillsDir(projectDir);
  let driftedCount = 0;

  console.log(sectionHeader("skillctl diff", projectDir));

  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      console.error(pc.red(`Unsafe skill name "${name}".`));
      continue;
    }
    const libPath = resolveSafeChildPath(librarySkillsDir, name);
    const projPath = resolveSafeChildPath(projectSkillsDir, name);

    if (!(await pathExists(projPath))) {
      console.log(`  ${icons.warn} ${pc.bold(name)} ${badge("missing in project", "yellow")}`);
      continue;
    }
    if (!(await pathExists(libPath))) {
      console.log(`  ${icons.warn} ${pc.bold(name)} ${badge("missing in library", "yellow")}`);
      continue;
    }

    const [libHash, projHash] = await Promise.all([
      computeDirHash(libPath),
      computeDirHash(projPath),
    ]);

    if (libHash === projHash) {
      console.log(`  ${icons.ok} ${pc.bold(name)} ${pc.dim("(in sync)")}`);
      continue;
    }

    driftedCount++;
    console.log(
      `  ${icons.warn} ${pc.bold(name)} ${badge("drifted", "yellow")} ${pc.dim(`lib:${libHash} ≠ proj:${projHash}`)}`,
    );
    const diffOut = await diffDirs(libPath, projPath);
    if (diffOut.trim()) {
      console.log(pc.dim(diffOut.trimEnd()));
    }
  }

  console.log("");
  if (driftedCount > 0) {
    console.log(
      pc.dim(
        `  Tip: run \`skillctl promote <skill>\` to push project edits up to your library, or \`skillctl sync\` to overwrite from library.\n`,
      ),
    );
  }
}

export async function runPromoteCommand(
  skillName?: string,
  options: { dir?: string; yes?: boolean } = {},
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
  const projectSkillsDir = getProjectAgentsSkillsDir(projectDir);

  // In interactive TTY without an explicit skill name, let the user pick which drifted skills to promote
  if (
    !skillName &&
    !options.yes &&
    copySkills.length > 1 &&
    Boolean(process.stdout.isTTY && process.stdin.isTTY)
  ) {
    const drifted: Array<{ name: string; hint: string }> = [];
    for (const name of copySkills) {
      if (!isSafeSkillSegment(name)) continue;
      const projPath = resolveSafeChildPath(projectSkillsDir, name);
      if (!(await pathExists(projPath))) continue;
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

    if (drifted.length === 0) {
      console.log(
        pc.green("All copied (--copy) skills are already in sync with your library."),
      );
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
    const projPath = resolveSafeChildPath(projectSkillsDir, name);
    if (!(await pathExists(projPath))) {
      console.error(
        pc.red(`Skill "${sanitizeTerminalText(name)}" not found in ${projectSkillsDir}.`),
      );
      process.exitCode = 1;
      continue;
    }

    const libPath = resolveSafeChildPath(librarySkillsDir, name);
    const newHash = await copySkillDir(projPath, libPath);

    if (existing.shared?.skills[name]) {
      existing.shared.skills[name].hash = newHash;
      await saveProjectManifest(projectDir, existing.shared);
    }
    if (existing.local?.skills[name]) {
      existing.local.skills[name].hash = newHash;
      await saveProjectLocalManifest(projectDir, existing.local);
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
