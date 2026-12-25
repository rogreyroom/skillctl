import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  expandHome,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolvePathThroughExistingAncestor,
} from "./paths.js";

export type ArchiveFormat = "skill" | "zip" | "tar.gz";

export const MAX_ARCHIVE_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_ARCHIVE_SINGLE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_ARCHIVE_ENTRIES = 500;

const ARCHIVE_SKIP_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini", "__macosx", ".git"]);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;
const WINDOWS_ILLEGAL_CHAR_RE = /[<>:"|?*]/;
const UNSAFE_UNICODE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

// Fixed deterministic DOS timestamp: 2020-01-01 00:00:00
const DETERMINISTIC_DOS_TIME = 0x0000;
const DETERMINISTIC_DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;
const DETERMINISTIC_UNIX_MTIME = 1577836800; // 2020-01-01T00:00:00Z

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function detectArchiveFormatFromPath(filePath: string): ArchiveFormat | null {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".skill")) return "skill";
  if (lower.endsWith(".zip")) return "zip";
  return null;
}

export function isArchiveFileName(filePath: string): boolean {
  return detectArchiveFormatFromPath(filePath) !== null;
}

/**
 * Determine whether `source` refers to an existing local archive file (`.zip`, `.skill`, `.tar.gz`, `.tgz`).
 */
export async function resolveLocalArchiveSource(source: string): Promise<string | null> {
  const trimmed = source.trim();
  if (!trimmed || !isArchiveFileName(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed) || /^git@/i.test(trimmed)) return null;

  const candidate =
    trimmed.startsWith("~/") || trimmed.startsWith("~\\")
      ? expandHome(trimmed)
      : path.resolve(trimmed);
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export interface CollectedArchiveFile {
  relPath: string; // POSIX relative path inside archive, e.g. "my-skill/SKILL.md"
  data: Buffer;
  executable: boolean;
}

export interface PackArchiveResult {
  archivePath: string;
  format: ArchiveFormat;
  fileCount: number;
  totalBytes: number;
  archiveBytes: number;
  sha256: string;
  skippedSymlinks: string[];
  skippedJunk: string[];
}

export interface ExtractArchiveResult {
  format: ArchiveFormat;
  fileCount: number;
  totalBytes: number;
  files: string[];
}

function normalizeAndValidateArchiveEntryPath(rawPath: string, isDir: boolean): string | null {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error(`Archive contains invalid entry path with NUL byte.`);
  }
  // Reject Windows drive letters or UNC paths
  if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("\\\\")) {
    throw new Error(`Archive contains unsafe absolute path: "${rawPath}".`);
  }
  const slashNormalized = rawPath.replace(/\\/g, "/");
  if (slashNormalized.startsWith("/")) {
    throw new Error(`Archive contains unsafe absolute path: "${rawPath}".`);
  }

  const trimmed = slashNormalized.replace(/\/+$/, "");
  if (!trimmed) {
    return isDir
      ? null
      : (() => {
          throw new Error(`Archive contains empty file path.`);
        })();
  }

  const rawSegments = trimmed.split("/");
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") {
      // Allow leading "./" in tar archives (e.g. "./my-skill/SKILL.md")
      if (seg === "." && cleanSegments.length === 0) continue;
      if (seg === "") continue;
      throw new Error(`Archive contains unsafe path segment "${seg}" in "${rawPath}".`);
    }
    if (seg === "..") {
      throw new Error(`Archive contains path traversal ("..") in "${rawPath}".`);
    }
    if (UNSAFE_UNICODE_CTRL_RE.test(seg)) {
      throw new Error(`Archive contains control or bidi characters in entry path "${rawPath}".`);
    }
    if (WINDOWS_ILLEGAL_CHAR_RE.test(seg)) {
      throw new Error(`Archive contains illegal filename character in "${rawPath}".`);
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`Archive contains reserved Windows device name "${seg}" in "${rawPath}".`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(
        `Archive contains trailing dot or space in segment "${seg}" of "${rawPath}".`,
      );
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    return null;
  }

  // Skip macOS AppleDouble / __MACOSX metadata directories silently
  if (
    cleanSegments[0]!.toLowerCase() === "__macosx" ||
    cleanSegments[cleanSegments.length - 1]!.toLowerCase() === ".ds_store"
  ) {
    return null;
  }

  return cleanSegments.join("/");
}

async function collectSkillFilesForArchive(
  skillDir: string,
  skillName: string,
): Promise<{
  files: CollectedArchiveFile[];
  skippedSymlinks: string[];
  skippedJunk: string[];
}> {
  if (!isSafeSkillSegment(skillName)) {
    throw new Error(`Invalid skill name "${skillName}" for archive packing.`);
  }

  const resolvedRoot = path.resolve(skillDir);
  const files: CollectedArchiveFile[] = [];
  const skippedSymlinks: string[] = [];
  const skippedJunk: string[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (ARCHIVE_SKIP_NAMES.has(lower)) {
        skippedJunk.push(rel);
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const lstat = await fs.lstat(fullPath);
      if (lstat.isSymbolicLink()) {
        skippedSymlinks.push(rel);
        continue;
      }
      if (lstat.isDirectory()) {
        await walk(fullPath, rel);
        continue;
      }
      if (!lstat.isFile()) {
        continue;
      }

      if (files.length >= MAX_ARCHIVE_ENTRIES) {
        throw new Error(
          `Skill "${skillName}" exceeds maximum archive entry limit (${MAX_ARCHIVE_ENTRIES} files).`,
        );
      }
      if (lstat.size > MAX_ARCHIVE_SINGLE_FILE_BYTES) {
        throw new Error(
          `File "${rel}" (${lstat.size} bytes) exceeds maximum single-file archive limit (${MAX_ARCHIVE_SINGLE_FILE_BYTES} bytes).`,
        );
      }
      totalBytes += lstat.size;
      if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Skill "${skillName}" exceeds maximum uncompressed archive size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
        );
      }

      const openFlags =
        process.platform === "win32"
          ? fsConstants.O_RDONLY
          : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
      let data: Buffer;
      let fh;
      try {
        fh = await fs.open(fullPath, openFlags);
        const fhStat = await fh.stat();
        if (!fhStat.isFile()) {
          continue;
        }
        if (fhStat.size > MAX_ARCHIVE_SINGLE_FILE_BYTES) {
          throw new Error(
            `File "${rel}" (${fhStat.size} bytes) exceeds maximum single-file archive limit (${MAX_ARCHIVE_SINGLE_FILE_BYTES} bytes).`,
          );
        }
        data = await fh.readFile();
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
          skippedSymlinks.push(rel);
          continue;
        }
        throw err;
      } finally {
        await fh?.close().catch(() => {});
      }
      if (data.length > MAX_ARCHIVE_SINGLE_FILE_BYTES) {
        throw new Error(
          `File "${rel}" (${data.length} bytes) exceeds maximum single-file archive limit (${MAX_ARCHIVE_SINGLE_FILE_BYTES} bytes).`,
        );
      }
      totalBytes += data.length - lstat.size;
      if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Skill "${skillName}" exceeds maximum uncompressed archive size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
        );
      }
      const executable = process.platform !== "win32" && (lstat.mode & 0o111) !== 0;
      files.push({
        relPath: `${skillName}/${rel}`,
        data,
        executable,
      });
    }
  }

  await walk(resolvedRoot, "");
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { files, skippedSymlinks, skippedJunk };
}

/**
 * Create a deterministic ZIP buffer from sorted CollectedArchiveFile entries.
 */
export function buildZipBuffer(files: CollectedArchiveFile[]): Buffer {
  if (files.length > 0xffff) {
    throw new Error(`ZIP32 archive cannot contain more than 65535 entries (got ${files.length}).`);
  }
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPath, "utf8");
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP32 entry filename exceeds 65535 bytes: "${file.relPath}".`);
    }
    const uncompressedSize = file.data.length;
    if (uncompressedSize > 0xffffffff) {
      throw new Error(`ZIP32 entry exceeds 4 GiB limit: "${file.relPath}".`);
    }
    if (offset > 0xffffffff) {
      throw new Error(`ZIP32 archive offset exceeds 4 GiB limit.`);
    }
    const checksum = crc32(file.data);
    const deflated = zlib.deflateRawSync(file.data, { level: 9 });
    const useDeflate = deflated.length < uncompressedSize;
    const method = useDeflate ? 8 : 0;
    const compressedData = useDeflate ? deflated : file.data;
    const compressedSize = compressedData.length;

    // General purpose bit flag: bit 11 (0x0800) = UTF-8 filename
    const flags = 0x0800;
    const posixMode = file.executable ? 0o100755 : 0o100644;
    const externalAttr = (posixMode << 16) >>> 0;

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 10);
    localHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localChunks.push(localHeader, nameBuf, compressedData);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3) + 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_TIME, 12);
    centralHeader.writeUInt16LE(DETERMINISTIC_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attr
    centralHeader.writeUInt32LE(externalAttr, 38); // external file attr (POSIX mode)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedSize;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(files.length, 8); // entries on this disk
  eocd.writeUInt16LE(files.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8);
  const padded = octal.padStart(length - 1, "0");
  if (padded.length > length - 1) {
    throw new Error(`Tar field overflow for value ${value}.`);
  }
  buf.write(padded, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function splitUstarPath(relPath: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(relPath, "utf8");
  if (bytes <= 100) {
    return { name: relPath, prefix: "" };
  }
  // Find a slash split where prefix <= 155 bytes and name <= 100 bytes
  let idx = relPath.indexOf("/");
  let bestSplit = -1;
  while (idx !== -1) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      bestSplit = idx;
    }
    idx = relPath.indexOf("/", idx + 1);
  }
  if (bestSplit !== -1) {
    return {
      prefix: relPath.slice(0, bestSplit),
      name: relPath.slice(bestSplit + 1),
    };
  }
  throw new Error(`Path "${relPath}" exceeds POSIX ustar maximum length (255 bytes).`);
}

/**
 * Create a deterministic POSIX ustar `.tar.gz` buffer from sorted CollectedArchiveFile entries.
 */
export function buildTarGzBuffer(files: CollectedArchiveFile[]): Buffer {
  const blocks: Buffer[] = [];

  for (const file of files) {
    const { name, prefix } = splitUstarPath(file.relPath);
    const header = Buffer.alloc(512, 0);

    Buffer.from(name, "utf8").copy(header, 0, 0, 100);
    writeTarOctal(header, 100, 8, file.executable ? 0o755 : 0o644);
    writeTarOctal(header, 108, 8, 0); // uid
    writeTarOctal(header, 116, 8, 0); // gid
    writeTarOctal(header, 124, 12, file.data.length);
    writeTarOctal(header, 136, 12, DETERMINISTIC_UNIX_MTIME);
    // Checksum field filled with spaces during computation
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (prefix) {
      Buffer.from(prefix, "utf8").copy(header, 345, 0, 155);
    }

    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += header[i]!;
    }
    const checksumOctal = sum.toString(8).padStart(6, "0");
    header.write(checksumOctal, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);
    if (file.data.length > 0) {
      blocks.push(file.data);
      const rem = file.data.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  // Two 512-byte zero blocks terminate a tar archive
  blocks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(blocks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  // Normalize RFC 1952 gzip OS header byte (byte 9) to Unix (0x03) for cross-platform determinism
  if (gzBuf.length >= 10) {
    gzBuf[9] = 0x03;
  }
  return gzBuf;
}

/**
 * Pack a skill directory into a deterministic `.skill`, `.zip`, or `.tar.gz` archive.
 */
export async function packSkillArchive(
  skillDir: string,
  skillName: string,
  outPath: string,
  format: ArchiveFormat,
): Promise<PackArchiveResult> {
  const { files, skippedSymlinks, skippedJunk } = await collectSkillFilesForArchive(
    skillDir,
    skillName,
  );
  if (files.length === 0) {
    throw new Error(`No files found to pack in skill directory "${skillDir}".`);
  }

  const archiveBuf = format === "tar.gz" ? buildTarGzBuffer(files) : buildZipBuffer(files);
  const absOut = path.resolve(outPath);
  try {
    const existingOut = await fs.lstat(absOut);
    if (existingOut.isDirectory()) {
      throw new Error(
        `Output path "${absOut}" is an existing directory; pass a file path instead.`,
      );
    }
    if (existingOut.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink at output path "${absOut}".`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  await fs.mkdir(path.dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await fs.writeFile(tmpOut, archiveBuf, { flag: "wx" });
    await fs.rename(tmpOut, absOut);
  } catch (err) {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }

  const sha256 = createHash("sha256").update(archiveBuf).digest("hex");
  const totalBytes = files.reduce((acc, f) => acc + f.data.length, 0);

  return {
    archivePath: absOut,
    format,
    fileCount: files.length,
    totalBytes,
    archiveBytes: archiveBuf.length,
    sha256,
    skippedSymlinks,
    skippedJunk,
  };
}

interface ParsedArchiveEntry {
  relPath: string;
  data: Buffer;
  executable: boolean;
}

function parseZipEntries(zipBuf: Buffer): ParsedArchiveEntry[] {
  if (zipBuf.length < 22) {
    throw new Error("Invalid ZIP archive: file is too small.");
  }

  // Locate End of Central Directory (EOCD) scanning backwards
  const minEocdOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minEocdOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory record.");
  }

  const diskNum = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdDisk = zipBuf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = zipBuf.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Unsupported multi-disk ZIP archive.");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Unsupported ZIP64 archive.");
  }
  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new Error(
      `Archive exceeds maximum entry limit (${totalEntries} > ${MAX_ARCHIVE_ENTRIES}).`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP archive: central directory extends past EOCD.");
  }

  const entries: ParsedArchiveEntry[] = [];
  const seenLowerPaths = new Set<string>();
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt central directory header.");
    }

    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const externalAttr = zipBuf.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: central directory entry out of bounds.");
    }
    if ((flags & 0x0001) !== 0) {
      throw new Error("Encrypted ZIP archives are not supported.");
    }

    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    // Reject symlinks and special POSIX file types
    const posixFileType = (externalAttr >>> 16) & 0o170000;
    if (posixFileType === 0o120000) {
      throw new Error(`Archive contains forbidden symlink entry "${rawName}".`);
    }
    if (
      versionMadeBy >>> 8 === 3 &&
      posixFileType !== 0 &&
      posixFileType !== 0o100000 &&
      posixFileType !== 0o040000
    ) {
      throw new Error(`Archive contains forbidden special file entry "${rawName}".`);
    }

    const isDir = rawName.endsWith("/") || rawName.endsWith("\\") || posixFileType === 0o040000;
    const normalizedPath = normalizeAndValidateArchiveEntryPath(rawName, isDir);
    if (!normalizedPath) continue;

    if (isDir) continue;

    const lowerKey = normalizedPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw new Error(`Archive contains duplicate or case-colliding path "${normalizedPath}".`);
    }
    seenLowerPaths.add(lowerKey);

    if (uncompressedSize > MAX_ARCHIVE_SINGLE_FILE_BYTES) {
      throw new Error(
        `Archive entry "${normalizedPath}" exceeds maximum single-file size (${MAX_ARCHIVE_SINGLE_FILE_BYTES} bytes).`,
      );
    }
    if (totalUncompressed + uncompressedSize > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Archive exceeds maximum total uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
      );
    }

    // Validate matching local file header
    if (
      localHeaderOffset + 30 > cdOffset ||
      zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP archive: corrupt local file header for "${normalizedPath}".`);
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const localName = zipBuf
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen)
      .toString("utf8");
    if (localName !== rawName) {
      throw new Error(
        `Invalid ZIP archive: local/central header filename mismatch for "${normalizedPath}".`,
      );
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP archive: entry data out of bounds for "${normalizedPath}".`);
    }
    const compressedSlice = zipBuf.subarray(dataStart, dataEnd);

    let data: Buffer;
    const remainingBudget = Math.min(
      MAX_ARCHIVE_SINGLE_FILE_BYTES,
      MAX_ARCHIVE_UNCOMPRESSED_BYTES - totalUncompressed,
    );

    if (method === 0) {
      if (compressedSlice.length > remainingBudget) {
        throw new Error(`Archive entry "${normalizedPath}" exceeds uncompressed size limit.`);
      }
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: remainingBudget + 1,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("maxOutputLength") || msg.includes("ERR_BUFFER_TOO_LARGE")) {
          throw new Error(
            `Archive entry "${normalizedPath}" exceeded decompression size limit (possible zip bomb).`,
          );
        }
        throw new Error(`Failed to decompress ZIP entry "${normalizedPath}": ${msg}`);
      }
      if (data.length > remainingBudget) {
        throw new Error(
          `Archive entry "${normalizedPath}" exceeded decompression size limit (possible zip bomb).`,
        );
      }
    } else {
      throw new Error(
        `Unsupported ZIP compression method (${method}) for entry "${normalizedPath}".`,
      );
    }

    if (data.length !== uncompressedSize) {
      throw new Error(
        `ZIP integrity error for "${normalizedPath}": actual size (${data.length}) differs from header (${uncompressedSize}).`,
      );
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for "${normalizedPath}".`);
    }

    totalUncompressed += data.length;
    const posixPerms = (externalAttr >>> 16) & 0o777;
    const executable = versionMadeBy >>> 8 === 3 && (posixPerms & 0o111) !== 0;
    entries.push({ relPath: normalizedPath, data, executable });
  }

  return entries;
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nulIdx = slice.indexOf(0);
  const end = nulIdx === -1 ? length : nulIdx;
  return slice.subarray(0, end).toString("utf8");
}

function parseTarOctal(buf: Buffer, start: number, length: number): number {
  const str = readTarString(buf, start, length).trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw new Error(`Invalid tar octal header field: "${str}".`);
  }
  return Number.parseInt(str, 8);
}

function parsePaxPath(paxData: Buffer): string | null {
  let pos = 0;
  let foundPath: string | null = null;
  while (pos < paxData.length) {
    const spaceIdx = paxData.indexOf(0x20, pos);
    if (spaceIdx === -1) {
      throw new Error("Invalid tar PAX extended header: missing space delimiter.");
    }
    const lenStr = paxData.subarray(pos, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lenStr)) {
      throw new Error(`Invalid tar PAX extended header length: "${lenStr}".`);
    }
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= spaceIdx - pos + 1 || pos + recLen > paxData.length) {
      throw new Error("Invalid tar PAX extended header: record length out of bounds.");
    }
    let recEnd = pos + recLen;
    if (paxData[recEnd - 1] === 0x0a) {
      recEnd--;
    }
    const eqIdx = paxData.indexOf(0x3d, spaceIdx + 1);
    if (eqIdx !== -1 && eqIdx < recEnd) {
      const key = paxData.subarray(spaceIdx + 1, eqIdx).toString("utf8");
      if (key === "path") {
        foundPath = paxData.subarray(eqIdx + 1, recEnd).toString("utf8");
      }
    }
    pos += recLen;
  }
  return foundPath;
}

function parseTarGzEntries(gzBuf: Buffer): ParsedArchiveEntry[] {
  let tarBuf: Buffer;
  try {
    tarBuf = zlib.gunzipSync(gzBuf, {
      maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED_BYTES + 1024 * 1024,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("maxOutputLength") || msg.includes("ERR_BUFFER_TOO_LARGE")) {
      throw new Error(
        `Gzip archive exceeded decompression size limit (possible decompression bomb).`,
      );
    }
    throw new Error(`Failed to decompress .tar.gz archive: ${msg}`);
  }

  const entries: ParsedArchiveEntry[] = [];
  const seenLowerPaths = new Set<string>();
  let totalUncompressed = 0;
  let entryCount = 0;
  let offset = 0;
  let nextPaxPath: string | null = null;
  let nextGnuLongName: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Check for zero block (end of archive)
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    // Verify header checksum
    const expectedSum = parseTarOctal(header, 148, 8);
    let unsignedSum = 0;
    let signedSum = 0;
    for (let i = 0; i < 512; i++) {
      const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
      unsignedSum += byte;
      signedSum += byte > 127 ? byte - 256 : byte;
    }
    if (expectedSum !== unsignedSum && expectedSum !== signedSum) {
      throw new Error("Invalid tar archive: header checksum mismatch.");
    }

    const mode = parseTarOctal(header, 100, 8);
    const size = parseTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156]!);
    const nameField = readTarString(header, 0, 100);
    const prefixField = readTarString(header, 345, 155);
    const headerPath = prefixField ? `${prefixField}/${nameField}` : nameField;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new Error("Invalid tar archive: entry data extends past end of archive.");
    }
    const paddedBlocks = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedBlocks;

    // Handle PAX / GNU extended path headers
    if (typeFlag === "x") {
      if (size > 64 * 1024) {
        throw new Error(`Tar PAX extended header exceeds 64 KiB limit (${size} bytes).`);
      }
      nextPaxPath = parsePaxPath(tarBuf.subarray(dataStart, dataEnd));
      continue;
    }
    if (typeFlag === "g") {
      if (size > 64 * 1024) {
        throw new Error(`Tar global PAX header exceeds 64 KiB limit (${size} bytes).`);
      }
      // Global PAX header: skip safely
      continue;
    }
    if (typeFlag === "L") {
      if (size > 4096) {
        throw new Error(`Tar GNU longname header exceeds 4096 byte limit (${size} bytes).`);
      }
      nextGnuLongName = readTarString(tarBuf, dataStart, size);
      continue;
    }

    const rawPath = nextPaxPath ?? nextGnuLongName ?? headerPath;
    nextPaxPath = null;
    nextGnuLongName = null;

    entryCount++;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive exceeds maximum entry limit (${MAX_ARCHIVE_ENTRIES}).`);
    }

    // Reject symlinks, hardlinks, and special device files
    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`Archive contains forbidden link entry "${rawPath}".`);
    }
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new Error(
        `Archive contains unsupported tar entry type "${typeFlag}" for "${rawPath}".`,
      );
    }

    const isDir = typeFlag === "5" || rawPath.endsWith("/") || rawPath.endsWith("\\");
    const normalizedPath = normalizeAndValidateArchiveEntryPath(rawPath, isDir);
    if (!normalizedPath || isDir) continue;

    const lowerKey = normalizedPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw new Error(`Archive contains duplicate or case-colliding path "${normalizedPath}".`);
    }
    seenLowerPaths.add(lowerKey);

    if (size > MAX_ARCHIVE_SINGLE_FILE_BYTES) {
      throw new Error(
        `Archive entry "${normalizedPath}" exceeds maximum single-file size (${MAX_ARCHIVE_SINGLE_FILE_BYTES} bytes).`,
      );
    }
    totalUncompressed += size;
    if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Archive exceeds maximum total uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
      );
    }

    entries.push({
      relPath: normalizedPath,
      data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)),
      executable: (mode & 0o111) !== 0,
    });
  }

  return entries;
}

/**
 * Safely extract a `.skill`, `.zip`, or `.tar.gz`/`.tgz` archive into `destDir`,
 * enforcing zip-slip containment, symlink rejection, and decompression-bomb limits.
 */
export async function extractSkillArchive(
  archivePath: string,
  destDir: string,
): Promise<ExtractArchiveResult> {
  const format = detectArchiveFormatFromPath(archivePath);
  if (!format) {
    throw new Error(
      `Unsupported archive format for "${archivePath}". Expected .skill, .zip, .tar.gz, or .tgz.`,
    );
  }

  const stat = await fs.stat(archivePath);
  if (!stat.isFile()) {
    throw new Error(`Archive path "${archivePath}" is not a regular file.`);
  }
  if (stat.size > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Archive "${archivePath}" (${stat.size} bytes) exceeds maximum allowed compressed size (${MAX_ARCHIVE_COMPRESSED_BYTES} bytes).`,
    );
  }

  const rawBuf = await fs.readFile(archivePath);
  if (rawBuf.length > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Archive "${archivePath}" (${rawBuf.length} bytes) exceeds maximum allowed compressed size (${MAX_ARCHIVE_COMPRESSED_BYTES} bytes).`,
    );
  }
  const entries = format === "tar.gz" ? parseTarGzEntries(rawBuf) : parseZipEntries(rawBuf);

  const absDest = path.resolve(destDir);
  await fs.mkdir(absDest, { recursive: true });
  const realDest = await fs.realpath(absDest);

  const writtenFiles: string[] = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const segments = entry.relPath.split("/");
    if (segments.length === 0 || segments.some((s) => !s || s === "." || s === "..")) {
      throw new Error(`Archive contains unsafe relative path "${entry.relPath}".`);
    }
    const targetPath = path.resolve(absDest, ...segments);
    if (!isPathInside(targetPath, absDest)) {
      throw new Error(`Archive entry "${entry.relPath}" resolves outside extraction directory.`);
    }
    const parentDir = path.dirname(targetPath);
    // Validate existing ancestor containment BEFORE mkdir so pre-existing symlinks cannot be traversed
    const ancestorResolvedParent = await resolvePathThroughExistingAncestor(parentDir);
    if (
      !pathsEqual(ancestorResolvedParent, realDest) &&
      !isPathInside(ancestorResolvedParent, realDest)
    ) {
      throw new Error(`Archive entry "${entry.relPath}" parent escapes extraction directory.`);
    }
    await fs.mkdir(parentDir, { recursive: true });
    const realParent = await fs.realpath(parentDir);
    if (!pathsEqual(realParent, realDest) && !isPathInside(realParent, realDest)) {
      throw new Error(`Archive entry "${entry.relPath}" parent escapes extraction directory.`);
    }
    await fs.writeFile(targetPath, entry.data, {
      mode: entry.executable ? 0o755 : 0o644,
      flag: "wx",
    });
    writtenFiles.push(entry.relPath);
    totalBytes += entry.data.length;
  }

  return {
    format,
    fileCount: writtenFiles.length,
    totalBytes,
    files: writtenFiles.sort(),
  };
}
