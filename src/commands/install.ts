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
import { findSimilarLibrarySkills, type SimilarSkillMatch } from "../collisions.js";
import { createSkillBackup } from "../backups.js";
import { loadConfig } from "../config.js";
import { refreshProjectLockfileIfPresent } from "../lockfile.js";
import { findProjectDuplicates } from "../duplicates.js";
import {
  defaultRunNpmSkillInstaller,
  findInstalledSkillsInSandbox,
  type NpmInstallerRunner,
} from "../install/sandbox.js";
import {
  discoverRepoPlugins,
  findSkillDirsRecursive,
  formatInvalidSourceHint,
  getBundledSkillsDir,
  getGitHeadSha,
  isValidGitRef,
  matchesGlobPattern,
  parseGitSource,
  parseNpmInstallSource,
  resolveLocalSkillSource,
  SAFE_GIT_CLONE_PREFIX,
} from "../install/sources.js";
import {
  computeDirHash,
  ensureLibraryScaffold,
  estimateTokens,
  inspectSkillDir,
  isOfflineMode,
  isValidSkillName,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  saveLibraryIndex,
} from "../library.js";
import {
  copySkillDir,
  ensurePrivateLibraryIgnored,
  pathExists,
  syncGlobal,
  syncRaycast,
} from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  normalizePathForCompare,
  pathsEqual,
  redactUrlCredentials,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  formatSkillRow,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

// Re-export split modules for backward compatibility with callers and tests
export { findInstalledSkillsInSandbox, type NpmInstallerRunner } from "../install/sandbox.js";
export {
  discoverRepoPlugins,
  findSkillDirsRecursive,
  formatInvalidSourceHint,
  getBundledSkillsDir,
  isValidGitRef,
  matchesGlobPattern,
  parseGitSource,
  parseNpmInstallSource,
  resolveLocalSkillSource,
  type ParsedGitSource,
  type RepoPluginInfo,
} from "../install/sources.js";
export {
  runMigrateCommand,
  runPinCommand,
  runUnpinCommand,
  runUpdateCommand,
  type UpdateCommandOptions,
} from "./update.js";

const execFileAsync = promisify(execFile);

const LARGE_REPO_PROMPT_THRESHOLD = 5;

export interface InstallOptions {
  bundled?: boolean;
  overwrite?: boolean;
  select?: boolean;
  skill?: string[];
  exclude?: string[];
  plugin?: string;
  group?: string;
  pin?: string;
  /** Internal: when false, checks out `pin` without marking the skill pinned in global index.yaml. */
  recordPin?: boolean;
  /** Internal: expected directory hashes per skill (verified before copying into library). */
  expectedHashes?: Record<string, string>;
  /** Internal: when true, refuse installing skills whose computed hash mismatches expectedHashes. */
  strictIntegrity?: boolean;
  list?: boolean;
  dryRun?: boolean;
  all?: boolean;
  includeDeprecated?: boolean;
  private?: boolean;
  token?: string;
  allowUnsafe?: boolean;
  strict?: boolean;
  saveIgnore?: boolean;
  project?: boolean;
  global?: boolean;
  yes?: boolean;
  offline?: boolean;
  dir?: string;
  json?: boolean;
  // Injectable hooks for tests
  npmInstallerRunner?: NpmInstallerRunner;
  fetchImpl?: typeof fetch;
}

export async function runInstallCommand(
  rawSource: string | undefined,
  options: InstallOptions,
): Promise<void> {
  if (options.bundled && rawSource) {
    console.error(
      pc.red(
        "Cannot combine --bundled with an explicit <source>. Use `skillctl install --bundled`.",
      ),
    );
    process.exitCode = 1;
    return;
  }
  if (!options.bundled && !rawSource?.trim()) {
    console.error(
      pc.red(
        "Specify a <source> (owner/repo, git URL, skills.sh URL, npm package, or local path) or pass --bundled.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  let source = rawSource?.trim() ?? "";
  if (options.bundled) {
    if (options.pin?.trim()) {
      console.error(
        pc.red(
          "--pin cannot be used with --bundled (bundled skills match your installed skillctl version).",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const bundledDir = getBundledSkillsDir();
    if (!(await pathExists(bundledDir))) {
      console.error(
        pc.red(
          `Bundled skills directory not found (${bundledDir}). Install directly from GitHub instead: \`skillctl install rogreyroom/skillctl\`.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    source = bundledDir;
  }

  const isPreviewOnly = Boolean(options.list || options.dryRun);
  const effectiveToken = options.token ?? process.env.SKILLCTL_INSTALL_TOKEN;
  const isPrivateInstall = Boolean(options.private || effectiveToken);
  const groupName = options.group?.replace(/^@/, "").trim();
  if (groupName && (!isValidSkillName(groupName) || groupName.length > MAX_SKILL_NAME_LENGTH)) {
    console.error(
      pc.red(
        `Invalid group name "${groupName}". Use kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars, e.g. emil, pstack, document-skills).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  if (options.project && options.global) {
    console.error(pc.red("Cannot combine --project with --global on `skillctl install`."));
    process.exitCode = 1;
    return;
  }

  // Prevent accidentally running `install --project` against $HOME (whose .agents/skills IS global)
  if (options.project) {
    const resolvedDir = await resolveProjectDir(options.dir);
    if (isHomeDirectory(resolvedDir)) {
      console.error(
        pc.red(
          `Refusing to use --project in your home directory (${resolvedDir}) because ~/.agents/skills is your global directory.`,
        ),
      );
      console.error(
        pc.dim("  Run inside a project repository, pass --dir <project>, or use --global instead."),
      );
      process.exitCode = 1;
      return;
    }
  }

  const pinRef = options.pin?.trim();
  if (pinRef && !isValidGitRef(pinRef)) {
    console.error(pc.red(`Invalid git ref "${sanitizeTerminalText(pinRef)}" for --pin.`));
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  if (!isPreviewOnly) {
    await ensureLibraryScaffold(config.libraryPath);
  }
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const destBaseDir = isPrivateInstall ? privateLibraryDir : librarySkillsDir;

  let searchRoot = path.resolve(source);
  let repoRootForGit = searchRoot;
  let tempDir: string | null = null;
  let npmPkgSpec: string | null = null;
  let parsedSkillHint: string | undefined;
  let parsedCanonicalSource: string | undefined;
  let repoProvenance: RepoProvenance | null = null;
  const effectiveStrictAudit = Boolean(options.strict || config.audit?.blockOnWarn);

  try {
    const archiveResolved = await resolveLocalArchiveSource(source);
    const localResolved = archiveResolved ? null : await resolveLocalSkillSource(source);
    const isLocal = localResolved !== null || archiveResolved !== null;
    if (archiveResolved) {
      if (pinRef) {
        const msg = "--pin is only supported for git sources, not archive files.";
        if (options.json) {
          console.log(JSON.stringify({ installed: [], error: msg }, null, 2));
        } else {
          console.error(pc.red(msg));
        }
        process.exitCode = 1;
        return;
      }
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-install-archive-"));
      if (!options.json) {
        console.log(pc.dim(`Extracting archive ${sanitizeTerminalText(archiveResolved)}...`));
      }
      try {
        await extractSkillArchive(archiveResolved, tempDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (options.json) {
          console.log(
            JSON.stringify({ installed: [], error: `Failed to extract archive: ${msg}` }, null, 2),
          );
        } else {
          console.error(
            `${badge("BLOCKED", "red")} ${pc.red(`Failed to extract archive: ${sanitizeTerminalText(msg)}`)}`,
          );
        }
        process.exitCode = 1;
        return;
      }
      searchRoot = tempDir;
      repoRootForGit = tempDir;
    } else if (localResolved) {
      searchRoot = localResolved;
      repoRootForGit = localResolved;
    }

    if (localResolved && pinRef) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-install-pin-"));
      if (!options.json) {
        console.log(
          pc.dim(
            `Cloning local repository ${sanitizeTerminalText(searchRoot)} @ ${sanitizeTerminalText(pinRef)}...`,
          ),
        );
      }
      await execFileAsync("git", [...SAFE_GIT_CLONE_PREFIX, "clone", "--", searchRoot, tempDir]);
      await execFileAsync(
        "git",
        [...SAFE_GIT_CLONE_PREFIX, "checkout", "--quiet", "--detach", pinRef],
        {
          cwd: tempDir,
        },
      );
      repoRootForGit = tempDir;
      searchRoot = tempDir;
    } else if (!isLocal) {
      if (isOfflineMode(options.offline)) {
        console.error(
          pc.red(
            `Cannot install remote source "${sanitizeTerminalText(redactUrlCredentials(source))}" in --offline mode. Re-run without --offline when online, or install from a local folder / --bundled.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      npmPkgSpec = parseNpmInstallSource(source);
      if (npmPkgSpec) {
        if (pinRef) {
          console.error(
            pc.red(
              "--pin is only supported for git sources, not npm installer packages (pin the npm package version directly, e.g. @scope/pkg@1.2.3).",
            ),
          );
          process.exitCode = 1;
          return;
        }
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-npm-install-"));
        const workDir = path.join(tempDir, "workspace");
        await fs.mkdir(workDir, { recursive: true });
        if (!options.json) {
          console.log(
            pc.dim(
              `Running npm installer ${npmPkgSpec} in isolated sandbox${effectiveToken ? " (with token)" : ""}...`,
            ),
          );
        }
        const runner = options.npmInstallerRunner ?? defaultRunNpmSkillInstaller;
        await runner({
          pkgSpec: npmPkgSpec,
          token: effectiveToken,
          sandboxRoot: tempDir,
          workDir,
          silent: Boolean(options.json),
        });
        searchRoot = tempDir;
        repoRootForGit = tempDir;
      } else {
        const parsed = parseGitSource(source);
        if (!parsed) {
          console.error(pc.red(formatInvalidSourceHint(source, "install", options.skill)));
          process.exitCode = 1;
          return;
        }
        parsedSkillHint = parsed.skillHint;
        parsedCanonicalSource = parsed.canonicalSource;

        // Lightweight GitHub provenance check (age, stars, trusted owner; skipped offline, non-fatal on API error)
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
            !isPreviewOnly &&
            (repoProvenance.isNewRepo || repoProvenance.hasPopularityAnomaly) &&
            !options.yes &&
            isInteractiveTty()
          ) {
            const proceed = await p.confirm({
              message: `Continue installing from "${sanitizeTerminalText(repoProvenance.ownerRepo)}" despite provenance warning(s)?`,
              initialValue: false,
            });
            if (p.isCancel(proceed) || !proceed) {
              p.cancel("Install cancelled.");
              return;
            }
          }
        }

        const safeRepoUrl = redactUrlCredentials(parsed.repoUrl);
        if (
          /^http:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/i.test(safeRepoUrl) &&
          !options.json
        ) {
          console.warn(
            pc.yellow(
              `Warning: cloning over unencrypted HTTP (${sanitizeTerminalText(safeRepoUrl)}). Prefer HTTPS or SSH.`,
            ),
          );
        }
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-install-"));
        if (!options.json) {
          console.log(
            pc.dim(
              `Cloning ${sanitizeTerminalText(safeRepoUrl)}${pinRef ? ` @ ${sanitizeTerminalText(pinRef)}` : ""}...`,
            ),
          );
        }
        const gitOpts = {
          timeout: 60_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        };
        try {
          if (pinRef) {
            // Omit --branch when --pin is set so pinning to a tag/commit on another branch still works
            const cloneArgs = [...SAFE_GIT_CLONE_PREFIX, "clone", "--", parsed.repoUrl, tempDir];
            await execFileAsync("git", cloneArgs, gitOpts);
            await execFileAsync(
              "git",
              [...SAFE_GIT_CLONE_PREFIX, "checkout", "--quiet", "--detach", pinRef],
              {
                ...gitOpts,
                cwd: tempDir,
              },
            );
          } else {
            const cloneArgs = [...SAFE_GIT_CLONE_PREFIX, "clone", "--depth", "1"];
            if (parsed.branch) {
              cloneArgs.push("--branch", parsed.branch);
            }
            cloneArgs.push("--", parsed.repoUrl, tempDir);
            await execFileAsync("git", cloneArgs, gitOpts);
          }
        } catch (err) {
          const msg = redactUrlCredentials(err instanceof Error ? err.message : String(err));
          if (options.json) {
            console.log(
              JSON.stringify(
                {
                  source: redactUrlCredentials(source),
                  installed: [],
                  error: `Failed to clone ${safeRepoUrl}: ${msg}`,
                },
                null,
                2,
              ),
            );
          } else {
            console.error(
              pc.red(
                `Failed to clone ${sanitizeTerminalText(safeRepoUrl)}: ${sanitizeTerminalText(msg)}`,
              ),
            );
          }
          process.exitCode = 1;
          return;
        }
        repoRootForGit = tempDir;
        searchRoot = parsed.subpath ? path.resolve(tempDir, parsed.subpath) : tempDir;
        if (!pathsEqual(searchRoot, tempDir) && !isPathInside(searchRoot, tempDir)) {
          console.error(
            pc.red(`Unsafe subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" in URL.`),
          );
          process.exitCode = 1;
          return;
        }
        // Prevent git-committed symlink subpaths from escaping the clone directory
        try {
          const [realTemp, realSearch] = await Promise.all([
            fs.realpath(tempDir),
            fs.realpath(searchRoot),
          ]);
          if (!pathsEqual(realSearch, realTemp) && !isPathInside(realSearch, realTemp)) {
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
    }

    const plugins = npmPkgSpec
      ? []
      : await discoverRepoPlugins(searchRoot, Boolean(options.includeDeprecated));
    const pluginBySkillDir = new Map<string, string[]>();
    for (const pl of plugins) {
      for (const d of pl.skillDirs) {
        const key = normalizePathForCompare(d);
        const list = pluginBySkillDir.get(key) ?? [];
        list.push(pl.name);
        pluginBySkillDir.set(key, list);
      }
    }

    let skillDirs: string[];
    if (npmPkgSpec) {
      skillDirs = await findInstalledSkillsInSandbox(searchRoot);
    } else if (options.plugin) {
      const wantedPlugin = plugins.find(
        (pl) => pl.name.toLowerCase() === options.plugin!.trim().toLowerCase(),
      );
      if (!wantedPlugin) {
        const available = plugins.map((pl) => sanitizeTerminalText(pl.name)).join(", ");
        console.error(
          pc.red(
            available
              ? `Plugin "${sanitizeTerminalText(options.plugin)}" not found. Available plugin(s): ${available}`
              : `No plugin manifest (.claude-plugin/marketplace.json or plugin.json) found in ${sanitizeTerminalText(redactUrlCredentials(source))}.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      skillDirs = wantedPlugin.skillDirs;
    } else {
      skillDirs = await findSkillDirsRecursive(searchRoot, {
        includeDeprecated: Boolean(options.includeDeprecated),
      });
    }

    if (skillDirs.length === 0) {
      console.error(
        pc.red(
          `No SKILL.md folders found in ${sanitizeTerminalText(redactUrlCredentials(source))}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const inspected: Array<{
      dir: string;
      name: string;
      description?: string;
      descriptionChars?: number;
      estimatedTokens?: number;
      plugins: string[];
    }> = [];
    const seenSkillNames = new Set<string>();
    for (const dir of skillDirs) {
      const info = await inspectSkillDir(dir);
      const skillName = info.frontmatterName || info.name;
      if (!isSafeSkillSegment(skillName)) {
        if (!options.json) {
          console.warn(
            pc.yellow(
              `Skipping unsafe skill name "${sanitizeTerminalText(skillName)}" from ${dir}.`,
            ),
          );
        }
        continue;
      }
      if (seenSkillNames.has(skillName)) {
        if (!options.json) {
          console.warn(
            pc.yellow(`Skipping duplicate skill "${sanitizeTerminalText(skillName)}" from ${dir}.`),
          );
        }
        continue;
      }
      seenSkillNames.add(skillName);
      inspected.push({
        dir,
        name: skillName,
        description: info.description,
        descriptionChars: info.descriptionChars,
        estimatedTokens: info.estimatedTokens,
        plugins: pluginBySkillDir.get(normalizePathForCompare(dir)) ?? [],
      });
    }

    let selected = inspected;
    let notFound: string[] = [];

    // Filter by --skill flag(s) (or skill segment extracted from skills.sh/<owner>/<repo>/<skill>)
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
      const foundNames = new Set(selected.map((s) => s.name));
      notFound = [...wanted].filter((n) => !foundNames.has(n));
      if (notFound.length > 0 && !options.json) {
        console.log(
          pc.yellow(
            `Requested skill(s) not found in source: ${notFound.map(sanitizeTerminalText).join(", ")}`,
          ),
        );
        if (notFound.some((n) => n.includes("/"))) {
          console.log(
            pc.dim(
              "  Hint: --skill expects a skill name (not owner/repo). Available in this source: " +
                inspected.map((i) => sanitizeTerminalText(i.name)).join(", "),
            ),
          );
        }
      }
      if (selected.length === 0) {
        process.exitCode = 1;
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                source: redactUrlCredentials(source),
                private: isPrivateInstall,
                installed: [],
                skipped: [],
                skippedPrivateShadow: [],
                blocked: [],
                auditWarnings: [],
                typosquatWarnings: [],
                frontmatterWarnings: [],
                notFound,
              },
              null,
              2,
            ),
          );
        }
        return;
      }
    }

    // Filter by --exclude pattern(s)
    if (options.exclude && options.exclude.length > 0) {
      const patterns = options.exclude
        .flatMap((s) => s.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      if (patterns.length > 0) {
        selected = selected.filter(
          (item) => !patterns.some((pat) => matchesGlobPattern(item.name, pat)),
        );
      }
    }

    // Preview mode (--list / --dry-run)
    if (isPreviewOnly) {
      const audits = new Map(
        await Promise.all(
          selected.map(async (s) => [s.name, await auditSkillDir(s.dir, s.name)] as const),
        ),
      );
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              source: npmPkgSpec ? `npm:${npmPkgSpec}` : redactUrlCredentials(source),
              private: isPrivateInstall,
              plugins: plugins.map((pl) => ({
                name: pl.name,
                description: pl.description ?? null,
                count: pl.skillDirs.length,
              })),
              skills: selected.map((s) => {
                const audit = audits.get(s.name);
                return {
                  name: s.name,
                  description: s.description ?? null,
                  estimatedTokens: s.estimatedTokens ?? 0,
                  plugins: s.plugins,
                  audit: audit
                    ? {
                        criticalCount: audit.criticalCount,
                        warnCount: audit.warnCount,
                        infoCount: audit.infoCount,
                      }
                    : null,
                };
              }),
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(
        sectionHeader(
          `Available skills (${selected.length})`,
          sanitizeTerminalText(npmPkgSpec ? `npm:${npmPkgSpec}` : redactUrlCredentials(source)),
        ),
      );
      if (plugins.length > 0 && !options.plugin) {
        console.log(
          pc.dim(
            `  Plugins: ${plugins.map((pl) => `${sanitizeTerminalText(pl.name)} (${pl.skillDirs.length})`).join(", ")} — filter with --plugin <name>`,
          ),
        );
      }
      const nameWidth = Math.max(...selected.map((s) => s.name.length), 12);
      for (const item of selected) {
        const badges = item.plugins.map((pl) => badge(sanitizeTerminalText(pl), "magenta"));
        if (isPrivateInstall) badges.unshift(badge("private", "yellow"));
        const audit = audits.get(item.name);
        if (audit && audit.criticalCount > 0) {
          badges.push(badge("UNSAFE", "red"));
        } else if (audit && audit.warnCount > 0) {
          badges.push(badge("WARN", "yellow"));
        }
        console.log(
          formatSkillRow({
            name: item.name,
            nameWidth,
            badges,
            description: item.description,
          }),
        );
      }
      console.log("");
      return;
    }

    // Interactive picker when --select is passed, OR safety prompt for large repos in TTY
    if (options.select && selected.length > 1 && !isInteractiveTty()) {
      console.error(
        pc.red(
          "`--select` requires an interactive TTY. Pass `--skill <name>` or `--all` in non-interactive environments.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const shouldPromptSelect =
      selected.length > 1 &&
      !options.json &&
      (options.select ||
        (!options.all &&
          !options.skill?.length &&
          !options.plugin &&
          selected.length > LARGE_REPO_PROMPT_THRESHOLD &&
          isInteractiveTty()));

    if (shouldPromptSelect) {
      const chosen = await p.multiselect({
        message: `Found ${selected.length} skills in ${sanitizeTerminalText(redactUrlCredentials(source))} — select skills to install (or re-run with --all):`,
        options: selected.map((item) => ({
          value: item.name,
          label: sanitizeTerminalText(item.name),
          hint: item.description ? sanitizeTerminalText(item.description) : undefined,
        })),
      });
      if (p.isCancel(chosen)) {
        p.cancel("Install cancelled.");
        return;
      }
      const chosenSet = new Set(chosen as string[]);
      selected = selected.filter((item) => chosenSet.has(item.name));
    }

    let gitIgnoreNote: { repoRoot: string; pattern: string } | null = null;
    if (isPrivateInstall && selected.length > 0) {
      await fs.mkdir(destBaseDir, { recursive: true });
      gitIgnoreNote = await ensurePrivateLibraryIgnored(destBaseDir);
    }

    const installed: string[] = [];
    const installedHashes = new Map<string, string>();
    const skipped: string[] = [];
    const skippedPrivateShadow: string[] = [];
    const blocked: Array<{ name: string; reasons: BlockedAuditReason[] }> = [];
    const auditWarnings: Array<{ name: string; count: number }> = [];
    const typosquatWarnings: string[] = [];
    const frontmatterHints: string[] = [];
    const overriddenAuditCodes = new Map<string, string[]>();
    const preIndex = await loadLibraryIndex(config.libraryPath);
    const sourceGhOwner =
      repoProvenance?.owner ??
      extractGitHubOwnerRepo(parsedCanonicalSource ?? source)?.owner ??
      null;

    // Snapshot existing library skills before copying so we can warn about similar-skill overlaps
    const preInstallLibrarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryDir,
    ).catch(() => []);
    const installedInfos: Array<{ name: string; description?: string }> = [];

    for (const item of selected) {
      const skillName = item.name;
      const destDir = resolveSafeChildPath(destBaseDir, skillName);

      // Guard against installing a public copy that would be silently shadowed by an existing private skill
      let existingPrivDirToRemove: string | null = null;
      if (!isPrivateInstall) {
        const existingPrivDir = resolveSafeChildPath(privateLibraryDir, skillName);
        if ((await pathExists(existingPrivDir)) || preIndex.skills[skillName]?.private) {
          if (!options.overwrite) {
            skippedPrivateShadow.push(skillName);
            continue;
          }
          existingPrivDirToRemove = existingPrivDir;
        }
      }

      const exists = await pathExists(destDir);
      if (exists && !options.overwrite) {
        skipped.push(skillName);
        continue;
      }

      // Never apply pre-existing index.yaml auditIgnore on fresh/arbitrary installs,
      // so an untrusted source cannot bypass security checks by reusing an allowlisted name.
      const audit = await auditSkillDir(item.dir, skillName);
      const auditFailed = audit.criticalCount > 0 || (effectiveStrictAudit && audit.warnCount > 0);
      if (auditFailed && !options.allowUnsafe) {
        const reasons = effectiveStrictAudit
          ? audit.findings
              .filter((f) => f.severity === "critical" || f.severity === "warn")
              .map((f) => ({
                summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
                ...(f.snippet ? { snippet: f.snippet } : {}),
              }))
          : extractBlockedReasons(audit);
        blocked.push({
          name: skillName,
          reasons,
        });
        continue;
      }
      if (auditFailed && options.allowUnsafe) {
        const overriddenCodes = [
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
        if (overriddenCodes.length > 0) {
          overriddenAuditCodes.set(skillName, overriddenCodes);
        }
      }
      if (audit.warnCount > 0) {
        auditWarnings.push({ name: skillName, count: audit.warnCount });
      }

      if (!options.bundled && sourceGhOwner) {
        const typoWarn = checkSkillTyposquatting(skillName, sourceGhOwner, config.trustedOwners);
        if (typoWarn) {
          typosquatWarnings.push(typoWarn);
        }
      }

      // Zero-Surprise Install summary when a skill bundles scripts, node_modules, or warnings
      if (!options.json && !options.bundled) {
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
            `  ${pc.dim("Inspect:")} ${pc.bold(sanitizeTerminalText(skillName))} ${pc.dim(`(${parts.join(" · ")})`)}`,
          );
        }
      }

      const expectedHash = options.expectedHashes?.[skillName];
      if (expectedHash) {
        const actualHash = await computeDirHash(item.dir);
        if (actualHash !== expectedHash) {
          if (!options.json) {
            console.error(
              `${badge("HASH MISMATCH", "red")} ${pc.yellow(`Upstream "${sanitizeTerminalText(skillName)}" hash (${actualHash}) differs from manifest lock hash (${sanitizeTerminalText(expectedHash)}).`)}`,
            );
          }
          if (options.strictIntegrity) {
            blocked.push({
              name: skillName,
              reasons: [
                {
                  summary: `[hash-mismatch] Expected lock hash ${expectedHash}, got ${actualHash}.`,
                },
              ],
            });
            process.exitCode = 1;
            continue;
          }
        }
      }

      if (exists) {
        const [existingHash, incomingHash] = await Promise.all([
          computeDirHash(destDir).catch(() => null),
          computeDirHash(item.dir).catch(() => null),
        ]);
        if (!existingHash || !incomingHash || existingHash !== incomingHash) {
          await createSkillBackup(destDir, {
            skill: skillName,
            reason: options.bundled ? "upgrade" : "install",
            isPrivate: isPrivateInstall,
            commit: preIndex.skills[skillName]?.commit,
            source: preIndex.skills[skillName]?.source,
          });
        }
      }
      if (existingPrivDirToRemove && (await pathExists(existingPrivDirToRemove))) {
        await createSkillBackup(existingPrivDirToRemove, {
          skill: skillName,
          reason: options.bundled ? "upgrade" : "install",
          isPrivate: true,
          commit: preIndex.skills[skillName]?.commit,
          source: preIndex.skills[skillName]?.source,
        });
      }

      const installedHash = await copySkillDir(item.dir, destDir);
      installedHashes.set(skillName, installedHash);
      if (existingPrivDirToRemove) {
        await fs.rm(existingPrivDirToRemove, { recursive: true, force: true });
      }
      try {
        const postInfo = await inspectSkillDir(destDir);
        installedInfos.push({
          name: skillName,
          description: postInfo.description ?? item.description,
        });
        if (
          postInfo.issues.some(
            (i) => i.code === "invalid-frontmatter" || i.code === "duplicate-frontmatter-key",
          )
        ) {
          frontmatterHints.push(skillName);
        }
      } catch {
        installedInfos.push({ name: skillName, description: item.description });
      }
      installed.push(skillName);
    }

    const similarWarnings: SimilarSkillMatch[] =
      installedInfos.length > 0 && preInstallLibrarySkills.length > 0
        ? findSimilarLibrarySkills(installedInfos, preInstallLibrarySkills)
        : [];

    const blockedSet = new Set(blocked.map((b) => b.name));
    const allowedSelected = selected.filter((s) => !blockedSet.has(s.name));

    const headSha = npmPkgSpec ? undefined : await getGitHeadSha(repoRootForGit);
    const nowIso = new Date().toISOString();

    // Detect if newly installed private skills shadow existing free/public copies in agent-skills/skills/
    const shadowedPublic: string[] = [];
    if (isPrivateInstall && installed.length > 0) {
      for (const skillName of installed) {
        const pubDir = resolveSafeChildPath(librarySkillsDir, skillName);
        if (await pathExists(pubDir)) {
          shadowedPublic.push(skillName);
        }
      }
    }

    let removedShadowedPublic: string[] = [];
    if (shadowedPublic.length > 0) {
      let shouldRemovePublic = Boolean(options.overwrite);
      if (!shouldRemovePublic && !options.yes && !options.json && isInteractiveTty()) {
        const answer = await p.confirm({
          message: `Found ${shadowedPublic.length} matching skill(s) in your public library (${shadowedPublic.join(", ")}). Remove superseded public copies so private-skills/ is the single source of truth?`,
          initialValue: true,
        });
        if (!p.isCancel(answer)) {
          shouldRemovePublic = Boolean(answer);
        }
      }

      if (shouldRemovePublic) {
        for (const skillName of shadowedPublic) {
          const pubDir = resolveSafeChildPath(librarySkillsDir, skillName);
          await fs.rm(pubDir, { recursive: true, force: true });
          removedShadowedPublic.push(skillName);
        }
      }
    }

    // Optionally persist overridden critical rule codes into index.yaml auditIgnore
    let savedIgnoreRulesCount = 0;
    if (overriddenAuditCodes.size > 0) {
      let shouldSaveIgnore = Boolean(options.saveIgnore);
      if (!shouldSaveIgnore && !options.yes && !options.json && isInteractiveTty()) {
        const previewList = [...overriddenAuditCodes.entries()]
          .map(([s, codes]) => `${sanitizeTerminalText(s)} (${codes.join(", ")})`)
          .join("; ");
        const answer = await p.confirm({
          message: `Save overridden audit rule(s) to auditIgnore in index.yaml for ${previewList}? (New rule types will still be blocked.)`,
          initialValue: false,
        });
        if (!p.isCancel(answer)) {
          shouldSaveIgnore = Boolean(answer);
        }
      }
      if (!shouldSaveIgnore) {
        overriddenAuditCodes.clear();
      }
    }

    if (installed.length > 0 || (groupName && allowedSelected.length > 0)) {
      const index = await loadLibraryIndex(config.libraryPath);
      const recordedSource = options.bundled
        ? "rogreyroom/skillctl"
        : npmPkgSpec
          ? `npm:${npmPkgSpec}`
          : isLocal
            ? (archiveResolved ?? localResolved ?? source)
            : redactUrlCredentials(parsedCanonicalSource ?? source);
      for (const skillName of installed) {
        const extraIgnores = overriddenAuditCodes.get(skillName);
        const mergedAuditIgnore = extraIgnores
          ? [...new Set([...(index.skills[skillName]?.auditIgnore ?? []), ...extraIgnores])].sort()
          : index.skills[skillName]?.auditIgnore;
        if (extraIgnores) {
          savedIgnoreRulesCount += extraIgnores.length;
        }
        const skillHash = installedHashes.get(skillName);
        const nextEntry = {
          ...(index.skills[skillName] ?? {}),
          source: recordedSource,
          ...(isPrivateInstall ? { private: true } : {}),
          ...(headSha ? { commit: headSha } : {}),
          ...(skillHash ? { hash: skillHash } : {}),
          ...(pinRef && options.recordPin !== false ? { pinned: true, ref: pinRef } : {}),
          updatedAt: nowIso,
          ...(mergedAuditIgnore && mergedAuditIgnore.length > 0
            ? { auditIgnore: mergedAuditIgnore }
            : {}),
        };
        if (!isPrivateInstall) {
          delete nextEntry.private;
        }
        index.skills[skillName] = nextEntry;
      }
      if (groupName && allowedSelected.length > 0) {
        const groupMembers = allowedSelected.map((s) => s.name);
        const existingGroup = index.groups?.[groupName] ?? [];
        index.groups = {
          ...(index.groups ?? {}),
          [groupName]: [...new Set([...existingGroup, ...groupMembers])].sort(),
        };
      }
      await saveLibraryIndex(config.libraryPath, index);

      // Re-sync global & Raycast symlinks whenever private skills replace or shadow public ones
      if (isPrivateInstall && shadowedPublic.length > 0) {
        await syncGlobal(config, index);
        await syncRaycast(config, index);
      }
    }

    if (options.json) {
      // Honor explicit --project / --global activation before emitting JSON
      let activatedScope: "library" | "project" | "global" = "library";
      if (installed.length > 0 && options.global) {
        const latestIndex = await loadLibraryIndex(config.libraryPath);
        latestIndex.global = [...new Set([...latestIndex.global, ...installed])].sort();
        await saveLibraryIndex(config.libraryPath, latestIndex);
        await syncGlobal(config, latestIndex);
        await syncRaycast(config, latestIndex);
        activatedScope = "global";
      } else if (installed.length > 0 && options.project) {
        const { runProjectAddCommand } = await import("./project.js");
        const prevExitCode = process.exitCode;
        const origLog = console.log;
        console.log = () => {};
        try {
          await runProjectAddCommand(installed, {
            dir: options.dir,
            link: true,
          });
        } finally {
          console.log = origLog;
        }
        if (process.exitCode === prevExitCode) {
          activatedScope = "project";
        }
      }
      let lockfileUpdated = false;
      if (activatedScope === "project" && installed.length > 0) {
        try {
          lockfileUpdated = await refreshProjectLockfileIfPresent(options.dir, installed);
        } catch {
          // Non-fatal
        }
      }
      console.log(
        JSON.stringify(
          {
            source: redactUrlCredentials(source),
            private: isPrivateInstall,
            installed: installed.sort(),
            skipped: skipped.sort(),
            skippedPrivateShadow: skippedPrivateShadow.sort(),
            blocked: blocked.map((b) => ({
              name: b.name,
              reasons: b.reasons.map((r) => r.summary),
              findings: b.reasons,
            })),
            auditWarnings,
            typosquatWarnings,
            ...(repoProvenance ? { provenance: repoProvenance } : {}),
            frontmatterWarnings: frontmatterHints.sort(),
            similarWarnings,
            notFound,
            ...(activatedScope !== "library" ? { activated: activatedScope } : {}),
            ...(lockfileUpdated ? { lockfileUpdated: true } : {}),
          },
          null,
          2,
        ),
      );
      if (blocked.length > 0) process.exitCode = 1;
      return;
    }

    if (skippedPrivateShadow.length > 0) {
      console.log(
        pc.yellow(
          `Skipped skill(s) that already exist in private-skills/ (pass --overwrite to replace with public copy): ${skippedPrivateShadow.map(sanitizeTerminalText).join(", ")}`,
        ),
      );
    }

    if (installed.length > 0) {
      if (isPrivateInstall) {
        console.log(
          `${badge("private", "yellow")} ${pc.green(`Installed ${installed.length} private skill(s) into ${destBaseDir}: ${installed.join(", ")}`)}`,
        );
        if (gitIgnoreNote) {
          console.log(
            pc.dim(
              `  Ensured "${gitIgnoreNote.pattern}" is ignored in ${path.join(gitIgnoreNote.repoRoot, ".gitignore")}.`,
            ),
          );
        }
        if (removedShadowedPublic.length > 0) {
          console.log(
            pc.dim(
              `  Removed ${removedShadowedPublic.length} superseded public copy(s) from ${librarySkillsDir}: ${removedShadowedPublic.join(", ")}`,
            ),
          );
          console.log(
            pc.dim(
              "  Tip: run `skillctl sync --all` to retarget existing project symlinks to private-skills/.",
            ),
          );
        } else if (shadowedPublic.length > 0) {
          console.log(
            pc.yellow(
              `  Note: ${shadowedPublic.length} skill(s) also exist in ${librarySkillsDir} (${shadowedPublic.join(", ")}). Private versions take precedence — run \`skillctl doctor --fix\` or pass \`--overwrite\` to remove the old public copies.`,
            ),
          );
        }
      } else {
        console.log(
          pc.green(`Installed ${installed.length} skill(s) into library: ${installed.join(", ")}`),
        );
      }
    }
    if (groupName && allowedSelected.length > 0) {
      console.log(
        pc.cyan(
          `Registered ${allowedSelected.length} skill(s) under group @${groupName} in index.yaml.`,
        ),
      );
    }
    for (const tw of typosquatWarnings) {
      console.warn(`${badge("TYPOSQUAT?", "red")} ${pc.yellow(sanitizeTerminalText(tw))}`);
    }
    if (auditWarnings.length > 0) {
      console.log(
        pc.yellow(
          `Security audit warning(s) for: ${auditWarnings.map((w) => `${sanitizeTerminalText(w.name)} (${w.count})`).join(", ")}. Run \`skillctl audit\` for details.`,
        ),
      );
    }
    if (frontmatterHints.length > 0) {
      console.log(
        pc.yellow(
          `Frontmatter YAML issue(s) detected in: ${frontmatterHints.map(sanitizeTerminalText).join(", ")}. Run \`skillctl doctor --fix\` (auto-quotes unquoted description colons) or \`skillctl edit <skill>\`.`,
        ),
      );
    }
    if (similarWarnings.length > 0) {
      console.log(pc.yellow(`Similar skill overlap detected with your existing library:`));
      for (const sw of similarWarnings) {
        const pct = Math.round(sw.similarity * 100);
        console.log(
          `  ${pc.yellow("•")} ${pc.bold(sanitizeTerminalText(sw.candidate))} overlaps with ${pc.bold(sanitizeTerminalText(sw.existingSkill))} ${pc.dim(`(${pct}% · shared: ${sw.sharedKeywords.slice(0, 6).join(", ")})`)}`,
        );
      }
      console.log(
        pc.dim(
          '  Tip: keep descriptions distinct or add a "Do not use for..." clause to avoid trigger collisions.',
        ),
      );
    }
    if (savedIgnoreRulesCount > 0) {
      console.log(
        pc.dim(
          `  Saved ${savedIgnoreRulesCount} auditIgnore rule(s) to index.yaml (other security checks remain active).`,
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
        pc.dim("  Review the source before installing, or pass --allow-unsafe to override."),
      );
      process.exitCode = 1;
    }
    if (skipped.length > 0) {
      console.log(
        pc.yellow(`Skipped existing skill(s) (pass --overwrite to replace): ${skipped.join(", ")}`),
      );
    }

    // Optional post-install activation (explicit --project / --global, or interactive prompt in TTY)
    if (installed.length > 0) {
      type PostInstallScope = "library" | "project" | "global";
      let postScope: PostInstallScope = options.project
        ? "project"
        : options.global
          ? "global"
          : "library";

      const shouldAskPostScope =
        postScope === "library" &&
        !options.yes &&
        !options.json &&
        options.recordPin !== false &&
        !options.expectedHashes &&
        isInteractiveTty();

      let resolvedProjectForPrompt: string | undefined;
      if (shouldAskPostScope) {
        try {
          resolvedProjectForPrompt = await resolveProjectDir(options.dir);
        } catch {
          resolvedProjectForPrompt = process.cwd();
        }
        const isHomeDir = isHomeDirectory(resolvedProjectForPrompt);
        const installedSet = new Set(installed);
        const totalDescChars = inspected
          .filter((i) => installedSet.has(i.name))
          .reduce((sum, i) => sum + (i.descriptionChars ?? 0), 0);
        const descTokens = estimateTokens(totalDescChars);
        const tokenNote = descTokens > 0 ? ` (~${descTokens} desc tokens in every session)` : "";

        const scopeOptions: Array<{
          value: PostInstallScope;
          label: string;
          hint?: string;
        }> = [
          {
            value: "library",
            label: "Library only",
            hint: "keep in central library; add per-project later with `skillctl add`",
          },
          ...(!isHomeDir
            ? [
                {
                  value: "project" as const,
                  label: `Add to current project (${sanitizeTerminalText(path.basename(resolvedProjectForPrompt))})`,
                  hint: "link as personal symlink(s) in .skillctl.local.json",
                },
              ]
            : []),
          {
            value: "global",
            label: "Enable globally (~/.agents/skills)",
            hint: `active in every project${tokenNote}`,
          },
        ];

        const chosenScope = await p.select<PostInstallScope>({
          message: `Activate ${installed.length === 1 ? `"${sanitizeTerminalText(installed[0]!)}"` : `these ${installed.length} skill(s)`} now?`,
          options: scopeOptions,
        });
        if (!p.isCancel(chosenScope)) {
          postScope = chosenScope;
        }
      }

      if (postScope === "project") {
        const { runProjectAddCommand } = await import("./project.js");
        const targetProjectDir = options.dir ?? resolvedProjectForPrompt;
        await runProjectAddCommand(installed, {
          dir: targetProjectDir,
          link: true,
        });
        try {
          if (await refreshProjectLockfileIfPresent(targetProjectDir, installed)) {
            console.log(pc.dim("Updated skillctl.lock with verified SHA-256 hashes."));
          }
        } catch {
          // Non-fatal: lockfile refresh can be run explicitly via `skillctl lock`
        }
      } else if (postScope === "global") {
        const latestIndex = await loadLibraryIndex(config.libraryPath);
        latestIndex.global = [...new Set([...latestIndex.global, ...installed])].sort();
        await saveLibraryIndex(config.libraryPath, latestIndex);
        await syncGlobal(config, latestIndex);
        await syncRaycast(config, latestIndex);
        console.log(
          pc.cyan(
            `Enabled ${installed.length} skill(s) globally: ${installed.map(sanitizeTerminalText).join(", ")}`,
          ),
        );
        const projectsToCheck = [
          ...new Set([
            ...(resolvedProjectForPrompt ? [resolvedProjectForPrompt] : []),
            ...config.trackedProjects,
          ]),
        ];
        const dupProjects = await findProjectDuplicates(installed, projectsToCheck);
        if (dupProjects.length > 0) {
          console.log(
            pc.yellow(
              `Note: installed global skill(s) also exist in ${dupProjects.length} project manifest(s). Run \`skillctl doctor --all --fix\` to remove project duplicates.`,
            ),
          );
        }
      }
    }
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}
