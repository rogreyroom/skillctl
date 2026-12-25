import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "./config.js";
import {
  computeDirHash,
  ensureLibraryScaffold,
  loadLibraryIndex,
  saveLibraryIndex,
} from "./library.js";
import { copySkillDir, ensurePrivateLibraryIgnored, pathExists } from "./linker.js";
import {
  getBackupsRootDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getSkillBackupsDir,
  isSafeSkillSegment,
  redactUrlCredentials,
  resolveSafeChildPath,
  writeFileAtomic,
} from "./paths.js";

export const MAX_BACKUPS_PER_SKILL = 5;

export type BackupReason =
  | "install"
  | "upgrade"
  | "update"
  | "promote"
  | "extract"
  | "split"
  | "rename"
  | "rollback";

export interface SkillBackupMeta {
  id: string;
  skill: string;
  reason: BackupReason | (string & {});
  createdAt: string;
  isPrivate: boolean;
  hash: string;
  commit?: string;
  source?: string;
  renamedTo?: string;
}

export interface SkillBackupInfo extends SkillBackupMeta {
  backupDir: string;
  skillDir: string;
}

export interface CreateSkillBackupOptions {
  skill: string;
  reason: BackupReason | (string & {});
  isPrivate?: boolean;
  commit?: string;
  source?: string;
  renamedTo?: string;
  maxKeep?: number;
  skipPrune?: boolean;
}

export interface RestoreSkillBackupResult {
  skill: string;
  backup: SkillBackupMeta;
  destDir: string;
  isPrivate: boolean;
  hash: string;
  preRollbackBackupId?: string;
  shadowedPublicDir?: string;
}

function formatBackupTimestamp(date: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const yyyy = date.getUTCFullYear();
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const ms = pad(date.getUTCMilliseconds(), 3);
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}-${ms}Z`;
}

async function allocateBackupDir(
  skillBackupsDir: string,
): Promise<{ id: string; backupDir: string }> {
  const base = formatBackupTimestamp();
  const tryClaim = async (id: string): Promise<string | null> => {
    const candidate = resolveSafeChildPath(skillBackupsDir, id);
    try {
      await fs.mkdir(candidate);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        return null;
      }
      throw err;
    }
  };

  const first = await tryClaim(base);
  if (first) return { id: base, backupDir: first };

  for (let i = 1; i <= 999; i++) {
    const id = `${base}-${String(i).padStart(3, "0")}`;
    const claimed = await tryClaim(id);
    if (claimed) return { id, backupDir: claimed };
  }
  const fallbackId = `${base}-${crypto.randomBytes(4).toString("hex")}`;
  const fallbackDir = resolveSafeChildPath(skillBackupsDir, fallbackId);
  await fs.mkdir(fallbackDir);
  return { id: fallbackId, backupDir: fallbackDir };
}

export async function pruneSkillBackups(
  skillName: string,
  maxKeep: number = MAX_BACKUPS_PER_SKILL,
): Promise<string[]> {
  if (!isSafeSkillSegment(skillName)) return [];
  const keepCount = Math.max(1, Math.floor(maxKeep));
  const backups = await listSkillBackups(skillName);
  if (backups.length <= keepCount) return [];
  const toDelete = backups.slice(keepCount);
  const removed: string[] = [];
  for (const item of toDelete) {
    await fs.rm(item.backupDir, { recursive: true, force: true });
    removed.push(item.id);
  }
  return removed;
}

/**
 * Create a pre-mutation snapshot of an existing library skill directory under
 * `~/.config/skillctl/backups/<skill>/<timestamp>/`.
 * Returns `null` if the source directory does not exist or is a symlink.
 */
export async function createSkillBackup(
  sourceSkillDir: string,
  options: CreateSkillBackupOptions,
): Promise<SkillBackupMeta | null> {
  const skillName = options.skill;
  if (!isSafeSkillSegment(skillName)) {
    throw new Error(`Unsafe skill name "${skillName}" for backup.`);
  }

  let st;
  try {
    st = await fs.lstat(sourceSkillDir);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return null;
  }

  const backupsRoot = getBackupsRootDir();
  await fs.mkdir(backupsRoot, {
    recursive: true,
    ...(process.platform !== "win32" ? { mode: 0o700 } : {}),
  });
  const skillBackupsDir = getSkillBackupsDir(skillName);
  await fs.mkdir(skillBackupsDir, {
    recursive: true,
    ...(process.platform !== "win32" ? { mode: 0o700 } : {}),
  });

  const { id, backupDir } = await allocateBackupDir(skillBackupsDir);
  const backupSkillDir = path.join(backupDir, "skill");
  const metaPath = path.join(backupDir, "meta.json");

  try {
    const hash = await copySkillDir(sourceSkillDir, backupSkillDir);
    const meta: SkillBackupMeta = {
      id,
      skill: skillName,
      reason: options.reason,
      createdAt: new Date().toISOString(),
      isPrivate: Boolean(options.isPrivate),
      hash,
      ...(options.commit ? { commit: options.commit } : {}),
      ...(options.source ? { source: redactUrlCredentials(options.source) } : {}),
      ...(options.renamedTo ? { renamedTo: options.renamedTo } : {}),
    };
    await writeFileAtomic(metaPath, JSON.stringify(meta, null, 2) + "\n");
    if (!options.skipPrune) {
      await pruneSkillBackups(skillName, options.maxKeep ?? MAX_BACKUPS_PER_SKILL);
    }
    return meta;
  } catch (err) {
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function listSkillBackups(skillName: string): Promise<SkillBackupInfo[]> {
  if (!isSafeSkillSegment(skillName)) return [];
  const skillBackupsDir = getSkillBackupsDir(skillName);
  let entries;
  try {
    entries = await fs.readdir(skillBackupsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: SkillBackupInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSkillSegment(entry.name)) continue;
    const backupDir = resolveSafeChildPath(skillBackupsDir, entry.name);
    const backupSkillDir = path.join(backupDir, "skill");
    try {
      const skillStat = await fs.lstat(backupSkillDir);
      if (skillStat.isSymbolicLink() || !skillStat.isDirectory()) continue;
    } catch {
      continue;
    }

    const metaPath = path.join(backupDir, "meta.json");
    let meta: SkillBackupMeta | null = null;
    try {
      const raw = await fs.readFile(metaPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SkillBackupMeta>;
      if (parsed && typeof parsed === "object") {
        meta = {
          id:
            typeof parsed.id === "string" &&
            isSafeSkillSegment(parsed.id) &&
            parsed.id === entry.name
              ? parsed.id
              : entry.name,
          skill: typeof parsed.skill === "string" ? parsed.skill : skillName,
          reason: typeof parsed.reason === "string" ? parsed.reason : "unknown",
          createdAt:
            typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : (await fs.stat(backupDir)).mtime.toISOString(),
          isPrivate: Boolean(parsed.isPrivate),
          hash:
            typeof parsed.hash === "string" ? parsed.hash : await computeDirHash(backupSkillDir),
          ...(typeof parsed.commit === "string" ? { commit: parsed.commit } : {}),
          ...(typeof parsed.source === "string" ? { source: parsed.source } : {}),
          ...(typeof parsed.renamedTo === "string" ? { renamedTo: parsed.renamedTo } : {}),
        };
      }
    } catch {
      // Fallback if meta.json is missing or corrupted
    }

    if (!meta) {
      const dirStat = await fs.stat(backupDir);
      meta = {
        id: entry.name,
        skill: skillName,
        reason: "unknown",
        createdAt: dirStat.mtime.toISOString(),
        isPrivate: false,
        hash: await computeDirHash(backupSkillDir),
      };
    }

    items.push({
      ...meta,
      backupDir,
      skillDir: backupSkillDir,
    });
  }

  // Sort newest first by createdAt, then id descending
  items.sort((a, b) => {
    const tCmp = b.createdAt.localeCompare(a.createdAt);
    if (tCmp !== 0) return tCmp;
    return b.id.localeCompare(a.id);
  });

  return items;
}

export async function listAllBackedUpSkills(): Promise<
  Array<{ skill: string; count: number; latest: SkillBackupInfo }>
> {
  const root = getBackupsRootDir();
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: Array<{ skill: string; count: number; latest: SkillBackupInfo }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSkillSegment(entry.name)) continue;
    const backups = await listSkillBackups(entry.name);
    if (backups.length === 0) continue;
    results.push({
      skill: entry.name,
      count: backups.length,
      latest: backups[0]!,
    });
  }

  results.sort((a, b) => a.skill.localeCompare(b.skill));
  return results;
}

export async function restoreSkillBackup(
  skillName: string,
  backupId?: string,
): Promise<RestoreSkillBackupResult> {
  if (!isSafeSkillSegment(skillName)) {
    throw new Error(`Unsafe skill name "${skillName}".`);
  }
  if (backupId !== undefined && !isSafeSkillSegment(backupId)) {
    throw new Error(`Unsafe snapshot ID "${backupId}".`);
  }

  const backups = await listSkillBackups(skillName);
  if (backups.length === 0) {
    throw new Error(`No snapshots found for skill "${skillName}".`);
  }

  const target = backupId ? backups.find((b) => b.id === backupId) : backups[0];
  if (!target) {
    throw new Error(
      `Snapshot "${backupId}" not found for skill "${skillName}". Available: ${backups.map((b) => b.id).join(", ")}`,
    );
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);

  const existingPrivatePath = resolveSafeChildPath(privateLibraryDir, skillName);
  const existingPublicPath = resolveSafeChildPath(librarySkillsDir, skillName);
  const existingPrivate = await pathExists(existingPrivatePath);
  const existingPublic = await pathExists(existingPublicPath);
  const isPrivate = Boolean(
    existingPrivate || index.skills[skillName]?.private || target.isPrivate,
  );
  const destBase = isPrivate ? privateLibraryDir : librarySkillsDir;
  const destDir = resolveSafeChildPath(destBase, skillName);
  const shadowedPublicDir = isPrivate && existingPublic ? existingPublicPath : undefined;

  // Guard against mutating a symlinked or non-directory library entry
  try {
    const destStat = await fs.lstat(destDir);
    if (destStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked skill "${skillName}" at ${destDir}.`);
    }
    if (!destStat.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory entry "${skillName}" at ${destDir}.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  // Save current state before rollback if it exists and differs from the snapshot.
  // If restoring a private snapshot after the skill was moved to public, snapshot the current public copy.
  // Defer pruning until after copySkillDir so we never prune `target` while reading it!
  let preRollbackBackupId: string | undefined;
  const currentSourceForPreBackup = (await pathExists(destDir))
    ? { dir: destDir, isPrivate }
    : shadowedPublicDir
      ? { dir: shadowedPublicDir, isPrivate: false }
      : null;
  if (currentSourceForPreBackup) {
    const currentHash = await computeDirHash(currentSourceForPreBackup.dir);
    if (currentHash !== target.hash) {
      const pre = await createSkillBackup(currentSourceForPreBackup.dir, {
        skill: skillName,
        reason: "rollback",
        isPrivate: currentSourceForPreBackup.isPrivate,
        commit: index.skills[skillName]?.commit,
        source: index.skills[skillName]?.source,
        skipPrune: true,
      });
      preRollbackBackupId = pre?.id;
    }
  }

  if (isPrivate) {
    await fs.mkdir(privateLibraryDir, { recursive: true });
    await ensurePrivateLibraryIgnored(privateLibraryDir);
  } else {
    await ensureLibraryScaffold(config.libraryPath);
  }

  const newHash = await copySkillDir(target.skillDir, destDir);
  if (preRollbackBackupId) {
    await pruneSkillBackups(skillName, MAX_BACKUPS_PER_SKILL);
  }

  // Restore commit/source/private metadata to match the snapshot (clear stale commit when snapshot had none)
  const prevEntry = Object.hasOwn(index.skills, skillName) ? (index.skills[skillName] ?? {}) : {};
  const nextEntry = {
    ...prevEntry,
    ...(isPrivate ? { private: true } : {}),
    ...(target.commit ? { commit: target.commit } : {}),
    ...(target.source && !prevEntry.source ? { source: target.source } : {}),
    ...(prevEntry.hash ? { hash: newHash } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (!target.commit) {
    delete nextEntry.commit;
  }
  if (!isPrivate) {
    delete nextEntry.private;
  }
  index.skills[skillName] = nextEntry;
  await saveLibraryIndex(config.libraryPath, index);

  const { backupDir: _b, skillDir: _s, ...metaOnly } = target;
  return {
    skill: skillName,
    backup: metaOnly,
    destDir,
    isPrivate,
    hash: newHash,
    ...(preRollbackBackupId ? { preRollbackBackupId } : {}),
    ...(shadowedPublicDir ? { shadowedPublicDir } : {}),
  };
}
