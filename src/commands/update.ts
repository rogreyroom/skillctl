import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { extractSkillArchive, isArchiveFileName, resolveLocalArchiveSource } from "../archive.js";
import {
  applyAuditIgnore,
  auditSkillDir,
  extractBlockedReasons,
  isValidAuditRuleCode,
  type BlockedAuditReason,
} from "../audit.js";
import { createSkillBackup } from "../backups.js";
import { loadConfig } from "../config.js";
import { refreshProjectLockfileIfPresent } from "../lockfile.js";
import {
  defaultRunNpmSkillInstaller,
  findInstalledSkillsInSandbox,
  type NpmInstallerRunner,
} from "../install/sandbox.js";
import {
  findSkillDirsRecursive,
  getGitHeadSha,
  isValidGitRef,
  parseGitSource,
  parseNpmInstallSource,
  resolveLocalSkillSource,
  SAFE_GIT_CLONE_PREFIX,
} from "../install/sources.js";
import {
  computeDirHash,
  ensureLibraryScaffold,
  inspectSkillDir,
  isOfflineMode,
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import { copySkillDir, ensurePrivateLibraryIgnored, pathExists } from "../linker.js";
import {
  getGlobalAgentsSkillsDir,
  getGlobalClaudeSkillsDir,
  getHomeDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  redactUrlCredentials,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText, sectionHeader } from "../ui.js";
import {
  collectOutdatedDetails,
  type LsRemoteRunner,
  type OutdatedSkillDetail,
} from "./outdated.js";

const execFileAsync = promisify(execFile);

const MAX_DIFF_DEPTH = 10;
const MAX_DIFF_FILES = 500;
const MAX_DIFF_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_TOTAL_BYTES = 25 * 1024 * 1024;

async function collectRelativeFiles(rootDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let totalBytes = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (
      depth > MAX_DIFF_DEPTH ||
      out.size >= MAX_DIFF_FILES ||
      totalBytes >= MAX_DIFF_TOTAL_BYTES
    ) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (out.size >= MAX_DIFF_FILES || totalBytes >= MAX_DIFF_TOTAL_BYTES) {
        break;
      }
      if (entry.name === ".DS_Store" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      let lstat;
      try {
        lstat = await fs.lstat(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        await walk(full, depth + 1);
      } else if (lstat.isFile()) {
        if (lstat.size > MAX_DIFF_FILE_BYTES) {
          out.set(rel, `oversized:${lstat.size}`);
          continue;
        }
        const remaining = MAX_DIFF_TOTAL_BYTES - totalBytes;
        if (lstat.size > remaining) {
          out.set(rel, `capped:${lstat.size}`);
          continue;
        }
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        let fh;
        try {
          fh = await fs.open(full, flags);
          const fhStat = await fh.stat();
          if (!fhStat.isFile()) continue;
          if (fhStat.size > MAX_DIFF_FILE_BYTES) {
            out.set(rel, `oversized:${fhStat.size}`);
            continue;
          }
          if (fhStat.size > remaining) {
            out.set(rel, `capped:${fhStat.size}`);
            continue;
          }
          const toRead = fhStat.size;
          const buf = Buffer.allocUnsafe(toRead);
          const { bytesRead } = toRead > 0 ? await fh.read(buf, 0, toRead, 0) : { bytesRead: 0 };
          totalBytes += bytesRead;
          const digest = crypto
            .createHash("sha256")
            .update(buf.subarray(0, bytesRead))
            .digest("hex");
          out.set(rel, digest);
        } catch {
          // ignore disappeared or symlink-swapped file
        } finally {
          await fh?.close().catch(() => {});
        }
      }
    }
  }

  await walk(rootDir, 0);
  return out;
}

async function diffSkillDirs(
  localDir: string,
  upstreamDir: string,
): Promise<{ added: string[]; modified: string[]; removed: string[] }> {
  const [localFiles, upstreamFiles] = await Promise.all([
    collectRelativeFiles(localDir),
    collectRelativeFiles(upstreamDir),
  ]);
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [rel, upHash] of upstreamFiles) {
    const localHash = localFiles.get(rel);
    if (localHash === undefined) {
      added.push(rel);
    } else if (localHash !== upHash) {
      modified.push(rel);
    }
  }
  for (const rel of localFiles.keys()) {
    if (!upstreamFiles.has(rel)) {
      removed.push(rel);
    }
  }
  return {
    added: added.sort(),
    modified: modified.sort(),
    removed: removed.sort(),
  };
}

export type InteractiveUpdateAction = "update" | "pin" | "skip" | "diff" | "cancel";

export type InteractiveUpdatePromptFn = (ctx: {
  detail: OutdatedSkillDetail;
  canPin: boolean;
  hasDiffPreview: boolean;
}) => Promise<InteractiveUpdateAction>;

export interface UpstreamSkillDiffPreview {
  added: string[];
  modified: string[];
  removed: string[];
  unchanged: boolean;
  criticalCount: number;
  warnCount: number;
  blockedFindings: BlockedAuditReason[];
  error?: string;
}

export interface UpdateCommandOptions {
  interactive?: boolean;
  dryRun?: boolean;
  group?: string;
  offline?: boolean;
  json?: boolean;
  token?: string;
  force?: boolean;
  allowUnsafe?: boolean;
  strict?: boolean;
  saveIgnore?: boolean;
  npmInstallerRunner?: NpmInstallerRunner;
  lsRemoteRunner?: LsRemoteRunner;
  interactivePromptFn?: InteractiveUpdatePromptFn;
}

export async function previewUpstreamSkillDiff(opts: {
  skillName: string;
  source: string;
  libraryPath: string;
  privateLibraryPath: string;
  isPrivate: boolean;
  auditIgnore?: string[];
  offline?: boolean;
  strictAudit?: boolean;
  token?: string;
  npmInstallerRunner?: NpmInstallerRunner;
}): Promise<UpstreamSkillDiffPreview> {
  const emptyFail = (error: string): UpstreamSkillDiffPreview => ({
    added: [],
    modified: [],
    removed: [],
    unchanged: false,
    criticalCount: 0,
    warnCount: 0,
    blockedFindings: [],
    error,
  });

  if (!isSafeSkillSegment(opts.skillName)) {
    return emptyFail(`Unsafe skill name "${sanitizeTerminalText(opts.skillName)}".`);
  }

  let tempDir: string | null = null;
  try {
    const archiveResolved = await resolveLocalArchiveSource(opts.source);
    const localResolved = archiveResolved ? null : await resolveLocalSkillSource(opts.source);
    let searchRoot = localResolved ?? path.resolve(opts.source);
    let npmPkgSpec: string | null = null;

    if (archiveResolved) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-diff-preview-archive-"));
      await extractSkillArchive(archiveResolved, tempDir);
      searchRoot = tempDir;
    } else if (
      !localResolved &&
      isArchiveFileName(opts.source) &&
      !/^https?:\/\//i.test(opts.source) &&
      !/^git@/i.test(opts.source)
    ) {
      return emptyFail("Local archive source file no longer exists on disk.");
    } else if (!localResolved) {
      if (isOfflineMode(opts.offline)) {
        return emptyFail("Diff preview skipped in --offline mode.");
      }
      npmPkgSpec = parseNpmInstallSource(opts.source);
      if (npmPkgSpec) {
        if (opts.isPrivate && !opts.token) {
          return emptyFail(
            "Private npm installer requires --token or SKILLCTL_INSTALL_TOKEN to preview diff.",
          );
        }
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-diff-preview-"));
        const workDir = path.join(tempDir, "workspace");
        await fs.mkdir(workDir, { recursive: true });
        const runner = opts.npmInstallerRunner ?? defaultRunNpmSkillInstaller;
        await runner({
          pkgSpec: npmPkgSpec,
          token: opts.token,
          sandboxRoot: tempDir,
          workDir,
          silent: true,
        });
        searchRoot = tempDir;
      } else {
        const parsed = parseGitSource(opts.source);
        if (!parsed) {
          return emptyFail("Unrecognized upstream source format.");
        }
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-diff-preview-"));
        const cloneArgs = [...SAFE_GIT_CLONE_PREFIX, "clone", "--depth", "1"];
        if (parsed.branch) {
          cloneArgs.push("--branch", parsed.branch);
        }
        cloneArgs.push("--", parsed.repoUrl, tempDir);
        await execFileAsync("git", cloneArgs, {
          timeout: 30_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        searchRoot = parsed.subpath ? path.resolve(tempDir, parsed.subpath) : tempDir;
        if (!pathsEqual(searchRoot, tempDir) && !isPathInside(searchRoot, tempDir)) {
          return emptyFail("Unsafe subpath in upstream source.");
        }
        const [realTemp, realSearch] = await Promise.all([
          fs.realpath(tempDir),
          fs.realpath(searchRoot),
        ]);
        if (!pathsEqual(realSearch, realTemp) && !isPathInside(realSearch, realTemp)) {
          return emptyFail("Unsafe symlink subpath resolves outside repository.");
        }
      }
    }

    const skillDirs = npmPkgSpec
      ? await findInstalledSkillsInSandbox(searchRoot)
      : await findSkillDirsRecursive(searchRoot, { includeDeprecated: true });

    let matchedDir: string | null = null;
    for (const dir of skillDirs) {
      const info = await inspectSkillDir(dir);
      const name = info.frontmatterName || info.name;
      if (name === opts.skillName) {
        matchedDir = dir;
        break;
      }
    }

    if (!matchedDir) {
      return emptyFail(
        `Skill "${sanitizeTerminalText(opts.skillName)}" was not found in upstream source.`,
      );
    }

    const destBase = opts.isPrivate
      ? opts.privateLibraryPath
      : getLibrarySkillsDir(opts.libraryPath);
    const destDir = resolveSafeChildPath(destBase, opts.skillName);

    let localHash: string | null = null;
    try {
      await fs.access(destDir);
      localHash = await computeDirHash(destDir);
    } catch {
      localHash = null;
    }

    const upstreamHash = await computeDirHash(matchedDir);
    const unchanged = Boolean(localHash && localHash === upstreamHash);
    const diff = localHash
      ? await diffSkillDirs(destDir, matchedDir)
      : { added: ["SKILL.md"], modified: [], removed: [] };

    const rawAudit = await auditSkillDir(matchedDir, opts.skillName);
    const audit = applyAuditIgnore(rawAudit, opts.auditIgnore);
    const blockedFindings = audit.findings
      .filter((f) => f.severity === "critical" || f.severity === "warn")
      .map((f) => ({
        summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
        ...(f.snippet ? { snippet: f.snippet } : {}),
      }));

    return {
      ...diff,
      unchanged,
      criticalCount: audit.criticalCount,
      warnCount: audit.warnCount,
      blockedFindings,
    };
  } catch (err) {
    return emptyFail(
      redactUrlCredentials(err instanceof Error ? err.message : String(err)).split("\n")[0] ??
        "Failed to preview upstream diff.",
    );
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}

async function defaultInteractiveUpdatePrompt(ctx: {
  detail: OutdatedSkillDetail;
  canPin: boolean;
  hasDiffPreview: boolean;
}): Promise<InteractiveUpdateAction> {
  const shortLocal = ctx.detail.localCommit ? ctx.detail.localCommit.slice(0, 7) : "none";
  const options: Array<{
    value: InteractiveUpdateAction;
    label: string;
    hint?: string;
  }> = [
    {
      value: "update",
      label: "Update",
      hint: "Backup snapshot, run security audit, and apply upstream changes",
    },
  ];
  if (!ctx.hasDiffPreview) {
    const isNpm = Boolean(parseNpmInstallSource(ctx.detail.source));
    options.push({
      value: "diff",
      label: "Preview diff",
      hint: isNpm
        ? "Runs npm installer in isolated sandbox to inspect changed files & audit status"
        : "Fetch upstream in temp dir to inspect changed files & audit status",
    });
  }
  if (ctx.canPin) {
    options.push({
      value: "pin",
      label: ctx.detail.localCommit
        ? `Pin at current commit (${shortLocal})`
        : "Pin (skip future updates)",
      hint: "Mark pinned: true in index.yaml so future updates skip it",
    });
  }
  options.push({
    value: "skip",
    label: "Skip",
    hint: "Leave unchanged for now",
  });

  const choice = await p.select({
    message: `Action for ${sanitizeTerminalText(ctx.detail.name)}:`,
    options,
  });
  if (p.isCancel(choice)) return "cancel";
  return choice as InteractiveUpdateAction;
}

export async function runUpdateCommand(
  skillNames: string[],
  options: UpdateCommandOptions = {},
): Promise<void> {
  const isOffline = isOfflineMode(options.offline);
  const dryRun = Boolean(options.dryRun);
  const effectiveToken = options.token ?? process.env.SKILLCTL_INSTALL_TOKEN;
  const config = await loadConfig();
  const effectiveStrictAudit = Boolean(options.strict || config.audit?.blockOnWarn);
  const index = await loadLibraryIndex(config.libraryPath);

  if (options.interactive) {
    if (options.json) {
      console.error(pc.red("Cannot combine --interactive (-i) with --json on `skillctl update`."));
      process.exitCode = 1;
      return;
    }
    if (!options.interactivePromptFn && !isInteractiveTty()) {
      console.error(
        pc.red(
          "`skillctl update -i` requires an interactive terminal (TTY). Omit -i for non-interactive updates.",
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const failMissingGroup = (groupName: string): void => {
    const msg = `Group "@${sanitizeTerminalText(groupName)}" not found in index.yaml.`;
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            error: msg,
            dryRun,
            updated: [],
            unchanged: [],
            blocked: [],
            pinned: [],
            details: [],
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

  const resolveGroupMembers = (rawGroup: string): string[] | null => {
    const groupName = rawGroup.trim().replace(/^@/, "");
    const members =
      index.groups && Object.hasOwn(index.groups, groupName) ? index.groups[groupName] : undefined;
    if (!Array.isArray(members)) {
      failMissingGroup(groupName);
      return null;
    }
    return members;
  };

  let requestedNames = [...skillNames];
  if (options.group !== undefined) {
    const members = resolveGroupMembers(options.group);
    if (!members) return;
    requestedNames.push(...members);
  }

  // Also expand any positional @group arguments for convenience
  const expandedNames: string[] = [];
  for (const raw of requestedNames) {
    if (raw.startsWith("@")) {
      const members = resolveGroupMembers(raw);
      if (!members) return;
      expandedNames.push(...members);
    } else {
      expandedNames.push(raw);
    }
  }
  requestedNames = [...new Set(expandedNames)];
  const hasExplicitSelection = skillNames.length > 0 || options.group !== undefined;

  if (options.interactive) {
    console.log(
      pc.dim(`Checking upstream commits via git ls-remote${dryRun ? " (dry-run)" : ""}...`),
    );
    const { details: outdatedDetails } = await collectOutdatedDetails({
      ...(hasExplicitSelection ? { skillNames: requestedNames } : {}),
      offline: isOffline,
      lsRemoteRunner: options.lsRemoteRunner,
      config,
      index,
    });

    const changeable = outdatedDetails.filter((d) => {
      if (d.pinned && !options.force) return false;
      if (d.status === "outdated") return true;
      if (d.status === "pinned" && options.force && d.hasNewerUpstream) {
        return true;
      }
      if (d.status === "unknown" && !(d.note ?? "").includes("--offline")) {
        return true;
      }
      if (d.status === "unsupported" && !isOffline) {
        return true;
      }
      return false;
    });

    const pinnedIgnored = outdatedDetails.filter(
      (d) =>
        Boolean(d.pinned) && (!options.force || (d.status === "pinned" && !d.hasNewerUpstream)),
    );
    const remoteErrors = outdatedDetails.filter((d) => d.status === "error");

    for (const errItem of remoteErrors) {
      console.error(
        `  ${badge("ERROR", "red")} ${pc.bold(sanitizeTerminalText(errItem.name))} ${pc.dim(sanitizeTerminalText(errItem.note ?? "failed to query remote"))}`,
      );
    }

    if (changeable.length === 0) {
      if (outdatedDetails.length === 0) {
        if (options.group !== undefined && skillNames.length === 0) {
          console.log(
            pc.yellow(
              `Group "@${sanitizeTerminalText(options.group.trim().replace(/^@/, ""))}" has no tracked upstream skills.`,
            ),
          );
        } else {
          console.log(
            pc.yellow(
              "No skills with a tracked upstream source in index.yaml. Install remote skills with `skillctl install <owner/repo>` first.",
            ),
          );
        }
      } else if (isOffline) {
        console.log(
          pc.yellow(
            "No local outdated skills detected (remote checks were skipped in --offline mode).",
          ),
        );
      } else if (pinnedIgnored.length > 0) {
        console.log(
          pc.dim(
            `No unpinned skills have upstream updates (${pinnedIgnored.length} pinned; pass --force to review pinned skills).`,
          ),
        );
      } else if (remoteErrors.length === 0) {
        console.log(pc.green("All tracked skills are up to date."));
      }
      if (remoteErrors.length > 0) {
        process.exitCode = 1;
      }
      return;
    }

    console.log(
      sectionHeader("Interactive Upstream Updater", `${changeable.length} changeable skill(s)`),
    );
    if (pinnedIgnored.length > 0) {
      console.log(
        pc.dim(
          `  Skipping ${pinnedIgnored.length} pinned skill(s) (pass --force to include them).`,
        ),
      );
    }

    const promptFn = options.interactivePromptFn ?? defaultInteractiveUpdatePrompt;
    const privateLibraryDir = getPrivateLibraryPath(config);
    const toUpdate: string[] = [];
    const toPin: string[] = [];
    const skipped: string[] = [];

    for (const item of changeable) {
      const shortLocal = item.localCommit ? item.localCommit.slice(0, 7) : "none";
      const shortRemote = item.remoteCommit ? item.remoteCommit.slice(0, 7) : "—";
      const safeName = pc.bold(sanitizeTerminalText(item.name));
      const statusBadge =
        item.status === "outdated"
          ? badge("OUTDATED", "yellow")
          : item.status === "pinned"
            ? badge("PINNED", "cyan")
            : badge("CHECK", "dim");

      console.log("");
      console.log(`  ${statusBadge} ${safeName} ${pc.dim(`${shortLocal} → ${shortRemote}`)}`);
      console.log(`    ${pc.dim("Source:")} ${sanitizeTerminalText(item.source)}`);
      if (item.compareUrl) {
        console.log(`    ${pc.dim("Compare:")} ${pc.cyan(sanitizeTerminalText(item.compareUrl))}`);
      }
      if (item.note) {
        console.log(`    ${pc.dim(sanitizeTerminalText(item.note))}`);
      }

      let hasDiffPreview = false;
      const canPin = !index.skills[item.name]?.pinned;

      while (true) {
        const action = await promptFn({
          detail: item,
          canPin,
          hasDiffPreview,
        });

        if (action === "cancel") {
          console.log(pc.dim("\nInteractive update cancelled. No changes applied."));
          if (remoteErrors.length > 0) {
            process.exitCode = 1;
          }
          return;
        }

        if (action === "diff") {
          hasDiffPreview = true;
          const rawSource = index.skills[item.name]?.source ?? item.source;
          const preview = await previewUpstreamSkillDiff({
            skillName: item.name,
            source: rawSource,
            libraryPath: config.libraryPath,
            privateLibraryPath: privateLibraryDir,
            isPrivate: Boolean(index.skills[item.name]?.private),
            auditIgnore: index.skills[item.name]?.auditIgnore,
            offline: isOffline,
            strictAudit: effectiveStrictAudit,
            token: effectiveToken,
            npmInstallerRunner: options.npmInstallerRunner,
          });

          if (preview.error) {
            console.log(`    ${icons.warn} ${pc.yellow(sanitizeTerminalText(preview.error))}`);
          } else if (preview.unchanged) {
            console.log(
              `    ${icons.ok} ${pc.green("No file content differences vs local library.")}`,
            );
          } else {
            const parts: string[] = [];
            if (preview.added.length > 0) {
              parts.push(pc.green(`+${preview.added.length} added`));
            }
            if (preview.modified.length > 0) {
              parts.push(pc.yellow(`~${preview.modified.length} modified`));
            }
            if (preview.removed.length > 0) {
              parts.push(pc.red(`-${preview.removed.length} removed`));
            }
            if (parts.length > 0) {
              console.log(`    ${pc.dim("Diff:")} ${parts.join(", ")}`);
            } else {
              console.log(
                `    ${pc.dim("Diff:")} content hash changed (oversized or capped files differ)`,
              );
            }
            for (const f of preview.added.slice(0, 8)) {
              console.log(`      ${pc.green("+")} ${sanitizeTerminalText(f)}`);
            }
            if (preview.added.length > 8) {
              console.log(`      ${pc.dim(`...and ${preview.added.length - 8} more added`)}`);
            }
            for (const f of preview.modified.slice(0, 8)) {
              console.log(`      ${pc.yellow("~")} ${sanitizeTerminalText(f)}`);
            }
            if (preview.modified.length > 8) {
              console.log(`      ${pc.dim(`...and ${preview.modified.length - 8} more modified`)}`);
            }
            for (const f of preview.removed.slice(0, 8)) {
              console.log(`      ${pc.red("-")} ${sanitizeTerminalText(f)}`);
            }
            if (preview.removed.length > 8) {
              console.log(`      ${pc.dim(`...and ${preview.removed.length - 8} more removed`)}`);
            }
            if (preview.criticalCount > 0 || preview.warnCount > 0) {
              console.log(
                `    ${icons.warn} ${pc.red(`Audit: ${preview.criticalCount} critical, ${preview.warnCount} warn`)}`,
              );
              for (const bf of preview.blockedFindings.slice(0, 5)) {
                console.log(`      ${pc.red("•")} ${sanitizeTerminalText(bf.summary)}`);
              }
            } else {
              console.log(`    ${icons.ok} ${pc.green("Audit: clean (0 critical, 0 warn)")}`);
            }
          }
          continue;
        }

        if (action === "update") {
          toUpdate.push(item.name);
        } else if (action === "pin") {
          toPin.push(item.name);
        } else {
          skipped.push(item.name);
        }
        break;
      }
    }

    if (toPin.length > 0) {
      if (!dryRun) {
        for (const name of toPin) {
          index.skills[name] = {
            ...(index.skills[name] ?? {}),
            pinned: true,
          };
        }
        await saveLibraryIndex(config.libraryPath, index);
        console.log(
          `\n${icons.ok} ${pc.cyan(`Pinned ${toPin.length} skill(s) at current commit: ${toPin.map(sanitizeTerminalText).join(", ")}`)}`,
        );
      } else {
        console.log(
          `\n${pc.yellow(`Dry run: would pin ${toPin.length} skill(s): ${toPin.map(sanitizeTerminalText).join(", ")}`)}`,
        );
      }
    }

    if (toUpdate.length > 0) {
      console.log("");
      await runUpdateCommand(toUpdate, {
        ...options,
        interactive: false,
        group: undefined,
      });
    } else if (toPin.length === 0) {
      console.log(pc.dim(`\nSkipped ${skipped.length} skill(s). No changes applied.`));
    }
    if (remoteErrors.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  const candidates = hasExplicitSelection
    ? requestedNames
    : Object.entries(index.skills)
        .filter(([, entry]) => Boolean(entry.source))
        .map(([name]) => name);

  if (candidates.length === 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { dryRun, updated: [], unchanged: [], blocked: [], pinned: [], details: [] },
          null,
          2,
        ),
      );
      return;
    }
    if (options.group !== undefined && skillNames.length === 0) {
      console.log(
        pc.yellow(
          `Group "@${sanitizeTerminalText(options.group.trim().replace(/^@/, ""))}" has no skills.`,
        ),
      );
      return;
    }
    console.log(
      pc.yellow(
        "No skills with a tracked upstream source in index.yaml. Install remote skills with `skillctl install <owner/repo>` first.",
      ),
    );
    return;
  }

  // Group requested skills by source so each repo is fetched only once
  const bySource = new Map<string, string[]>();
  const noSource: string[] = [];
  const pinnedSkipped: string[] = [];
  for (const name of candidates) {
    const entry = index.skills[name];
    const src = entry?.source;
    if (!src) {
      noSource.push(name);
      continue;
    }
    if (entry?.pinned && !options.force) {
      pinnedSkipped.push(name);
      continue;
    }
    const list = bySource.get(src) ?? [];
    list.push(name);
    bySource.set(src, list);
  }

  if (noSource.length > 0 && !options.json) {
    console.log(
      pc.yellow(
        `No upstream source recorded for: ${noSource.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const updated: string[] = [];
  const unchanged: string[] = [];
  const blocked: string[] = [];
  const overriddenUpdateCodes = new Map<string, string[]>();
  const details: Array<{
    name: string;
    source: string;
    status: "updated" | "would-update" | "unchanged" | "blocked" | "pinned" | "skipped";
    previousCommit?: string;
    upstreamCommit?: string;
    added: string[];
    modified: string[];
    removed: string[];
    auditBlockedReasons?: string[];
    auditBlockedFindings?: BlockedAuditReason[];
  }> = [];

  for (const name of pinnedSkipped.sort()) {
    details.push({
      name,
      source: redactUrlCredentials(index.skills[name]?.source ?? ""),
      status: "pinned",
      previousCommit: index.skills[name]?.commit,
      added: [],
      modified: [],
      removed: [],
    });
  }
  let indexDirty = false;
  const nowIso = new Date().toISOString();

  for (const [source, wanted] of bySource) {
    const safeSource = redactUrlCredentials(source);
    let searchRoot = path.resolve(source);
    let repoRootForGit = searchRoot;
    let tempDir: string | null = null;
    let npmPkgSpec: string | null = null;
    try {
      const archiveResolved = await resolveLocalArchiveSource(source);
      const localResolved = archiveResolved ? null : await resolveLocalSkillSource(source);
      const isLocal = localResolved !== null || archiveResolved !== null;
      if (archiveResolved) {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-update-archive-"));
        try {
          await extractSkillArchive(archiveResolved, tempDir);
        } catch (err) {
          const msg = redactUrlCredentials(err instanceof Error ? err.message : String(err));
          for (const name of wanted) {
            details.push({
              name,
              source: safeSource,
              status: "skipped",
              previousCommit: index.skills[name]?.commit,
              added: [],
              modified: [],
              removed: [],
            });
          }
          if (!options.json) {
            console.error(
              pc.red(
                `Failed to extract archive ${sanitizeTerminalText(safeSource)}: ${sanitizeTerminalText(msg)}`,
              ),
            );
          }
          process.exitCode = 1;
          continue;
        }
        searchRoot = tempDir;
        repoRootForGit = tempDir;
      } else if (
        !localResolved &&
        isArchiveFileName(source) &&
        !/^https?:\/\//i.test(source) &&
        !/^git@/i.test(source)
      ) {
        for (const name of wanted) {
          details.push({
            name,
            source: safeSource,
            status: "skipped",
            previousCommit: index.skills[name]?.commit,
            added: [],
            modified: [],
            removed: [],
          });
        }
        if (!options.json) {
          console.log(
            pc.yellow(
              `Skipped ${wanted.map(sanitizeTerminalText).join(", ")} — local archive "${sanitizeTerminalText(safeSource)}" no longer exists.`,
            ),
          );
        }
        continue;
      } else if (localResolved) {
        searchRoot = localResolved;
        repoRootForGit = localResolved;
      }

      if (!isLocal) {
        if (isOffline) {
          for (const name of wanted) {
            details.push({
              name,
              source: safeSource,
              status: "skipped",
              previousCommit: index.skills[name]?.commit,
              added: [],
              modified: [],
              removed: [],
            });
          }
          if (!options.json) {
            console.log(
              `${badge("offline", "yellow")} ${pc.yellow(`Skipped remote update for ${wanted.map(sanitizeTerminalText).join(", ")} from ${sanitizeTerminalText(safeSource)} (--offline mode).`)}`,
            );
          }
          continue;
        }
        npmPkgSpec = parseNpmInstallSource(source);
        if (npmPkgSpec) {
          const anyPrivate = wanted.some((n) => index.skills[n]?.private);
          if (anyPrivate && !effectiveToken) {
            for (const name of wanted) {
              details.push({
                name,
                source: safeSource,
                status: "skipped",
                previousCommit: index.skills[name]?.commit,
                added: [],
                modified: [],
                removed: [],
              });
            }
            if (!options.json) {
              console.log(
                `${badge("private", "yellow")} ${pc.dim(`Skipping ${npmPkgSpec} (${wanted.join(", ")}) — pass --token=... or SKILLCTL_INSTALL_TOKEN=... to update.`)}`,
              );
            }
            continue;
          }
          tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-npm-update-"));
          const workDir = path.join(tempDir, "workspace");
          await fs.mkdir(workDir, { recursive: true });
          if (!options.json) {
            console.log(pc.dim(`Checking npm installer ${npmPkgSpec}...`));
          }
          const runner = options.npmInstallerRunner ?? defaultRunNpmSkillInstaller;
          try {
            await runner({
              pkgSpec: npmPkgSpec,
              token: effectiveToken,
              sandboxRoot: tempDir,
              workDir,
              silent: Boolean(options.json),
            });
          } catch (err) {
            const msg = redactUrlCredentials(err instanceof Error ? err.message : String(err));
            for (const name of wanted) {
              details.push({
                name,
                source: safeSource,
                status: "skipped",
                previousCommit: index.skills[name]?.commit,
                added: [],
                modified: [],
                removed: [],
              });
            }
            if (!options.json) {
              console.error(
                pc.red(
                  `Failed to run npm installer ${sanitizeTerminalText(npmPkgSpec)}: ${sanitizeTerminalText(msg)}`,
                ),
              );
            }
            process.exitCode = 1;
            continue;
          }
          repoRootForGit = tempDir;
          searchRoot = tempDir;
        } else {
          const parsed = parseGitSource(source);
          if (!parsed) {
            if (!options.json) {
              console.error(
                pc.red(`Invalid source "${sanitizeTerminalText(safeSource)}", skipping.`),
              );
            }
            continue;
          }
          tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-update-"));
          if (!options.json) {
            console.log(
              pc.dim(`Checking ${sanitizeTerminalText(redactUrlCredentials(parsed.repoUrl))}...`),
            );
          }
          const cloneArgs = [...SAFE_GIT_CLONE_PREFIX, "clone", "--depth", "1"];
          if (parsed.branch) {
            cloneArgs.push("--branch", parsed.branch);
          }
          cloneArgs.push("--", parsed.repoUrl, tempDir);
          try {
            await execFileAsync("git", cloneArgs, {
              timeout: 30_000,
              env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            });
          } catch (cloneErr) {
            const safeErrMsg = sanitizeTerminalText(
              redactUrlCredentials(
                cloneErr instanceof Error ? cloneErr.message : String(cloneErr),
              ).split("\n")[0] ?? "git clone failed",
            );
            for (const name of wanted) {
              details.push({
                name,
                source: safeSource,
                status: "skipped",
                previousCommit: index.skills[name]?.commit,
                added: [],
                modified: [],
                removed: [],
              });
            }
            if (!options.json) {
              console.error(
                pc.red(
                  `Failed to fetch ${sanitizeTerminalText(safeSource)} (${wanted.map(sanitizeTerminalText).join(", ")}): ${safeErrMsg}`,
                ),
              );
            }
            process.exitCode = 1;
            continue;
          }
          repoRootForGit = tempDir;
          searchRoot = parsed.subpath ? path.resolve(tempDir, parsed.subpath) : tempDir;
          if (!pathsEqual(searchRoot, tempDir) && !isPathInside(searchRoot, tempDir)) {
            if (!options.json) {
              console.error(
                pc.red(
                  `Unsafe subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" in source, skipping.`,
                ),
              );
            }
            continue;
          }
          try {
            const [realTemp, realSearch] = await Promise.all([
              fs.realpath(tempDir),
              fs.realpath(searchRoot),
            ]);
            if (!pathsEqual(realSearch, realTemp) && !isPathInside(realSearch, realTemp)) {
              if (!options.json) {
                console.error(
                  pc.red(
                    `Unsafe symlink subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" resolves outside repository, skipping.`,
                  ),
                );
              }
              continue;
            }
          } catch {
            continue;
          }
        }
      }

      const upstreamSha = npmPkgSpec ? undefined : await getGitHeadSha(repoRootForGit);
      const skillDirs = npmPkgSpec
        ? await findInstalledSkillsInSandbox(searchRoot)
        : await findSkillDirsRecursive(searchRoot, {
            includeDeprecated: true,
          });
      const wantedSet = new Set(wanted);

      for (const dir of skillDirs) {
        const info = await inspectSkillDir(dir);
        const name = info.frontmatterName || info.name;
        if (!wantedSet.has(name) || !isSafeSkillSegment(name)) continue;
        wantedSet.delete(name);

        const isPrivate = Boolean(index.skills[name]?.private);
        const destBase = isPrivate ? privateLibraryDir : librarySkillsDir;
        const destDir = resolveSafeChildPath(destBase, name);
        let localHash: string | null = null;
        try {
          await fs.access(destDir);
          localHash = await computeDirHash(destDir);
        } catch {
          localHash = null;
        }

        const upstreamHash = await computeDirHash(dir);
        const prevCommit = index.skills[name]?.commit;

        if (localHash && localHash === upstreamHash) {
          unchanged.push(name);
          details.push({
            name,
            source: safeSource,
            status: "unchanged",
            previousCommit: prevCommit,
            upstreamCommit: upstreamSha,
            added: [],
            modified: [],
            removed: [],
          });
          if (!dryRun && upstreamSha && prevCommit !== upstreamSha) {
            index.skills[name] = {
              ...(index.skills[name] ?? {}),
              commit: upstreamSha,
              updatedAt: nowIso,
            };
            indexDirty = true;
          }
          continue;
        }

        const diff = localHash
          ? await diffSkillDirs(destDir, dir)
          : { added: ["SKILL.md"], modified: [], removed: [] };

        const rawAudit = await auditSkillDir(dir, name);
        const audit = applyAuditIgnore(rawAudit, index.skills[name]?.auditIgnore);
        const updateAuditFailed =
          audit.criticalCount > 0 || (effectiveStrictAudit && audit.warnCount > 0);
        if (updateAuditFailed && !options.allowUnsafe) {
          const blockedFindings = effectiveStrictAudit
            ? audit.findings
                .filter((f) => f.severity === "critical" || f.severity === "warn")
                .map((f) => ({
                  summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
                  ...(f.snippet ? { snippet: f.snippet } : {}),
                }))
            : extractBlockedReasons(audit);
          blocked.push(name);
          details.push({
            name,
            source: safeSource,
            status: "blocked",
            previousCommit: prevCommit,
            upstreamCommit: upstreamSha,
            ...diff,
            auditBlockedReasons: blockedFindings.map((f) => f.summary),
            auditBlockedFindings: blockedFindings,
          });
          continue;
        }
        if (!dryRun && updateAuditFailed && options.allowUnsafe) {
          const overriddenCodes = [
            ...new Set(
              audit.findings
                .filter(
                  (f) =>
                    (f.severity === "critical" ||
                      (effectiveStrictAudit && f.severity === "warn")) &&
                    isValidAuditRuleCode(f.code),
                )
                .map((f) => f.code),
            ),
          ].sort();
          if (overriddenCodes.length > 0) {
            overriddenUpdateCodes.set(name, overriddenCodes);
          }
        }

        if (!dryRun) {
          if (localHash) {
            await createSkillBackup(destDir, {
              skill: name,
              reason: "update",
              isPrivate,
              commit: prevCommit,
              source: index.skills[name]?.source ?? source,
            });
          }
          if (isPrivate) {
            await fs.mkdir(privateLibraryDir, { recursive: true });
            await ensurePrivateLibraryIgnored(privateLibraryDir);
          }
          const newHash = await copySkillDir(dir, destDir);
          const nextEntry = {
            ...(index.skills[name] ?? {}),
            source,
            ...(upstreamSha ? { commit: upstreamSha } : {}),
            hash: newHash,
            updatedAt: nowIso,
          };
          // When --force overrides a pinned skill, clear stale tag/ref so metadata matches new HEAD
          if (options.force && nextEntry.pinned) {
            delete nextEntry.ref;
          }
          index.skills[name] = nextEntry;
          indexDirty = true;
        }

        updated.push(name);
        details.push({
          name,
          source: safeSource,
          status: dryRun ? "would-update" : "updated",
          previousCommit: prevCommit,
          upstreamCommit: upstreamSha,
          ...diff,
        });
      }
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }
  }

  let savedUpdateIgnoreCount = 0;
  if (!dryRun && overriddenUpdateCodes.size > 0) {
    let shouldSaveIgnore = Boolean(options.saveIgnore);
    if (!shouldSaveIgnore && !options.json && isInteractiveTty()) {
      const previewList = [...overriddenUpdateCodes.entries()]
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
    if (shouldSaveIgnore) {
      for (const [skillName, codes] of overriddenUpdateCodes) {
        index.skills[skillName] = {
          ...(index.skills[skillName] ?? {}),
          auditIgnore: [
            ...new Set([...(index.skills[skillName]?.auditIgnore ?? []), ...codes]),
          ].sort(),
        };
        savedUpdateIgnoreCount += codes.length;
      }
      indexDirty = true;
    }
  }

  if (indexDirty && !dryRun) {
    await saveLibraryIndex(config.libraryPath, index);
  }

  let lockfileUpdated = false;
  if (!dryRun && updated.length > 0) {
    try {
      lockfileUpdated = await refreshProjectLockfileIfPresent(undefined, updated);
    } catch {
      // Non-fatal: lockfile refresh can be run explicitly via `skillctl lock`
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ...(isOffline ? { offline: true } : {}),
          dryRun,
          updated: updated.sort(),
          unchanged: unchanged.sort(),
          blocked: blocked.sort(),
          pinned: pinnedSkipped.sort(),
          ...(lockfileUpdated ? { lockfileUpdated: true } : {}),
          details,
        },
        null,
        2,
      ),
    );
    if (blocked.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  for (const item of details) {
    if (item.status === "unchanged" || item.status === "skipped") continue;
    if (item.status === "pinned") {
      const refNote = index.skills[item.name]?.ref
        ? ` @ ${sanitizeTerminalText(index.skills[item.name]!.ref!)}`
        : item.previousCommit
          ? ` @ ${sanitizeTerminalText(item.previousCommit.slice(0, 7))}`
          : "";
      console.log(
        `  ${badge("PINNED", "cyan")} ${pc.bold(sanitizeTerminalText(item.name))}${pc.dim(`${refNote} — skipped (pass --force or run \`skillctl unpin ${sanitizeTerminalText(item.name)}\`)`)}`,
      );
      continue;
    }
    if (item.status === "blocked") {
      console.error(
        `  ${badge("BLOCKED", "red")} ${pc.bold(sanitizeTerminalText(item.name))} ${pc.red("upstream update failed security audit:")}`,
      );
      const findings: BlockedAuditReason[] =
        item.auditBlockedFindings ??
        (item.auditBlockedReasons ?? []).map((summary) => ({ summary }));
      for (const r of findings) {
        console.error(`    ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
        if (r.snippet) {
          console.error(`      ${pc.dim(sanitizeTerminalText(r.snippet))}`);
        }
      }
      continue;
    }
    const parts: string[] = [];
    if (item.added.length > 0) parts.push(pc.green(`+${item.added.length} added`));
    if (item.modified.length > 0) parts.push(pc.yellow(`~${item.modified.length} modified`));
    if (item.removed.length > 0) parts.push(pc.red(`-${item.removed.length} removed`));
    const shaNote =
      item.previousCommit && item.upstreamCommit && item.previousCommit !== item.upstreamCommit
        ? ` ${pc.dim(`(${item.previousCommit.slice(0, 7)} → ${item.upstreamCommit.slice(0, 7)})`)}`
        : item.upstreamCommit
          ? ` ${pc.dim(`(@${item.upstreamCommit.slice(0, 7)})`)}`
          : "";
    const tag = dryRun ? badge("UPDATE", "yellow") : badge("UPDATED", "green");
    console.log(
      `  ${tag} ${pc.bold(sanitizeTerminalText(item.name))}${shaNote}${parts.length > 0 ? ` ${pc.dim("·")} ${parts.join(", ")}` : ""}`,
    );
  }

  if (blocked.length > 0) {
    console.error(
      pc.red(
        `Blocked ${blocked.length} unsafe upstream update(s): ${blocked.sort().map(sanitizeTerminalText).join(", ")} (pass --allow-unsafe to override).`,
      ),
    );
    process.exitCode = 1;
  }

  if (updated.length > 0) {
    console.log(
      dryRun
        ? pc.yellow(
            `Dry run: ${updated.length} skill(s) have upstream updates: ${updated.sort().map(sanitizeTerminalText).join(", ")}`,
          )
        : pc.green(
            `Updated ${updated.length} skill(s): ${updated.sort().map(sanitizeTerminalText).join(", ")}`,
          ),
    );
    if (!dryRun) {
      if (savedUpdateIgnoreCount > 0) {
        console.log(
          pc.dim(
            `  Saved ${savedUpdateIgnoreCount} auditIgnore rule(s) to index.yaml (other security checks remain active).`,
          ),
        );
      }
      console.log(
        pc.dim("Tip: run `skillctl sync --all` if any projects use --copy mode for these skills."),
      );
      if (lockfileUpdated) {
        console.log(pc.dim("Updated skillctl.lock with verified SHA-256 hashes."));
      }
    }
  } else if (unchanged.length > 0) {
    console.log(pc.green(`All ${unchanged.length} tracked skill(s) are already up to date.`));
  } else if (pinnedSkipped.length > 0 && blocked.length === 0) {
    console.log(
      pc.dim(`Skipped ${pinnedSkipped.length} pinned skill(s). Pass --force to override pins.`),
    );
  } else {
    console.log(pc.yellow("No skills were updated."));
  }
}

export async function runPinCommand(
  skillNames: string[],
  options: { ref?: string; list?: boolean; json?: boolean } = {},
): Promise<void> {
  if (options.list && skillNames.length > 0) {
    console.error(pc.red("Cannot combine --list with skill names on `skillctl pin`."));
    process.exitCode = 1;
    return;
  }

  const pinRef = options.ref?.trim();
  if (pinRef && !isValidGitRef(pinRef)) {
    console.error(pc.red(`Invalid git ref "${sanitizeTerminalText(pinRef)}".`));
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  let targets = [...skillNames];
  if (targets.length === 0) {
    const pinnedEntries = Object.entries(index.skills)
      .filter(([, entry]) => Boolean(entry.pinned))
      .map(([name, entry]) => ({
        name,
        ref: entry.ref ?? null,
        commit: entry.commit ?? null,
        source: entry.source ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const canPrompt = !options.list && !options.json && isInteractiveTty();

    if (canPrompt) {
      const librarySkills = await listLibrarySkills(
        config.libraryPath,
        getPrivateLibraryPath(config),
      );
      const unpinned = librarySkills.filter((s) => !index.skills[s.name]?.pinned);
      if (unpinned.length > 0) {
        const chosen = await p.multiselect({
          message: `Select skill(s) to pin${pinnedEntries.length > 0 ? ` (${pinnedEntries.length} already pinned; pass --list to view)` : ""}:`,
          options: unpinned.map((s) => ({
            value: s.name,
            label: sanitizeTerminalText(s.name),
            hint: index.skills[s.name]?.commit
              ? `@${sanitizeTerminalText(index.skills[s.name]!.commit!.slice(0, 7))}`
              : index.skills[s.name]?.source
                ? sanitizeTerminalText(index.skills[s.name]!.source!)
                : undefined,
          })),
          required: false,
        });
        if (p.isCancel(chosen)) {
          p.cancel("Cancelled.");
          return;
        }
        targets = chosen as string[];
        if (targets.length === 0) {
          if (pinnedEntries.length > 0) {
            console.log(
              pc.dim(
                `No new skills pinned (${pinnedEntries.length} currently pinned — run \`skillctl pin --list\` to view).`,
              ),
            );
          } else {
            console.log(pc.dim("No skills selected."));
          }
          return;
        }
      }
    }

    if (targets.length === 0) {
      if (options.json) {
        console.log(JSON.stringify({ pinned: pinnedEntries }, null, 2));
        return;
      }

      if (pinnedEntries.length === 0) {
        console.log(pc.dim("No skills are currently pinned in index.yaml."));
        return;
      }

      console.log(sectionHeader("Pinned skills", `${pinnedEntries.length} skill(s)`));
      for (const item of pinnedEntries) {
        const refLabel = item.ref ? item.ref : item.commit ? item.commit.slice(0, 7) : "current";
        console.log(
          `  ${badge("pinned", "cyan")} ${pc.bold(sanitizeTerminalText(item.name))} ${pc.dim(`@ ${sanitizeTerminalText(refLabel)}`)}${item.source ? ` ${pc.dim(`(${sanitizeTerminalText(item.source)})`)}` : ""}`,
        );
      }
      console.log("");
      return;
    }
  }

  const pinned: string[] = [];
  const missing: string[] = [];
  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      missing.push(name);
      continue;
    }
    const pubPath = resolveSafeChildPath(getLibrarySkillsDir(config.libraryPath), name);
    const privPath = resolveSafeChildPath(getPrivateLibraryPath(config), name);
    if (!(await pathExists(pubPath)) && !(await pathExists(privPath))) {
      missing.push(name);
      continue;
    }
    index.skills[name] = {
      ...(index.skills[name] ?? {}),
      pinned: true,
      ...(pinRef ? { ref: pinRef } : {}),
    };
    pinned.push(name);
  }

  if (pinned.length > 0) {
    await saveLibraryIndex(config.libraryPath, index);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        { action: "pin", pinned: pinned.sort(), missing: missing.sort(), ref: pinRef ?? null },
        null,
        2,
      ),
    );
    if (missing.length > 0) process.exitCode = 1;
    return;
  }

  if (pinned.length > 0) {
    console.log(
      `${badge("pinned", "cyan")} ${pc.green(`Pinned ${pinned.length} skill(s): ${pinned.map(sanitizeTerminalText).join(", ")}`)}${pinRef ? pc.dim(` (@ ${sanitizeTerminalText(pinRef)})`) : ""}`,
    );
  }
  if (missing.length > 0) {
    console.error(
      pc.red(`Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`),
    );
    process.exitCode = 1;
  }
}

export async function runUnpinCommand(
  skillNames: string[],
  options: { json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  let targets = [...skillNames];
  if (targets.length === 0) {
    if (!options.json && isInteractiveTty()) {
      const currentlyPinned = Object.entries(index.skills)
        .filter(([, entry]) => Boolean(entry.pinned))
        .sort(([a], [b]) => a.localeCompare(b));
      if (currentlyPinned.length === 0) {
        console.log(pc.dim("No skills are currently pinned in index.yaml."));
        return;
      }
      const chosen = await p.multiselect({
        message: "Select pinned skill(s) to unpin:",
        options: currentlyPinned.map(([name, entry]) => ({
          value: name,
          label: sanitizeTerminalText(name),
          hint: entry.ref
            ? `@ ${sanitizeTerminalText(entry.ref)}`
            : entry.commit
              ? `@ ${sanitizeTerminalText(entry.commit.slice(0, 7))}`
              : undefined,
        })),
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
      console.error(pc.red("Specify skill name(s) to unpin: `skillctl unpin <skill...>`"));
      process.exitCode = 1;
      return;
    }
  }

  const unpinned: string[] = [];
  const notPinned: string[] = [];

  for (const name of targets) {
    const entry = index.skills[name];
    if (entry?.pinned) {
      delete entry.pinned;
      delete entry.ref;
      unpinned.push(name);
    } else {
      notPinned.push(name);
    }
  }

  if (unpinned.length > 0) {
    await saveLibraryIndex(config.libraryPath, index);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        { action: "unpin", unpinned: unpinned.sort(), notPinned: notPinned.sort() },
        null,
        2,
      ),
    );
    return;
  }

  if (unpinned.length > 0) {
    console.log(
      pc.green(
        `Unpinned ${unpinned.length} skill(s): ${unpinned.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
  }
  if (notPinned.length > 0) {
    console.log(pc.dim(`Not pinned: ${notPinned.map(sanitizeTerminalText).join(", ")}`));
  }
}

export async function runMigrateCommand(options: {
  overwrite?: boolean;
  allowUnsafe?: boolean;
}): Promise<void> {
  const config = await loadConfig();
  await ensureLibraryScaffold(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);

  const home = getHomeDir();
  const sources = [
    getGlobalAgentsSkillsDir(),
    getGlobalClaudeSkillsDir(),
    path.join(home, ".cursor", "skills"),
    path.join(home, ".codegpt", "skills"),
  ];
  const migrated: string[] = [];
  const skipped: string[] = [];
  const blocked: Array<{ name: string; reasons: BlockedAuditReason[] }> = [];
  const seenNames = new Set<string>();

  for (const srcRoot of sources) {
    let entries;
    try {
      const stat = await fs.lstat(srcRoot);
      if (stat.isSymbolicLink()) continue;
      entries = await fs.readdir(srcRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !isSafeSkillSegment(entry.name)) continue;
      if (seenNames.has(entry.name)) continue;
      const fullPath = path.join(srcRoot, entry.name);
      try {
        const lstat = await fs.lstat(fullPath);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
        const skillMdStat = await fs.lstat(path.join(fullPath, "SKILL.md"));
        if (!skillMdStat.isFile()) continue;
      } catch {
        continue;
      }

      seenNames.add(entry.name);

      // Never migrate a skill that is marked private into the public library
      const privDir = resolveSafeChildPath(privateLibraryDir, entry.name);
      if (index.skills[entry.name]?.private || (await pathExists(privDir))) {
        skipped.push(entry.name);
        continue;
      }

      const destDir = resolveSafeChildPath(librarySkillsDir, entry.name);
      const exists = await pathExists(destDir);

      if (exists && !options.overwrite) {
        skipped.push(entry.name);
        continue;
      }

      const audit = await auditSkillDir(fullPath, entry.name);
      const blockOnWarn = Boolean(config.audit?.blockOnWarn);
      const auditBlocked = audit.criticalCount > 0 || (blockOnWarn && audit.warnCount > 0);
      if (auditBlocked && !options.allowUnsafe) {
        blocked.push({
          name: entry.name,
          reasons: extractBlockedReasons(audit, blockOnWarn),
        });
        continue;
      }

      const migratedHash = await copySkillDir(fullPath, destDir);
      if (index.skills[entry.name]?.hash) {
        index.skills[entry.name] = {
          ...index.skills[entry.name],
          hash: migratedHash,
          updatedAt: new Date().toISOString(),
        };
        await saveLibraryIndex(config.libraryPath, index);
      }
      migrated.push(entry.name);
    }
  }

  if (migrated.length > 0) {
    console.log(
      pc.green(
        `Migrated ${migrated.length} skill(s) into ${librarySkillsDir}: ${migrated.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
  } else if (blocked.length === 0) {
    console.log(pc.dim("No new skills found to migrate."));
  }
  if (skipped.length > 0) {
    console.log(
      pc.yellow(`Skipped (already in library): ${skipped.map(sanitizeTerminalText).join(", ")}`),
    );
  }
  if (blocked.length > 0) {
    for (const b of blocked) {
      console.error(
        `${badge("BLOCKED", "red")} ${pc.red(`Security audit blocked migrating "${sanitizeTerminalText(b.name)}":`)}`,
      );
      for (const r of b.reasons) {
        console.error(`  ${pc.red("•")} ${sanitizeTerminalText(r.summary)}`);
        if (r.snippet) {
          console.error(`    ${pc.dim(sanitizeTerminalText(r.snippet))}`);
        }
      }
    }
    console.error(pc.dim("  Review the source folder, or pass --allow-unsafe to override."));
    process.exitCode = 1;
  }
}
