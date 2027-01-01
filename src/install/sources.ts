import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  expandHome,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  redactUrlCredentials,
} from "../paths.js";
import { sanitizeTerminalText } from "../ui.js";

const execFileAsync = promisify(execFile);

/**
 * Defense-in-depth git config flags for cloning untrusted remote/local repositories:
 * disables hooks, fsmonitor, and recursive submodules during clone.
 */
export const SAFE_GIT_CLONE_PREFIX = [
  "-c",
  process.platform === "win32" ? "core.hooksPath=NUL" : "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
] as const;

const DEFAULT_SKIP_DIRS = new Set([
  "deprecated",
  "in-progress",
  "template",
  "templates",
  "node_modules",
]);

/**
 * Linear-time case-insensitive glob matcher supporting `*` and `?`
 * without regex backtracking (ReDoS-safe).
 */
export function matchesGlobPattern(value: string, pattern: string): boolean {
  const s = value.toLowerCase();
  const p = pattern.toLowerCase();
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") {
    pi++;
  }
  return pi === p.length;
}

export interface RepoPluginInfo {
  name: string;
  description?: string;
  skillDirs: string[];
}

export async function getGitHeadSha(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function findSkillDirsRecursive(
  rootDir: string,
  opts: { maxDepth?: number; includeDeprecated?: boolean } = {},
): Promise<string[]> {
  const maxDepth = opts.maxDepth ?? 5;
  const includeDeprecated = opts.includeDeprecated ?? false;
  const resolvedRoot = path.resolve(rootDir);
  const startDir = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
  const found: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    try {
      await fs.access(path.join(dir, "SKILL.md"));
      found.push(dir);
      return;
    } catch {
      // keep searching
    }

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!includeDeprecated && DEFAULT_SKIP_DIRS.has(entry.name.toLowerCase())) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  await walk(startDir, 0);
  return found.sort();
}

export async function discoverRepoPlugins(
  rootDir: string,
  includeDeprecated = false,
): Promise<RepoPluginInfo[]> {
  const resolvedRoot = path.resolve(rootDir);
  const plugins: RepoPluginInfo[] = [];

  // 1. .claude-plugin/marketplace.json (Anthropic, Emil Kowalski, Matt Pocock, etc.)
  const marketplacePath = path.join(resolvedRoot, ".claude-plugin", "marketplace.json");
  try {
    const raw = await fs.readFile(marketplacePath, "utf8");
    const parsed = JSON.parse(raw) as {
      plugins?: Array<{
        name?: unknown;
        description?: unknown;
        source?: unknown;
        skills?: unknown;
      }>;
    };
    if (Array.isArray(parsed.plugins)) {
      const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
      for (const entry of parsed.plugins) {
        if (typeof entry.name !== "string" || !entry.name.trim()) continue;
        const pluginName = entry.name.trim();
        const desc = typeof entry.description === "string" ? entry.description.trim() : undefined;
        let skillDirs: string[] = [];

        if (Array.isArray(entry.skills) && entry.skills.length > 0) {
          for (const rel of entry.skills) {
            if (typeof rel !== "string") continue;
            const candidate = path.resolve(resolvedRoot, rel);
            if (!pathsEqual(candidate, resolvedRoot) && !isPathInside(candidate, resolvedRoot)) {
              continue;
            }
            try {
              const realCandidate = await fs.realpath(candidate);
              if (!pathsEqual(realCandidate, realRoot) && !isPathInside(realCandidate, realRoot)) {
                continue;
              }
              await fs.access(path.join(realCandidate, "SKILL.md"));
              skillDirs.push(realCandidate);
            } catch {
              // skip missing listed paths
            }
          }
        } else {
          const srcBase =
            typeof entry.source === "string"
              ? path.resolve(resolvedRoot, entry.source)
              : resolvedRoot;
          if (pathsEqual(srcBase, resolvedRoot) || isPathInside(srcBase, resolvedRoot)) {
            try {
              const realSrcBase = await fs.realpath(srcBase);
              if (pathsEqual(realSrcBase, realRoot) || isPathInside(realSrcBase, realRoot)) {
                skillDirs = await findSkillDirsRecursive(realSrcBase, {
                  includeDeprecated,
                });
              }
            } catch {
              // skip unreadable source
            }
          }
        }

        if (skillDirs.length > 0) {
          plugins.push({
            name: pluginName,
            description: desc,
            skillDirs: [...new Set(skillDirs)].sort(),
          });
        }
      }
    }
  } catch {
    // No marketplace.json or invalid JSON
  }

  // 2. plugin.json / .cursor-plugin/plugin.json (Cursor plugins, single-plugin repos)
  if (plugins.length === 0) {
    for (const rel of [
      "plugin.json",
      path.join(".cursor-plugin", "plugin.json"),
      path.join(".claude-plugin", "plugin.json"),
    ]) {
      try {
        const raw = await fs.readFile(path.join(resolvedRoot, rel), "utf8");
        const parsed = JSON.parse(raw) as {
          name?: unknown;
          description?: unknown;
        };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          const skillDirs = await findSkillDirsRecursive(resolvedRoot, {
            includeDeprecated,
          });
          if (skillDirs.length > 0) {
            plugins.push({
              name: parsed.name.trim(),
              description:
                typeof parsed.description === "string" ? parsed.description.trim() : undefined,
              skillDirs,
            });
          }
          break;
        }
      } catch {
        // try next
      }
    }
  }

  return plugins;
}

export interface ParsedGitSource {
  repoUrl: string;
  branch?: string;
  subpath?: string;
  /** Extracted skill name when source is a skills.sh/<owner>/<repo>/<skill> URL. */
  skillHint?: string;
  /** Canonical source identifier (e.g. owner/repo) for index/manifest recording. */
  canonicalSource?: string;
}

const GITHUB_OWNER_REPO_SHORTHAND_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@-]+$/;

export function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (trimmed.startsWith("-") || trimmed.includes("..")) return false;
  return SAFE_GIT_REF_RE.test(trimmed);
}

export function formatInvalidSourceHint(
  source: string,
  command: "install" | "try",
  skillArgs?: string[],
): string {
  const cleanSource = sanitizeTerminalText(redactUrlCredentials(source));
  if (/^https?:\/\/(?:www\.)?skills\.sh(?:\/|$)/i.test(source.trim())) {
    const repoLikeSkill = skillArgs
      ?.flatMap((s) => s.split(","))
      .map((s) => s.trim())
      .find((s) => GITHUB_OWNER_REPO_SHORTHAND_RE.test(s));
    if (repoLikeSkill) {
      return `"${cleanSource}" is the skills.sh registry, not a git repository. Pass the GitHub repository as <source> instead:\n  skillctl ${command} ${sanitizeTerminalText(repoLikeSkill)}`;
    }
    return `"${cleanSource}" is the skills.sh registry, not a git repository.\n  Pass <owner/repo> (e.g. \`skillctl ${command} owner/repo --skill <name>\`), a full skill URL (\`https://skills.sh/<owner>/<repo>/<skill>\`), or search interactively with \`skillctl find <query> --${command}\`.`;
  }
  return command === "install"
    ? `Source "${cleanSource}" is neither an existing local path, npm package (@scope/pkg or npm:<pkg>), nor a valid git URL / owner/repo.`
    : `Source "${cleanSource}" is neither an existing local path nor a valid GitHub/git source (expected <owner/repo>, git URL, or https://skills.sh/<owner>/<repo>/<skill>).`;
}

function isSafeBrowserSubpath(rawSubpath: string | undefined): boolean {
  if (!rawSubpath) return true;
  if (rawSubpath.includes("\\") || rawSubpath.includes("\0")) return false;
  for (const seg of rawSubpath.split("/")) {
    if (seg === "..") return false;
    try {
      const decoded = decodeURIComponent(seg);
      if (
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("\0")
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function parseGitSource(source: string): ParsedGitSource | null {
  // skills.sh skill page URL: https://skills.sh/<owner>/<repo>[/<skill>]
  const skillsShMatch = source.match(
    /^https?:\/\/(?:www\.)?skills\.sh\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})(?:\/([^/\s?#]+))?\/?(?:[?#].*)?$/i,
  );
  if (skillsShMatch) {
    const [, ownerRepo, rawSkill] = skillsShMatch;
    const [, repo] = ownerRepo!.split("/");
    if (!repo || repo === "." || repo === "..") return null;
    let skillHint: string | undefined;
    if (rawSkill) {
      try {
        const decoded = decodeURIComponent(rawSkill).trim();
        if (isSafeSkillSegment(decoded)) {
          skillHint = decoded;
        }
      } catch {
        // ignore malformed percent-encoding
      }
    }
    return {
      repoUrl: `https://github.com/${ownerRepo}.git`,
      canonicalSource: ownerRepo,
      ...(skillHint ? { skillHint } : {}),
    };
  }
  // Bare https://skills.sh or non-repo skills.sh page is not a cloneable git repository
  if (/^https?:\/\/(?:www\.)?skills\.sh(?:\/|$)/i.test(source.trim())) {
    return null;
  }

  // GitHub browser tree URL: https://github.com/owner/repo/tree/<branch>[/<subpath...>]
  const treeMatch = source.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})\/tree\/([^/\s?#]+)(?:\/([^?#]*))?(?:[?#].*)?$/i,
  );
  if (treeMatch) {
    const [, ownerRepo, branch, rawSubpath] = treeMatch;
    if (!isValidGitRef(branch!)) return null;
    if (!isSafeBrowserSubpath(rawSubpath)) {
      return null;
    }
    const cleanOwnerRepo = ownerRepo!.replace(/\.git$/i, "");
    return {
      repoUrl: `https://github.com/${cleanOwnerRepo}.git`,
      branch,
      subpath: rawSubpath?.replace(/\/+$/, "") || undefined,
    };
  }

  // GitLab browser tree URL (supports nested groups and self-hosted GitLab):
  // https://gitlab.com/<group>[/<subgroup>...]/<repo>/-/tree/<branch>[/<subpath...>]
  if (/^https?:\/\//i.test(source) && (source.split(/[?#]/, 1)[0] ?? "").includes("/-/tree/")) {
    // Reject raw or percent-encoded dot-dot segments before WHATWG URL normalization collapses them
    const rawPathPart = source.split(/[?#]/, 1)[0] ?? "";
    if (/(?:^|\/|\\)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|\\|$)/i.test(rawPathPart)) {
      return null;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(source);
    } catch {
      return null;
    }
    if (
      (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") ||
      parsedUrl.username ||
      parsedUrl.password ||
      !parsedUrl.hostname ||
      parsedUrl.hostname.startsWith(".") ||
      parsedUrl.hostname.includes("..")
    ) {
      return null;
    }
    const treeMarkerIdx = parsedUrl.pathname.indexOf("/-/tree/");
    if (treeMarkerIdx <= 0) return null;
    const rawRepoPath = parsedUrl.pathname.slice(1, treeMarkerIdx);
    const rest = parsedUrl.pathname.slice(treeMarkerIdx + "/-/tree/".length);
    const slashIdx = rest.indexOf("/");
    const branch = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const rawSubpath = slashIdx === -1 ? undefined : rest.slice(slashIdx + 1);
    if (!isValidGitRef(branch)) return null;
    const repoSegments = rawRepoPath.split("/").filter(Boolean);
    if (
      repoSegments.length < 2 ||
      repoSegments.some(
        (seg) => seg === "." || seg === ".." || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(seg),
      )
    ) {
      return null;
    }
    if (!isSafeBrowserSubpath(rawSubpath)) {
      return null;
    }
    const cleanRepoPath = repoSegments.join("/").replace(/\.git$/i, "");
    return {
      repoUrl: `${parsedUrl.origin}/${cleanRepoPath}.git`,
      branch,
      subpath: rawSubpath?.replace(/\/+$/, "") || undefined,
    };
  }

  // Bitbucket browser source URL:
  // https://bitbucket.org/<workspace>/<repo>/src/<branch>[/<subpath...>]
  const bitbucketSrcMatch = source.match(
    /^https?:\/\/bitbucket\.org\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})\/src\/([^/\s?#]+)(?:\/([^?#]*))?(?:[?#].*)?$/i,
  );
  if (bitbucketSrcMatch) {
    const [, workspaceRepo, branch, rawSubpath] = bitbucketSrcMatch;
    const [workspace, repo] = workspaceRepo!.split("/");
    if (
      !workspace ||
      !repo ||
      workspace === "." ||
      workspace === ".." ||
      repo === "." ||
      repo === ".."
    ) {
      return null;
    }
    if (!isValidGitRef(branch!)) return null;
    if (!isSafeBrowserSubpath(rawSubpath)) {
      return null;
    }
    const cleanRepo = repo.replace(/\.git$/i, "");
    return {
      repoUrl: `https://bitbucket.org/${workspace}/${cleanRepo}.git`,
      branch,
      subpath: rawSubpath?.replace(/\/+$/, "") || undefined,
    };
  }

  if (/^https?:\/\//.test(source) || source.startsWith("git@")) {
    return { repoUrl: source };
  }
  // GitHub shorthand: owner/repo
  if (GITHUB_OWNER_REPO_SHORTHAND_RE.test(source)) {
    const [, repo] = source.split("/");
    if (repo && repo !== "." && repo !== "..") {
      return { repoUrl: `https://github.com/${source}.git` };
    }
  }
  return null;
}

const NPM_PKG_SPEC_RE = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:@[a-z0-9_.~^-]+)?$/i;
const SCOPED_NPM_PKG_RE = /^@[a-z0-9_.-]+\/[a-z0-9_.-]+(?:@[a-z0-9_.~^-]+)?$/i;

function isSafeNpmPkgSegments(spec: string): boolean {
  // Strip optional version suffix (@ver) after the package name
  const slashIdx = spec.indexOf("/");
  const atAfterName = spec.indexOf("@", slashIdx >= 0 ? slashIdx + 1 : 1);
  const namePart = atAfterName >= 0 ? spec.slice(0, atAfterName) : spec;
  const segments = namePart.startsWith("@") ? namePart.slice(1).split("/") : [namePart];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !/[a-z0-9]/i.test(seg)) {
      return false;
    }
  }
  return true;
}

/**
 * Detect npm CLI skill installer specs:
 * - explicit `npm:<pkg>` (e.g. `npm:@aiforui/install@latest`)
 * - scoped npm package starting with `@` (e.g. `@aiforui/install@latest`)
 */
export function parseNpmInstallSource(source: string): string | null {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    if (
      !spec ||
      spec.startsWith("-") ||
      !NPM_PKG_SPEC_RE.test(spec) ||
      !isSafeNpmPkgSegments(spec)
    ) {
      return null;
    }
    return spec;
  }
  const trimmed = source.trim();
  if (trimmed.startsWith("@") && SCOPED_NPM_PKG_RE.test(trimmed) && isSafeNpmPkgSegments(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Determine whether `source` refers to an existing local directory without
 * allowing accidental local subdirectories to shadow remote `owner/repo` shorthand,
 * URLs, or `npm:` specs.
 */
export async function resolveLocalSkillSource(source: string): Promise<string | null> {
  const trimmed = source.trim();
  if (!trimmed) return null;

  const isExplicitPath =
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\");

  if (!isExplicitPath) {
    if (
      /^https?:\/\//i.test(trimmed) ||
      /^git@/i.test(trimmed) ||
      parseNpmInstallSource(trimmed) !== null ||
      GITHUB_OWNER_REPO_SHORTHAND_RE.test(trimmed)
    ) {
      return null;
    }
  }

  const candidate =
    trimmed.startsWith("~/") || trimmed.startsWith("~\\")
      ? expandHome(trimmed)
      : path.resolve(trimmed);
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isDirectory()) return null;
    return await fs.realpath(candidate).catch(() => candidate);
  } catch {
    return null;
  }
}

export function getBundledSkillsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
}

export async function listBundledSkillNames(): Promise<string[]> {
  const bundledDir = getBundledSkillsDir();
  const names: string[] = [];
  try {
    const entries = await fs.readdir(bundledDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeSkillSegment(entry.name)) continue;
      try {
        await fs.access(path.join(bundledDir, entry.name, "SKILL.md"));
        names.push(entry.name);
      } catch {
        // skip directories without SKILL.md
      }
    }
  } catch {
    return [];
  }
  return names.sort();
}
