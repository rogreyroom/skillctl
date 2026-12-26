import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { loadSkillEvals } from "./evals.js";
import {
  expandHome,
  getDefaultPrivateLibraryPath,
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getGlobalCodexSkillsDir,
  getGlobalCursorSkillsDir,
  getLibraryIndexPath,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getProjectCursorSkillsDir,
  getProjectTempSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  normalizePathForCompare,
  pathsEqual,
  resolvePathThroughExistingAncestor,
  resolveSafeChildPath,
  writeFileAtomic,
} from "./paths.js";
import type { AppConfig, LibraryIndex, SkillInfo, SkillValidationIssue } from "./types.js";

export const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LENGTH = 64;
export const MIN_SKILL_DESCRIPTION_LENGTH = 12;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
export const RECOMMENDED_MAX_GLOBAL_SKILLS = 10;
export const RECOMMENDED_MAX_GLOBAL_DESC_CHARS = 4000;
export const RECOMMENDED_MAX_PROJECT_SKILLS = 20;
export const RECOMMENDED_MAX_PROJECT_DESC_CHARS = 8000;
export const RECOMMENDED_MAX_SKILL_BODY_LINES = 500;
export const RECOMMENDED_MAX_SKILL_BODY_TOKENS = 5000;

export const DOCTOR_IGNORE_CODES = [
  "missing-description",
  "description-too-long",
  "description-too-short",
  "description-person-style",
  "skill-body-too-large",
  "broken-reference-link",
  "script-not-executable",
] as const;

export type DoctorIgnoreCode = (typeof DOCTOR_IGNORE_CODES)[number];

export const VALIDATION_WARN_CODES = new Set<SkillValidationIssue["code"]>(DOCTOR_IGNORE_CODES);

const DOCTOR_IGNORE_CODE_SET = new Set<string>(DOCTOR_IGNORE_CODES);

export function isValidDoctorIgnoreCode(code: string): code is DoctorIgnoreCode {
  return DOCTOR_IGNORE_CODE_SET.has(code);
}

const YAML_INDICATOR_START_RE = /^["'|>[{#&*!?\-:,\]}@`%]/;

/**
 * Safely repair an unambiguous single-line unquoted `description:` scalar that
 * contains `: ` (the most common cause of YAML "Nested mappings are not allowed"
 * errors in community SKILL.md files).
 *
 * Returns the repaired full SKILL.md string ONLY when the fix produces valid YAML
 * frontmatter with a string `description`; returns `null` for any ambiguous,
 * commented, indicator-prefixed, or multiline YAML so complex files are never corrupted.
 */
export function tryFixSingleLineFrontmatterDescription(content: string): string | null {
  const initial = parseSkillFrontmatter(content);
  if (initial.errorCode !== "invalid-frontmatter") return null;

  const preamble = skipLeadingPreamble(content);
  if (preamble.error) return null;

  const prefix = content.slice(0, preamble.offset);
  const rest = content.slice(preamble.offset);

  const fmMatch = rest.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(---|\.\.\.)(?=[ \t]*(?:\r?\n|$))/);
  if (!fmMatch?.[1]) return null;

  const eol = fmMatch[0].includes("\r\n") ? "\r\n" : "\n";
  const fmBody = fmMatch[1];
  const closer = fmMatch[2]!;
  const afterFm = rest.slice(fmMatch[0].length);
  const fmLines = fmBody.split(/\r?\n/);

  const descIdx = fmLines.findIndex((line) => /^description[ \t]*:/.test(line));
  if (descIdx === -1) return null;

  // Reject multiline descriptions (indented continuation right after description:)
  if (descIdx + 1 < fmLines.length && /^[ \t]+\S/.test(fmLines[descIdx + 1]!)) {
    return null;
  }

  const origLine = fmLines[descIdx]!;
  const colonIdx = origLine.indexOf(":");
  const rawVal = origLine.slice(colonIdx + 1).trim();
  if (!rawVal) return null;

  // Only fix plain unquoted single-line scalars containing `: ` without YAML indicator prefixes or inline comments
  if (YAML_INDICATOR_START_RE.test(rawVal)) return null;
  if (/[ \t]#/.test(rawVal)) return null;
  if (!rawVal.includes(": ")) return null;

  const nextFmLines = [...fmLines];
  nextFmLines[descIdx] = `description: ${JSON.stringify(rawVal)}`;
  const candidate = `${prefix}---${eol}${nextFmLines.join(eol)}${eol}${closer}${afterFm}`;

  const recheck = parseSkillFrontmatter(candidate);
  if (recheck.error || typeof recheck.description !== "string") {
    return null;
  }
  return candidate;
}

const FIRST_OR_SECOND_PERSON_RE =
  /^(?:I|We|You)\s+(?:can|will|help|assist|should|must|handle|manage|provide|am|are)\b|\bI\s+(?:can|will)\s+help\s+you\b/i;

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export function isValidSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    KEBAB_CASE_RE.test(name) &&
    isSafeSkillSegment(name)
  );
}

export function isValidTag(tag: string): boolean {
  return tag.length > 0 && tag.length <= MAX_SKILL_NAME_LENGTH && KEBAB_CASE_RE.test(tag);
}

export function parseTagList(raw: string): { valid: string[]; invalid: string[] } {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const tag of parts) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (isValidTag(tag)) {
      valid.push(tag);
    } else {
      invalid.push(tag);
    }
  }
  valid.sort();
  return { valid, invalid };
}

export function isOfflineMode(flag?: boolean): boolean {
  return Boolean(flag || process.env.SKILLCTL_OFFLINE === "1");
}

export function expandSkillTargets(
  targets: string[],
  index: LibraryIndex,
): { resolved: string[]; unknownGroups: string[] } {
  const resolved: string[] = [];
  const unknownGroups: string[] = [];
  const seen = new Set<string>();

  for (const raw of targets) {
    if (raw.startsWith("@")) {
      const groupName = raw.slice(1);
      const members = index.groups?.[groupName];
      if (!members || members.length === 0) {
        unknownGroups.push(raw);
        continue;
      }
      for (const m of members) {
        if (!seen.has(m)) {
          seen.add(m);
          resolved.push(m);
        }
      }
    } else if (!seen.has(raw)) {
      seen.add(raw);
      resolved.push(raw);
    }
  }

  return { resolved, unknownGroups };
}

export function createStarterIndex(): LibraryIndex {
  return {
    global: [],
    skills: {},
  };
}

export async function ensureLibraryScaffold(libraryPath: string): Promise<void> {
  const skillsDir = getLibrarySkillsDir(libraryPath);
  const indexPath = getLibraryIndexPath(libraryPath);
  await fs.mkdir(skillsDir, { recursive: true });
  try {
    await fs.access(indexPath);
  } catch {
    const starter = `# skillctl library index
# Skills listed under "global" are linked into ~/.agents/skills/
# Rules under "skills" are used by \`skillctl init\` to suggest matching skills per project.
global: []
skills:
  vitest:
    match:
      deps: [vitest]
      files: [vitest.config.*]
  nuxt:
    match:
      deps: [nuxt]
      files: [nuxt.config.*]
  nextjs:
    match:
      deps: [next]
      files: [next.config.*]
  react:
    match:
      deps: [react]
  tailwind:
    match:
      deps: [tailwindcss]
      files: [tailwind.config.*]
  playwright:
    match:
      deps: ["@playwright/test", playwright]
      files: [playwright.config.*]
  drizzle:
    match:
      deps: [drizzle-orm, drizzle-kit]
      files: [drizzle.config.*]
  laravel:
    match:
      files: [composer.json, artisan]
  rust:
    match:
      files: [Cargo.toml]
  go:
    match:
      files: [go.mod]
  docker:
    match:
      files: [Dockerfile, docker-compose.yml, compose.yml]
  python:
    match:
      files: [pyproject.toml, requirements.txt]
`;
    await fs.writeFile(indexPath, starter, "utf8");
  }
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export async function loadLibraryIndex(libraryPath: string): Promise<LibraryIndex> {
  const indexPath = getLibraryIndexPath(libraryPath);
  let raw: string;
  try {
    raw = await fs.readFile(indexPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return createStarterIndex();
    }
    throw new Error(
      `Failed to read library index "${indexPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = YAML.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid YAML in library index "${indexPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsedUnknown === null || parsedUnknown === undefined) {
    return createStarterIndex();
  }
  if (typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
    throw new Error(`Invalid library index "${indexPath}": expected a YAML mapping.`);
  }
  const parsed = parsedUnknown as Partial<Omit<LibraryIndex, "groups">> & {
    groups?: Record<string, unknown>;
  };
  const groups: Record<string, string[]> = {};
  const groupMatch: Record<string, NonNullable<LibraryIndex["groupMatch"]>[string]> = {};
  if (parsed.groups && typeof parsed.groups === "object" && !Array.isArray(parsed.groups)) {
    for (const [k, v] of Object.entries(parsed.groups as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEYS.has(k)) continue;
      if (Array.isArray(v)) {
        groups[k] = [...new Set(v.map(String))];
      } else if (v && typeof v === "object") {
        const obj = v as { skills?: unknown; match?: unknown };
        if (Array.isArray(obj.skills)) {
          groups[k] = [...new Set(obj.skills.map(String))];
          if (obj.match && typeof obj.match === "object" && !Array.isArray(obj.match)) {
            const m = obj.match as { deps?: unknown; files?: unknown };
            const deps = Array.isArray(m.deps)
              ? [
                  ...new Set(
                    m.deps
                      .filter((d): d is string => typeof d === "string")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  ),
                ]
              : [];
            const files = Array.isArray(m.files)
              ? [
                  ...new Set(
                    m.files
                      .filter((f): f is string => typeof f === "string")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  ),
                ]
              : [];
            if (deps.length > 0 || files.length > 0) {
              groupMatch[k] = {
                ...(deps.length > 0 ? { deps } : {}),
                ...(files.length > 0 ? { files } : {}),
              };
            }
          }
        }
      }
    }
  }
  const normalizedSkills: LibraryIndex["skills"] = {};
  if (parsed.skills && typeof parsed.skills === "object" && !Array.isArray(parsed.skills)) {
    for (const [k, rawEntry] of Object.entries(parsed.skills)) {
      if (FORBIDDEN_RECORD_KEYS.has(k)) continue;
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        normalizedSkills[k] = {};
        continue;
      }
      const entry = { ...rawEntry };
      if (entry.tags !== undefined) {
        if (Array.isArray(entry.tags)) {
          const clean = [
            ...new Set(
              entry.tags
                .filter((item): item is string => typeof item === "string")
                .map((s) => s.trim())
                .filter((s) => isValidTag(s)),
            ),
          ].sort();
          if (clean.length > 0) {
            entry.tags = clean;
          } else {
            delete entry.tags;
          }
        } else {
          delete entry.tags;
        }
      }
      if (entry.auditIgnore !== undefined) {
        if (Array.isArray(entry.auditIgnore)) {
          const clean = [
            ...new Set(
              entry.auditIgnore
                .filter((item): item is string => typeof item === "string")
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          ];
          if (clean.length > 0) {
            entry.auditIgnore = clean;
          } else {
            delete entry.auditIgnore;
          }
        } else {
          delete entry.auditIgnore;
        }
      }
      if (entry.doctorIgnore !== undefined) {
        if (Array.isArray(entry.doctorIgnore)) {
          const clean = [
            ...new Set(
              entry.doctorIgnore
                .filter((item): item is string => typeof item === "string")
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          ];
          if (clean.length > 0) {
            entry.doctorIgnore = clean;
          } else {
            delete entry.doctorIgnore;
          }
        } else {
          delete entry.doctorIgnore;
        }
      }
      normalizedSkills[k] = entry;
    }
  }
  return {
    global: Array.isArray(parsed.global) ? [...new Set(parsed.global.map(String))] : [],
    ...(Object.keys(groups).length > 0 ? { groups } : {}),
    ...(Object.keys(groupMatch).length > 0 ? { groupMatch } : {}),
    skills: normalizedSkills,
  };
}

export async function saveLibraryIndex(libraryPath: string, index: LibraryIndex): Promise<void> {
  await fs.mkdir(path.dirname(getLibraryIndexPath(libraryPath)), {
    recursive: true,
  });
  const sortedGroups =
    index.groups && Object.keys(index.groups).length > 0
      ? Object.fromEntries(
          Object.entries(index.groups)
            .filter(([k]) => !FORBIDDEN_RECORD_KEYS.has(k))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => {
              const sortedSkills = [...new Set(v)].sort();
              const rule =
                index.groupMatch && Object.hasOwn(index.groupMatch, k)
                  ? index.groupMatch[k]
                  : undefined;
              const deps = rule?.deps?.filter(Boolean) ?? [];
              const files = rule?.files?.filter(Boolean) ?? [];
              if (deps.length > 0 || files.length > 0) {
                return [
                  k,
                  {
                    skills: sortedSkills,
                    match: {
                      ...(deps.length > 0 ? { deps: [...new Set(deps)] } : {}),
                      ...(files.length > 0 ? { files: [...new Set(files)] } : {}),
                    },
                  },
                ];
              }
              return [k, sortedSkills];
            }),
        )
      : undefined;
  const normalized = {
    global: [...new Set(index.global)].sort(),
    ...(sortedGroups && Object.keys(sortedGroups).length > 0 ? { groups: sortedGroups } : {}),
    skills: Object.fromEntries(
      Object.entries(index.skills)
        .filter(([k]) => !FORBIDDEN_RECORD_KEYS.has(k))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, entry]) => {
          if (entry.tags) {
            const cleanTags = [
              ...new Set(entry.tags.map((t) => t.trim()).filter((t) => isValidTag(t))),
            ].sort();
            if (cleanTags.length > 0) {
              return [k, { ...entry, tags: cleanTags }];
            }
            const rest = { ...entry };
            delete rest.tags;
            return [k, rest];
          }
          return [k, entry];
        }),
    ),
  };
  await writeFileAtomic(getLibraryIndexPath(libraryPath), YAML.stringify(normalized), {
    followSymlinks: true,
  });
}

export function skipLeadingPreamble(content: string): {
  offset: number;
  error?: string;
} {
  let i = content.startsWith("\uFEFF") ? 1 : 0;
  const len = content.length;

  while (i < len) {
    // Skip whitespace and blank lines
    while (
      i < len &&
      (content[i] === " " || content[i] === "\t" || content[i] === "\r" || content[i] === "\n")
    ) {
      i++;
    }
    // Skip leading HTML comments (e.g. <!-- generated -->) before ---
    if (content.startsWith("<!--", i)) {
      const end = content.indexOf("-->", i + 4);
      if (end === -1) {
        return { offset: i, error: "Unclosed HTML comment before YAML frontmatter" };
      }
      i = end + 3;
      continue;
    }
    break;
  }

  return { offset: i };
}

export interface ParsedFrontmatter {
  name?: string;
  description?: string;
  license?: string;
  compatibility?: string;
  allowedTools?: string;
  metadata?: Record<string, string>;
  /** Any additional non-standard frontmatter keys (used by security audit to detect execution directives like `Action-Required`). */
  extraKeys?: Record<string, unknown>;
  body?: string;
  bodyChars?: number;
  bodyLines?: number;
  error?: string;
  errorCode?: "invalid-frontmatter" | "duplicate-frontmatter-key";
}

export function parseSkillFrontmatter(content: string): ParsedFrontmatter {
  const preamble = skipLeadingPreamble(content);
  if (preamble.error) {
    return { error: preamble.error, errorCode: "invalid-frontmatter" };
  }

  const start = preamble.offset;
  if (!content.startsWith("---", start)) {
    return {
      error: "Missing YAML frontmatter delimited by ---",
      errorCode: "invalid-frontmatter",
    };
  }

  let bodyStart = start + 3;
  while (content[bodyStart] === " " || content[bodyStart] === "\t") {
    bodyStart++;
  }
  if (content[bodyStart] === "\r" && content[bodyStart + 1] === "\n") {
    bodyStart += 2;
  } else if (content[bodyStart] === "\n") {
    bodyStart += 1;
  } else {
    return {
      error: "Missing YAML frontmatter delimited by ---",
      errorCode: "invalid-frontmatter",
    };
  }

  // Linear scan for closing `---` (or YAML `...`) on its own line (allowing trailing spaces/tabs)
  let cursor = bodyStart;
  let closingStart = -1;
  let afterClosing = content.length;
  while (cursor <= content.length) {
    const lineEnd = content.indexOf("\n", cursor);
    const rawLine = lineEnd === -1 ? content.slice(cursor) : content.slice(cursor, lineEnd);
    const line = (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine).replace(/[ \t]+$/, "");
    if (line === "---" || line === "...") {
      closingStart = cursor;
      afterClosing = lineEnd === -1 ? content.length : lineEnd + 1;
      break;
    }
    if (lineEnd === -1) break;
    cursor = lineEnd + 1;
  }

  if (closingStart === -1) {
    return {
      error: "Missing YAML frontmatter delimited by ---",
      errorCode: "invalid-frontmatter",
    };
  }

  const yamlBlock = content.slice(bodyStart, closingStart);
  const body = content.slice(afterClosing).trim();
  const bodyChars = body.length;
  const bodyLines = body.length > 0 ? body.split(/\r?\n/).length : 0;

  try {
    const doc = YAML.parseDocument(yamlBlock, {
      strict: true,
      uniqueKeys: true,
    });
    if (doc.errors.length > 0) {
      const firstErr = doc.errors[0]!;
      const msg = firstErr.message.split("\n")[0] ?? firstErr.message;
      const isDuplicate = /map keys must be unique|duplicate/i.test(msg);
      return {
        error: `Invalid YAML frontmatter: ${msg}`,
        errorCode: isDuplicate ? "duplicate-frontmatter-key" : "invalid-frontmatter",
      };
    }

    const data = doc.toJS() as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return {
        error: "Frontmatter must be a YAML mapping",
        errorCode: "invalid-frontmatter",
      };
    }

    let metadata: Record<string, string> | undefined;
    if (data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)) {
      const entries = Object.entries(data.metadata as Record<string, unknown>).filter(
        ([k, v]) => !FORBIDDEN_RECORD_KEYS.has(k) && v !== null && v !== undefined,
      );
      if (entries.length > 0) {
        metadata = Object.fromEntries(entries.map(([k, v]) => [k, String(v)]));
      }
    }

    const rawAllowedTools = data["allowed-tools"];
    const allowedTools =
      typeof rawAllowedTools === "string"
        ? rawAllowedTools.trim()
        : Array.isArray(rawAllowedTools)
          ? rawAllowedTools.map(String).join(" ").trim()
          : undefined;

    const STANDARD_FRONTMATTER_KEYS = new Set([
      "name",
      "description",
      "license",
      "compatibility",
      "allowed-tools",
      "metadata",
    ]);
    const extraEntries = Object.entries(data).filter(
      ([k]) => !STANDARD_FRONTMATTER_KEYS.has(k) && !FORBIDDEN_RECORD_KEYS.has(k),
    );
    const extraKeys = extraEntries.length > 0 ? Object.fromEntries(extraEntries) : undefined;

    return {
      name: typeof data.name === "string" ? data.name.trim() : undefined,
      description: typeof data.description === "string" ? data.description.trim() : undefined,
      license: typeof data.license === "string" ? data.license.trim() : undefined,
      compatibility: typeof data.compatibility === "string" ? data.compatibility.trim() : undefined,
      allowedTools: allowedTools || undefined,
      metadata,
      ...(extraKeys ? { extraKeys } : {}),
      body,
      bodyChars,
      bodyLines,
    };
  } catch (err) {
    return {
      error: `Invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      errorCode: "invalid-frontmatter",
    };
  }
}

async function dirExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Linear-time strip of fenced code blocks (``` / ~~~) and inline code spans
 * so example links inside code do not trigger broken-link warnings and
 * unclosed fences cannot cause quadratic regex backtracking.
 */
function stripCodeFromMarkdown(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!fenceChar) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (openMatch?.[1]) {
        const marker = openMatch[1];
        const info = trimmed.slice(marker.length);
        // CommonMark: backtick fence info strings cannot contain backticks (avoids ```inline```)
        if (marker[0] === "~" || !info.includes("`")) {
          fenceChar = marker[0] as "`" | "~";
          fenceLen = marker.length;
          continue;
        }
      }
      // Strip double- and single-backtick inline code spans linearly
      out.push(line.replace(/``(?:[^`\n]|`(?!`))+``|`[^`\n]+`/g, ""));
    } else {
      const closeRe =
        fenceChar === "`"
          ? new RegExp(`^\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^~{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  return out.join("\n");
}

function extractRelativeMarkdownLinks(body: string): string[] {
  const cleaned = stripCodeFromMarkdown(body);
  const links: string[] = [];
  const seen = new Set<string>();
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(cleaned)) !== null) {
    const rawTarget = (match[1] ?? "").replace(/^<|>$/g, "").trim();
    if (!rawTarget) continue;
    if (
      rawTarget.startsWith("#") ||
      rawTarget.startsWith("/") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)
    ) {
      continue;
    }
    const withoutQuery = rawTarget.split(/[?#]/, 1)[0]?.trim() ?? "";
    if (!withoutQuery) continue;
    let decoded = withoutQuery;
    try {
      decoded = decodeURIComponent(withoutQuery);
    } catch {
      // keep raw if invalid percent-encoding
    }
    if (seen.has(decoded)) continue;
    seen.add(decoded);
    links.push(decoded);
  }
  return links;
}

async function checkScriptPermissions(
  scriptsDir: string,
  issues: SkillValidationIssue[],
): Promise<void> {
  if (process.platform === "win32") return;
  let entries;
  try {
    const dirStat = await fs.lstat(scriptsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    entries = await fs.readdir(scriptsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(scriptsDir, entry.name);
    try {
      const stat = await fs.stat(fullPath);
      if ((stat.mode & 0o111) !== 0) continue;
      const isShellExt = /\.(?:sh|bash|zsh)$/i.test(entry.name);
      let hasShebang = false;
      if (!isShellExt) {
        const fh = await fs.open(fullPath, "r");
        try {
          const buf = Buffer.alloc(4);
          const { bytesRead } = await fh.read(buf, 0, 4, 0);
          hasShebang = bytesRead >= 2 && buf.toString("utf8", 0, 2) === "#!";
        } finally {
          await fh.close();
        }
      }
      if (isShellExt || hasShebang) {
        issues.push({
          code: "script-not-executable",
          message: `Script "scripts/${entry.name}" is not executable (run \`chmod +x scripts/${entry.name}\`).`,
          relPath: `scripts/${entry.name}`,
        });
      }
    } catch {
      // ignore unreadable script
    }
  }
}

export async function inspectSkillDir(skillDir: string): Promise<SkillInfo> {
  const folderName = path.basename(skillDir);
  const skillMdPath = path.join(skillDir, "SKILL.md");
  const issues: SkillValidationIssue[] = [];

  if (!KEBAB_CASE_RE.test(folderName)) {
    issues.push({
      code: "invalid-name-format",
      message: `Folder name "${folderName}" must be kebab-case (lowercase letters, digits, hyphens).`,
    });
  }
  if (folderName.length > MAX_SKILL_NAME_LENGTH) {
    issues.push({
      code: "name-too-long",
      message: `Folder name "${folderName}" exceeds ${MAX_SKILL_NAME_LENGTH} characters (${folderName.length}).`,
    });
  }

  const [hasScripts, hasReferences, hasAssets, loadedEvals] = await Promise.all([
    dirExists(path.join(skillDir, "scripts")),
    dirExists(path.join(skillDir, "references")),
    dirExists(path.join(skillDir, "assets")),
    loadSkillEvals(skillDir),
  ]);
  const hasEvals = Boolean(loadedEvals.filePath);
  for (const evalErr of loadedEvals.errors) {
    issues.push({
      code: "invalid-evals-yaml",
      message: evalErr,
    });
  }

  let content: string;
  let skillMdFh: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const lstat = await fs.lstat(skillMdPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error("Refusing to read symlinked or non-regular SKILL.md");
    }
    const [realSkillDir, realSkillMd] = await Promise.all([
      fs.realpath(skillDir),
      fs.realpath(skillMdPath),
    ]);
    if (!isPathInside(realSkillMd, realSkillDir)) {
      throw new Error("SKILL.md resolves outside skill directory");
    }
    const openFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    skillMdFh = await fs.open(realSkillMd, openFlags);
    const st = await skillMdFh.stat();
    if (!st.isFile() || st.size > 2 * 1024 * 1024) {
      throw new Error("SKILL.md is not a regular file or exceeds 2 MiB limit");
    }
    const buf = await skillMdFh.readFile();
    if (buf.length > 2 * 1024 * 1024) {
      throw new Error("SKILL.md exceeds 2 MiB limit");
    }
    content = buf.toString("utf8");
  } catch {
    issues.push({
      code: "missing-skill-md",
      message: `Missing SKILL.md in ${skillDir}.`,
    });
    return {
      name: folderName,
      dirPath: skillDir,
      skillMdPath,
      hasScripts,
      hasReferences,
      hasAssets,
      hasEvals,
      issues,
    };
  } finally {
    await skillMdFh?.close().catch(() => {});
  }

  const parsed = parseSkillFrontmatter(content);
  if (parsed.error) {
    issues.push({
      code: parsed.errorCode ?? "invalid-frontmatter",
      message: parsed.error,
    });
  } else {
    if (!parsed.name) {
      issues.push({
        code: "missing-name",
        message: "SKILL.md frontmatter is missing a `name` field.",
      });
    } else {
      if (!KEBAB_CASE_RE.test(parsed.name)) {
        issues.push({
          code: "invalid-name-format",
          message: `Frontmatter name "${parsed.name}" must be kebab-case.`,
        });
      }
      if (parsed.name.length > MAX_SKILL_NAME_LENGTH) {
        issues.push({
          code: "name-too-long",
          message: `Frontmatter name "${parsed.name}" exceeds the agentskills.io limit of ${MAX_SKILL_NAME_LENGTH} characters (${parsed.name.length}).`,
        });
      }
      if (parsed.name !== folderName) {
        issues.push({
          code: "name-mismatch",
          message: `Folder name "${folderName}" does not match frontmatter name "${parsed.name}" (Raycast will ignore it).`,
        });
      }
    }

    if (!parsed.description) {
      issues.push({
        code: "missing-description",
        message: "SKILL.md frontmatter is missing a `description` field.",
      });
    } else {
      if (parsed.description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
        issues.push({
          code: "description-too-long",
          message: `Frontmatter description exceeds the agentskills.io limit of ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${parsed.description.length}).`,
        });
      } else if (parsed.description.length < MIN_SKILL_DESCRIPTION_LENGTH) {
        issues.push({
          code: "description-too-short",
          message: `Frontmatter description is too short (${parsed.description.length} chars; aim for specific triggers and keywords).`,
        });
      }
      if (FIRST_OR_SECOND_PERSON_RE.test(parsed.description)) {
        issues.push({
          code: "description-person-style",
          message: `Frontmatter description uses 1st/2nd person ("I"/"You"). Write in third person (e.g. "Generates ... Use when ...").`,
        });
      }
    }

    // Progressive disclosure: warn on bloated SKILL.md bodies
    const bLines = parsed.bodyLines ?? 0;
    const bTokens = estimateTokens(parsed.bodyChars ?? 0);
    if (bLines > RECOMMENDED_MAX_SKILL_BODY_LINES || bTokens > RECOMMENDED_MAX_SKILL_BODY_TOKENS) {
      issues.push({
        code: "skill-body-too-large",
        message: `SKILL.md body is heavy (${bLines} lines, ~${bTokens} tokens; recommended <= ${RECOMMENDED_MAX_SKILL_BODY_LINES} lines / ${RECOMMENDED_MAX_SKILL_BODY_TOKENS} tokens). Offload deep docs to references/.`,
      });
    }

    // Validate relative links in markdown body
    if (parsed.body) {
      const resolvedSkillDir = path.resolve(skillDir);
      const realSkillDir = await fs.realpath(resolvedSkillDir).catch(() => resolvedSkillDir);
      for (const relTarget of extractRelativeMarkdownLinks(parsed.body)) {
        const resolvedTarget = path.resolve(resolvedSkillDir, relTarget);
        if (
          !pathsEqual(resolvedTarget, resolvedSkillDir) &&
          !isPathInside(resolvedTarget, resolvedSkillDir)
        ) {
          issues.push({
            code: "path-traversal-link",
            message: `Relative link "${relTarget}" escapes the skill directory.`,
          });
          continue;
        }
        try {
          await fs.access(resolvedTarget);
          const realTarget = await fs.realpath(resolvedTarget);
          if (!pathsEqual(realTarget, realSkillDir) && !isPathInside(realTarget, realSkillDir)) {
            issues.push({
              code: "path-traversal-link",
              message: `Relative link "${relTarget}" resolves via symlink outside the skill directory.`,
            });
          }
        } catch {
          issues.push({
            code: "broken-reference-link",
            message: `Broken relative link in SKILL.md: "${relTarget}" does not exist.`,
          });
        }
      }
    }
  }

  if (hasScripts) {
    await checkScriptPermissions(path.join(skillDir, "scripts"), issues);
  }

  const descriptionChars = parsed.description?.length ?? 0;
  const bodyChars = parsed.bodyChars ?? 0;
  const bodyLines = parsed.bodyLines ?? 0;

  return {
    name: folderName,
    dirPath: skillDir,
    skillMdPath,
    frontmatterName: parsed.name,
    description: parsed.description,
    license: parsed.license,
    compatibility: parsed.compatibility,
    allowedTools: parsed.allowedTools,
    metadata: parsed.metadata,
    descriptionChars,
    bodyChars,
    bodyLines,
    estimatedTokens: estimateTokens(content.length),
    hasScripts,
    hasReferences,
    hasAssets,
    hasEvals,
    issues,
  };
}

export async function resolveSkillSourceDir(
  config: Pick<AppConfig, "libraryPath" | "privateLibraryPath" | "extraLibraries">,
  skillName: string,
): Promise<{
  dir: string;
  isPrivate: boolean;
  isReadOnly?: boolean;
  sourceLibrary?: string;
} | null> {
  if (!isSafeSkillSegment(skillName)) return null;
  const privateLibraryDir = getPrivateLibraryPath(config);
  const privateDir = resolveSafeChildPath(privateLibraryDir, skillName);
  try {
    const stat = await fs.stat(privateDir);
    if (stat.isDirectory()) {
      return { dir: privateDir, isPrivate: true, isReadOnly: false };
    }
  } catch {
    // not in private library
  }

  const realPrivateDir = await fs.realpath(privateLibraryDir).catch(() => null);
  const resolvesInsidePrivate = async (candidateDir: string): Promise<boolean> => {
    if (!realPrivateDir) return false;
    const realCandidate = await fs.realpath(candidateDir).catch(() => null);
    if (!realCandidate) return false;
    return pathsEqual(realCandidate, realPrivateDir) || isPathInside(realCandidate, realPrivateDir);
  };

  const publicDir = resolveSafeChildPath(getLibrarySkillsDir(config.libraryPath), skillName);
  try {
    const stat = await fs.stat(publicDir);
    if (stat.isDirectory()) {
      const isPriv = await resolvesInsidePrivate(publicDir);
      return { dir: publicDir, isPrivate: isPriv, isReadOnly: false };
    }
  } catch {
    // not in public library
  }

  // Deterministic ordered secondary/team read-only overlay libraries
  for (const extraLib of config.extraLibraries ?? []) {
    const extraDir = resolveSafeChildPath(getLibrarySkillsDir(extraLib), skillName);
    try {
      const stat = await fs.stat(extraDir);
      if (stat.isDirectory()) {
        const isPriv = await resolvesInsidePrivate(extraDir);
        return {
          dir: extraDir,
          isPrivate: isPriv,
          isReadOnly: true,
          sourceLibrary: extraLib,
        };
      }
    } catch {
      // not in this overlay library
    }
  }

  return null;
}

export async function listLibrarySkills(
  libraryPath: string,
  privateLibraryPath?: string,
  extraLibraries?: string[],
): Promise<SkillInfo[]> {
  const skillsDir = getLibrarySkillsDir(libraryPath);
  const privateDir = privateLibraryPath
    ? expandHome(privateLibraryPath)
    : getDefaultPrivateLibraryPath(libraryPath);

  const byName = new Map<string, SkillInfo>();

  const realPrivateDir = await fs.realpath(privateDir).catch(() => null);

  const scanRoot = async (
    root: string,
    opts: { isPrivate: boolean; isReadOnly?: boolean; sourceLibrary?: string },
  ): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return;
    }

    const candidates = entries.filter(
      (entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
    );

    const inspected = await Promise.all(
      candidates.map(async (entry) => {
        const fullPath = path.join(root, entry.name);
        try {
          const stat = await fs.stat(fullPath);
          if (!stat.isDirectory()) return null;
        } catch {
          return null;
        }
        const info = await inspectSkillDir(fullPath);
        if (opts.isPrivate) {
          info.isPrivate = true;
        } else if (realPrivateDir) {
          try {
            const realEntry = await fs.realpath(fullPath);
            if (pathsEqual(realEntry, realPrivateDir) || isPathInside(realEntry, realPrivateDir)) {
              info.isPrivate = true;
            }
          } catch {
            // ignore broken symlink
          }
        }
        if (opts.isReadOnly) {
          info.isReadOnly = true;
        }
        if (opts.sourceLibrary) {
          info.sourceLibrary = opts.sourceLibrary;
        }
        return info;
      }),
    );

    for (const info of inspected) {
      if (!info) continue;
      // Strict precedence: private > primary > extraLibraries (in configured order)
      if (!byName.has(info.name)) {
        byName.set(info.name, info);
      }
    }
  };

  // Scan in strict precedence order: private -> primary -> extraLibraries
  await scanRoot(privateDir, { isPrivate: true, isReadOnly: false });
  await scanRoot(skillsDir, { isPrivate: false, isReadOnly: false });
  for (const extraLib of extraLibraries ?? []) {
    await scanRoot(getLibrarySkillsDir(extraLib), {
      isPrivate: false,
      isReadOnly: true,
      sourceLibrary: extraLib,
    });
  }

  // Also honor `private: true` metadata from primary index.yaml (never downgrades read-only overlays into private)
  const index = await loadLibraryIndex(libraryPath);
  for (const [name, info] of byName) {
    if (!info.isReadOnly && index.skills[name]?.private) {
      info.isPrivate = true;
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const MAX_HASH_DEPTH = 15;
const MAX_HASH_FILES = 2000;
const MAX_HASH_TOTAL_BYTES = 100 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

export async function computeDirHash(dirPath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  let filesHashed = 0;
  let bytesHashed = 0;

  async function walk(currentDir: string, relBase: string, depth: number): Promise<void> {
    if (
      depth > MAX_HASH_DEPTH ||
      filesHashed >= MAX_HASH_FILES ||
      bytesHashed >= MAX_HASH_TOTAL_BYTES
    ) {
      hash.update(`truncated:${relBase}\n`);
      return;
    }
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    // Deterministic code-unit ordering across OS locales
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (filesHashed >= MAX_HASH_FILES || bytesHashed >= MAX_HASH_TOTAL_BYTES) {
        hash.update(`truncated:${relBase}\n`);
        break;
      }
      if (entry.name === ".DS_Store") continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        hash.update(`dir:${relPath}\n`);
        await walk(fullPath, relPath, depth + 1);
      } else if (entry.isFile()) {
        filesHashed++;
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        let fh;
        try {
          fh = await fs.open(fullPath, flags);
          const stat = await fh.stat();
          if (!stat.isFile()) continue;
          let modeSuffix = "";
          if (process.platform !== "win32" && (stat.mode & 0o111) !== 0) {
            modeSuffix = ":x";
          }
          hash.update(`file:${relPath}${modeSuffix}\n`);

          const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
          let pos = 0;
          while (bytesHashed < MAX_HASH_TOTAL_BYTES) {
            const remaining = MAX_HASH_TOTAL_BYTES - bytesHashed;
            const toRead = Math.min(HASH_CHUNK_BYTES, remaining);
            const { bytesRead } = await fh.read(buf, 0, toRead, pos);
            if (bytesRead <= 0) break;
            hash.update(buf.subarray(0, bytesRead));
            pos += bytesRead;
            bytesHashed += bytesRead;
          }
          if (pos < stat.size) {
            hash.update(`:capped:${stat.size}`);
          }
          hash.update("\n");
        } catch {
          // ignore disappeared or symlink-swapped file
        } finally {
          await fh?.close().catch(() => {});
        }
      }
    }
  }

  await walk(dirPath, "", 0);
  return hash.digest("hex").slice(0, 16);
}

/**
 * Atomically copy a skill directory into `destDir`, dereferencing a symlinked
 * root while stripping any nested symlinks, refusing self/descendant copies
 * (including through symlinked parent directories), and preserving the previous
 * destination if copying fails.
 */
export async function copySkillDir(sourceDir: string, destDir: string): Promise<string> {
  const realSource = await fs.realpath(sourceDir);
  const srcStat = await fs.stat(realSource);
  if (!srcStat.isDirectory()) {
    throw new Error(`Source skill path "${sourceDir}" is not a directory.`);
  }

  const resolvedDest = path.resolve(destDir);
  const parentReal = await resolvePathThroughExistingAncestor(path.dirname(resolvedDest));
  const destViaRealParent = path.join(parentReal, path.basename(resolvedDest));
  let destRealOrResolved = destViaRealParent;
  let destExists = false;
  let destIsSymlink = false;
  try {
    const destLstat = await fs.lstat(resolvedDest);
    destExists = true;
    destIsSymlink = destLstat.isSymbolicLink();
    // Only compare realpath when dest is NOT a symlink (replacing a symlink pointing
    // to sourceDir with a real copy renames the symlink itself without touching sourceDir).
    if (!destIsSymlink) {
      try {
        destRealOrResolved = await fs.realpath(resolvedDest);
      } catch {
        destRealOrResolved = destViaRealParent;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (
    pathsEqual(realSource, resolvedDest) ||
    pathsEqual(realSource, parentReal) ||
    isPathInside(parentReal, realSource) ||
    (!destIsSymlink &&
      (pathsEqual(realSource, destRealOrResolved) ||
        isPathInside(realSource, destRealOrResolved) ||
        isPathInside(destRealOrResolved, realSource))) ||
    isPathInside(realSource, resolvedDest) ||
    isPathInside(resolvedDest, realSource)
  ) {
    throw new Error(
      `Refusing to copy skill directory onto itself or a nested path ("${sourceDir}" -> "${destDir}").`,
    );
  }

  const parentDir = path.dirname(resolvedDest);
  await fs.mkdir(parentDir, { recursive: true });

  const nonce = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpDir = path.join(parentDir, `.${path.basename(resolvedDest)}.skillctl-tmp-${nonce}`);
  const bakDir = path.join(parentDir, `.${path.basename(resolvedDest)}.skillctl-bak-${nonce}`);

  try {
    await fs.cp(realSource, tmpDir, {
      recursive: true,
      filter: async (src) => {
        if (pathsEqual(src, realSource)) return true;
        const stat = await fs.lstat(src);
        return stat.isFile() || stat.isDirectory();
      },
    });
    const hash = await computeDirHash(tmpDir);

    if (destExists) {
      await fs.rename(resolvedDest, bakDir);
      try {
        await fs.rename(tmpDir, resolvedDest);
      } catch (swapErr) {
        await fs.rename(bakDir, resolvedDest).catch(() => {});
        throw swapErr;
      }
      await fs.rm(bakDir, { recursive: true, force: true }).catch(() => {});
    } else {
      await fs.rename(tmpDir, resolvedDest);
    }

    return hash;
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export interface UnmanagedProjectSkill {
  name: string;
  sourcePath: string;
  relativeSource: string;
  info: SkillInfo;
}

async function listLibrarySkillNamesFast(
  libraryPath: string,
  privateLibraryPath?: string,
  extraLibraries?: string[],
): Promise<Set<string>> {
  const names = new Set<string>();
  const roots = [
    getLibrarySkillsDir(libraryPath),
    privateLibraryPath ? expandHome(privateLibraryPath) : getDefaultPrivateLibraryPath(libraryPath),
    ...(extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib)),
  ];
  for (const root of roots) {
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      names.add(entry.name);
    }
  }
  return names;
}

export async function discoverProjectUnmanagedSkills(
  projectDir: string,
  libraryPath: string,
  privateLibraryPath?: string,
  extraLibraries?: string[],
): Promise<UnmanagedProjectSkill[]> {
  const libraryNames = await listLibrarySkillNamesFast(
    libraryPath,
    privateLibraryPath,
    extraLibraries,
  );
  const managedRoots = [
    path.resolve(getLibrarySkillsDir(libraryPath)),
    path.resolve(
      privateLibraryPath
        ? expandHome(privateLibraryPath)
        : getDefaultPrivateLibraryPath(libraryPath),
    ),
    ...(extraLibraries ?? []).map((lib) => path.resolve(getLibrarySkillsDir(lib))),
    path.resolve(getProjectTempSkillsDir(projectDir)),
    path.resolve(path.join(projectDir, "node_modules")),
  ];
  const canonicalManagedRoots = await Promise.all(
    managedRoots.map((root) => resolvePathThroughExistingAncestor(root)),
  );

  const scanDirs = [
    getProjectAgentsSkillsDir(projectDir),
    getProjectClaudeSkillsDir(projectDir),
    getProjectCursorSkillsDir(projectDir),
  ];

  const found = new Map<string, UnmanagedProjectSkill>();

  for (const dir of scanDirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);

      try {
        const lstat = await fs.lstat(fullPath);
        if (lstat.isSymbolicLink()) {
          const rawTarget = await fs.readlink(fullPath);
          const resolved = path.resolve(path.dirname(fullPath), rawTarget);
          if (
            managedRoots.some((root) => pathsEqual(resolved, root) || isPathInside(resolved, root))
          ) {
            continue;
          }
          const canonResolved = await resolvePathThroughExistingAncestor(resolved);
          if (
            canonicalManagedRoots.some(
              (root) => pathsEqual(canonResolved, root) || isPathInside(canonResolved, root),
            )
          ) {
            continue;
          }
        }
        const stat = await fs.stat(fullPath);
        if (!stat.isDirectory()) continue;
        await fs.access(path.join(fullPath, "SKILL.md"));
      } catch {
        continue;
      }

      const info = await inspectSkillDir(fullPath);
      const skillName = info.frontmatterName || info.name;
      if (!isSafeSkillSegment(skillName) || libraryNames.has(skillName) || found.has(skillName)) {
        continue;
      }

      found.set(skillName, {
        name: skillName,
        sourcePath: fullPath,
        relativeSource: path.relative(projectDir, fullPath),
        info,
      });
    }
  }

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface GlobalUnmanagedSkill {
  name: string;
  sourcePath: string;
  agentLabel: string;
}

/**
 * Scan global agent skill directories (`~/.agents/skills`, `~/.claude/skills`,
 * `~/.cursor/skills`, `~/.codex/skills`, `~/.gemini/config/skills`, plus optional
 * `extraGlobalDirs`) for skills that are NOT symlinks managed by the central library.
 */
export async function discoverGlobalUnmanagedSkills(
  libraryPath: string,
  privateLibraryPath?: string,
  extraGlobalDirs?: string[],
): Promise<GlobalUnmanagedSkill[]> {
  const managedRoots = [
    path.resolve(getLibrarySkillsDir(libraryPath)),
    path.resolve(privateLibraryPath ?? getDefaultPrivateLibraryPath(libraryPath)),
  ];
  const canonicalManagedRoots = await Promise.all(
    managedRoots.map((root) => resolvePathThroughExistingAncestor(root)),
  );

  const scanEntries: Array<{ dir: string; label: string }> = [
    { dir: getGlobalAgentsSkillsDir(), label: "~/.agents/skills" },
    { dir: getGlobalClaudeSkillsDir(), label: "~/.claude/skills" },
    { dir: getGlobalCursorSkillsDir(), label: "~/.cursor/skills" },
    { dir: getGlobalCodexSkillsDir(), label: "~/.codex/skills" },
    { dir: getGlobalAntigravitySkillsDir(), label: "~/.gemini/config/skills" },
  ];
  const seenDirs = new Set(scanEntries.map((e) => normalizePathForCompare(e.dir)));
  for (const extra of extraGlobalDirs ?? []) {
    if (!extra.trim()) continue;
    const resolved = path.resolve(expandHome(extra.trim()));
    const norm = normalizePathForCompare(resolved);
    if (!seenDirs.has(norm)) {
      seenDirs.add(norm);
      scanEntries.push({ dir: resolved, label: extra.trim() });
    }
  }

  const found: GlobalUnmanagedSkill[] = [];
  const seenPaths = new Set<string>();

  for (const { dir, label } of scanEntries) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const lstat = await fs.lstat(fullPath);
        if (lstat.isSymbolicLink()) {
          const rawTarget = await fs.readlink(fullPath);
          const resolved = path.resolve(path.dirname(fullPath), rawTarget);
          if (
            managedRoots.some((root) => pathsEqual(resolved, root) || isPathInside(resolved, root))
          ) {
            continue;
          }
          const canonResolved = await resolvePathThroughExistingAncestor(resolved);
          if (
            canonicalManagedRoots.some(
              (root) => pathsEqual(canonResolved, root) || isPathInside(canonResolved, root),
            )
          ) {
            continue;
          }
        }
        const stat = await fs.stat(fullPath);
        if (!stat.isDirectory()) continue;
        await fs.access(path.join(fullPath, "SKILL.md"));
        const realFull = await fs.realpath(fullPath).catch(() => fullPath);
        const normFull = normalizePathForCompare(realFull);
        if (seenPaths.has(normFull)) continue;
        seenPaths.add(normFull);

        const info = await inspectSkillDir(fullPath);
        const skillName = info.frontmatterName || info.name;
        if (!isSafeSkillSegment(skillName)) continue;
        found.push({
          name: skillName,
          sourcePath: fullPath,
          agentLabel: label,
        });
      } catch {
        continue;
      }
    }
  }

  return found.sort(
    (a, b) => a.name.localeCompare(b.name) || a.agentLabel.localeCompare(b.agentLabel),
  );
}

/**
 * Refresh the recorded `hash` in `index.yaml` after a legitimate library mutation
 * (edit, promote, split, doctor --fix, extract --overwrite, migrate --overwrite)
 * so post-install tamper detection never false-positives on intentional user edits.
 */
export async function refreshRecordedSkillHash(
  libraryPath: string,
  skillName: string,
  skillDir: string,
  options: { onlyIfTracked?: boolean } = {},
): Promise<string | undefined> {
  const index = await loadLibraryIndex(libraryPath);
  const existing = index.skills[skillName];
  if (options.onlyIfTracked && !existing?.hash) {
    return undefined;
  }
  const nextHash = await computeDirHash(skillDir);
  if (existing?.hash === nextHash) {
    return nextHash;
  }
  index.skills[skillName] = {
    ...(existing ?? {}),
    hash: nextHash,
    updatedAt: new Date().toISOString(),
  };
  await saveLibraryIndex(libraryPath, index);
  return nextHash;
}

export async function importSkillDirToLibrary(
  sourceDir: string,
  libraryPath: string,
  skillName: string,
): Promise<string> {
  await ensureLibraryScaffold(libraryPath);
  const destDir = resolveSafeChildPath(getLibrarySkillsDir(libraryPath), skillName);
  await copySkillDir(sourceDir, destDir);
  return destDir;
}
