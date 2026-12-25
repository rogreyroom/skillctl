import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { extractSkillArchive, resolveLocalArchiveSource } from "../archive.js";
import {
  auditSkillDir,
  extractBlockedReasons,
  isValidAuditRuleCode,
  type BlockedAuditReason,
} from "../audit.js";
import {
  checkGitHubRepoProvenance,
  checkSkillTyposquatting,
  extractGitHubOwnerRepo,
  inspectSkillContentsSummary,
  type RepoProvenance,
} from "../provenance.js";
import {
  loadConfig,
  loadMergedProjectManifest,
  removeManifestIfEmpty,
  saveProjectLocalManifest,
  trackProject,
} from "../config.js";
import {
  ensureLibraryScaffold,
  estimateTokens,
  importSkillDirToLibrary,
  inspectSkillDir,
  isOfflineMode,
  computeDirHash,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import {
  copySkillDir,
  pathExists,
  removeProjectSkillFiles,
  syncGitExclude,
  syncGitIgnoreFile,
  syncGlobal,
  syncProject,
  syncRaycast,
} from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectLocalManifestPath,
  getProjectTempSkillsDir,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  redactUrlCredentials,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText, sectionHeader } from "../ui.js";
import {
  findSkillDirsRecursive,
  formatInvalidSourceHint,
  parseGitSource,
  resolveLocalSkillSource,
  SAFE_GIT_CLONE_PREFIX,
} from "../install/sources.js";

const execFileAsync = promisify(execFile);

export interface TryCommandOptions {
  skill?: string[];
  clean?: boolean;
  keep?: string;
  list?: boolean;
  global?: boolean;
  library?: boolean;
  project?: boolean;
  overwrite?: boolean;
  allowUnsafe?: boolean;
  strict?: boolean;
  saveIgnore?: boolean;
  offline?: boolean;
  dir?: string;
  json?: boolean;
  fetchImpl?: typeof fetch;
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
  if (source && isHomeDirectory(projectDir)) {
    console.error(
      pc.red(
        `Refusing to try project skills in your home directory (${projectDir}) because ~/.agents/skills is your global directory.`,
      ),
    );
    console.error(pc.dim("  Run inside a project repository or pass --dir <project>."));
    process.exitCode = 1;
    return;
  }
  const config = await loadConfig();
  const effectiveStrictAudit = Boolean(options.strict || config.audit?.blockOnWarn);
  const projectTempDir = getProjectTempSkillsDir(projectDir);
  const existing = await loadMergedProjectManifest(projectDir);

  // Mode 1: `skillctl try --list`
  if (options.list) {
    const tempEntries = Object.entries(existing.local?.skills ?? {})
      .filter(([, entry]) => Boolean(entry.temp))
      .map(([name, entry]) => ({
        name,
        source: entry.source ?? null,
        ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    if (options.json) {
      console.log(
        JSON.stringify({ projectDir, count: tempEntries.length, skills: tempEntries }, null, 2),
      );
      return;
    }

    console.log(sectionHeader("Temporary skills", sanitizeTerminalText(path.basename(projectDir))));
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
        await removeProjectSkillFiles(projectDir, name, useClaude, config.extraTargets?.project);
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

    const scopeFlags = [
      options.project ? "--project" : null,
      options.global ? "--global" : null,
      options.library ? "--library" : null,
    ].filter((f): f is string => f !== null);
    if (scopeFlags.length > 1) {
      console.error(
        pc.red(`Cannot combine ${scopeFlags.join(" with ")} on \`skillctl try --keep\`.`),
      );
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
    const hasTempDir = await pathExists(tempSkillDir);
    if (!hasTempDir) {
      // Allow keeping only if a library copy already exists (e.g. `skillctl add --temp`)
      const existingLibDir = resolveSafeChildPath(
        getLibrarySkillsDir(config.libraryPath),
        keepName,
      );
      const existingPrivDir = resolveSafeChildPath(getPrivateLibraryPath(config), keepName);
      if (!(await pathExists(existingLibDir)) && !(await pathExists(existingPrivDir))) {
        console.error(
          pc.red(
            `Temporary skill files for "${sanitizeTerminalText(keepName)}" are missing from ${tempSkillDir}. Re-run \`skillctl try <source>\` or \`skillctl try --clean\`.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
    }
    let overriddenCritCodes: string[] = [];
    let descTokens = 0;

    if (hasTempDir) {
      const destLibraryDir = resolveSafeChildPath(
        getLibrarySkillsDir(config.libraryPath),
        keepName,
      );
      const destPrivateDir = resolveSafeChildPath(getPrivateLibraryPath(config), keepName);
      if (await pathExists(destPrivateDir)) {
        console.error(
          pc.red(
            `Skill "${sanitizeTerminalText(keepName)}" already exists in private-skills/. Refusing to overwrite a private skill with a temporary public copy.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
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
      const keepAuditFailed =
        audit.criticalCount > 0 || (effectiveStrictAudit && audit.warnCount > 0);
      if (keepAuditFailed && !options.allowUnsafe) {
        console.error(
          `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked saving "${sanitizeTerminalText(keepName)}" to your central library:`)}`,
        );
        const reasons = effectiveStrictAudit
          ? audit.findings
              .filter((f) => f.severity === "critical" || f.severity === "warn")
              .map((f) => ({
                summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
                ...(f.snippet ? { snippet: f.snippet } : {}),
              }))
          : extractBlockedReasons(audit);
        for (const r of reasons) {
          console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
          if (r.snippet) {
            console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
          }
        }
        console.error(pc.dim("  Review the temporary skill, or pass --allow-unsafe to override."));
        process.exitCode = 1;
        return;
      }
      if (keepAuditFailed && options.allowUnsafe) {
        overriddenCritCodes = [
          ...new Set(
            audit.findings
              .filter(
                (f) =>
                  (f.severity === "critical" || (effectiveStrictAudit && f.severity === "warn")) &&
                  isValidAuditRuleCode(f.code),
              )
              .map((f) => f.code),
          ),
        ].sort();
      }
      try {
        const info = await inspectSkillDir(tempSkillDir);
        descTokens = estimateTokens(info.descriptionChars ?? 0);
      } catch {
        descTokens = 0;
      }
    }

    // Decide destination scope: explicit flag -> interactive menu in TTY -> default "project"
    type KeepScope = "project" | "global" | "library";
    let targetScope: KeepScope = options.global
      ? "global"
      : options.library
        ? "library"
        : options.project
          ? "project"
          : "project";

    if (scopeFlags.length === 0 && !options.json && isInteractiveTty()) {
      const tokenNote = descTokens > 0 ? ` (~${descTokens} desc tokens in every session)` : "";
      const chosenScope = await p.select<KeepScope>({
        message: `Where should "${sanitizeTerminalText(keepName)}" be active after saving to your library?`,
        options: [
          {
            value: "project",
            label: `Keep in this project (${sanitizeTerminalText(path.basename(projectDir))})`,
            hint: "convert temp to a regular personal link here",
          },
          {
            value: "global",
            label: "Enable globally (~/.agents/skills)",
            hint: `active in all projects; detach from this repo${tokenNote}`,
          },
          {
            value: "library",
            label: "Library only (not active here)",
            hint: "save in central library and unlink from this project",
          },
        ],
      });
      if (p.isCancel(chosenScope)) {
        p.cancel("Cancelled.");
        return;
      }
      targetScope = chosenScope;
    }

    let shouldSaveIgnore = Boolean(options.saveIgnore);
    if (
      overriddenCritCodes.length > 0 &&
      !shouldSaveIgnore &&
      !options.json &&
      isInteractiveTty()
    ) {
      const answer = await p.confirm({
        message: `Save overridden audit rule(s) (${overriddenCritCodes.join(", ")}) to auditIgnore in index.yaml for "${sanitizeTerminalText(keepName)}"? (New rule types will still be blocked.)`,
        initialValue: false,
      });
      if (!p.isCancel(answer)) {
        shouldSaveIgnore = Boolean(answer);
      }
    }

    await ensureLibraryScaffold(config.libraryPath);
    let keptHash: string | undefined;
    if (hasTempDir) {
      const destLib = await importSkillDirToLibrary(tempSkillDir, config.libraryPath, keepName);
      keptHash = await computeDirHash(destLib);
      await fs.rm(tempSkillDir, { recursive: true, force: true });
    }

    const index = await loadLibraryIndex(config.libraryPath);
    let indexDirty = false;
    const prevEntry = index.skills[keepName] ?? {};
    const mergedAuditIgnore =
      shouldSaveIgnore && overriddenCritCodes.length > 0
        ? [...new Set([...(prevEntry.auditIgnore ?? []), ...overriddenCritCodes])].sort()
        : prevEntry.auditIgnore;

    if (entry.source || keptHash || (shouldSaveIgnore && overriddenCritCodes.length > 0)) {
      index.skills[keepName] = {
        ...prevEntry,
        ...(entry.source ? { source: entry.source } : {}),
        ...(keptHash ? { hash: keptHash } : {}),
        updatedAt: new Date().toISOString(),
        ...(mergedAuditIgnore && mergedAuditIgnore.length > 0
          ? { auditIgnore: mergedAuditIgnore }
          : {}),
      };
      indexDirty = true;
    }

    if (targetScope === "global") {
      if (!index.global.includes(keepName)) {
        index.global = [...index.global, keepName].sort();
        indexDirty = true;
      }
    }

    if (indexDirty) {
      await saveLibraryIndex(config.libraryPath, index);
    }

    const useClaude = existing.merged?.claude ?? config.agents.claude;
    if (targetScope === "project") {
      delete entry.temp;
      delete entry.createdAt;
      await saveProjectLocalManifest(projectDir, localManifest!);
      await syncProject(projectDir, config);
    } else {
      // Remove from current project so there is no duplicate with global or leftover temp link
      delete localManifest!.skills[keepName];
      await removeProjectSkillFiles(projectDir, keepName, useClaude, config.extraTargets?.project);
      await saveProjectLocalManifest(projectDir, localManifest!);
      await removeManifestIfEmpty(getProjectLocalManifestPath(projectDir));
      await syncProject(projectDir, config);
      const remaining = await loadMergedProjectManifest(projectDir);
      if (!remaining.merged) {
        await syncGitExclude(projectDir, []);
        await syncGitIgnoreFile(projectDir, []);
      }
      if (targetScope === "global") {
        await syncGlobal(config, index);
        await syncRaycast(config, index);
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            action: "keep",
            skill: keepName,
            scope: targetScope,
            savedAuditIgnore:
              shouldSaveIgnore && overriddenCritCodes.length > 0 ? overriddenCritCodes : [],
          },
          null,
          2,
        ),
      );
      return;
    }

    if (targetScope === "global") {
      console.log(
        `${icons.ok} ${pc.green(`Saved "${sanitizeTerminalText(keepName)}" to your central library, enabled it globally (~/.agents/skills), and unlinked it from this project.`)}`,
      );
    } else if (targetScope === "library") {
      console.log(
        `${icons.ok} ${pc.green(`Saved "${sanitizeTerminalText(keepName)}" to your central library and unlinked it from this project.`)}`,
      );
    } else {
      console.log(
        `${icons.ok} ${pc.green(`Saved "${sanitizeTerminalText(keepName)}" to your central library and converted it to a regular personal link.`)}`,
      );
    }
    if (shouldSaveIgnore && overriddenCritCodes.length > 0) {
      console.log(
        pc.dim(
          `  Saved auditIgnore rule(s) (${overriddenCritCodes.join(", ")}) to index.yaml (other security checks remain active).`,
        ),
      );
    }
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
  let repoProvenance: RepoProvenance | null = null;

  try {
    const archiveResolved = await resolveLocalArchiveSource(source);
    const localResolved = archiveResolved ? null : await resolveLocalSkillSource(source);
    if (archiveResolved) {
      isLocal = true;
      cloneTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-try-archive-"));
      if (!options.json) {
        console.log(pc.dim(`Extracting archive ${sanitizeTerminalText(archiveResolved)}...`));
      }
      try {
        await extractSkillArchive(archiveResolved, cloneTempDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (options.json) {
          console.log(
            JSON.stringify(
              { action: "try", tried: [], error: `Failed to extract archive: ${msg}` },
              null,
              2,
            ),
          );
        } else {
          console.error(
            `${badge("BLOCKED", "red")} ${pc.red(`Failed to extract archive: ${sanitizeTerminalText(msg)}`)}`,
          );
        }
        process.exitCode = 1;
        return;
      }
      searchRoot = cloneTempDir;
    } else if (localResolved) {
      isLocal = true;
      searchRoot = localResolved;
    }

    if (!isLocal) {
      if (isOfflineMode(options.offline)) {
        console.error(
          pc.red(
            `Cannot try remote source "${sanitizeTerminalText(redactUrlCredentials(source))}" in --offline mode. Re-run without --offline when online, or pass a local folder path.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      const parsed = parseGitSource(source);
      if (!parsed) {
        console.error(pc.red(formatInvalidSourceHint(source, "try", options.skill)));
        process.exitCode = 1;
        return;
      }
      parsedSkillHint = parsed.skillHint;
      parsedCanonicalSource = parsed.canonicalSource;
      const ghTarget = parsed.canonicalSource ?? parsed.repoUrl;
      repoProvenance = await checkGitHubRepoProvenance(ghTarget, {
        trustedOwners: config.trustedOwners,
        fetchImpl: options.fetchImpl,
      });
      if (repoProvenance && repoProvenance.warnings.length > 0 && !options.json) {
        for (const w of repoProvenance.warnings) {
          console.warn(`${badge("PROVENANCE", "yellow")} ${pc.yellow(sanitizeTerminalText(w))}`);
        }
        if (
          (repoProvenance.isNewRepo || repoProvenance.hasPopularityAnomaly) &&
          isInteractiveTty()
        ) {
          const proceed = await p.confirm({
            message: `Continue trying skill(s) from "${sanitizeTerminalText(repoProvenance.ownerRepo)}" despite provenance warning(s)?`,
            initialValue: false,
          });
          if (p.isCancel(proceed) || !proceed) {
            p.cancel("Cancelled.");
            return;
          }
        }
      }
      cloneTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-try-"));
      if (!options.json) {
        console.log(
          pc.dim(
            `Fetching ${sanitizeTerminalText(redactUrlCredentials(parsed.repoUrl))} for temporary tryout...`,
          ),
        );
      }
      const cloneArgs = [...SAFE_GIT_CLONE_PREFIX, "clone", "--depth", "1"];
      if (parsed.branch) {
        cloneArgs.push("--branch", parsed.branch);
      }
      cloneArgs.push("--", parsed.repoUrl, cloneTempDir);
      try {
        await execFileAsync("git", cloneArgs, {
          timeout: 60_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
      } catch (err) {
        const msg = redactUrlCredentials(err instanceof Error ? err.message : String(err));
        const safeUrl = redactUrlCredentials(parsed.repoUrl);
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                source: redactUrlCredentials(source),
                installed: [],
                error: `Failed to clone ${safeUrl}: ${msg}`,
              },
              null,
              2,
            ),
          );
        } else {
          console.error(
            pc.red(
              `Failed to clone ${sanitizeTerminalText(safeUrl)}: ${sanitizeTerminalText(msg)}`,
            ),
          );
        }
        process.exitCode = 1;
        return;
      }
      searchRoot = parsed.subpath ? path.resolve(cloneTempDir, parsed.subpath) : cloneTempDir;
      if (!pathsEqual(searchRoot, cloneTempDir) && !isPathInside(searchRoot, cloneTempDir)) {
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
        if (!pathsEqual(realSearch, realClone) && !isPathInside(realSearch, realClone)) {
          console.error(
            pc.red(
              `Unsafe symlink subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" resolves outside cloned repository.`,
            ),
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
        pc.red(
          `No skills (SKILL.md) found in ${sanitizeTerminalText(redactUrlCredentials(source))}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const inspected: Array<{ dir: string; name: string }> = [];
    const seenTryNames = new Set<string>();
    for (const dir of skillDirs) {
      const info = await inspectSkillDir(dir);
      const skillName = info.frontmatterName || info.name;
      if (!isSafeSkillSegment(skillName) || seenTryNames.has(skillName)) continue;
      seenTryNames.add(skillName);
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
    const typosquatWarnings: string[] = [];
    await fs.mkdir(projectTempDir, { recursive: true });
    const recordedSource = isLocal
      ? (archiveResolved ?? searchRoot)
      : redactUrlCredentials(parsedCanonicalSource ?? source);
    const sourceGhOwner =
      repoProvenance?.owner ??
      extractGitHubOwnerRepo(parsedCanonicalSource ?? source)?.owner ??
      null;
    const createdAt = new Date().toISOString();

    for (const item of selected) {
      const audit = await auditSkillDir(item.dir, item.name);
      const tryAuditFailed =
        audit.criticalCount > 0 || (effectiveStrictAudit && audit.warnCount > 0);
      if (tryAuditFailed && !options.allowUnsafe) {
        const reasons = effectiveStrictAudit
          ? audit.findings
              .filter((f) => f.severity === "critical" || f.severity === "warn")
              .map((f) => ({
                summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
                ...(f.snippet ? { snippet: f.snippet } : {}),
              }))
          : extractBlockedReasons(audit);
        blocked.push({
          name: item.name,
          reasons,
        });
        continue;
      }

      if (sourceGhOwner) {
        const tw = checkSkillTyposquatting(item.name, sourceGhOwner, config.trustedOwners);
        if (tw) typosquatWarnings.push(tw);
      }

      if (!options.json) {
        const summary = await inspectSkillContentsSummary(item.dir);
        if (summary.scriptFiles.length > 0 || summary.hasNodeModules || audit.warnCount > 0) {
          const kb = Math.max(1, Math.round(summary.totalBytes / 1024));
          const parts = [
            `${summary.totalFiles} file(s)`,
            `${kb} KB`,
            ...(summary.scriptFiles.length > 0
              ? [
                  `${summary.scriptFiles.length} script(s): ${summary.scriptFiles.slice(0, 4).map(sanitizeTerminalText).join(", ")}${summary.scriptFiles.length > 4 ? ", ..." : ""}`,
                ]
              : []),
            ...(summary.hasNodeModules
              ? [pc.red(`node_modules/ (${summary.nodeModulesFiles} file(s))`)]
              : []),
          ];
          console.log(
            `  ${pc.dim("Inspect:")} ${pc.bold(sanitizeTerminalText(item.name))} ${pc.dim(`(${parts.join(" · ")})`)}`,
          );
        }
      }

      const destDir = resolveSafeChildPath(projectTempDir, item.name);
      await copySkillDir(item.dir, destDir);
      localManifest.skills[item.name] = {
        mode: "link",
        temp: true,
        source: recordedSource,
        createdAt,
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
            typosquatWarnings,
            ...(repoProvenance ? { provenance: repoProvenance } : {}),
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

    for (const tw of typosquatWarnings) {
      console.warn(`${badge("TYPOSQUAT?", "red")} ${pc.yellow(sanitizeTerminalText(tw))}`);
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
      console.error(pc.dim("  Pass --allow-unsafe to override if you trust this source."));
      process.exitCode = 1;
    }
  } finally {
    if (cloneTempDir) {
      await fs.rm(cloneTempDir, { recursive: true, force: true });
    }
  }
}
