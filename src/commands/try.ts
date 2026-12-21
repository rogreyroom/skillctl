import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pc from "picocolors";
import {
  auditSkillDir,
  extractBlockedReasons,
  type BlockedAuditReason,
} from "../audit.js";
import {
  loadConfig,
  loadMergedProjectManifest,
  removeManifestIfEmpty,
  saveProjectLocalManifest,
  trackProject,
} from "../config.js";
import {
  ensureLibraryScaffold,
  importSkillDirToLibrary,
  inspectSkillDir,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import {
  copySkillDir,
  pathExists,
  removeProjectSkillFiles,
  syncGitExclude,
  syncGitIgnoreFile,
  syncProject,
} from "../linker.js";
import {
  getLibrarySkillsDir,
  getProjectLocalManifestPath,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";
import {
  findSkillDirsRecursive,
  formatInvalidSourceHint,
  parseGitSource,
} from "./install.js";

const execFileAsync = promisify(execFile);

export interface TryCommandOptions {
  skill?: string[];
  clean?: boolean;
  keep?: string;
  list?: boolean;
  overwrite?: boolean;
  allowUnsafe?: boolean;
  dir?: string;
  json?: boolean;
}

export async function runTryCommand(
  source: string | undefined,
  options: TryCommandOptions = {},
): Promise<void> {
  const activeModes = [
    options.list ? "--list" : null,
    options.clean ? "--clean" : null,
    options.keep ? "--keep" : null,
    source ? "<source>" : null,
  ].filter((m): m is string => m !== null);
  if (activeModes.length > 1) {
    console.error(
      pc.red(
        `Conflicting options for \`skillctl try\`: cannot combine ${activeModes.join(" with ")}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  const existing = await loadMergedProjectManifest(projectDir);

  // Mode 1: `skillctl try --list`
  if (options.list) {
    const tempEntries = Object.entries(existing.local?.skills ?? {})
      .filter(([, entry]) => Boolean(entry.temp))
      .map(([name, entry]) => ({
        name,
        source: entry.source ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    if (options.json) {
      console.log(
        JSON.stringify(
          { projectDir, count: tempEntries.length, skills: tempEntries },
          null,
          2,
        ),
      );
      return;
    }

    console.log(
      sectionHeader(
        "Temporary skills",
        sanitizeTerminalText(path.basename(projectDir)),
      ),
    );
    if (tempEntries.length === 0) {
      console.log(`  ${pc.dim("No temporary skills active in this project.")}\n`);
      return;
    }
    for (const item of tempEntries) {
      console.log(
        `  ${badge("temp", "yellow")} ${pc.bold(sanitizeTerminalText(item.name))}${item.source ? ` ${pc.dim(`(${sanitizeTerminalText(item.source)})`)}` : ""}`,
      );
    }
    console.log(
      `\n  ${pc.dim("Tip: run `skillctl try --keep <skill>` to save into your library, or `skillctl try --clean` to remove all temporary skills.")}\n`,
    );
    return;
  }

  // Mode 2: `skillctl try --clean`
  if (options.clean) {
    const localManifest = existing.local;
    const removed: string[] = [];
    const useClaude = existing.merged?.claude ?? config.agents.claude;

    if (localManifest) {
      for (const [name, entry] of Object.entries(localManifest.skills)) {
        if (!entry.temp) continue;
        delete localManifest.skills[name];
        await removeProjectSkillFiles(
          projectDir,
          name,
          useClaude,
          config.extraTargets?.project,
        );
        removed.push(name);
      }
      await saveProjectLocalManifest(projectDir, localManifest);
      await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir));
    }

    await fs.rm(projectTempDir, { recursive: true, force: true });
    await syncProject(projectDir, config);
    const remaining = await loadMergedProjectManifest(projectDir);
    if (!remaining.merged) {
      await syncGitExclude(projectDir, []);
      await syncGitIgnoreFile(projectDir, []);
    }

    if (options.json) {
      console.log(JSON.stringify({ action: "clean", removed: removed.sort() }, null, 2));
      return;
    }

    if (removed.length > 0) {
      console.log(
        `${icons.ok} ${pc.green(`Removed ${removed.length} temporary skill(s): ${removed.sort().map(sanitizeTerminalText).join(", ")}`)}`,
      );
    } else {
      console.log(pc.dim("No temporary skills to clean in this project."));
    }
    return;
  }

  // Mode 3: `skillctl try --keep <skill>` — graduate a temporary skill into central library
  if (options.keep) {
    const keepName = options.keep.trim();
    if (!isSafeSkillSegment(keepName)) {
      console.error(pc.red(`Invalid skill name "${sanitizeTerminalText(keepName)}".`));
      process.exitCode = 1;
      return;
    }
    const localManifest = existing.local;
    const entry = localManifest?.skills[keepName];
    if (!entry?.temp) {
      console.error(
        pc.red(`"${sanitizeTerminalText(keepName)}" is not a temporary skill in this project.`),
      );
      process.exitCode = 1;
      return;
    }

    const tempSkillDir = resolveSafeChildPath(projectTempDir, keepName);
    if (await pathExists(tempSkillDir)) {
      const destLibraryDir = resolveSafeChildPath(
        getLibrarySkillsDir(config.libraryPath),
        keepName,
      );
      if ((await pathExists(destLibraryDir)) && !options.overwrite) {
        console.error(
          pc.red(
            `Skill "${sanitizeTerminalText(keepName)}" already exists in your central library. Pass --overwrite to replace it.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      const audit = await auditSkillDir(tempSkillDir, keepName);
      if (audit.criticalCount > 0 && !options.allowUnsafe) {
        console.error(
          `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked saving "${sanitizeTerminalText(keepName)}" to your central library:`)}`,
        );
        for (const r of extractBlockedReasons(audit)) {
          console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
          if (r.snippet) {
            console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
          }
        }
        console.error(
          pc.dim("  Review the temporary skill, or pass --allow-unsafe to override."),
        );
        process.exitCode = 1;
        return;
      }
      await ensureLibraryScaffold(config.libraryPath);
      await importSkillDirToLibrary(tempSkillDir, config.libraryPath, keepName);
      if (entry.source) {
        const index = await loadLibraryIndex(config.libraryPath);
        index.skills[keepName] = {
          ...(index.skills[keepName] ?? {}),
          source: entry.source,
          updatedAt: new Date().toISOString(),
        };
        await saveLibraryIndex(config.libraryPath, index);
      }
      await fs.rm(tempSkillDir, { recursive: true, force: true });
    }

    delete entry.temp;
    await saveProjectLocalManifest(projectDir, localManifest!);
    await syncProject(projectDir, config);

    if (options.json) {
      console.log(JSON.stringify({ action: "keep", skill: keepName }, null, 2));
      return;
    }
    console.log(
      `${icons.ok} ${pc.green(`Saved "${sanitizeTerminalText(keepName)}" to your central library and converted it to a regular personal link.`)}`,
    );
    return;
  }

  // Mode 4: `skillctl try <source>` — fetch into isolated temp dir, audit, and link into current project
  if (!source) {
    console.error(
      pc.red(
        "Provide a source (`skillctl try <owner/repo|path>`), or use `--list`, `--keep <skill>`, or `--clean`.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  let searchRoot = path.resolve(source);
  let cloneTempDir: string | null = null;
  let isLocal = false;
  let parsedSkillHint: string | undefined;
  let parsedCanonicalSource: string | undefined;

  try {
    try {
      await fs.access(searchRoot);
      isLocal = true;
    } catch {
      isLocal = false;
    }

    if (!isLocal) {
      const parsed = parseGitSource(source);
      if (!parsed) {
        console.error(
          pc.red(formatInvalidSourceHint(source, "try", options.skill)),
        );
        process.exitCode = 1;
        return;
      }
      parsedSkillHint = parsed.skillHint;
      parsedCanonicalSource = parsed.canonicalSource;
      cloneTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-try-"));
      if (!options.json) {
        console.log(
          pc.dim(`Fetching ${sanitizeTerminalText(parsed.repoUrl)} for temporary tryout...`),
        );
      }
      const cloneArgs = ["clone", "--depth", "1"];
      if (parsed.branch) {
        cloneArgs.push("--branch", parsed.branch);
      }
      cloneArgs.push("--", parsed.repoUrl, cloneTempDir);
      await execFileAsync("git", cloneArgs);
      searchRoot = parsed.subpath
        ? path.resolve(cloneTempDir, parsed.subpath)
        : cloneTempDir;
      if (
        searchRoot !== cloneTempDir &&
        !searchRoot.startsWith(cloneTempDir + path.sep)
      ) {
        console.error(
          pc.red(`Unsafe subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" in URL.`),
        );
        process.exitCode = 1;
        return;
      }
      try {
        const [realClone, realSearch] = await Promise.all([
          fs.realpath(cloneTempDir),
          fs.realpath(searchRoot),
        ]);
        if (
          realSearch !== realClone &&
          !realSearch.startsWith(realClone + path.sep)
        ) {
          console.error(
            pc.red(`Unsafe symlink subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" resolves outside cloned repository.`),
          );
          process.exitCode = 1;
          return;
        }
      } catch {
        // Non-existent subpath will report no skills found below
      }
    }

    const skillDirs = await findSkillDirsRecursive(searchRoot);
    if (skillDirs.length === 0) {
      console.error(
        pc.red(`No skills (SKILL.md) found in ${sanitizeTerminalText(source)}.`),
      );
      process.exitCode = 1;
      return;
    }

    const inspected: Array<{ dir: string; name: string }> = [];
    for (const dir of skillDirs) {
      const info = await inspectSkillDir(dir);
      const skillName = info.frontmatterName || info.name;
      if (!isSafeSkillSegment(skillName)) continue;
      inspected.push({ dir, name: skillName });
    }

    let selected = inspected;
    const effectiveSkillFilter =
      options.skill && options.skill.length > 0
        ? options.skill
        : parsedSkillHint
          ? [parsedSkillHint]
          : [];
    if (effectiveSkillFilter.length > 0) {
      const wanted = new Set(
        effectiveSkillFilter
          .flatMap((s) => s.split(","))
          .map((s) => s.trim())
          .filter(Boolean),
      );
      selected = selected.filter((item) => wanted.has(item.name));
    }

    if (selected.length === 0) {
      console.error(pc.red("No matching skills found in source."));
      if (inspected.length > 0) {
        console.error(
          pc.dim(
            `  Available skill(s) in this source: ${inspected.map((i) => sanitizeTerminalText(i.name)).join(", ")}`,
          ),
        );
      }
      if (effectiveSkillFilter.some((s) => s.includes("/"))) {
        console.error(
          pc.dim(
            "  Hint: --skill expects a skill name (not owner/repo). Pass owner/repo as <source>.",
          ),
        );
      }
      process.exitCode = 1;
      return;
    }

    const localManifest = existing.local ?? {
      skills: {},
      claude: existing.shared?.claude ?? config.agents.claude,
      gitExclude: true,
    };

    const tried: string[] = [];
    const blocked: Array<{ name: string; reasons: BlockedAuditReason[] }> = [];
    await fs.mkdir(projectTempDir, { recursive: true });
    const recordedSource = isLocal
      ? path.resolve(source)
      : parsedCanonicalSource ?? source;

    for (const item of selected) {
      const audit = await auditSkillDir(item.dir, item.name);
      if (audit.criticalCount > 0 && !options.allowUnsafe) {
        blocked.push({
          name: item.name,
          reasons: extractBlockedReasons(audit),
        });
        continue;
      }

      const destDir = resolveSafeChildPath(projectTempDir, item.name);
      await copySkillDir(item.dir, destDir);
      localManifest.skills[item.name] = {
        mode: "link",
        temp: true,
        source: recordedSource,
      };
      tried.push(item.name);
    }

    if (tried.length > 0) {
      await saveProjectLocalManifest(projectDir, localManifest);
      await trackProject(config, projectDir);
      await syncProject(projectDir, config);
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            projectDir,
            source: recordedSource,
            tried: tried.sort(),
            blocked: blocked.map((b) => ({
              name: b.name,
              reasons: b.reasons.map((r) => r.summary),
              findings: b.reasons,
            })),
          },
          null,
          2,
        ),
      );
      if (blocked.length > 0) process.exitCode = 1;
      return;
    }

    if (tried.length > 0) {
      console.log(
        `${badge("temp", "yellow")} ${pc.green(`Linked ${tried.length} temporary skill(s) in ${sanitizeTerminalText(path.basename(projectDir))}: ${tried.sort().map(sanitizeTerminalText).join(", ")}`)}`,
      );
      console.log(
        pc.dim(
          "  Not added to your central library. Use `skillctl try --keep <skill>` to keep, or `skillctl try --clean` to remove.",
        ),
      );
    }
    if (blocked.length > 0) {
      for (const b of blocked) {
        console.error(
          `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked "${sanitizeTerminalText(b.name)}":`)}`,
        );
        for (const r of b.reasons) {
          console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
          if (r.snippet) {
            console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
          }
        }
      }
      console.error(
        pc.dim("  Pass --allow-unsafe to override if you trust this source."),
      );
      process.exitCode = 1;
    }
  } finally {
    if (cloneTempDir) {
      await fs.rm(cloneTempDir, { recursive: true, force: true });
    }
  }
}
