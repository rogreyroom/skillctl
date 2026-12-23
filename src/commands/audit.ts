import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  applyAuditIgnore,
  AUDIT_RULE_CODES,
  auditSkillDir,
  formatAuditSarif,
  isValidAuditRuleCode,
  type AuditSeverity,
  type SkillAuditResult,
} from "../audit.js";
import {
  discoverAuditPolicy,
  loadAuditPolicy,
  matchesBlockedDomain,
  type LoadedAuditPolicy,
} from "../audit-policy.js";
import { loadConfig, loadMergedProjectManifest, normalizeProjectTargetPath } from "../config.js";
import { isValidGitRef } from "../install/sources.js";
import {
  computeDirHash,
  discoverGlobalUnmanagedSkills,
  discoverProjectUnmanagedSkills,
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import { findEnclosingGitRepo, pathExists, resolveGitInfo } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectTempSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolvePathThroughExistingAncestor,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  formatGitHubAnnotation,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

const execFileAsync = promisify(execFile);

export type AuditOutputFormat = "text" | "json" | "sarif" | "github";

export interface AuditCommandOptions {
  project?: boolean;
  all?: boolean;
  strict?: boolean;
  ci?: boolean;
  dir?: string;
  json?: boolean;
  format?: AuditOutputFormat | (string & {});
  verbose?: boolean;
  allowlist?: boolean;
  ignore?: boolean | string;
  unignore?: boolean | string;
  since?: string;
  domains?: boolean;
  policy?: string;
}

export interface AggregatedDomainEntry {
  domain: string;
  skills: string[];
  files: string[];
  blocked: boolean;
}

const SINCE_REV_SUFFIX_RE = /^(?:~\d*|\^\d*)*$/;

export function isValidSinceGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (trimmed.startsWith("-") || trimmed.includes("..") || trimmed.includes("@{")) return false;
  if (isValidGitRef(trimmed)) return true;
  // Support standard git revision suffixes like HEAD~1, main~3, HEAD^, origin/main~2
  const suffixIdx = trimmed.search(/[~^]/);
  if (suffixIdx <= 0) return false;
  const base = trimmed.slice(0, suffixIdx);
  const suffix = trimmed.slice(suffixIdx);
  return isValidGitRef(base) && SINCE_REV_SUFFIX_RE.test(suffix);
}

async function resolveGitChangedPathsSince(
  repoRoot: string,
  sinceRef: string,
): Promise<{ commitSha: string; changedAbsPaths: string[] }> {
  let commitSha: string;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${sinceRef}^{commit}`],
      { cwd: repoRoot, maxBuffer: 1024 * 1024 },
    );
    commitSha = stdout.trim();
  } catch {
    throw new Error(
      `Git ref "${sanitizeTerminalText(sinceRef)}" could not be resolved in ${repoRoot}.`,
    );
  }
  if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
    throw new Error(`Resolved git ref "${sanitizeTerminalText(sinceRef)}" is not a valid commit.`);
  }

  const changedRelSet = new Set<string>();
  // 1. Tracked modifications, additions, renames (working tree + index vs commitSha)
  const { stdout: diffOut } = await execFileAsync(
    "git",
    ["diff", "--name-only", "-z", "--find-renames", commitSha, "--"],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  for (const entry of diffOut.split("\0")) {
    if (entry) changedRelSet.add(entry);
  }

  // 2. Untracked non-ignored files (newly added skills not yet staged/committed)
  const { stdout: untrackedOut } = await execFileAsync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
  );
  for (const entry of untrackedOut.split("\0")) {
    if (entry) changedRelSet.add(entry);
  }

  const canonicalRoot = await resolvePathThroughExistingAncestor(path.resolve(repoRoot));
  const changedAbsPaths: string[] = [];
  for (const rel of changedRelSet) {
    changedAbsPaths.push(path.resolve(canonicalRoot, rel));
  }
  return { commitSha, changedAbsPaths };
}

export function aggregateAuditDomains(
  results: SkillAuditResult[],
  policy?: LoadedAuditPolicy | null,
): AggregatedDomainEntry[] {
  const byDomain = new Map<string, { skills: Set<string>; files: Set<string> }>();
  for (const res of results) {
    for (const ref of res.domains) {
      let bucket = byDomain.get(ref.domain);
      if (!bucket) {
        bucket = { skills: new Set(), files: new Set() };
        byDomain.set(ref.domain, bucket);
      }
      bucket.skills.add(res.skill);
      bucket.files.add(`${res.skill}/${ref.file}`);
    }
  }
  return [...byDomain.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, data]) => ({
      domain,
      skills: [...data.skills].sort(),
      files: [...data.files].sort(),
      blocked: Boolean(policy?.blockedDomains.some((pat) => matchesBlockedDomain(domain, pat))),
    }));
}

const SEVERITY_RANK: Record<AuditSeverity, number> = {
  critical: 0,
  warn: 1,
  info: 2,
};

function parseExplicitRuleCodes(raw: string): {
  valid: string[];
  invalid: string[];
} {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const code of parts) {
    if (seen.has(code)) continue;
    seen.add(code);
    if (isValidAuditRuleCode(code)) {
      valid.push(code);
    } else {
      invalid.push(code);
    }
  }
  return { valid, invalid };
}

export async function runAuditCommand(
  skillNames: string[],
  options: AuditCommandOptions = {},
): Promise<void> {
  if (options.ignore !== undefined && options.unignore !== undefined) {
    console.error(pc.red("Cannot combine --ignore and --unignore in the same command."));
    process.exitCode = 1;
    return;
  }

  let outputFormat: AuditOutputFormat = options.json ? "json" : "text";
  if (options.format !== undefined) {
    const normalized = String(options.format).trim().toLowerCase();
    if (
      normalized !== "text" &&
      normalized !== "json" &&
      normalized !== "sarif" &&
      normalized !== "github"
    ) {
      console.error(
        pc.red(
          `Invalid --format "${sanitizeTerminalText(String(options.format))}". Expected: text, json, sarif, github.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (options.json && normalized !== "json") {
      console.error(pc.red(`Cannot combine --json with --format ${normalized}.`));
      process.exitCode = 1;
      return;
    }
    outputFormat = normalized;
  }

  if (
    (outputFormat === "sarif" || outputFormat === "github") &&
    (options.ignore !== undefined || options.unignore !== undefined)
  ) {
    console.error(pc.red(`Cannot combine --format ${outputFormat} with --ignore or --unignore.`));
    process.exitCode = 1;
    return;
  }

  if (options.since !== undefined) {
    const trimmedSince = options.since.trim();
    if (!isValidSinceGitRef(trimmedSince)) {
      console.error(
        pc.red(
          `Invalid --since git ref "${sanitizeTerminalText(options.since)}". Expected a valid branch, tag, commit SHA, or revision (e.g. origin/main, HEAD~1).`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const isStrict = Boolean(options.strict || options.ci);
  const useAllowlist = options.allowlist !== false;

  // Handle ergonomic invocation `skillctl audit --ignore skill-a [skill-b]` where
  // Commander consumes the first skill name as the optional argument to --ignore / --unignore.
  let effectiveSkillNames = [...skillNames];
  let ignoreOpt = options.ignore;
  let unignoreOpt = options.unignore;

  if (
    typeof ignoreOpt === "string" &&
    !ignoreOpt.includes(",") &&
    !isValidAuditRuleCode(ignoreOpt) &&
    skillByName.has(ignoreOpt)
  ) {
    effectiveSkillNames = [ignoreOpt, ...effectiveSkillNames];
    ignoreOpt = true;
  }
  if (
    typeof unignoreOpt === "string" &&
    !unignoreOpt.includes(",") &&
    !isValidAuditRuleCode(unignoreOpt) &&
    (skillByName.has(unignoreOpt) || Boolean(index.skills[unignoreOpt]?.auditIgnore?.length))
  ) {
    effectiveSkillNames = [unignoreOpt, ...effectiveSkillNames];
    unignoreOpt = true;
  }

  // Reject interactive --ignore / --unignore combined with --json (stdout must stay valid JSON)
  if (outputFormat === "json" && (ignoreOpt === true || unignoreOpt === true)) {
    console.error(
      pc.red(
        "Interactive --ignore / --unignore cannot be combined with --json. Pass explicit rule codes (e.g. `skillctl audit <skill> --ignore <rule> --json`).",
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Non-interactive `--ignore <rule1,rule2>`
  if (typeof ignoreOpt === "string") {
    const { valid, invalid } = parseExplicitRuleCodes(ignoreOpt);
    if (invalid.length > 0 || valid.length === 0) {
      console.error(
        pc.red(
          `Invalid audit rule code(s): ${invalid.join(", ") || "(empty)"}. Wildcards are not allowed.`,
        ),
      );
      console.error(pc.dim(`Valid rule codes: ${AUDIT_RULE_CODES.join(", ")}`));
      process.exitCode = 1;
      return;
    }
    if (valid.includes("library-skill-tampered")) {
      console.error(
        pc.red(
          'Rule "library-skill-tampered" cannot be suppressed via auditIgnore. Inspect the modified skill, or re-install/update it to refresh its recorded hash.',
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (effectiveSkillNames.length === 0) {
      console.error(
        pc.red(
          "Specify target skill name(s) when passing explicit rule codes (e.g. `skillctl audit <skill> --ignore broad-allowed-tools`), or run `skillctl audit --ignore` interactively.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const unknownSkills = effectiveSkillNames.filter((n) => !skillByName.has(n));
    if (unknownSkills.length > 0) {
      console.error(pc.red(`Skill(s) not found in library: ${unknownSkills.join(", ")}`));
      process.exitCode = 1;
      return;
    }

    const readOnlySkills = effectiveSkillNames.filter((n) => skillByName.get(n)?.isReadOnly);
    if (readOnlySkills.length > 0) {
      console.error(
        pc.red(
          `Cannot save auditIgnore for read-only overlay skill(s): ${readOnlySkills.map(sanitizeTerminalText).join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const updated: Array<{ skill: string; added: string[] }> = [];
    for (const name of effectiveSkillNames) {
      const existing = index.skills[name]?.auditIgnore ?? [];
      const existingSet = new Set(existing);
      const added = valid.filter((c) => !existingSet.has(c));
      const merged = [...new Set([...existing, ...valid])].sort();
      index.skills[name] = {
        ...(index.skills[name] ?? {}),
        auditIgnore: merged,
      };
      updated.push({ skill: name, added });
    }
    await saveLibraryIndex(config.libraryPath, index);

    if (outputFormat === "json") {
      console.log(JSON.stringify({ action: "ignore", updated }, null, 2));
      return;
    }
    for (const item of updated) {
      console.log(
        `${icons.ok} ${pc.green(`Updated auditIgnore for "${sanitizeTerminalText(item.skill)}" in index.yaml`)} ${pc.dim(`(${(index.skills[item.skill]?.auditIgnore ?? []).join(", ")})`)}`,
      );
    }
    return;
  }

  // `--unignore` (explicit or interactive)
  if (unignoreOpt !== undefined) {
    if (typeof unignoreOpt === "string") {
      const { valid, invalid } = parseExplicitRuleCodes(unignoreOpt);
      if (invalid.length > 0 || valid.length === 0) {
        console.error(pc.red(`Invalid audit rule code(s): ${invalid.join(", ") || "(empty)"}.`));
        process.exitCode = 1;
        return;
      }
      if (effectiveSkillNames.length === 0) {
        console.error(
          pc.red(
            "Specify target skill name(s) when passing explicit rule codes (e.g. `skillctl audit <skill> --unignore broad-allowed-tools`), or run `skillctl audit --unignore` interactively.",
          ),
        );
        process.exitCode = 1;
        return;
      }

      const removeSet = new Set(valid);
      const updated: Array<{ skill: string; removed: string[] }> = [];
      for (const name of effectiveSkillNames) {
        const entry = index.skills[name];
        const existing = entry?.auditIgnore ?? [];
        const removed = existing.filter((c) => removeSet.has(c));
        const remaining = existing.filter((c) => !removeSet.has(c));
        if (entry) {
          if (remaining.length > 0) {
            entry.auditIgnore = remaining;
          } else {
            delete entry.auditIgnore;
          }
        }
        updated.push({ skill: name, removed });
      }
      await saveLibraryIndex(config.libraryPath, index);

      if (outputFormat === "json") {
        console.log(JSON.stringify({ action: "unignore", updated }, null, 2));
        return;
      }
      for (const item of updated) {
        if (item.removed.length > 0) {
          console.log(
            `${icons.ok} ${pc.green(`Removed ${item.removed.join(", ")} from auditIgnore for "${sanitizeTerminalText(item.skill)}".`)}`,
          );
        } else {
          console.log(
            pc.dim(
              `No matching auditIgnore rules found for "${sanitizeTerminalText(item.skill)}".`,
            ),
          );
        }
      }
      return;
    }

    // Interactive `--unignore`
    const filterSet = effectiveSkillNames.length > 0 ? new Set(effectiveSkillNames) : null;
    const configuredPairs: Array<{ skill: string; code: string }> = [];
    for (const [skillName, entry] of Object.entries(index.skills).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (filterSet && !filterSet.has(skillName)) continue;
      for (const code of entry.auditIgnore ?? []) {
        configuredPairs.push({ skill: skillName, code });
      }
    }

    if (configuredPairs.length === 0) {
      console.log(pc.dim("No auditIgnore rules configured in index.yaml."));
      return;
    }

    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Interactive --unignore requires a TTY. Pass explicit rule codes: `skillctl audit <skill> --unignore <rule>`.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const chosen = await p.multiselect({
      message: "Select auditIgnore rules to remove from index.yaml:",
      options: configuredPairs.map((pair) => ({
        value: `${pair.skill}\0${pair.code}`,
        label: `${sanitizeTerminalText(pair.skill)} · [${pair.code}]`,
      })),
      required: false,
    });

    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }

    const selectedKeys = chosen as string[];
    if (selectedKeys.length === 0) {
      console.log(pc.dim("No rules removed."));
      return;
    }

    for (const key of selectedKeys) {
      const [skillName, code] = key.split("\0") as [string, string];
      const entry = index.skills[skillName];
      if (!entry?.auditIgnore) continue;
      const remaining = entry.auditIgnore.filter((c) => c !== code);
      if (remaining.length > 0) {
        entry.auditIgnore = remaining;
      } else {
        delete entry.auditIgnore;
      }
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(
      `${icons.ok} ${pc.green(`Removed ${selectedKeys.length} auditIgnore rule(s) from index.yaml.`)}`,
    );
    return;
  }

  // Reject conflicting scope flags (`--project` + `--all`, or explicit skill names with `--project`/`--all`)
  if (options.project && options.all) {
    console.error(pc.red("Cannot combine --project with --all on `skillctl audit`."));
    process.exitCode = 1;
    return;
  }
  if (effectiveSkillNames.length > 0 && (options.project || options.all)) {
    console.error(
      pc.red(
        `Cannot combine explicit skill names with ${options.all ? "--all" : "--project"} on \`skillctl audit\`.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Standard scan target resolution
  // `allowIgnore` is only true for trusted library skills or --copy skills whose
  // on-disk hash matches the library (never for tampered --copy or unmanaged repo/global skills).
  const targets: Array<{
    name: string;
    dirPath: string;
    projectPaths?: string[];
    allowIgnore: boolean;
    isLibrary?: boolean;
    isReadOnly?: boolean;
  }> = [];
  const missing: string[] = [];
  const scope: "selected" | "project" | "library" | "all" =
    effectiveSkillNames.length > 0
      ? "selected"
      : options.all
        ? "all"
        : options.project
          ? "project"
          : "library";
  let resolvedProjectDir: string | undefined;

  if (scope === "selected") {
    for (const name of effectiveSkillNames) {
      const found = skillByName.get(name);
      if (found) {
        targets.push({
          name: found.name,
          dirPath: found.dirPath,
          allowIgnore: !found.isReadOnly,
          isLibrary: !found.isReadOnly,
          isReadOnly: Boolean(found.isReadOnly),
        });
      } else {
        missing.push(name);
      }
    }
  } else if (scope === "all") {
    for (const s of librarySkills) {
      targets.push({
        name: s.name,
        dirPath: s.dirPath,
        allowIgnore: !s.isReadOnly,
        isLibrary: !s.isReadOnly,
        isReadOnly: Boolean(s.isReadOnly),
      });
    }
    const globalUnmanaged = await discoverGlobalUnmanagedSkills(
      config.libraryPath,
      privateLibraryPath,
      config.extraTargets?.global,
    );
    for (const u of globalUnmanaged) {
      targets.push({
        name: `${u.name} (${u.agentLabel})`,
        dirPath: u.sourcePath,
        allowIgnore: false,
      });
    }
  } else if (scope === "project") {
    const projectDir = await resolveProjectDir(options.dir);
    resolvedProjectDir = projectDir;
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );

    const seen = new Set<string>();
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const secondaryCopyDirs: string[] = [];
    if (existing.merged?.claude ?? config.agents.claude) {
      secondaryCopyDirs.push(getProjectClaudeSkillsDir(projectDir));
    }
    for (const extraRel of config.extraTargets?.project ?? []) {
      const normRel = normalizeProjectTargetPath(extraRel);
      if (!normRel) continue;
      const resolvedExtra = path.resolve(projectDir, normRel);
      if (isPathInside(resolvedExtra, projectDir)) {
        secondaryCopyDirs.push(resolvedExtra);
      }
    }

    const addProjectSkill = async (
      name: string,
      mode?: "link" | "copy",
      isTemp = false,
    ): Promise<void> => {
      if (seen.has(name)) return;
      // Ephemeral tryout skills override library skills of the same name and are never allowlisted
      if (isTemp && isSafeSkillSegment(name)) {
        const tempDirPath = resolveSafeChildPath(projectTempDir, name);
        if (await pathExists(tempDirPath)) {
          seen.add(name);
          targets.push({ name, dirPath: tempDirPath, allowIgnore: false });
          return;
        }
      }
      const found = skillByName.get(name);
      if (mode === "copy" && isSafeSkillSegment(name)) {
        const onDisk = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(onDisk)) {
          seen.add(name);
          let libHash: string | null = null;
          let matchesLibrary = false;
          if (found) {
            try {
              const [diskHash, resolvedLibHash] = await Promise.all([
                computeDirHash(onDisk),
                computeDirHash(found.dirPath),
              ]);
              libHash = resolvedLibHash;
              matchesLibrary = diskHash === resolvedLibHash;
            } catch {
              matchesLibrary = false;
            }
          }
          targets.push({
            name,
            dirPath: onDisk,
            allowIgnore: matchesLibrary && !found?.isReadOnly,
            isReadOnly: Boolean(found?.isReadOnly),
          });
          // Also scan secondary copied targets (.claude/skills, extraTargets.project) if they differ from .agents/skills or library
          for (const secDir of secondaryCopyDirs) {
            const secOnDisk = resolveSafeChildPath(secDir, name);
            if (!(await pathExists(secOnDisk))) continue;
            try {
              const secHash = await computeDirHash(secOnDisk);
              if (!libHash || secHash !== libHash) {
                const relLabel = path.relative(projectDir, secOnDisk);
                targets.push({
                  name: `${name} (${relLabel})`,
                  dirPath: secOnDisk,
                  allowIgnore: false,
                });
              }
            } catch {
              // ignore unreadable secondary dir
            }
          }
          return;
        }
      }
      if (found) {
        seen.add(name);
        const projPaths: string[] = [];
        if (isSafeSkillSegment(name)) {
          projPaths.push(resolveSafeChildPath(projectAgentsDir, name));
          for (const secDir of secondaryCopyDirs) {
            projPaths.push(resolveSafeChildPath(secDir, name));
          }
        }
        targets.push({
          name: found.name,
          dirPath: found.dirPath,
          ...(projPaths.length > 0 ? { projectPaths: projPaths } : {}),
          allowIgnore: !found.isReadOnly,
          isLibrary: !found.isReadOnly,
          isReadOnly: Boolean(found.isReadOnly),
        });
      }
    };

    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      await addProjectSkill(name, entry.mode, Boolean(entry.temp));
    }
    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      await addProjectSkill(name, entry.mode, Boolean(entry.temp));
    }
    for (const name of index.global) {
      await addProjectSkill(name, "link");
    }
    for (const u of unmanaged) {
      if (!seen.has(u.name)) {
        seen.add(u.name);
        targets.push({ name: u.name, dirPath: u.sourcePath, allowIgnore: false });
      }
    }
  } else {
    for (const s of librarySkills) {
      targets.push({
        name: s.name,
        dirPath: s.dirPath,
        allowIgnore: !s.isReadOnly,
        isLibrary: !s.isReadOnly,
        isReadOnly: Boolean(s.isReadOnly),
      });
    }
  }

  targets.sort((a, b) => a.name.localeCompare(b.name));

  // Load explicit or auto-discovered org audit policy (.skillctl-audit.yaml)
  let auditPolicy: LoadedAuditPolicy | null = null;
  try {
    if (options.policy) {
      auditPolicy = await loadAuditPolicy(options.policy);
    } else {
      const policySearchDirs: string[] = [];
      if (scope === "project" && resolvedProjectDir) {
        policySearchDirs.push(resolvedProjectDir);
        const enclosing = await findEnclosingGitRepo(resolvedProjectDir);
        if (enclosing) policySearchDirs.push(enclosing.repoRoot);
      } else {
        policySearchDirs.push(config.libraryPath);
      }
      auditPolicy = await discoverAuditPolicy(policySearchDirs);
    }
  } catch (err) {
    console.error(pc.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
    return;
  }

  // Filter targets when `--since <git-ref>` is specified
  let resolvedSinceInfo: { ref: string; commitSha: string; repoRoot: string } | null = null;
  let filteredTargets = targets;
  if (options.since !== undefined) {
    const sinceRef = options.since.trim();
    const searchRoot =
      scope === "project" && resolvedProjectDir ? resolvedProjectDir : config.libraryPath;
    const directGit = await resolveGitInfo(searchRoot);
    const repoRoot = directGit ? searchRoot : (await findEnclosingGitRepo(searchRoot))?.repoRoot;
    if (!repoRoot) {
      console.error(
        pc.red(
          `Cannot use --since "${sanitizeTerminalText(sinceRef)}": "${sanitizeTerminalText(searchRoot)}" is not inside a git repository.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    try {
      const { commitSha, changedAbsPaths } = await resolveGitChangedPathsSince(repoRoot, sinceRef);
      resolvedSinceInfo = { ref: sinceRef, commitSha, repoRoot };
      const kept: typeof targets = [];
      for (const target of targets) {
        const canonicalTarget = await resolvePathThroughExistingAncestor(
          path.resolve(target.dirPath),
        );
        const matchDirs = [canonicalTarget];
        if (target.projectPaths) {
          for (const pPath of target.projectPaths) {
            const parentCanon = await resolvePathThroughExistingAncestor(path.dirname(pPath));
            matchDirs.push(path.join(parentCanon, path.basename(pPath)));
          }
        }
        const isTouched = changedAbsPaths.some((changedPath) =>
          matchDirs.some((dir) => pathsEqual(changedPath, dir) || isPathInside(changedPath, dir)),
        );
        if (isTouched) {
          kept.push(target);
        }
      }
      filteredTargets = kept;
    } catch (err) {
      console.error(pc.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
      return;
    }
  }

  const results: SkillAuditResult[] = [];
  const tamperedSkills: Array<{
    skill: string;
    expectedHash: string;
    actualHash: string;
  }> = [];
  for (const target of filteredTargets) {
    let allowIgnore = target.allowIgnore;
    let tamperInfo: { expectedHash: string; actualHash: string } | null = null;
    if (target.isLibrary && !target.isReadOnly && Object.hasOwn(index.skills, target.name)) {
      const recordedHash = index.skills[target.name]?.hash;
      if (recordedHash) {
        try {
          const actualHash = await computeDirHash(target.dirPath);
          if (actualHash !== recordedHash) {
            tamperInfo = { expectedHash: recordedHash, actualHash };
            tamperedSkills.push({
              skill: target.name,
              expectedHash: recordedHash,
              actualHash,
            });
            // Never honor auditIgnore on a tampered library skill
            allowIgnore = false;
          }
        } catch {
          // ignore unreadable dir
        }
      }
    }
    const raw = await auditSkillDir(target.dirPath, target.name, { policy: auditPolicy });
    if (tamperInfo) {
      raw.findings.push({
        severity: "warn",
        code: "library-skill-tampered",
        skill: target.name,
        file: ".",
        message: `On-disk hash (${tamperInfo.actualHash}) differs from recorded install hash (${tamperInfo.expectedHash}). Inspect for post-install tampering.`,
      });
      raw.warnCount++;
    }
    const applied =
      useAllowlist && allowIgnore && !target.isReadOnly && Object.hasOwn(index.skills, target.name)
        ? applyAuditIgnore(raw, index.skills[target.name]?.auditIgnore)
        : raw;
    results.push(applied);
  }

  const totalCritical = results.reduce((sum, r) => sum + r.criticalCount, 0);
  const totalWarn = results.reduce((sum, r) => sum + r.warnCount, 0);
  const totalInfo = results.reduce((sum, r) => sum + r.infoCount, 0);
  const totalIgnored = results.reduce((sum, r) => sum + r.ignoredCount, 0);
  const totalFiles = results.reduce((sum, r) => sum + r.filesScanned, 0);
  const failed = missing.length > 0 || totalCritical > 0 || (isStrict && totalWarn > 0);

  if (outputFormat === "github") {
    let baseDir = config.libraryPath;
    if (scope === "project" && resolvedProjectDir) {
      const directGit = await resolveGitInfo(resolvedProjectDir);
      if (directGit) {
        baseDir = resolvedProjectDir;
      } else {
        const enclosing = await findEnclosingGitRepo(resolvedProjectDir);
        baseDir = enclosing ? enclosing.repoRoot : resolvedProjectDir;
      }
    }

    for (const m of missing) {
      console.log(
        formatGitHubAnnotation({
          level: "error",
          title: "skillctl audit [missing-skill]",
          message: `Skill "${m}" not found in library.`,
        }),
      );
    }

    const canonicalBase = await resolvePathThroughExistingAncestor(path.resolve(baseDir));
    const showVerbose = Boolean(options.verbose);
    for (const res of results) {
      for (const f of res.findings) {
        if (f.severity === "info" && !showVerbose) continue;
        const absFile = await resolvePathThroughExistingAncestor(path.resolve(res.dirPath, f.file));
        const relFile = isPathInside(absFile, canonicalBase)
          ? path.relative(canonicalBase, absFile).replace(/\\/g, "/")
          : undefined;
        console.log(
          formatGitHubAnnotation({
            level:
              f.severity === "critical" ? "error" : f.severity === "warn" ? "warning" : "notice",
            title: `skillctl audit [${f.code}]`,
            file: relFile,
            line: f.line,
            message: `[${res.skill}] ${f.message}`,
          }),
        );
      }
    }

    if (failed) process.exitCode = 1;
    return;
  }

  if (outputFormat === "sarif") {
    if (missing.length > 0) {
      console.error(
        pc.red(`Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`),
      );
    }
    let baseDir = config.libraryPath;
    if (scope === "project" && resolvedProjectDir) {
      // Align SARIF %SRCROOT% URIs with the enclosing git repository root in monorepos
      const directGit = await resolveGitInfo(resolvedProjectDir);
      if (directGit) {
        baseDir = resolvedProjectDir;
      } else {
        const enclosing = await findEnclosingGitRepo(resolvedProjectDir);
        baseDir = enclosing ? enclosing.repoRoot : resolvedProjectDir;
      }
    }
    const sarif = formatAuditSarif(results, { baseDir });
    console.log(JSON.stringify(sarif, null, 2));
    if (failed) process.exitCode = 1;
    return;
  }

  const aggregatedDomains = aggregateAuditDomains(results, auditPolicy);

  if (outputFormat === "json") {
    console.log(
      JSON.stringify(
        {
          passed: !failed,
          strict: isStrict,
          allowlistApplied: useAllowlist,
          scope,
          ...(resolvedSinceInfo
            ? { since: resolvedSinceInfo.ref, sinceCommit: resolvedSinceInfo.commitSha }
            : {}),
          ...(auditPolicy ? { policyFile: auditPolicy.filePath } : {}),
          skillsScanned: results.length,
          filesScanned: totalFiles,
          missing,
          criticalCount: totalCritical,
          warnCount: totalWarn,
          infoCount: totalInfo,
          ignoredCount: totalIgnored,
          tamperedSkills,
          ...(options.domains ? { domains: aggregatedDomains } : {}),
          findings: results.flatMap((r) => r.findings),
          ignored: results.flatMap((r) => r.ignoredFindings),
        },
        null,
        2,
      ),
    );
    if (failed) process.exitCode = 1;
    return;
  }

  const scopeLabel =
    scope === "project" && resolvedProjectDir
      ? path.basename(resolvedProjectDir)
      : scope === "all"
        ? `${filteredTargets.length} library + unmanaged global skill(s)`
        : scope === "selected"
          ? `${filteredTargets.length} selected`
          : `${filteredTargets.length} library skill(s)`;
  const sinceSuffix = resolvedSinceInfo
    ? ` · since ${sanitizeTerminalText(resolvedSinceInfo.ref)}`
    : "";
  const policySuffix = auditPolicy ? ` · policy ${path.basename(auditPolicy.filePath)}` : "";
  console.log(
    sectionHeader(
      "skillctl audit",
      `${scopeLabel}${sinceSuffix}${policySuffix} · ${totalFiles} file(s)`,
    ),
  );

  for (const t of tamperedSkills) {
    console.log(
      `  ${badge("TAMPERED?", "yellow")} ${pc.bold(sanitizeTerminalText(t.skill))} ${pc.yellow(`on-disk hash (${t.actualHash}) differs from recorded install hash (${t.expectedHash})`)}`,
    );
  }

  if (missing.length > 0) {
    console.log(`  ${icons.err} ${pc.red(`Skill(s) not found in library: ${missing.join(", ")}`)}`);
  }

  const showVerbose = Boolean(options.verbose);
  const visibleForSkill = (r: SkillAuditResult) =>
    showVerbose ? r.findings : r.findings.filter((f) => f.severity !== "info");

  const flagged = results.filter(
    (r) => visibleForSkill(r).length > 0 || (showVerbose && r.ignoredFindings.length > 0),
  );

  if (flagged.length === 0 && missing.length === 0) {
    const cleanMsg =
      totalInfo > 0
        ? `No critical or warning security findings across ${results.length} skill(s).`
        : `No security findings across ${results.length} skill(s).`;
    console.log(`  ${icons.ok} ${pc.green(cleanMsg)}`);
  }

  for (const res of flagged) {
    console.log(`\n  ${pc.bold(sanitizeTerminalText(res.skill))}`);
    for (const f of visibleForSkill(res)) {
      const sevBadge =
        f.severity === "critical"
          ? badge("CRITICAL", "red")
          : f.severity === "warn"
            ? badge("WARN", "yellow")
            : badge("INFO", "blue");
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      console.log(
        `    ${sevBadge} ${pc.dim(`[${f.code}]`)} ${pc.dim(sanitizeTerminalText(loc))} — ${sanitizeTerminalText(f.message)}`,
      );
      if (f.snippet) {
        console.log(`      ${pc.dim(sanitizeTerminalText(f.snippet))}`);
      }
    }
    if (showVerbose && res.ignoredFindings.length > 0) {
      for (const f of res.ignoredFindings) {
        const loc = f.line ? `${f.file}:${f.line}` : f.file;
        console.log(
          `    ${badge("IGNORED", "dim")} ${pc.dim(`[${f.code}] ${sanitizeTerminalText(loc)} — ${sanitizeTerminalText(f.message)}`)}`,
        );
      }
    }
  }

  if (options.domains) {
    console.log("");
    if (aggregatedDomains.length === 0) {
      console.log(`  ${pc.dim("External domains: none detected.")}`);
    } else {
      console.log(`  ${pc.bold(`External domains (${aggregatedDomains.length})`)}`);
      for (const dom of aggregatedDomains) {
        const blockedTag = dom.blocked ? ` ${badge("BLOCKED", "red")}` : "";
        console.log(
          `    ${pc.cyan(sanitizeTerminalText(dom.domain))}${blockedTag} ${pc.dim(`(${dom.skills.length} skill(s): ${dom.skills.map(sanitizeTerminalText).join(", ")})`)}`,
        );
      }
    }
  }

  console.log("");
  const summaryParts = [
    totalCritical > 0 ? pc.red(`${totalCritical} critical`) : pc.dim("0 critical"),
    totalWarn > 0 ? pc.yellow(`${totalWarn} warning(s)`) : pc.dim("0 warnings"),
    totalInfo > 0
      ? `${pc.cyan(`${totalInfo} info`)}${showVerbose ? "" : pc.dim(" (use --verbose to inspect)")}`
      : pc.dim("0 info"),
  ];
  if (totalIgnored > 0) {
    summaryParts.push(pc.dim(`${totalIgnored} ignored (use --no-allowlist to scan all)`));
  }
  console.log(`  ${summaryParts.join(pc.dim(" · "))}`);

  // Interactive `--ignore` picker (adds verified false positives to index.yaml)
  if (ignoreOpt === true) {
    const pairMap = new Map<
      string,
      {
        skill: string;
        code: string;
        severity: AuditSeverity;
        count: number;
        sampleLoc: string;
        sampleMsg: string;
      }
    >();
    for (const res of results) {
      const skillMeta = skillByName.get(res.skill);
      if (!skillMeta || skillMeta.isReadOnly) continue;
      const alreadyIgnored = new Set(index.skills[res.skill]?.auditIgnore ?? []);
      for (const f of res.findings) {
        if (
          !isValidAuditRuleCode(f.code) ||
          f.code === "library-skill-tampered" ||
          alreadyIgnored.has(f.code)
        ) {
          continue;
        }
        const key = `${res.skill}\0${f.code}`;
        const prev = pairMap.get(key);
        if (!prev) {
          pairMap.set(key, {
            skill: res.skill,
            code: f.code,
            severity: f.severity,
            count: 1,
            sampleLoc: f.line ? `${f.file}:${f.line}` : f.file,
            sampleMsg: f.message,
          });
        } else {
          prev.count++;
          if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[prev.severity]) {
            prev.severity = f.severity;
          }
        }
      }
    }

    const candidates = [...pairMap.values()].sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        a.skill.localeCompare(b.skill) ||
        a.code.localeCompare(b.code),
    );

    if (candidates.length === 0) {
      console.log(`\n  ${pc.dim("No suppressible library findings to add to auditIgnore.")}\n`);
      if (failed) process.exitCode = 1;
      return;
    }

    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "\nInteractive --ignore requires a TTY. Pass explicit rule codes: `skillctl audit <skill> --ignore <rule>`.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    console.log("");
    const chosen = await p.multiselect({
      message: "Select verified false positives to suppress in index.yaml (auditIgnore):",
      options: candidates.map((c) => ({
        value: `${c.skill}\0${c.code}`,
        label: `[${c.severity.toUpperCase()}] ${sanitizeTerminalText(c.skill)} · ${c.code}${c.count > 1 ? ` (${c.count}x)` : ""}`,
        hint: `${sanitizeTerminalText(c.sampleLoc)} — ${sanitizeTerminalText(c.sampleMsg)}`,
      })),
      required: false,
    });

    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      if (failed) process.exitCode = 1;
      return;
    }

    const selectedKeys = chosen as string[];
    if (selectedKeys.length === 0) {
      console.log(pc.dim("No auditIgnore rules added.\n"));
      if (failed) process.exitCode = 1;
      return;
    }

    for (const key of selectedKeys) {
      const [skillName, code] = key.split("\0") as [string, string];
      const existing = index.skills[skillName]?.auditIgnore ?? [];
      index.skills[skillName] = {
        ...(index.skills[skillName] ?? {}),
        auditIgnore: [...new Set([...existing, code])].sort(),
      };
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(
      `${icons.ok} ${pc.green(`Saved ${selectedKeys.length} rule(s) to auditIgnore in index.yaml.`)}\n`,
    );

    // Recompute remaining unsuppressed findings so exit code stays non-zero if critical/strict findings remain
    const newlyIgnored = new Set(selectedKeys);
    let remainingCritical = 0;
    let remainingWarn = 0;
    for (const res of results) {
      for (const f of res.findings) {
        if (newlyIgnored.has(`${res.skill}\0${f.code}`)) continue;
        if (f.severity === "critical") remainingCritical++;
        else if (f.severity === "warn") remainingWarn++;
      }
    }
    if (missing.length > 0 || remainingCritical > 0 || (isStrict && remainingWarn > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (totalCritical > 0 || totalWarn > 0) {
    console.log(
      `  ${pc.dim("Tip: run `skillctl audit --ignore` to suppress verified false positives in index.yaml.")}`,
    );
  }
  console.log("");

  if (failed) {
    process.exitCode = 1;
  }
}
