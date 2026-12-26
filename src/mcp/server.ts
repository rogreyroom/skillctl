import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { applyAuditIgnore, auditSkillDir } from "../audit.js";
import { discoverAuditPolicy } from "../audit-policy.js";
import { computeBudgetReport } from "../commands/budget.js";
import { simulatePromptRouting } from "../commands/route.js";
import { loadConfig, loadMergedProjectManifest, normalizeProjectTargetPath } from "../config.js";
import { discoverWorkspaceDirs } from "../detect.js";
import { runDoctor } from "../doctor.js";
import { evaluateTriggersHeuristic, loadSkillEvals } from "../evals.js";
import {
  computeDirHash,
  estimateTokens,
  inspectSkillDir,
  isValidDoctorIgnoreCode,
  isValidTag,
  listLibrarySkills,
  loadLibraryIndex,
  resolveSkillSourceDir,
  tryFixSingleLineFrontmatterDescription,
  VALIDATION_WARN_CODES,
} from "../library.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  resolveProjectDir,
} from "../paths.js";
import { analyzeProjectSuggestions } from "../suggest.js";
import type { DoctorIssue } from "../types.js";
import { PKG_VERSION } from "../version.js";

export const MAX_MCP_MESSAGE_BYTES = 1024 * 1024; // 1 MiB per JSON-RPC message
export const MAX_MCP_READ_BYTES = 256 * 1024; // 256 KiB per file read
export const MAX_MCP_PROMPT_TASK_CHARS = 32 * 1024; // 32 KiB per prompt task argument
const MAX_REF_LIST_FILES = 100;
const MAX_REF_LIST_DEPTH = 4;
const MAX_CONCURRENT_REQUESTS = 16;
const MAX_PENDING_LINES = 64;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;

export const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: "skill://{name}/SKILL.md",
    name: "skill-markdown",
    description: "Read the SKILL.md instructions for any skill in your library or overlays.",
    mimeType: "text/markdown",
  },
  {
    uriTemplate: "skill://{name}/references/{path}",
    name: "skill-reference",
    description: "Read a reference file inside a skill's references/ directory on demand.",
    mimeType: "text/markdown",
  },
] as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpServerContext {
  defaultProjectDir?: string;
  offline?: boolean;
  /** When true, private skills are hidden across all MCP tools and resources. */
  noPrivate?: boolean;
}

export const MCP_TOOLS = [
  {
    name: "list_skills",
    description:
      "List available AI agent skills from the central library, read-only overlays, global scope, or active project.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["all", "global", "project"],
          description: "Filter skills by scope (default: all).",
        },
        tag: {
          type: "string",
          description: "Optional kebab-case tag filter from index.yaml.",
        },
        includePrivate: {
          type: "boolean",
          description:
            "Include private skills metadata (default: true unless server started with --no-private).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_skills",
    description:
      "Search local library and overlay skills by keyword across names, descriptions, tags, groups, and match rules (100% offline).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keyword or phrase.",
        },
        tag: {
          type: "string",
          description: "Optional kebab-case tag filter.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_skill",
    description:
      "Read a skill's SKILL.md or a specific bounded file inside its references/ directory (progressive disclosure, read-only).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Kebab-case skill name.",
        },
        file: {
          type: "string",
          description: 'Optional relative file path: "SKILL.md" (default) or "references/<path>".',
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "get_project_status",
    description:
      "Inspect active global and project skills, token budgets, overlays, active profile, and monorepo workspace manifests.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Optional project directory path.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_budget",
    description:
      "Compute always-on description and full-body (SKILL.md + references/) token budgets, split candidates, and global-demotion savings.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["combined", "global", "project"],
          description: "Budget scope to evaluate (default: combined).",
        },
        dir: {
          type: "string",
          description: "Optional project directory path.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "suggest_skills",
    description:
      "Analyze a project for uncovered stack gaps, bloated instruction files, MCP servers without recipes, and missing match rules.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Optional project directory path.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "route_prompt",
    description:
      "Simulate prompt routing against active global + project skills (or all library skills) and detect trigger ambiguity.",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Sample user prompt to route.",
        },
        all: {
          type: "boolean",
          description: "Evaluate against all library skills instead of only active skills.",
        },
        dir: {
          type: "string",
          description: "Optional project directory path.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "doctor_check",
    description:
      "Run read-only quality linting and health diagnostics on a skill or project, including offline evals.yaml trigger heuristics (never mutates files or runs commands).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Optional kebab-case skill name to lint individually; omit to check the active project and global setup.",
        },
        dir: {
          type: "string",
          description: "Optional project directory path (used when name is omitted).",
        },
        noAllowlist: {
          type: "boolean",
          description: "Bypass per-skill doctorIgnore allowlist in index.yaml (default: false).",
        },
        includeEvals: {
          type: "boolean",
          description:
            "Include deterministic offline evals.yaml schema and trigger heuristic checks (default: true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "audit_skill",
    description:
      "Run the 100% local static security scanner on a skill directory, honoring additive .skillctl-audit.yaml policies (read-only, never executes scripts).",
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Kebab-case skill name to audit.",
        },
        noAllowlist: {
          type: "boolean",
          description: "Bypass per-skill auditIgnore allowlist in index.yaml (default: false).",
        },
        dir: {
          type: "string",
          description: "Optional project directory path for discovering .skillctl-audit.yaml.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
] as const;

const ALLOWED_ARGS_BY_TOOL: Record<string, Set<string>> = Object.fromEntries(
  MCP_TOOLS.map((t) => [t.name, new Set(Object.keys(t.inputSchema.properties))]),
);

function assertAllowedToolArgs(toolName: string, args: Record<string, unknown>): void {
  const allowed = ALLOWED_ARGS_BY_TOOL[toolName];
  if (!allowed) return;
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown argument "${key}" for tool "${toolName}".`);
    }
  }
}

function readOptionalBooleanArg(
  args: Record<string, unknown>,
  key: string,
  defaultValue: boolean,
): boolean {
  if (!Object.hasOwn(args, key) || args[key] === undefined) {
    return defaultValue;
  }
  if (typeof args[key] !== "boolean") {
    throw new Error(`Argument "${key}" must be a boolean.`);
  }
  return args[key] as boolean;
}

function readOptionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(args, key) || args[key] === undefined) {
    return undefined;
  }
  if (typeof args[key] !== "string") {
    throw new Error(`Argument "${key}" must be a string.`);
  }
  return args[key] as string;
}

function validateAllowedRelativeSkillFile(rawFile: string): string {
  const trimmed = rawFile.trim();
  if (trimmed === "" || trimmed === "SKILL.md") {
    return "SKILL.md";
  }
  const normalized = normalizeProjectTargetPath(trimmed);
  if (!normalized) {
    throw new Error(`Invalid file path "${rawFile}".`);
  }
  if (normalized === "SKILL.md") {
    return "SKILL.md";
  }
  if (!normalized.startsWith("references/")) {
    throw new Error(
      `Only "SKILL.md" and files under "references/" may be read via MCP (requested "${normalized}").`,
    );
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg.startsWith("."))) {
    throw new Error(
      `Hidden dotfiles/directories under "references/" cannot be read via MCP ("${normalized}").`,
    );
  }
  return normalized;
}

async function readBoundedRegularFile(
  enclosingBaseDir: string,
  relSegmentsFromBase: string[],
): Promise<{ content: string; truncated: boolean; bytesRead: number }> {
  const realBase = await fs.realpath(enclosingBaseDir);

  // Validate every intermediate directory segment with lstat (no symlink traversal inside skillDir)
  let current = enclosingBaseDir;
  for (let i = 0; i < relSegmentsFromBase.length - 1; i++) {
    current = path.join(current, relSegmentsFromBase[i]!);
    const segStat = await fs.lstat(current);
    if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
      throw new Error("Refusing to traverse symlink or non-directory segment.");
    }
  }

  const targetPath = path.join(current, relSegmentsFromBase[relSegmentsFromBase.length - 1]!);
  const lst = await fs.lstat(targetPath, { bigint: true });
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("Refusing to read symlink or non-regular file.");
  }
  const realTarget = await fs.realpath(targetPath);
  if (!isPathInside(realTarget, realBase)) {
    throw new Error("Target file resolves outside allowed skill directory.");
  }

  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fh;
  try {
    fh = await fs.open(realTarget, flags);
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      throw new Error("Target file changed or is not a regular file.");
    }
    const maxBytesBig = BigInt(MAX_MCP_READ_BYTES);
    const truncated = st.size > maxBytesBig;
    const toRead = truncated ? MAX_MCP_READ_BYTES : Number(st.size);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = toRead > 0 ? await fh.read(buf, 0, toRead, 0) : { bytesRead: 0 };
    let sliceEnd = bytesRead;
    if (truncated && sliceEnd > 0) {
      // Avoid splitting a multi-byte UTF-8 sequence into U+FFFD at the truncation boundary
      let i = sliceEnd - 1;
      while (i >= 0 && sliceEnd - i <= 4 && (buf[i]! & 0xc0) === 0x80) {
        i--;
      }
      if (i >= 0) {
        const lead = buf[i]!;
        const expectedLen =
          (lead & 0x80) === 0
            ? 1
            : (lead & 0xe0) === 0xc0
              ? 2
              : (lead & 0xf0) === 0xe0
                ? 3
                : (lead & 0xf8) === 0xf0
                  ? 4
                  : 1;
        if (sliceEnd - i < expectedLen) {
          sliceEnd = i;
        }
      }
    }
    return {
      content: buf.subarray(0, sliceEnd).toString("utf8"),
      truncated,
      bytesRead: sliceEnd,
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function listSkillReferenceFiles(skillDir: string): Promise<string[]> {
  const refsDir = path.join(skillDir, "references");
  let rootStat;
  try {
    rootStat = await fs.lstat(refsDir);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
  const realSkillDir = await fs.realpath(skillDir);
  const realRefs = await fs.realpath(refsDir);
  if (!isPathInside(realRefs, realSkillDir)) return [];

  const out: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_REF_LIST_DEPTH || out.length >= MAX_REF_LIST_FILES) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (out.length >= MAX_REF_LIST_FILES) break;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(skillDir, full).split(path.sep).join("/");
        out.push(rel);
      }
    }
  }
  await walk(refsDir, 0);
  return out;
}

/**
 * Safely read `SKILL.md` or a bounded file inside `references/` of a skill.
 * Enforces `isSafeSkillSegment`, segment-by-segment `lstat` symlink rejection,
 * `O_NOFOLLOW`, `O_NONBLOCK`, `dev`/`ino` verification, `realpath` containment
 * under `references/` (for reference files), and `MAX_MCP_READ_BYTES` (256 KiB).
 */
async function isResolvedSkillPrivate(
  config: Awaited<ReturnType<typeof loadConfig>>,
  index: Awaited<ReturnType<typeof loadLibraryIndex>>,
  skillName: string,
  resolved: { dir: string; isPrivate: boolean; isReadOnly?: boolean; sourceLibrary?: string },
): Promise<boolean> {
  if (resolved.isPrivate) return true;
  if (
    !resolved.isReadOnly &&
    Object.hasOwn(index.skills, skillName) &&
    Boolean(index.skills[skillName]?.private)
  ) {
    return true;
  }
  // Defense-in-depth: detect symlinks inside primary or overlay skills/ pointing into privateLibraryPath
  try {
    const privateRoot = getPrivateLibraryPath(config);
    const [realSkill, realPrivate] = await Promise.all([
      fs.realpath(resolved.dir),
      fs.realpath(privateRoot),
    ]);
    if (pathsEqual(realSkill, realPrivate) || isPathInside(realSkill, realPrivate)) {
      return true;
    }
  } catch {
    // private library may not exist yet
  }
  return false;
}

export async function readSkillFileSafe(
  skillName: string,
  requestedFile?: string,
  options: { noPrivate?: boolean; manifestPrivateNames?: Set<string> } = {},
): Promise<{
  name: string;
  file: string;
  isPrivate: boolean;
  isReadOnly: boolean;
  sourceLibrary?: string;
  content: string;
  truncated: boolean;
  availableReferences?: string[];
}> {
  if (!isSafeSkillSegment(skillName)) {
    throw new Error(`Invalid skill name "${skillName}".`);
  }
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const resolved = await resolveSkillSourceDir(config, skillName);
  if (!resolved) {
    throw new Error(`Skill "${skillName}" not found in library.`);
  }
  if (resolved.isReadOnly && resolved.sourceLibrary) {
    const [realOverlayRoot, realDir] = await Promise.all([
      fs.realpath(getLibrarySkillsDir(resolved.sourceLibrary)),
      fs.realpath(resolved.dir),
    ]);
    if (!isPathInside(realDir, realOverlayRoot)) {
      throw new Error(`Overlay skill "${skillName}" resolves outside its library root.`);
    }
  }
  const effectivePrivate =
    (await isResolvedSkillPrivate(config, index, skillName, resolved)) ||
    Boolean(options.manifestPrivateNames?.has(skillName));
  if (options.noPrivate && effectivePrivate) {
    throw new Error(`Skill "${skillName}" not found in library.`);
  }

  const normalized = validateAllowedRelativeSkillFile(requestedFile ?? "SKILL.md");

  let readResult: { content: string; truncated: boolean; bytesRead: number };
  if (normalized === "SKILL.md") {
    readResult = await readBoundedRegularFile(resolved.dir, ["SKILL.md"]);
  } else {
    const refsDir = path.join(resolved.dir, "references");
    const refsStat = await fs.lstat(refsDir);
    if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) {
      throw new Error('Refusing to read through symlinked "references/" directory.');
    }
    const [realSkillDir, realRefsDir] = await Promise.all([
      fs.realpath(resolved.dir),
      fs.realpath(refsDir),
    ]);
    if (!isPathInside(realRefsDir, realSkillDir)) {
      throw new Error('"references/" resolves outside skill directory.');
    }
    const subSegments = normalized.split("/").slice(1);
    readResult = await readBoundedRegularFile(refsDir, subSegments);
  }

  const availableReferences =
    normalized === "SKILL.md" ? await listSkillReferenceFiles(resolved.dir) : undefined;

  return {
    name: skillName,
    file: normalized,
    isPrivate: effectivePrivate,
    isReadOnly: Boolean(resolved.isReadOnly),
    ...(resolved.sourceLibrary ? { sourceLibrary: resolved.sourceLibrary } : {}),
    content: readResult.content,
    truncated: readResult.truncated,
    ...(availableReferences && availableReferences.length > 0 ? { availableReferences } : {}),
  };
}

function parseSkillResourceUri(uri: string): { skillName: string; relFile: string } | null {
  if (!uri.startsWith("skill://")) return null;
  const rest = uri.slice("skill://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  let skillName: string;
  let rawRel: string;
  try {
    skillName = decodeURIComponent(rest.slice(0, slashIdx));
    rawRel = decodeURIComponent(rest.slice(slashIdx + 1));
  } catch {
    return null;
  }
  if (!isSafeSkillSegment(skillName)) return null;
  try {
    const relFile = validateAllowedRelativeSkillFile(rawRel);
    return { skillName, relFile };
  } catch {
    return null;
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

async function resolveToolProjectDir(dirArg: unknown, ctx: McpServerContext): Promise<string> {
  if (dirArg !== undefined && typeof dirArg !== "string") {
    throw new Error('Argument "dir" must be a string.');
  }
  if (typeof dirArg === "string" && dirArg.trim()) {
    const trimmed = dirArg.trim();
    const resolved =
      ctx.defaultProjectDir && !path.isAbsolute(trimmed)
        ? path.resolve(ctx.defaultProjectDir, trimmed)
        : path.resolve(trimmed);
    let st;
    try {
      st = await fs.stat(resolved);
    } catch {
      throw new Error(`Directory not found: "${dirArg}".`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Path is not a directory: "${dirArg}".`);
    }
    if (ctx.defaultProjectDir) {
      const [realBase, realResolved] = await Promise.all([
        fs.realpath(path.resolve(ctx.defaultProjectDir)),
        fs.realpath(resolved),
      ]);
      if (!pathsEqual(realResolved, realBase) && !isPathInside(realResolved, realBase)) {
        throw new Error(`Access denied: directory "${dirArg}" is outside pinned project root.`);
      }
      return realResolved;
    }
    return resolved;
  }
  return resolveProjectDir(ctx.defaultProjectDir);
}

async function collectManifestPrivateNames(
  ctx: McpServerContext,
  explicitProjectDir?: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ctx.noPrivate) return out;
  try {
    const projectDir = explicitProjectDir ?? (await resolveProjectDir(ctx.defaultProjectDir));
    const existing = await loadMergedProjectManifest(projectDir);
    for (const [k, v] of Object.entries(existing.shared?.skills ?? {})) {
      if (v?.private) out.add(k);
    }
    for (const [k, v] of Object.entries(existing.local?.skills ?? {})) {
      if (v?.private) out.add(k);
    }
  } catch {
    // ignore missing/unreadable manifest
  }
  return out;
}

async function isOverlayDirContained(sourceLibrary: string, skillDir: string): Promise<boolean> {
  try {
    const [realOverlayRoot, realDir] = await Promise.all([
      fs.realpath(getLibrarySkillsDir(sourceLibrary)),
      fs.realpath(skillDir),
    ]);
    return isPathInside(realDir, realOverlayRoot);
  } catch {
    return false;
  }
}

async function checkSkillTampered(resolvedDir: string, recordedHash: string): Promise<boolean> {
  try {
    const st = await fs.lstat(resolvedDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return true;
    }
    const actualHash = await computeDirHash(resolvedDir);
    return actualHash !== recordedHash;
  } catch {
    // Fail-closed: unreadable or unhashable tracked skill directory is treated as tampered
    return true;
  }
}

async function handleToolCall(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpServerContext,
): Promise<unknown> {
  assertAllowedToolArgs(toolName, args);

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);

  const isSkillPrivate = (
    skill: { name: string; isPrivate?: boolean; isReadOnly?: boolean },
    manifestPrivateNames?: Set<string>,
  ): boolean =>
    Boolean(
      skill.isPrivate ||
      (!skill.isReadOnly &&
        Object.hasOwn(index.skills, skill.name) &&
        index.skills[skill.name]?.private) ||
      manifestPrivateNames?.has(skill.name),
    );

  if (toolName === "list_skills") {
    const rawScope = readOptionalStringArg(args, "scope");
    if (
      rawScope !== undefined &&
      rawScope !== "all" &&
      rawScope !== "global" &&
      rawScope !== "project"
    ) {
      throw new Error(
        `Invalid "scope" value "${rawScope}". Expected "all", "global", or "project".`,
      );
    }
    const scope = rawScope ?? "all";
    const requestedIncludePrivate = readOptionalBooleanArg(args, "includePrivate", true);
    const includePrivate = !ctx.noPrivate && requestedIncludePrivate;
    const rawTag = readOptionalStringArg(args, "tag")?.trim();
    if (rawTag && !isValidTag(rawTag)) {
      throw new Error(`Invalid tag "${rawTag}": must be kebab-case.`);
    }

    const librarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const globalSet = new Set(index.global);
    let projectSkillNames = new Set<string>();
    const manifestPrivateNames = new Set<string>();
    if (scope === "project" || !includePrivate) {
      try {
        const projectDir = await resolveToolProjectDir(undefined, ctx);
        const existing = await loadMergedProjectManifest(projectDir);
        if (scope === "project") {
          projectSkillNames = new Set(Object.keys(existing.merged?.skills ?? {}));
        }
        for (const [k, v] of Object.entries(existing.shared?.skills ?? {})) {
          if (v?.private) manifestPrivateNames.add(k);
        }
        for (const [k, v] of Object.entries(existing.local?.skills ?? {})) {
          if (v?.private) manifestPrivateNames.add(k);
        }
      } catch {
        if (scope === "project") throw new Error("Failed to resolve project directory.");
      }
    }

    const filtered = librarySkills.filter((s) => {
      if (!includePrivate && isSkillPrivate(s, manifestPrivateNames)) {
        return false;
      }
      if (scope === "global" && !globalSet.has(s.name)) return false;
      if (scope === "project" && !globalSet.has(s.name) && !projectSkillNames.has(s.name)) {
        return false;
      }
      if (rawTag) {
        const tags =
          !s.isReadOnly && Object.hasOwn(index.skills, s.name)
            ? (index.skills[s.name]?.tags ?? [])
            : [];
        if (!tags.includes(rawTag)) return false;
      }
      return true;
    });

    return {
      scope,
      count: filtered.length,
      skills: filtered.map((s) => ({
        name: s.name,
        description: s.description ?? null,
        isPrivate: Boolean(s.isPrivate),
        isReadOnly: Boolean(s.isReadOnly),
        ...(s.sourceLibrary ? { sourceLibrary: s.sourceLibrary } : {}),
        global: globalSet.has(s.name),
        tags:
          !s.isReadOnly && Object.hasOwn(index.skills, s.name)
            ? (index.skills[s.name]?.tags ?? [])
            : [],
        estimatedTokens: s.estimatedTokens ?? 0,
        hasReferences: Boolean(s.hasReferences),
        hasScripts: Boolean(s.hasScripts),
        hasEvals: Boolean(s.hasEvals),
      })),
    };
  }

  if (toolName === "search_skills") {
    const query = (readOptionalStringArg(args, "query") ?? "").trim();
    if (!query) {
      throw new Error('Argument "query" must be a non-empty string.');
    }
    const rawTag = readOptionalStringArg(args, "tag")?.trim();
    if (rawTag && !isValidTag(rawTag)) {
      throw new Error(`Invalid tag "${rawTag}": must be kebab-case.`);
    }

    const manifestPrivateNames = await collectManifestPrivateNames(ctx);
    const skills = (
      await listLibrarySkills(config.libraryPath, privateLibraryPath, config.extraLibraries)
    ).filter((s) => !ctx.noPrivate || !isSkillPrivate(s, manifestPrivateNames));

    const needle = query.toLowerCase();
    const skillGroups = new Map<string, string[]>();
    for (const [g, members] of Object.entries(index.groups ?? {})) {
      for (const m of members) {
        const list = skillGroups.get(m) ?? [];
        list.push(`@${g}`);
        skillGroups.set(m, list);
      }
    }

    const matches = skills.filter((s) => {
      const entry =
        !s.isReadOnly && Object.hasOwn(index.skills, s.name) ? index.skills[s.name] : undefined;
      const tags = entry?.tags ?? [];
      if (rawTag && !tags.includes(rawTag)) return false;
      const groups = s.isReadOnly ? [] : (skillGroups.get(s.name) ?? []);
      const haystack = [
        s.name,
        s.description ?? "",
        ...(entry?.match?.deps ?? []),
        ...(entry?.match?.files ?? []),
        ...groups,
        ...tags,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });

    return {
      query,
      count: matches.length,
      matches: matches.map((s) => ({
        name: s.name,
        description: s.description ?? null,
        isPrivate: Boolean(s.isPrivate),
        isReadOnly: Boolean(s.isReadOnly),
        tags:
          !s.isReadOnly && Object.hasOwn(index.skills, s.name)
            ? (index.skills[s.name]?.tags ?? [])
            : [],
        groups: s.isReadOnly ? [] : (skillGroups.get(s.name) ?? []),
      })),
    };
  }

  if (toolName === "read_skill") {
    const name = (readOptionalStringArg(args, "name") ?? "").trim();
    const file = readOptionalStringArg(args, "file");
    const manifestPrivateNames = await collectManifestPrivateNames(ctx);
    return readSkillFileSafe(name, file, { noPrivate: ctx.noPrivate, manifestPrivateNames });
  }

  if (toolName === "get_project_status") {
    const projectDir = await resolveToolProjectDir(args.dir, ctx);
    const allLibrarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const privateNames = new Set(allLibrarySkills.filter((s) => s.isPrivate).map((s) => s.name));
    for (const [k, v] of Object.entries(index.skills)) {
      if (v?.private) privateNames.add(k);
    }
    const librarySkills = allLibrarySkills.filter(
      (s) => !ctx.noPrivate || !privateNames.has(s.name),
    );
    const skillMap = new Map(librarySkills.map((s) => [s.name, s]));
    const existing = await loadMergedProjectManifest(projectDir);
    const isHiddenPrivate = (name: string): boolean =>
      Boolean(
        ctx.noPrivate &&
        (privateNames.has(name) ||
          existing.shared?.skills[name]?.private ||
          existing.local?.skills[name]?.private),
      );

    const sharedNames = Object.keys(existing.shared?.skills ?? {})
      .filter((n) => !isHiddenPrivate(n))
      .sort();
    const localNames = Object.keys(existing.local?.skills ?? {})
      .filter((n) => !isHiddenPrivate(n))
      .sort();
    const globalNames = index.global.filter((n) => !isHiddenPrivate(n)).sort();

    const activeNames = new Set([...globalNames, ...sharedNames, ...localNames]);
    let descChars = 0;
    for (const n of activeNames) {
      descChars += skillMap.get(n)?.descriptionChars ?? 0;
    }

    const wsDirs = await discoverWorkspaceDirs(projectDir);
    const workspaces: Array<{
      relPath: string;
      skillCount?: number;
      error?: string;
    }> = [];
    for (const wsDir of wsDirs) {
      const relPath = path.relative(projectDir, wsDir).split(path.sep).join("/");
      try {
        const wsManifest = await loadMergedProjectManifest(wsDir);
        if (wsManifest.merged) {
          const wsNames = Object.keys(wsManifest.merged.skills).filter(
            (n) =>
              !ctx.noPrivate ||
              (!privateNames.has(n) &&
                !wsManifest.shared?.skills[n]?.private &&
                !wsManifest.local?.skills[n]?.private),
          );
          workspaces.push({
            relPath,
            skillCount: wsNames.length,
          });
        }
      } catch (err) {
        workspaces.push({
          relPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      projectDir,
      activeProfile: config.activeProfile ?? null,
      libraryCount: librarySkills.length,
      extraLibraryCount: config.extraLibraries?.length ?? 0,
      globalSkills: globalNames,
      repoSkills: sharedNames,
      localSkills: localNames,
      activeSkillCount: activeNames.size,
      estimatedDescriptionTokens: estimateTokens(descChars),
      workspaces,
    };
  }

  if (toolName === "suggest_skills") {
    const projectDir = await resolveToolProjectDir(args.dir, ctx);
    const allLibrarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const privateNames = new Set(allLibrarySkills.filter((s) => s.isPrivate).map((s) => s.name));
    for (const [k, v] of Object.entries(index.skills)) {
      if (v?.private) privateNames.add(k);
    }
    if (ctx.noPrivate) {
      for (const n of await collectManifestPrivateNames(ctx, projectDir)) {
        privateNames.add(n);
      }
    }
    const librarySkills = allLibrarySkills.filter(
      (s) => !ctx.noPrivate || !privateNames.has(s.name),
    );
    const result = await analyzeProjectSuggestions(projectDir, config, librarySkills);
    if (ctx.noPrivate) {
      return {
        ...result,
        activeSkills: result.activeSkills.filter((n) => !privateNames.has(n)),
      };
    }
    return result;
  }

  if (toolName === "route_prompt") {
    const prompt = (readOptionalStringArg(args, "prompt") ?? "").trim();
    if (!prompt) {
      throw new Error('Argument "prompt" must be a non-empty string.');
    }
    const useAll = readOptionalBooleanArg(args, "all", false);
    const projectDir = await resolveToolProjectDir(args.dir, ctx);
    const manifestPrivateNames = await collectManifestPrivateNames(ctx, projectDir);
    const librarySkills = (
      await listLibrarySkills(config.libraryPath, privateLibraryPath, config.extraLibraries)
    ).filter((s) => !ctx.noPrivate || !isSkillPrivate(s, manifestPrivateNames));
    const skillMap = new Map(librarySkills.map((s) => [s.name, s]));

    const candidates: Array<{
      name: string;
      description?: string;
      scopes: string[];
    }> = [];

    if (useAll) {
      for (const s of librarySkills) {
        candidates.push({
          name: s.name,
          description: s.description,
          scopes: ["library"],
        });
      }
    } else {
      const existing = await loadMergedProjectManifest(projectDir);
      const scopeMap = new Map<string, string[]>();
      for (const n of index.global) {
        if (ctx.noPrivate && !skillMap.has(n)) continue;
        scopeMap.set(n, ["global"]);
      }
      for (const [n, entry] of Object.entries(existing.shared?.skills ?? {})) {
        if (ctx.noPrivate && (!skillMap.has(n) || entry?.private)) continue;
        const list = scopeMap.get(n) ?? [];
        list.push("repo");
        scopeMap.set(n, list);
      }
      for (const [n, entry] of Object.entries(existing.local?.skills ?? {})) {
        if (ctx.noPrivate && (!skillMap.has(n) || entry?.private)) continue;
        const list = scopeMap.get(n) ?? [];
        list.push("local");
        scopeMap.set(n, list);
      }
      for (const [n, scopes] of scopeMap) {
        candidates.push({
          name: n,
          description: skillMap.get(n)?.description,
          scopes,
        });
      }
    }

    return simulatePromptRouting(prompt, candidates);
  }

  if (toolName === "get_budget") {
    const rawScope = readOptionalStringArg(args, "scope");
    if (
      rawScope !== undefined &&
      rawScope !== "combined" &&
      rawScope !== "global" &&
      rawScope !== "project"
    ) {
      throw new Error(
        `Invalid "scope" value "${rawScope}". Expected "combined", "global", or "project".`,
      );
    }
    const scope = rawScope ?? "combined";
    // Always enforce --dir pinning whenever dir is supplied or scope is project/combined
    const resolvedDir =
      scope !== "global" || args.dir !== undefined
        ? await resolveToolProjectDir(args.dir, ctx)
        : undefined;
    const manifestPrivateNames = ctx.noPrivate
      ? await collectManifestPrivateNames(ctx, resolvedDir)
      : undefined;
    return computeBudgetReport({
      scope,
      ...(scope !== "global" ? { dir: resolvedDir } : {}),
      noPrivate: Boolean(ctx.noPrivate),
      ...(manifestPrivateNames ? { extraPrivateNames: manifestPrivateNames } : {}),
    });
  }

  if (toolName === "doctor_check") {
    const rawName = readOptionalStringArg(args, "name")?.trim();
    const noAllowlist = readOptionalBooleanArg(args, "noAllowlist", false);
    const includeEvals = readOptionalBooleanArg(args, "includeEvals", true);

    const summarizeOfflineEvals = async (
      skillDir: string,
      skillInfo: { name: string; description?: string },
    ): Promise<{
      skill: string;
      hasEvals: boolean;
      errors: string[];
      triggerPassed: number;
      triggerTotal: number;
      failedTriggers: Array<{ prompt: string; expected: "trigger" | "no-trigger" }>;
    } | null> => {
      const loaded = await loadSkillEvals(skillDir);
      if (!loaded.filePath) return null;
      if (!loaded.evals || loaded.errors.length > 0) {
        return {
          skill: skillInfo.name,
          hasEvals: true,
          errors: loaded.errors,
          triggerPassed: 0,
          triggerTotal: 0,
          failedTriggers: [],
        };
      }
      const checks = evaluateTriggersHeuristic(skillInfo, loaded.evals);
      const failed = checks
        .filter((c) => !c.passed)
        .map((c) => ({ prompt: c.prompt, expected: c.expected }));
      return {
        skill: skillInfo.name,
        hasEvals: true,
        errors: [],
        triggerPassed: checks.length - failed.length,
        triggerTotal: checks.length,
        failedTriggers: failed,
      };
    };

    if (rawName !== undefined && rawName !== "") {
      const projectDirForPriv =
        args.dir !== undefined ? await resolveToolProjectDir(args.dir, ctx) : undefined;
      if (!isSafeSkillSegment(rawName)) {
        throw new Error(`Invalid skill name "${rawName}".`);
      }
      const resolved = await resolveSkillSourceDir(config, rawName);
      if (!resolved) {
        throw new Error(`Skill "${rawName}" not found in library.`);
      }
      if (
        resolved.isReadOnly &&
        resolved.sourceLibrary &&
        !(await isOverlayDirContained(resolved.sourceLibrary, resolved.dir))
      ) {
        throw new Error(`Overlay skill "${rawName}" resolves outside its library root.`);
      }
      const manifestPrivateNames = await collectManifestPrivateNames(ctx, projectDirForPriv);
      const effectivePrivate =
        (await isResolvedSkillPrivate(config, index, rawName, resolved)) ||
        manifestPrivateNames.has(rawName);
      if (ctx.noPrivate && effectivePrivate) {
        throw new Error(`Skill "${rawName}" not found in library.`);
      }

      const info = await inspectSkillDir(resolved.dir);
      const ignoreSet = new Set<string>(
        !noAllowlist && !resolved.isReadOnly && Object.hasOwn(index.skills, rawName)
          ? (index.skills[rawName]?.doctorIgnore ?? []).filter(
              (c) => typeof c === "string" && isValidDoctorIgnoreCode(c),
            )
          : [],
      );

      let canAutoFixFrontmatter = false;
      if (!resolved.isReadOnly && info.issues.some((i) => i.code === "invalid-frontmatter")) {
        try {
          const { content: rawMd } = await readBoundedRegularFile(resolved.dir, ["SKILL.md"]);
          canAutoFixFrontmatter = tryFixSingleLineFrontmatterDescription(rawMd) !== null;
        } catch {
          canAutoFixFrontmatter = false;
        }
      }

      const issues: Array<{
        severity: "error" | "warn";
        scope: "library";
        code: string;
        message: string;
        skill: string;
        fixable: boolean;
      }> = [];
      let ignoredCount = 0;

      for (const issue of info.issues) {
        const isWarn = VALIDATION_WARN_CODES.has(issue.code);
        if (isWarn && ignoreSet.has(issue.code)) {
          ignoredCount++;
          continue;
        }
        issues.push({
          severity: isWarn ? "warn" : "error",
          scope: "library",
          code: issue.code,
          message: issue.message,
          skill: rawName,
          fixable:
            !resolved.isReadOnly &&
            (issue.code === "script-not-executable" ||
              (issue.code === "invalid-frontmatter" && canAutoFixFrontmatter)),
        });
      }

      // Check library integrity hash for primary/private library skills (fail-closed)
      const recordedHash =
        !resolved.isReadOnly && Object.hasOwn(index.skills, rawName)
          ? index.skills[rawName]?.hash
          : undefined;
      if (recordedHash && (await checkSkillTampered(resolved.dir, recordedHash))) {
        issues.push({
          severity: "warn",
          scope: "library",
          code: "library-skill-tampered",
          message: `On-disk hash differs from recorded install hash (${recordedHash}).`,
          skill: rawName,
          fixable: false,
        });
      }

      const evalSummary = includeEvals ? await summarizeOfflineEvals(resolved.dir, info) : null;
      const errorCount = issues.filter((i) => i.severity === "error").length;
      const warnCount = issues.filter((i) => i.severity === "warn").length;

      return {
        mode: "skill",
        skill: rawName,
        isPrivate: effectivePrivate,
        isReadOnly: Boolean(resolved.isReadOnly),
        errorCount,
        warnCount,
        ignoredCount,
        issues,
        ...(includeEvals ? { evals: evalSummary } : {}),
      };
    }

    // Project + global read-only doctor check
    const projectDir = await resolveToolProjectDir(args.dir, ctx);
    const ignoredOut: DoctorIssue[] = [];
    const rawIssues = await runDoctor(config, projectDir, { noAllowlist, ignoredOut });

    const allLibrarySkills = await listLibrarySkills(
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const privateNames = new Set(allLibrarySkills.filter((s) => s.isPrivate).map((s) => s.name));
    for (const [k, v] of Object.entries(index.skills)) {
      if (v?.private) privateNames.add(k);
    }
    let existingManifest: Awaited<ReturnType<typeof loadMergedProjectManifest>> | null = null;
    try {
      existingManifest = await loadMergedProjectManifest(projectDir);
      for (const [k, v] of Object.entries(existingManifest.shared?.skills ?? {})) {
        if (v?.private) privateNames.add(k);
      }
      for (const [k, v] of Object.entries(existingManifest.local?.skills ?? {})) {
        if (v?.private) privateNames.add(k);
      }
    } catch {
      // malformed manifest is reported by runDoctor itself
    }

    let realPrivateRoot: string | null = null;
    if (ctx.noPrivate) {
      try {
        realPrivateRoot = await fs.realpath(privateLibraryPath);
      } catch {
        realPrivateRoot = path.resolve(privateLibraryPath);
      }
    }

    const hasPrivateGlobal = index.global.some((n) => privateNames.has(n));
    const hasPrivateProject =
      hasPrivateGlobal ||
      Object.keys(existingManifest?.shared?.skills ?? {}).some((n) => privateNames.has(n)) ||
      Object.keys(existingManifest?.local?.skills ?? {}).some((n) => privateNames.has(n));

    const isPrivateDoctorIssue = (issue: DoctorIssue): boolean => {
      if (!ctx.noPrivate) return false;
      if (issue.code === "private-library-not-ignored") return true;
      if (issue.code === "global-context-budget" && hasPrivateGlobal) return true;
      if (issue.code === "project-context-budget" && hasPrivateProject) return true;
      if (issue.skill && privateNames.has(issue.skill)) return true;
      if (issue.file && realPrivateRoot) {
        const resolvedFile = path.resolve(issue.file);
        if (
          pathsEqual(resolvedFile, realPrivateRoot) ||
          isPathInside(resolvedFile, realPrivateRoot) ||
          pathsEqual(resolvedFile, path.resolve(privateLibraryPath)) ||
          isPathInside(resolvedFile, path.resolve(privateLibraryPath))
        ) {
          return true;
        }
      }
      if (
        issue.message.includes("private-skills") ||
        issue.message.includes(privateLibraryPath) ||
        (realPrivateRoot && issue.message.includes(realPrivateRoot))
      ) {
        return true;
      }
      for (const privName of privateNames) {
        if (
          issue.message.includes(`"${privName}"`) ||
          issue.message.includes(`'${privName}'`) ||
          issue.message.endsWith(`/${privName}`) ||
          issue.message.endsWith(`\\${privName}`) ||
          issue.message.includes(`/${privName}/`) ||
          issue.message.includes(`\\${privName}\\`)
        ) {
          return true;
        }
      }
      return false;
    };

    const visibleIssues = rawIssues
      .filter((i) => !isPrivateDoctorIssue(i))
      .map((i) => ({
        severity: i.severity,
        scope: i.scope,
        code: i.code,
        message: i.message,
        ...(i.skill ? { skill: i.skill } : {}),
        fixable: Boolean(i.fixable),
      }));
    const visibleIgnoredCount = ignoredOut.filter((i) => !isPrivateDoctorIssue(i)).length;

    let evalSummaries:
      | Array<{
          skill: string;
          hasEvals: boolean;
          errors: string[];
          triggerPassed: number;
          triggerTotal: number;
          failedTriggers: Array<{ prompt: string; expected: "trigger" | "no-trigger" }>;
        }>
      | undefined;

    if (includeEvals) {
      const visibleSkills = allLibrarySkills.filter(
        (s) => !ctx.noPrivate || !privateNames.has(s.name),
      );
      const skillMap = new Map(visibleSkills.map((s) => [s.name, s]));
      const activeNames = [
        ...new Set([
          ...index.global,
          ...Object.keys(existingManifest?.shared?.skills ?? {}),
          ...Object.keys(existingManifest?.local?.skills ?? {}),
        ]),
      ]
        .filter((n) => isSafeSkillSegment(n) && skillMap.has(n))
        .sort();

      evalSummaries = [];
      for (const activeName of activeNames) {
        const info = skillMap.get(activeName)!;
        if (
          info.isReadOnly &&
          info.sourceLibrary &&
          !(await isOverlayDirContained(info.sourceLibrary, info.dirPath))
        ) {
          continue;
        }
        const summary = await summarizeOfflineEvals(info.dirPath, info);
        if (summary) {
          evalSummaries.push(summary);
        }
      }
    }

    return {
      mode: "project",
      projectDir,
      errorCount: visibleIssues.filter((i) => i.severity === "error").length,
      warnCount: visibleIssues.filter((i) => i.severity === "warn").length,
      ignoredCount: visibleIgnoredCount,
      issues: visibleIssues,
      ...(includeEvals ? { evals: evalSummaries ?? [] } : {}),
    };
  }

  if (toolName === "audit_skill") {
    const name = (readOptionalStringArg(args, "name") ?? "").trim();
    if (!isSafeSkillSegment(name)) {
      throw new Error(`Invalid skill name "${name}".`);
    }
    const noAllowlist = readOptionalBooleanArg(args, "noAllowlist", false);
    const projectDir = await resolveToolProjectDir(args.dir, ctx);
    const resolved = await resolveSkillSourceDir(config, name);
    if (!resolved) {
      throw new Error(`Skill "${name}" not found in library.`);
    }
    if (resolved.isReadOnly && resolved.sourceLibrary) {
      const [realOverlayRoot, realDir] = await Promise.all([
        fs.realpath(getLibrarySkillsDir(resolved.sourceLibrary)),
        fs.realpath(resolved.dir),
      ]);
      if (!isPathInside(realDir, realOverlayRoot)) {
        throw new Error(`Overlay skill "${name}" resolves outside its library root.`);
      }
    }
    const manifestPrivateNames = await collectManifestPrivateNames(ctx, projectDir);
    const effectivePrivate =
      (await isResolvedSkillPrivate(config, index, name, resolved)) ||
      manifestPrivateNames.has(name);
    if (ctx.noPrivate && effectivePrivate) {
      throw new Error(`Skill "${name}" not found in library.`);
    }
    // Fail-closed: if a .skillctl-audit.yaml exists and is malformed, discoverAuditPolicy throws
    const policy = await discoverAuditPolicy([projectDir, config.libraryPath]);
    const raw = await auditSkillDir(resolved.dir, name, { policy });

    // Tamper check for primary/private library skills (fail-closed: bypasses auditIgnore on mismatch/symlink/error)
    const recordedHash =
      !resolved.isReadOnly && Object.hasOwn(index.skills, name)
        ? index.skills[name]?.hash
        : undefined;
    const isTampered = recordedHash ? await checkSkillTampered(resolved.dir, recordedHash) : false;

    // Never apply primary index.yaml auditIgnore to read-only overlay skills or tampered skills
    const allowlist =
      !noAllowlist && !resolved.isReadOnly && !isTampered && Object.hasOwn(index.skills, name)
        ? index.skills[name]?.auditIgnore
        : undefined;
    const report = applyAuditIgnore(raw, allowlist);
    const findings = report.findings.map((f) => ({
      code: f.code,
      severity: f.severity,
      file: f.file,
      ...(f.line ? { line: f.line } : {}),
      message: f.message,
    }));
    if (isTampered) {
      findings.push({
        code: "library-skill-tampered",
        severity: "warn",
        file: ".",
        message: `On-disk hash differs from recorded install hash (${recordedHash}); auditIgnore bypassed.`,
      });
    }
    return {
      skill: name,
      isPrivate: effectivePrivate,
      isReadOnly: Boolean(resolved.isReadOnly),
      tampered: isTampered,
      policyApplied: policy ? path.basename(policy.filePath) : null,
      criticalCount: report.criticalCount,
      warnCount: report.warnCount + (isTampered ? 1 : 0),
      infoCount: report.infoCount,
      ignoredCount: report.ignoredFindings.length,
      findings,
    };
  }

  throw new Error(`Unknown MCP tool "${toolName}".`);
}

function isValidJsonRpcId(val: unknown): val is string | number | null {
  return (
    val === null || typeof val === "string" || (typeof val === "number" && Number.isFinite(val))
  );
}

/**
 * Process a single parsed JSON-RPC 2.0 MCP message. Returns `null` for
 * notifications (messages without an `id`).
 */
export async function handleMcpMessage(
  rawMsg: unknown,
  ctx: McpServerContext = {},
): Promise<JsonRpcResponse | null> {
  if (!isPlainRecord(rawMsg) || rawMsg.jsonrpc !== "2.0" || typeof rawMsg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }

  const hasId = Object.hasOwn(rawMsg, "id") && rawMsg.id !== undefined;
  if (hasId && !isValidJsonRpcId(rawMsg.id)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: 'Invalid JSON-RPC 2.0 "id": expected string, number, or null.',
      },
    };
  }
  const id = hasId ? (rawMsg.id as string | number | null) : null;
  const method = rawMsg.method;

  // Notifications receive no response
  if (!hasId) {
    return null;
  }

  if (
    Object.hasOwn(rawMsg, "params") &&
    rawMsg.params !== undefined &&
    !isPlainRecord(rawMsg.params)
  ) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32602,
        message: 'Invalid "params": expected a JSON object.',
      },
    };
  }
  const params = isPlainRecord(rawMsg.params) ? rawMsg.params : {};

  try {
    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
        requestedVersion,
      )
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];

      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
          serverInfo: {
            name: "skillctl",
            version: PKG_VERSION,
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: 'Missing required "name" parameter.' },
        };
      }
      if (!Object.hasOwn(ALLOWED_ARGS_BY_TOOL, toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown MCP tool "${toolName}".` },
        };
      }
      if (
        Object.hasOwn(params, "arguments") &&
        params.arguments !== undefined &&
        !isPlainRecord(params.arguments)
      ) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: 'Invalid "arguments": expected a JSON object.',
          },
        };
      }
      const toolArgs = isPlainRecord(params.arguments) ? params.arguments : {};
      try {
        const output = await handleToolCall(toolName, toolArgs, ctx);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(output, null, 2),
              },
            ],
          },
        };
      } catch (toolErr) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: toolErr instanceof Error ? toolErr.message : String(toolErr),
              },
            ],
          },
        };
      }
    }

    if (method === "resources/list") {
      const config = await loadConfig();
      const privateLibraryPath = getPrivateLibraryPath(config);
      const index = await loadLibraryIndex(config.libraryPath);
      const librarySkills = (
        await listLibrarySkills(config.libraryPath, privateLibraryPath, config.extraLibraries)
      ).filter(
        (s) =>
          !ctx.noPrivate ||
          (!s.isPrivate &&
            !(
              !s.isReadOnly &&
              Object.hasOwn(index.skills, s.name) &&
              index.skills[s.name]?.private
            )),
      );
      const skillMap = new Map(librarySkills.map((s) => [s.name, s]));
      const projectDir = await resolveProjectDir(ctx.defaultProjectDir);
      const existing = await loadMergedProjectManifest(projectDir);

      const activeNames = [
        ...new Set([
          ...index.global,
          ...Object.keys(existing.shared?.skills ?? {}),
          ...Object.keys(existing.local?.skills ?? {}),
        ]),
      ]
        .filter(
          (n) =>
            isSafeSkillSegment(n) &&
            skillMap.has(n) &&
            (!ctx.noPrivate ||
              (!existing.shared?.skills[n]?.private && !existing.local?.skills[n]?.private)),
        )
        .sort();

      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: activeNames.map((name) => {
            const info = skillMap.get(name)!;
            return {
              uri: `skill://${encodeURIComponent(name)}/SKILL.md`,
              name,
              description: info.description ?? `Skill ${name}`,
              mimeType: "text/markdown",
            };
          }),
        },
      };
    }

    if (method === "resources/templates/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resourceTemplates: MCP_RESOURCE_TEMPLATES,
        },
      };
    }

    if (method === "prompts/list") {
      const config = await loadConfig();
      const privateLibraryPath = getPrivateLibraryPath(config);
      const index = await loadLibraryIndex(config.libraryPath);
      const librarySkills = await listLibrarySkills(
        config.libraryPath,
        privateLibraryPath,
        config.extraLibraries,
      );

      const manifestPrivateNames = await collectManifestPrivateNames(ctx);
      const visibleSkills: typeof librarySkills = [];
      for (const s of librarySkills) {
        if (!isSafeSkillSegment(s.name)) continue;
        if (
          s.isReadOnly &&
          s.sourceLibrary &&
          !(await isOverlayDirContained(s.sourceLibrary, s.dirPath))
        ) {
          continue;
        }
        if (ctx.noPrivate) {
          if (manifestPrivateNames.has(s.name)) continue;
          const priv = await isResolvedSkillPrivate(config, index, s.name, {
            dir: s.dirPath,
            isPrivate: Boolean(s.isPrivate),
            isReadOnly: Boolean(s.isReadOnly),
            sourceLibrary: s.sourceLibrary,
          });
          if (priv) continue;
        }
        visibleSkills.push(s);
      }
      visibleSkills.sort((a, b) => a.name.localeCompare(b.name));

      return {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: visibleSkills.map((s) => ({
            name: s.name,
            description: s.description ?? `Load instructions from skill "${s.name}".`,
            arguments: [
              {
                name: "task",
                description: "Optional task or context to apply this skill to.",
                required: false,
              },
            ],
          })),
        },
      };
    }

    if (method === "prompts/get") {
      const promptName = typeof params.name === "string" ? params.name.trim() : "";
      if (!promptName || !isSafeSkillSegment(promptName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: 'Missing or invalid "name" parameter (expected kebab-case skill name).',
          },
        };
      }
      if (
        Object.hasOwn(params, "arguments") &&
        params.arguments !== undefined &&
        !isPlainRecord(params.arguments)
      ) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: 'Invalid "arguments": expected a JSON object.',
          },
        };
      }
      const promptArgs = isPlainRecord(params.arguments) ? params.arguments : {};
      for (const key of Object.keys(promptArgs)) {
        if (key !== "task") {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Unknown prompt argument "${key}". Allowed arguments: task.`,
            },
          };
        }
      }
      let task: string | undefined;
      if (Object.hasOwn(promptArgs, "task") && promptArgs.task !== undefined) {
        if (typeof promptArgs.task !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: 'Prompt argument "task" must be a string.',
            },
          };
        }
        if (promptArgs.task.length > MAX_MCP_PROMPT_TASK_CHARS) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Prompt argument "task" exceeds ${MAX_MCP_PROMPT_TASK_CHARS} characters.`,
            },
          };
        }
        const trimmedTask = promptArgs.task.trim();
        if (trimmedTask) task = trimmedTask;
      }

      const manifestPrivateNames = await collectManifestPrivateNames(ctx);
      let data: Awaited<ReturnType<typeof readSkillFileSafe>>;
      try {
        data = await readSkillFileSafe(promptName, "SKILL.md", {
          noPrivate: ctx.noPrivate,
          manifestPrivateNames,
        });
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }

      const parts: string[] = [`# Skill: ${data.name}`, "", data.content];
      if (data.truncated) {
        parts.push("", "[Note: SKILL.md was truncated at 256 KiB.]");
      }
      if (data.availableReferences && data.availableReferences.length > 0) {
        parts.push(
          "",
          `Available reference files (read on demand via read_skill or skill://${encodeURIComponent(data.name)}/<file>):`,
          ...data.availableReferences.map((ref) => `- ${ref}`),
        );
      }
      if (task) {
        parts.push("", "## Task", "", task);
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: `Instructions for skill "${data.name}".`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: parts.join("\n"),
              },
            },
          ],
        },
      };
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri : "";
      const parsed = parseSkillResourceUri(uri);
      if (!parsed) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Invalid or disallowed resource URI "${uri}". Expected skill://<name>/SKILL.md or skill://<name>/references/<file>.`,
          },
        };
      }
      const manifestPrivateNames = await collectManifestPrivateNames(ctx);
      const data = await readSkillFileSafe(parsed.skillName, parsed.relFile, {
        noPrivate: ctx.noPrivate,
        manifestPrivateNames,
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: "text/markdown",
              text: data.content,
            },
          ],
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: "${method}".` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Run the local stdio JSON-RPC 2.0 MCP server on `process.stdin` / `process.stdout`.
 * Enforces `MAX_MCP_MESSAGE_BYTES`, bounded concurrency, and clean EPIPE/signal teardown.
 */
export async function startMcpStdioServer(ctx: McpServerContext = {}): Promise<void> {
  let stdinEnded = false;
  let outputClosed = false;
  let stdinPausedForBackpressure = false;

  let stdoutBackpressured = false;

  const writeResponse = (resp: JsonRpcResponse): void => {
    if (outputClosed) return;
    try {
      const ok = process.stdout.write(JSON.stringify(resp) + "\n");
      if (!ok && !stdoutBackpressured) {
        stdoutBackpressured = true;
        if (!stdinPausedForBackpressure && !stdinEnded) {
          stdinPausedForBackpressure = true;
          process.stdin.pause();
        }
        process.stdout.once("drain", () => {
          stdoutBackpressured = false;
          if (
            stdinPausedForBackpressure &&
            !stdinEnded &&
            !outputClosed &&
            pendingLines.length < MAX_PENDING_LINES / 2
          ) {
            stdinPausedForBackpressure = false;
            process.stdin.resume();
          }
        });
      }
    } catch {
      // ignore EPIPE on closed client stdout
    }
  };

  let buffer = "";
  let oversized = false;
  const activePromises = new Set<Promise<void>>();
  const pendingLines: string[] = [];

  const pumpQueue = (): void => {
    if (outputClosed) return;
    while (
      !outputClosed &&
      activePromises.size < MAX_CONCURRENT_REQUESTS &&
      pendingLines.length > 0
    ) {
      const nextLine = pendingLines.shift()!;
      const p = handleLine(nextLine).finally(() => {
        activePromises.delete(p);
        if (
          stdinPausedForBackpressure &&
          !stdinEnded &&
          !outputClosed &&
          pendingLines.length < MAX_PENDING_LINES / 2
        ) {
          stdinPausedForBackpressure = false;
          process.stdin.resume();
        }
        pumpQueue();
      });
      activePromises.add(p);
    }
  };

  const handleLine = async (line: string): Promise<void> => {
    if (outputClosed) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
      return;
    }

    try {
      const resp = await handleMcpMessage(parsed, ctx);
      if (resp) writeResponse(resp);
    } catch (err) {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  const enqueueLine = (line: string): void => {
    if (outputClosed || !line.trim()) return;
    pendingLines.push(line);
    if (pendingLines.length >= MAX_PENDING_LINES && !stdinPausedForBackpressure) {
      stdinPausedForBackpressure = true;
      process.stdin.pause();
    }
    pumpQueue();
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const detachStdinListeners = (): void => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onStdinEnd);
      process.stdin.off("error", onHardClose);
    };
    const detachOutputAndSignalListeners = (): void => {
      process.stdout.off("error", onHardClose);
      process.off("SIGINT", onHardClose);
      process.off("SIGTERM", onHardClose);
    };

    const waitDrain = async (): Promise<void> => {
      while (activePromises.size > 0 || (!outputClosed && pendingLines.length > 0)) {
        pumpQueue();
        if (activePromises.size === 0) break;
        await Promise.allSettled([...activePromises]);
      }
    };

    const onStdinEnd = (): void => {
      if (stdinEnded) return;
      stdinEnded = true;
      detachStdinListeners();
      // Keep stdout error & signal handlers attached while draining in-flight responses
      if (buffer.trim() && !oversized && !outputClosed) {
        enqueueLine(buffer);
        buffer = "";
      }
      void waitDrain().then(() => {
        outputClosed = true;
        detachOutputAndSignalListeners();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    };

    const onHardClose = (): void => {
      if (outputClosed) return;
      outputClosed = true;
      stdinEnded = true;
      pendingLines.length = 0;
      buffer = "";
      detachStdinListeners();
      detachOutputAndSignalListeners();
      process.stdin.pause();
      void Promise.allSettled([...activePromises]).then(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    };

    const onData = (chunk: Buffer | string): void => {
      if (outputClosed) return;
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (oversized) {
        const nlIdx = str.indexOf("\n");
        if (nlIdx !== -1) {
          oversized = false;
          buffer = str.slice(nlIdx + 1);
        } else {
          return;
        }
      } else {
        if (
          Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(str, "utf8") >
            MAX_MCP_MESSAGE_BYTES &&
          !str.includes("\n")
        ) {
          buffer = "";
          oversized = true;
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Request exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes.`,
            },
          });
          return;
        }
        buffer += str;
      }

      let cursor = 0;
      let nlIdx = buffer.indexOf("\n", cursor);
      while (nlIdx !== -1) {
        const line = buffer.slice(cursor, nlIdx);
        cursor = nlIdx + 1;
        if (Buffer.byteLength(line, "utf8") > MAX_MCP_MESSAGE_BYTES) {
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Request exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes.`,
            },
          });
        } else if (pendingLines.length >= MAX_PENDING_LINES * 4) {
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32001,
              message: "Server busy: too many queued requests.",
            },
          });
        } else {
          enqueueLine(line);
        }
        nlIdx = buffer.indexOf("\n", cursor);
      }
      if (cursor > 0) {
        buffer = buffer.slice(cursor);
      }

      if (Buffer.byteLength(buffer, "utf8") > MAX_MCP_MESSAGE_BYTES) {
        buffer = "";
        oversized = true;
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: `Request exceeds maximum size of ${MAX_MCP_MESSAGE_BYTES} bytes.`,
          },
        });
      }
    };

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", onStdinEnd);
    process.stdin.on("error", onHardClose);
    process.stdout.on("error", onHardClose);
    process.on("SIGINT", onHardClose);
    process.on("SIGTERM", onHardClose);
    process.stdin.resume();
  });
}
