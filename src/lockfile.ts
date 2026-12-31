import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, loadMergedProjectManifest } from "./config.js";
import { loadLibraryIndex } from "./library.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectTempSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  redactUrlCredentials,
  resolvePathThroughExistingAncestor,
  resolveProjectDir,
  resolveSafeChildPath,
  writeFileAtomic,
} from "./paths.js";

export const LOCKFILE_NAME = "skillctl.lock";
export const CURRENT_LOCKFILE_VERSION = 1;
export const LOCKFILE_SCHEMA_URL =
  "https://rogreyroom.github.io/skillctl/schemas/lockfile.schema.json";

const MAX_LOCK_DEPTH = 8;
const MAX_LOCK_FILES = 1000;
const MAX_LOCK_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LOCK_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 10 * 1024 * 1024;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface LockfileSkillEntry {
  source: string;
  commit?: string;
  integrity: string;
  files: Record<string, string>;
}

export interface SkillctlLockfile {
  $schema?: string;
  lockfileVersion: number;
  skills: Record<string, LockfileSkillEntry>;
}

export interface LockfileSecurityViolation {
  skill: string;
  path: string;
  reason: string;
}

export interface LockfileFileDiff {
  added: string[];
  removed: string[];
  modified: Array<{
    file: string;
    expected: string;
    actual: string;
  }>;
}

export interface LockfileModifiedSkill {
  skill: string;
  expectedIntegrity: string;
  actualIntegrity: string;
  files: LockfileFileDiff;
}

export interface LockfileVerifyResult {
  ok: boolean;
  lockfileVersion: number;
  lockfile: string;
  skillCount: number;
  added: Array<{ skill: string; integrity: string }>;
  removed: Array<{ skill: string; integrity: string }>;
  modified: LockfileModifiedSkill[];
  violations: LockfileSecurityViolation[];
}

export interface DiscoveredLockSkill {
  name: string;
  dirPath: string;
  /** Distinct canonical copies in secondary agent dirs (e.g., shadowed .claude/skills/<name>) */
  shadowDirs?: string[];
  source: string;
  commit?: string;
}

export interface DiscoverProjectLockSkillsResult {
  skills: DiscoveredLockSkill[];
  violations: LockfileSecurityViolation[];
}

export class LockfileUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockfileUsageError";
  }
}

export class LockfileSecurityError extends Error {
  readonly violations: LockfileSecurityViolation[];

  constructor(message: string, violations: LockfileSecurityViolation[]) {
    super(message);
    this.name = "LockfileSecurityError";
    this.violations = violations;
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isValidLockRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > 512) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\")) return false;
  if (relPath.includes("\\") || relPath.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || FORBIDDEN_KEYS.has(part)) {
      return false;
    }
  }
  return true;
}

/**
 * Normalize line endings (CRLF / CR -> LF) for text files so hashes are
 * identical across macOS, Linux, and Windows checkouts. Binary files (any file
 * containing a NUL byte) are hashed verbatim.
 */
export function normalizeBufferForLockHash(buf: Buffer): Buffer {
  if (buf.includes(0)) {
    return buf;
  }
  if (buf.indexOf(0x0d) === -1) {
    return buf;
  }
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let r = 0; r < buf.length; r++) {
    const b = buf[r]!;
    if (b === 0x0d) {
      if (r + 1 < buf.length && buf[r + 1] === 0x0a) {
        r++;
      }
      out[w++] = 0x0a;
    } else {
      out[w++] = b;
    }
  }
  return out.subarray(0, w);
}

export function computeAggregateIntegrity(files: Record<string, string>): string {
  const hash = crypto.createHash("sha256");
  const keys = Object.keys(files).sort(compareCodeUnits);
  for (const relPath of keys) {
    hash.update(`${relPath}\0${files[relPath]}\n`, "utf8");
  }
  return `sha256-${hash.digest("hex")}`;
}

export interface HashSkillResult {
  integrity: string;
  files: Record<string, string>;
  violations: LockfileSecurityViolation[];
}

/**
 * Compute deterministic per-file SHA-256 hashes (LF-normalized for text) and
 * an aggregate integrity hash for a single skill directory.
 *
 * Security invariants:
 * - Symlinks escaping the skill root (or dangling symlinks) are reported as
 *   violations rather than silently followed or skipped.
 * - Symlinks staying strictly inside the skill root are hashed by their
 *   normalized relative target (`symlink:<relTarget>`) and count toward MAX_LOCK_FILES.
 * - Special files (FIFOs, sockets, device nodes) are rejected as violations.
 * - Subdirectories are re-verified via realpath against realRoot to defend against
 *   directory-swap TOCTOU races.
 * - Uses O_NOFOLLOW when opening regular files to prevent symlink swaps.
 */
export async function hashSkillDirectoryForLock(
  dirPath: string,
  skillName: string,
): Promise<HashSkillResult> {
  const violations: LockfileSecurityViolation[] = [];
  const files: Record<string, string> = Object.create(null) as Record<string, string>;

  let realRoot: string;
  try {
    realRoot = await fs.realpath(dirPath);
  } catch (err) {
    violations.push({
      skill: skillName,
      path: ".",
      reason: `Cannot resolve skill directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return {
      integrity: computeAggregateIntegrity(files),
      files,
      violations,
    };
  }

  let filesHashed = 0;
  let bytesHashed = 0;

  async function walk(currentDir: string, relBase: string, depth: number): Promise<void> {
    if (depth > MAX_LOCK_DEPTH) {
      violations.push({
        skill: skillName,
        path: relBase || ".",
        reason: `Directory nesting exceeds maximum depth (${MAX_LOCK_DEPTH}).`,
      });
      return;
    }

    if (depth > 0) {
      try {
        const realCurrent = await fs.realpath(currentDir);
        if (!isPathInside(realCurrent, realRoot)) {
          violations.push({
            skill: skillName,
            path: relBase || ".",
            reason: "Subdirectory resolved outside the skill root.",
          });
          return;
        }
      } catch {
        violations.push({
          skill: skillName,
          path: relBase || ".",
          reason: "Subdirectory became unreadable while hashing.",
        });
        return;
      }
    }

    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      if (entry.name === ".DS_Store") continue;

      if (
        entry.name === "." ||
        entry.name === ".." ||
        entry.name.includes("/") ||
        entry.name.includes("\\") ||
        entry.name.includes("\0") ||
        FORBIDDEN_KEYS.has(entry.name)
      ) {
        violations.push({
          skill: skillName,
          path: relBase ? `${relBase}/${entry.name}` : entry.name,
          reason: "Unsafe path segment in skill directory.",
        });
        continue;
      }

      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        if (filesHashed >= MAX_LOCK_FILES) {
          violations.push({
            skill: skillName,
            path: relPath,
            reason: `Skill exceeds maximum lockable file count (${MAX_LOCK_FILES}).`,
          });
          return;
        }
        let realTarget: string;
        try {
          realTarget = await fs.realpath(fullPath);
        } catch {
          violations.push({
            skill: skillName,
            path: relPath,
            reason: "Dangling or unreadable symlink inside skill directory.",
          });
          continue;
        }
        if (pathsEqual(realTarget, realRoot)) {
          violations.push({
            skill: skillName,
            path: relPath,
            reason: "Symlink target points to the skill root directory (cycle).",
          });
          continue;
        }
        if (!isPathInside(realTarget, realRoot)) {
          violations.push({
            skill: skillName,
            path: relPath,
            reason: "Symlink target escapes the skill directory.",
          });
          continue;
        }
        const relTarget = path.relative(realRoot, realTarget).split(path.sep).join("/");
        const symHash = crypto
          .createHash("sha256")
          .update(`symlink:${relTarget}`, "utf8")
          .digest("hex");
        files[relPath] = `sha256-${symHash}`;
        filesHashed++;
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
      } else if (entry.isFile()) {
        if (filesHashed >= MAX_LOCK_FILES) {
          violations.push({
            skill: skillName,
            path: relPath,
            reason: `Skill exceeds maximum lockable file count (${MAX_LOCK_FILES}).`,
          });
          return;
        }

        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        let fh: fs.FileHandle | undefined;
        try {
          fh = await fs.open(fullPath, flags);
          const stat = await fh.stat();
          if (!stat.isFile()) {
            violations.push({
              skill: skillName,
              path: relPath,
              reason: "Non-regular file encountered while hashing skill.",
            });
            continue;
          }
          if (stat.size > MAX_LOCK_FILE_BYTES) {
            violations.push({
              skill: skillName,
              path: relPath,
              reason: `File exceeds maximum lockable size (${MAX_LOCK_FILE_BYTES} bytes).`,
            });
            continue;
          }
          if (bytesHashed + stat.size > MAX_LOCK_TOTAL_BYTES) {
            violations.push({
              skill: skillName,
              path: relPath,
              reason: `Skill exceeds maximum lockable total size (${MAX_LOCK_TOTAL_BYTES} bytes).`,
            });
            return;
          }

          const rawBuf = await fh.readFile();
          bytesHashed += rawBuf.length;
          filesHashed++;

          const normalized = normalizeBufferForLockHash(rawBuf);
          const fileHash = crypto.createHash("sha256").update(normalized).digest("hex");
          files[relPath] = `sha256-${fileHash}`;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ELOOP" || code === "EMLINK") {
            violations.push({
              skill: skillName,
              path: relPath,
              reason: "Symlink swap detected while reading file.",
            });
          } else {
            violations.push({
              skill: skillName,
              path: relPath,
              reason: `Failed to read file: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        } finally {
          await fh?.close();
        }
      } else {
        violations.push({
          skill: skillName,
          path: relPath,
          reason: "Unsupported special file type (FIFO, socket, or device) in skill directory.",
        });
      }
    }
  }

  await walk(realRoot, "", 0);

  const sortedFiles: Record<string, string> = {};
  for (const key of Object.keys(files).sort(compareCodeUnits)) {
    sortedFiles[key] = files[key]!;
  }

  return {
    integrity: computeAggregateIntegrity(sortedFiles),
    files: sortedFiles,
    violations,
  };
}

/**
 * Sanitize source metadata so user-specific absolute paths or URL credentials
 * (including query tokens and git+/ssh:// URLs) are never written to `skillctl.lock`.
 */
export function sanitizeLockSource(rawSource?: string): string {
  if (!rawSource || typeof rawSource !== "string") return "local";
  const trimmed = rawSource.trim();
  if (!trimmed) return "local";
  if (/^(?:git\+)?(?:https?|ssh|git):\/\//i.test(trimmed)) {
    const hasGitPlus = /^git\+/i.test(trimmed);
    const inner = hasGitPlus ? trimmed.slice(4) : trimmed;
    const redacted = redactUrlCredentials(inner);
    return hasGitPlus ? `git+${redacted}` : redacted;
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return "local";
  }
  return trimmed;
}

async function isDirectoryOrSymlinkToDir(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function safeRealpath(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function scanSkillDirEntries(
  baseDir: string,
  found: Map<string, DiscoveredLockSkill>,
  violations: LockfileSecurityViolation[],
  trustedRoots: string[],
  sourceFallback: string,
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareCodeUnits(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !isSafeSkillSegment(entry.name)) continue;
    const candidateDir = path.join(baseDir, entry.name);

    let lstat;
    try {
      lstat = await fs.lstat(candidateDir);
    } catch {
      continue;
    }

    let realCandidate: string | null = null;
    if (lstat.isSymbolicLink()) {
      realCandidate = await safeRealpath(candidateDir);
      if (!realCandidate) {
        violations.push({
          skill: entry.name,
          path: ".",
          reason: "Dangling skill symlink in project skills directory.",
        });
        continue;
      }
      const insideTrusted = trustedRoots.some((root) => isPathInside(realCandidate!, root));
      if (!insideTrusted) {
        violations.push({
          skill: entry.name,
          path: ".",
          reason: "Skill symlink resolves outside the project and configured skill libraries.",
        });
        continue;
      }
      if (!(await isDirectoryOrSymlinkToDir(realCandidate))) continue;
    } else if (lstat.isDirectory()) {
      realCandidate = await safeRealpath(candidateDir);
      if (!realCandidate) continue;
    } else {
      continue;
    }

    const existing = found.get(entry.name);
    if (existing) {
      const existingReal = await safeRealpath(existing.dirPath);
      // Same canonical directory (e.g. .claude/skills/<name> -> .agents/skills/<name>): deduplicate safely.
      if (existingReal && pathsEqual(existingReal, realCandidate)) {
        continue;
      }
      // Distinct directory with the same skill name (shadowed copy): track it so both are audited & verified!
      existing.shadowDirs = existing.shadowDirs ?? [];
      if (!existing.shadowDirs.some((d) => pathsEqual(d, candidateDir))) {
        existing.shadowDirs.push(candidateDir);
      }
      continue;
    }

    found.set(entry.name, {
      name: entry.name,
      dirPath: candidateDir,
      source: sourceFallback,
    });
  }
}

/**
 * Discover all skills active in a project directory for locking/verification.
 * Checks `.agents/skills`, `.claude/skills`, and `.skillctl.json` manifest
 * entries (resolving library-backed skills when not copied on disk).
 */
export async function discoverProjectLockSkills(
  projectDir?: string,
): Promise<DiscoverProjectLockSkillsResult> {
  let indexSkills: Record<string, { source?: string; commit?: string }> = {};
  let librarySkillsDir: string | undefined;
  let privateSkillsDir: string | undefined;
  try {
    const config = await loadConfig();
    if (config.libraryPath) {
      librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
      privateSkillsDir = getPrivateLibraryPath(config);
      const index = await loadLibraryIndex(config.libraryPath);
      if (index.skills && typeof index.skills === "object") {
        indexSkills = index.skills;
      }
    }
  } catch {
    // Offline / CI environments without a configured global library are fully supported
  }

  const resolvedProject = await resolveProjectDir(projectDir);
  const found = new Map<string, DiscoveredLockSkill>();
  const violations: LockfileSecurityViolation[] = [];

  const trustedRoots: string[] = [];
  for (const candidateRoot of [
    resolvedProject,
    getProjectTempSkillsDir(resolvedProject),
    librarySkillsDir,
    privateSkillsDir,
  ]) {
    if (!candidateRoot) continue;
    const real = await safeRealpath(candidateRoot);
    if (real) trustedRoots.push(real);
  }

  // 1. Scan on-disk project skill directories first (authoritative for CI & --copy repos)
  await scanSkillDirEntries(
    getProjectAgentsSkillsDir(resolvedProject),
    found,
    violations,
    trustedRoots,
    "project",
  );
  await scanSkillDirEntries(
    getProjectClaudeSkillsDir(resolvedProject),
    found,
    violations,
    trustedRoots,
    "project",
  );

  // 2. Include manifest-declared project skills (resolving to library dir if not already on disk)
  try {
    const { merged } = await loadMergedProjectManifest(resolvedProject);
    if (merged?.skills) {
      const skillNames = Object.keys(merged.skills).sort(compareCodeUnits);
      for (const name of skillNames) {
        if (!isSafeSkillSegment(name)) continue;
        const manifestEntry = merged.skills[name];
        const existing = found.get(name);
        if (existing) {
          if (manifestEntry?.source) {
            existing.source = sanitizeLockSource(manifestEntry.source);
          }
          continue;
        }
        let resolvedDir: string | undefined;
        if (librarySkillsDir) {
          const pubCandidate = resolveSafeChildPath(librarySkillsDir, name);
          if (pubCandidate && (await isDirectoryOrSymlinkToDir(pubCandidate))) {
            resolvedDir = pubCandidate;
          }
        }
        if (!resolvedDir && privateSkillsDir) {
          const privCandidate = resolveSafeChildPath(privateSkillsDir, name);
          if (privCandidate && (await isDirectoryOrSymlinkToDir(privCandidate))) {
            resolvedDir = privCandidate;
          }
        }
        if (resolvedDir) {
          found.set(name, {
            name,
            dirPath: resolvedDir,
            source: sanitizeLockSource(manifestEntry?.source ?? "library"),
          });
        }
      }
    }
  } catch {
    // Ignore missing/invalid manifest here; doctor reports manifest issues
  }

  // Enrich with sanitized source & commit metadata from library index when present
  for (const [name, entry] of found) {
    const meta = Object.hasOwn(indexSkills, name) ? indexSkills[name] : undefined;
    if (meta) {
      if (meta.source && (entry.source === "project" || entry.source === "library")) {
        entry.source = sanitizeLockSource(meta.source);
      }
      if (typeof meta.commit === "string" && /^[0-9a-f]{7,64}$/i.test(meta.commit)) {
        entry.commit = meta.commit;
      }
    }
  }

  return {
    skills: [...found.values()].sort((a, b) => compareCodeUnits(a.name, b.name)),
    violations,
  };
}

/**
 * Resolve lockfile path strictly inside `projectDir`, defending against both
 * lexical `..` traversal and symlinked intermediate parent directories.
 */
export async function resolveLockfilePath(
  projectDir?: string,
  customFile?: string,
): Promise<string> {
  const resolvedProject = await resolveProjectDir(projectDir);
  if (!customFile) {
    return path.join(resolvedProject, LOCKFILE_NAME);
  }
  if (customFile.includes("\0")) {
    throw new LockfileUsageError("Invalid lockfile path: NUL byte is not allowed.");
  }
  const candidate = path.resolve(resolvedProject, customFile);
  if (!isPathInside(candidate, resolvedProject)) {
    throw new LockfileUsageError(
      `Lockfile path "${customFile}" must stay inside the project directory.`,
    );
  }

  const realProject = await resolvePathThroughExistingAncestor(resolvedProject);
  const realCandidate = await resolvePathThroughExistingAncestor(candidate);
  if (!isPathInside(realCandidate, realProject)) {
    throw new LockfileUsageError(
      `Lockfile path "${customFile}" resolves outside the project directory via symlink.`,
    );
  }

  // Reject any symlinked intermediate parent directory between resolvedProject and candidate
  const rel = path.relative(resolvedProject, path.dirname(candidate));
  if (rel && rel !== ".") {
    let cursor = resolvedProject;
    for (const seg of rel.split(path.sep)) {
      if (!seg || seg === ".") continue;
      cursor = path.join(cursor, seg);
      try {
        const st = await fs.lstat(cursor);
        if (st.isSymbolicLink()) {
          throw new LockfileUsageError(
            `Lockfile path "${customFile}" traverses a symlinked directory ("${seg}").`,
          );
        }
      } catch (err) {
        if (err instanceof LockfileUsageError) throw err;
        // Non-existent intermediate dir is fine (will be created or fail on open)
        break;
      }
    }
  }

  return candidate;
}

export async function generateLockfile(projectDir?: string): Promise<SkillctlLockfile> {
  const { skills: discovered, violations: discoveryViolations } =
    await discoverProjectLockSkills(projectDir);
  const skills: Record<string, LockfileSkillEntry> = {};
  const allViolations: LockfileSecurityViolation[] = [...discoveryViolations];

  for (const skill of discovered) {
    const hashed = await hashSkillDirectoryForLock(skill.dirPath, skill.name);
    if (hashed.violations.length > 0) {
      allViolations.push(...hashed.violations);
      continue;
    }
    // Check shadowed duplicate copies (e.g. distinct .claude/skills/<name> alongside .agents/skills/<name>)
    if (skill.shadowDirs && skill.shadowDirs.length > 0) {
      for (const shadowDir of skill.shadowDirs) {
        const shadowHashed = await hashSkillDirectoryForLock(shadowDir, skill.name);
        if (shadowHashed.violations.length > 0) {
          allViolations.push(...shadowHashed.violations);
        } else if (shadowHashed.integrity !== hashed.integrity) {
          allViolations.push({
            skill: skill.name,
            path: path.basename(path.dirname(path.dirname(shadowDir))),
            reason:
              "Divergent shadowed skill directory detected (e.g. .claude/skills vs .agents/skills).",
          });
        }
      }
    }
    skills[skill.name] = {
      source: sanitizeLockSource(skill.source),
      ...(skill.commit ? { commit: skill.commit } : {}),
      integrity: hashed.integrity,
      files: hashed.files,
    };
  }

  if (allViolations.length > 0) {
    throw new LockfileSecurityError(
      `Refusing to write ${LOCKFILE_NAME}: ${allViolations.length} security violation(s) detected.`,
      allViolations,
    );
  }

  return {
    $schema: LOCKFILE_SCHEMA_URL,
    lockfileVersion: CURRENT_LOCKFILE_VERSION,
    skills,
  };
}

export function serializeLockfile(lockfile: SkillctlLockfile): string {
  return `${JSON.stringify(lockfile, null, 2)}\n`;
}

export async function writeLockfileAtomic(
  lockfilePath: string,
  lockfile: SkillctlLockfile,
): Promise<void> {
  try {
    const st = await fs.lstat(lockfilePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LockfileUsageError(
        `Refusing to overwrite "${path.basename(lockfilePath)}": destination must be a regular file, not a symlink or directory.`,
      );
    }
  } catch (err) {
    if (err instanceof LockfileUsageError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new LockfileUsageError(
        `Cannot access lockfile destination: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  await writeFileAtomic(lockfilePath, serializeLockfile(lockfile));
}

export function parseAndValidateLockfile(rawText: string): {
  lockfile: SkillctlLockfile;
  violations: LockfileSecurityViolation[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new LockfileUsageError(
      `Malformed JSON in lockfile: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LockfileUsageError("Invalid lockfile: root value must be a JSON object.");
  }

  const obj = parsed as Record<string, unknown>;
  const version = obj.lockfileVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new LockfileUsageError('Invalid lockfile: missing or invalid integer "lockfileVersion".');
  }
  if (version > CURRENT_LOCKFILE_VERSION) {
    throw new LockfileUsageError(
      `Unsupported lockfileVersion ${version} (this version of skillctl supports up to ${CURRENT_LOCKFILE_VERSION}). Upgrade skillctl to verify this lockfile.`,
    );
  }

  if (!obj.skills || typeof obj.skills !== "object" || Array.isArray(obj.skills)) {
    throw new LockfileUsageError('Invalid lockfile: missing or invalid "skills" map.');
  }

  const rawSkills = obj.skills as Record<string, unknown>;
  const validatedSkills: Record<string, LockfileSkillEntry> = {};
  const violations: LockfileSecurityViolation[] = [];

  for (const skillName of Object.keys(rawSkills).sort(compareCodeUnits)) {
    if (FORBIDDEN_KEYS.has(skillName) || !isSafeSkillSegment(skillName)) {
      violations.push({
        skill: skillName,
        path: ".",
        reason: "Unsafe skill name in lockfile (possible path traversal or prototype pollution).",
      });
      continue;
    }

    const rawEntry = rawSkills[skillName];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new LockfileUsageError(`Invalid lockfile entry for skill "${skillName}".`);
    }
    const entryObj = rawEntry as Record<string, unknown>;
    if (
      typeof entryObj.integrity !== "string" ||
      !/^sha256-[0-9a-f]{64}$/.test(entryObj.integrity)
    ) {
      throw new LockfileUsageError(
        `Invalid lockfile integrity hash for skill "${skillName}" (expected sha256-<64-hex>).`,
      );
    }
    if (!entryObj.files || typeof entryObj.files !== "object" || Array.isArray(entryObj.files)) {
      throw new LockfileUsageError(`Invalid lockfile "files" map for skill "${skillName}".`);
    }

    const rawFiles = entryObj.files as Record<string, unknown>;
    const validatedFiles: Record<string, string> = {};
    for (const relPath of Object.keys(rawFiles).sort(compareCodeUnits)) {
      if (!isValidLockRelPath(relPath)) {
        violations.push({
          skill: skillName,
          path: relPath,
          reason: "Unsafe relative file path in lockfile (possible path traversal).",
        });
        continue;
      }
      const fileHash = rawFiles[relPath];
      if (typeof fileHash !== "string" || !/^sha256-[0-9a-f]{64}$/.test(fileHash)) {
        throw new LockfileUsageError(
          `Invalid file hash for "${skillName}/${relPath}" in lockfile.`,
        );
      }
      validatedFiles[relPath] = fileHash;
    }

    if (entryObj.source !== undefined && typeof entryObj.source !== "string") {
      throw new LockfileUsageError(`Invalid lockfile "source" for skill "${skillName}".`);
    }
    if (
      entryObj.commit !== undefined &&
      (typeof entryObj.commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(entryObj.commit))
    ) {
      throw new LockfileUsageError(
        `Invalid lockfile "commit" for skill "${skillName}" (expected 7-64 hex characters).`,
      );
    }

    validatedSkills[skillName] = {
      source: typeof entryObj.source === "string" ? sanitizeLockSource(entryObj.source) : "local",
      ...(typeof entryObj.commit === "string" ? { commit: entryObj.commit } : {}),
      integrity: entryObj.integrity,
      files: validatedFiles,
    };
  }

  return {
    lockfile: {
      ...(typeof obj.$schema === "string" ? { $schema: obj.$schema } : {}),
      lockfileVersion: version,
      skills: validatedSkills,
    },
    violations,
  };
}

export async function verifyLockfile(
  projectDir?: string,
  customFile?: string,
): Promise<LockfileVerifyResult> {
  const lockfilePath = await resolveLockfilePath(projectDir, customFile);

  let rawText: string;
  let fh: fs.FileHandle | undefined;
  try {
    // Explicit lstat before open ensures symlinks are rejected on Windows (where O_NOFOLLOW is undefined)
    const lst = await fs.lstat(lockfilePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new LockfileUsageError(
        `Lockfile "${path.basename(lockfilePath)}" must be a regular file, not a symlink or directory.`,
      );
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fh = await fs.open(lockfilePath, flags);
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new LockfileUsageError(
        `Lockfile "${path.basename(lockfilePath)}" must be a regular file.`,
      );
    }
    if (stat.size > MAX_LOCKFILE_BYTES) {
      throw new LockfileUsageError(
        `Lockfile "${path.basename(lockfilePath)}" exceeds maximum allowed size (${MAX_LOCKFILE_BYTES} bytes).`,
      );
    }
    rawText = await fh.readFile("utf8");
  } catch (err) {
    if (err instanceof LockfileUsageError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new LockfileUsageError(
        `Lockfile not found at "${path.basename(lockfilePath)}". Run "skillctl lock" to generate it.`,
      );
    }
    if (code === "ELOOP" || code === "EMLINK") {
      throw new LockfileUsageError(
        `Lockfile "${path.basename(lockfilePath)}" must be a regular file, not a symlink.`,
      );
    }
    throw new LockfileUsageError(
      `Cannot read lockfile: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    await fh?.close();
  }

  const { lockfile, violations } = parseAndValidateLockfile(rawText);
  const { skills: discovered, violations: discoveryViolations } =
    await discoverProjectLockSkills(projectDir);
  violations.push(...discoveryViolations);

  const diskByName = new Map(discovered.map((s) => [s.name, s]));

  const added: Array<{ skill: string; integrity: string }> = [];
  const removed: Array<{ skill: string; integrity: string }> = [];
  const modified: LockfileModifiedSkill[] = [];

  const allSkillNames = new Set([...Object.keys(lockfile.skills), ...diskByName.keys()]);

  for (const skillName of [...allSkillNames].sort(compareCodeUnits)) {
    const locked = Object.hasOwn(lockfile.skills, skillName)
      ? lockfile.skills[skillName]
      : undefined;
    const onDisk = diskByName.get(skillName);

    if (!onDisk && locked) {
      removed.push({ skill: skillName, integrity: locked.integrity });
      continue;
    }

    if (onDisk) {
      const hashed = await hashSkillDirectoryForLock(onDisk.dirPath, skillName);
      if (hashed.violations.length > 0) {
        violations.push(...hashed.violations);
      }

      // Verify any shadowed duplicate copy (e.g. distinct .claude/skills/<name>)
      if (onDisk.shadowDirs && onDisk.shadowDirs.length > 0) {
        for (const shadowDir of onDisk.shadowDirs) {
          const shadowHashed = await hashSkillDirectoryForLock(shadowDir, skillName);
          if (shadowHashed.violations.length > 0) {
            violations.push(...shadowHashed.violations);
          } else if (shadowHashed.integrity !== hashed.integrity) {
            violations.push({
              skill: skillName,
              path: path.basename(path.dirname(path.dirname(shadowDir))),
              reason:
                "Divergent shadowed skill directory detected (e.g. .claude/skills vs .agents/skills).",
            });
          }
        }
      }

      if (!locked) {
        added.push({ skill: skillName, integrity: hashed.integrity });
        continue;
      }

      const expectedAggregate = computeAggregateIntegrity(locked.files);
      const lockedFileKeys = Object.keys(locked.files).sort(compareCodeUnits);
      const actualFileKeys = Object.keys(hashed.files).sort(compareCodeUnits);

      const addedFiles: string[] = [];
      const removedFiles: string[] = [];
      const modifiedFiles: Array<{ file: string; expected: string; actual: string }> = [];

      const fileSet = new Set([...lockedFileKeys, ...actualFileKeys]);
      for (const file of [...fileSet].sort(compareCodeUnits)) {
        const exp = Object.hasOwn(locked.files, file) ? locked.files[file] : undefined;
        const act = Object.hasOwn(hashed.files, file) ? hashed.files[file] : undefined;
        if (!exp && act) {
          addedFiles.push(file);
        } else if (exp && !act) {
          removedFiles.push(file);
        } else if (exp && act && exp !== act) {
          modifiedFiles.push({ file, expected: exp, actual: act });
        }
      }

      const integrityMismatch =
        locked.integrity !== hashed.integrity || locked.integrity !== expectedAggregate;

      if (
        integrityMismatch ||
        addedFiles.length > 0 ||
        removedFiles.length > 0 ||
        modifiedFiles.length > 0
      ) {
        modified.push({
          skill: skillName,
          expectedIntegrity: locked.integrity,
          actualIntegrity: hashed.integrity,
          files: {
            added: addedFiles,
            removed: removedFiles,
            modified: modifiedFiles,
          },
        });
      }
    }
  }

  const ok =
    added.length === 0 && removed.length === 0 && modified.length === 0 && violations.length === 0;

  return {
    ok,
    lockfileVersion: lockfile.lockfileVersion,
    lockfile: path.basename(lockfilePath),
    skillCount: discovered.length,
    added,
    removed,
    modified,
    violations,
  };
}

/**
 * Refresh entries for specific `skillNames` in an existing `skillctl.lock` in
 * `projectDir`, without overwriting or silently blessing unrelated skill drift.
 * Returns `true` if `skillctl.lock` existed and at least one entry was updated.
 */
export async function refreshProjectLockfileIfPresent(
  projectDir: string | undefined,
  skillNames?: string[],
): Promise<boolean> {
  const lockfilePath = await resolveLockfilePath(projectDir);
  let existingRaw: string;
  let fh: fs.FileHandle | undefined;
  try {
    const st = await fs.lstat(lockfilePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fh = await fs.open(lockfilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size > MAX_LOCKFILE_BYTES) return false;
    existingRaw = await fh.readFile("utf8");
  } catch {
    return false;
  } finally {
    await fh?.close();
  }

  // If no skill filter was passed, regenerate full lockfile
  if (!skillNames || skillNames.length === 0) {
    const lockfile = await generateLockfile(projectDir);
    await writeLockfileAtomic(lockfilePath, lockfile);
    return true;
  }

  const targetSet = new Set(skillNames);
  const { lockfile: currentLock, violations: parseViolations } =
    parseAndValidateLockfile(existingRaw);
  if (parseViolations.length > 0) return false;

  const { skills: discovered, violations: discoveryViolations } =
    await discoverProjectLockSkills(projectDir);
  if (discoveryViolations.length > 0) return false;

  let updatedAny = false;
  const nextSkills: Record<string, LockfileSkillEntry> = { ...currentLock.skills };
  for (const skill of discovered) {
    if (!targetSet.has(skill.name)) continue;
    const hashed = await hashSkillDirectoryForLock(skill.dirPath, skill.name);
    if (hashed.violations.length > 0) continue;
    if (skill.shadowDirs && skill.shadowDirs.length > 0) {
      let shadowDiverged = false;
      for (const shadowDir of skill.shadowDirs) {
        const sh = await hashSkillDirectoryForLock(shadowDir, skill.name);
        if (sh.violations.length > 0 || sh.integrity !== hashed.integrity) {
          shadowDiverged = true;
          break;
        }
      }
      if (shadowDiverged) continue;
    }
    nextSkills[skill.name] = {
      source: sanitizeLockSource(skill.source),
      ...(skill.commit ? { commit: skill.commit } : {}),
      integrity: hashed.integrity,
      files: hashed.files,
    };
    updatedAny = true;
  }

  if (!updatedAny) return false;

  const sortedSkills: Record<string, LockfileSkillEntry> = {};
  for (const key of Object.keys(nextSkills).sort(compareCodeUnits)) {
    sortedSkills[key] = nextSkills[key]!;
  }
  await writeLockfileAtomic(lockfilePath, {
    $schema: currentLock.$schema ?? LOCKFILE_SCHEMA_URL,
    lockfileVersion: currentLock.lockfileVersion,
    skills: sortedSkills,
  });
  return true;
}
