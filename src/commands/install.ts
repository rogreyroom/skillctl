import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  applyAuditIgnore,
  auditSkillDir,
  extractBlockedReasons,
  isValidAuditRuleCode,
  type BlockedAuditReason,
} from "../audit.js";
import { findProjectDuplicates } from "../duplicates.js";
import { loadConfig } from "../config.js";
import {
  computeDirHash,
  ensureLibraryScaffold,
  estimateTokens,
  inspectSkillDir,
  isValidSkillName,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  saveLibraryIndex,
} from "../library.js";
import {
  expandHome,
  getGlobalAgentsSkillsDir,
  getGlobalClaudeSkillsDir,
  getHomeDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isHomeDirectory,
  isPathInside,
  isSafeSkillSegment,
  pathsEqual,
  redactUrlCredentials,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  copySkillDir,
  ensurePrivateLibraryIgnored,
  pathExists,
  syncGlobal,
  syncRaycast,
} from "../linker.js";
import {
  badge,
  formatSkillRow,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

const execFileAsync = promisify(execFile);

const DEFAULT_SKIP_DIRS = new Set([
  "deprecated",
  "in-progress",
  "template",
  "templates",
  "node_modules",
]);

const LARGE_REPO_PROMPT_THRESHOLD = 5;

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

async function getGitHeadSha(dir: string): Promise<string | undefined> {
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

  await walk(rootDir, 0);
  return found.sort();
}

export async function discoverRepoPlugins(
  rootDir: string,
  includeDeprecated = false,
): Promise<RepoPluginInfo[]> {
  const resolvedRoot = path.resolve(rootDir);
  const plugins: RepoPluginInfo[] = [];

  // 1. .claude-plugin/marketplace.json (Anthropic, Emil Kowalski, Matt Pocock, etc.)
  const marketplacePath = path.join(
    resolvedRoot,
    ".claude-plugin",
    "marketplace.json",
  );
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
      for (const entry of parsed.plugins) {
        if (typeof entry.name !== "string" || !entry.name.trim()) continue;
        const pluginName = entry.name.trim();
        const desc =
          typeof entry.description === "string"
            ? entry.description.trim()
            : undefined;
        let skillDirs: string[] = [];
        let realRoot = resolvedRoot;
        try {
          realRoot = await fs.realpath(resolvedRoot);
        } catch {
          realRoot = resolvedRoot;
        }

        if (Array.isArray(entry.skills) && entry.skills.length > 0) {
          for (const rel of entry.skills) {
            if (typeof rel !== "string") continue;
            const candidate = path.resolve(resolvedRoot, rel);
            if (
              !pathsEqual(candidate, resolvedRoot) &&
              !isPathInside(candidate, resolvedRoot)
            ) {
              continue;
            }
            try {
              const realCandidate = await fs.realpath(candidate);
              if (
                !pathsEqual(realCandidate, realRoot) &&
                !isPathInside(realCandidate, realRoot)
              ) {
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
          if (
            pathsEqual(srcBase, resolvedRoot) ||
            isPathInside(srcBase, resolvedRoot)
          ) {
            try {
              const realSrcBase = await fs.realpath(srcBase);
              if (
                pathsEqual(realSrcBase, realRoot) ||
                isPathInside(realSrcBase, realRoot)
              ) {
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
                typeof parsed.description === "string"
                  ? parsed.description.trim()
                  : undefined,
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

export function formatInvalidSourceHint(
  source: string,
  command: "install" | "try",
  skillArgs?: string[],
): string {
  const cleanSource = sanitizeTerminalText(source);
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

  // GitHub browser tree URL: https://github.com/owner/repo/tree/<branch>/<subpath...>
  const treeMatch = source.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})\/tree\/([^/\s]+)(?:\/(.+))?$/,
  );
  if (treeMatch) {
    const [, ownerRepo, branch, rawSubpath] = treeMatch;
    if (!isValidGitRef(branch)) return null;
    if (rawSubpath && rawSubpath.split("/").some((seg) => seg === "..")) {
      return null;
    }
    return {
      repoUrl: `https://github.com/${ownerRepo}.git`,
      branch,
      subpath: rawSubpath?.replace(/\/+$/, ""),
    };
  }

  if (/^https?:\/\//.test(source) || /^git@/.test(source)) {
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

/**
 * Determine whether `source` refers to an existing local directory without
 * allowing accidental local subdirectories to shadow remote `owner/repo` shorthand,
 * URLs, or `npm:` specs.
 */
export async function resolveLocalSkillSource(
  source: string,
): Promise<string | null> {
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
    return stat.isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

const NPM_PKG_SPEC_RE =
  /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:@[a-z0-9_.~^-]+)?$/i;
const SCOPED_NPM_PKG_RE =
  /^@[a-z0-9_.-]+\/[a-z0-9_.-]+(?:@[a-z0-9_.~^-]+)?$/i;

const SANDBOX_SKIP_DIRS = new Set([
  "node_modules",
  ".npm",
  ".cache",
  ".pnpm-store",
  ".git",
]);

/**
 * Detect npm CLI skill installer specs:
 * - explicit `npm:<pkg>` (e.g. `npm:@aiforui/install@latest`)
 * - scoped npm package starting with `@` (e.g. `@aiforui/install@latest`)
 */
export function parseNpmInstallSource(source: string): string | null {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    if (!spec || spec.startsWith("-") || !NPM_PKG_SPEC_RE.test(spec)) {
      return null;
    }
    return spec;
  }
  if (source.startsWith("@") && SCOPED_NPM_PKG_RE.test(source.trim())) {
    return source.trim();
  }
  return null;
}

/**
 * Scan an isolated installer sandbox (including agent dot-directories like
 * `.agents/`, `.claude/`, `.cursor/`, `.gemini/`, etc.) and deduplicate
 * discovered SKILL.md folders by skill name (preferring real dirs over symlinks).
 */
export async function findInstalledSkillsInSandbox(
  sandboxRoot: string,
  maxDepth = 6,
): Promise<string[]> {
  const realRoot = await fs.realpath(sandboxRoot);
  const byName = new Map<string, { dir: string; isSymlink: boolean }>();
  const visitedRealDirs = new Set<string>();

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (!pathsEqual(realDir, realRoot) && !isPathInside(realDir, realRoot)) {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    try {
      await fs.access(path.join(realDir, "SKILL.md"));
      const lstat = await fs.lstat(dir);
      const isSymlink = lstat.isSymbolicLink();
      const info = await inspectSkillDir(realDir);
      const name = info.frontmatterName || info.name;
      if (isSafeSkillSegment(name)) {
        const existing = byName.get(name);
        if (!existing || (existing.isSymlink && !isSymlink)) {
          byName.set(name, { dir: realDir, isSymlink });
        }
      }
      return;
    } catch {
      // keep walking
    }

    let entries;
    try {
      entries = await fs.readdir(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (SANDBOX_SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const fullPath = path.join(realDir, entry.name);
      try {
        const targetReal = await fs.realpath(fullPath);
        if (
          !pathsEqual(targetReal, realRoot) &&
          !isPathInside(targetReal, realRoot)
        ) {
          continue;
        }
        const stat = await fs.stat(targetReal);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      await walk(fullPath, depth + 1);
    }
  }

  await walk(sandboxRoot, 0);
  return [...byName.values()].map((v) => v.dir).sort();
}

export type NpmInstallerRunner = (params: {
  pkgSpec: string;
  token?: string;
  sandboxRoot: string;
  workDir: string;
  silent?: boolean;
}) => Promise<void>;

function buildMinimalNpmSandboxEnv(sandboxRoot: string): NodeJS.ProcessEnv {
  const allowKeys = [
    "PATH",
    "Path",
    "USER",
    "LOGNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "SystemDrive",
    "USERDOMAIN",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "TMP",
    "TEMP",
    "TMPDIR",
    "TERM",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "npm_config_proxy",
    "npm_config_https_proxy",
    "npm_config_noproxy",
    "npm_config_cafile",
    "npm_config_strict_ssl",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "npm_config_registry",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.HOME = sandboxRoot;
  env.USERPROFILE = sandboxRoot;
  env.XDG_CONFIG_HOME = path.join(sandboxRoot, ".config");
  env.APPDATA = path.join(sandboxRoot, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(sandboxRoot, "AppData", "Local");
  env.npm_config_cache = path.join(sandboxRoot, ".npm-cache");
  return env;
}

const SAFE_INSTALL_TOKEN_RE = /^[A-Za-z0-9._~+/=:-]+$/;

async function defaultRunNpmSkillInstaller(params: {
  pkgSpec: string;
  token?: string;
  sandboxRoot: string;
  workDir: string;
  silent?: boolean;
}): Promise<void> {
  if (params.token && /[\x00-\x1f\x7f]/.test(params.token)) {
    throw new Error("Install token contains unsupported control characters.");
  }
  const args = ["--yes", params.pkgSpec];
  if (params.token) {
    args.push(`--token=${params.token}`);
  }
  const env = buildMinimalNpmSandboxEnv(params.sandboxRoot);

  // Pre-seed standard agent directories inside the isolated HOME sandbox so
  // third-party installers that probe for installed agents (e.g. ~/.claude, ~/.agents)
  // detect a target cleanly without touching the user's real home directory.
  await fs.mkdir(path.join(params.sandboxRoot, ".agents", "skills"), {
    recursive: true,
  });
  await fs.mkdir(path.join(params.sandboxRoot, ".claude", "skills"), {
    recursive: true,
  });

  // On Windows, invoke npm's npx-cli.js via Node directly so we never pass arguments through cmd.exe (`shell: true`)
  let command = "npx";
  let spawnArgs = args;
  let useShell = false;
  if (process.platform === "win32") {
    const npxCliJs = path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    );
    if (fsSync.existsSync(npxCliJs)) {
      command = process.execPath;
      spawnArgs = [npxCliJs, ...args];
    } else {
      useShell = true;
    }
  }

  if (useShell && params.token && !SAFE_INSTALL_TOKEN_RE.test(params.token)) {
    throw new Error(
      "Install token contains unsupported control or shell metacharacters for shell fallback.",
    );
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, spawnArgs, {
      cwd: params.workDir,
      env,
      stdio: params.silent ? ["ignore", "ignore", "pipe"] : "inherit",
      shell: useShell,
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `Installer "${params.pkgSpec}" exited with code ${code ?? "unknown"}.`,
          ),
        );
      }
    });
  });
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@-]+$/;

export function isValidGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (trimmed.startsWith("-") || trimmed.includes("..")) return false;
  return SAFE_GIT_REF_RE.test(trimmed);
}

export function getBundledSkillsDir(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "skills",
  );
}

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
  saveIgnore?: boolean;
  project?: boolean;
  global?: boolean;
  yes?: boolean;
  dir?: string;
  json?: boolean;
  // Injectable hook for tests
  npmInstallerRunner?: NpmInstallerRunner;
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
        pc.red("--pin cannot be used with --bundled (bundled skills match your installed skillctl version)."),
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
  if (
    groupName &&
    (!isValidSkillName(groupName) || groupName.length > MAX_SKILL_NAME_LENGTH)
  ) {
    console.error(
      pc.red(
        `Invalid group name "${groupName}". Use kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars, e.g. emil, pstack, document-skills).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  if (options.project && options.global) {
    console.error(
      pc.red("Cannot combine --project with --global on `skillctl install`."),
    );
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
        pc.dim(
          "  Run inside a project repository, pass --dir <project>, or use --global instead.",
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const pinRef = options.pin?.trim();
  if (pinRef && !isValidGitRef(pinRef)) {
    console.error(
      pc.red(
        `Invalid git ref "${sanitizeTerminalText(pinRef)}" for --pin.`,
      ),
    );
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

  try {
    const localResolved = await resolveLocalSkillSource(source);
    const isLocal = localResolved !== null;
    if (localResolved) {
      searchRoot = localResolved;
      repoRootForGit = localResolved;
    }

    if (isLocal && pinRef) {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "skillctl-install-pin-"),
      );
      if (!options.json) {
        console.log(
          pc.dim(
            `Cloning local repository ${sanitizeTerminalText(searchRoot)} @ ${sanitizeTerminalText(pinRef)}...`,
          ),
        );
      }
      await execFileAsync("git", ["clone", "--", searchRoot, tempDir]);
      await execFileAsync("git", ["checkout", "--quiet", "--detach", pinRef], {
        cwd: tempDir,
      });
      repoRootForGit = tempDir;
      searchRoot = tempDir;
    } else if (!isLocal) {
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
        tempDir = await fs.mkdtemp(
          path.join(os.tmpdir(), "skillctl-npm-install-"),
        );
        const workDir = path.join(tempDir, "workspace");
        await fs.mkdir(workDir, { recursive: true });
        if (!options.json) {
          console.log(
            pc.dim(
              `Running npm installer ${npmPkgSpec} in isolated sandbox${effectiveToken ? " (with token)" : ""}...`,
            ),
          );
        }
        const runner =
          options.npmInstallerRunner ?? defaultRunNpmSkillInstaller;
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
          console.error(
            pc.red(formatInvalidSourceHint(source, "install", options.skill)),
          );
          process.exitCode = 1;
          return;
        }
        parsedSkillHint = parsed.skillHint;
        parsedCanonicalSource = parsed.canonicalSource;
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
        tempDir = await fs.mkdtemp(
          path.join(os.tmpdir(), "skillctl-install-"),
        );
        if (!options.json) {
          console.log(
            pc.dim(
              `Cloning ${sanitizeTerminalText(safeRepoUrl)}${pinRef ? ` @ ${sanitizeTerminalText(pinRef)}` : ""}...`,
            ),
          );
        }
        if (pinRef) {
          // Omit --branch when --pin is set so pinning to a tag/commit on another branch still works
          const cloneArgs = ["clone", "--", parsed.repoUrl, tempDir];
          await execFileAsync("git", cloneArgs);
          await execFileAsync("git", ["checkout", "--quiet", "--detach", pinRef], {
            cwd: tempDir,
          });
        } else {
          const cloneArgs = ["clone", "--depth", "1"];
          if (parsed.branch) {
            cloneArgs.push("--branch", parsed.branch);
          }
          cloneArgs.push("--", parsed.repoUrl, tempDir);
          await execFileAsync("git", cloneArgs);
        }
        repoRootForGit = tempDir;
        searchRoot = parsed.subpath
          ? path.resolve(tempDir, parsed.subpath)
          : tempDir;
        if (
          !pathsEqual(searchRoot, tempDir) &&
          !isPathInside(searchRoot, tempDir)
        ) {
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
          if (
            !pathsEqual(realSearch, realTemp) &&
            !isPathInside(realSearch, realTemp)
          ) {
            console.error(
              pc.red(`Unsafe symlink subpath "${sanitizeTerminalText(parsed.subpath ?? "")}" resolves outside cloned repository.`),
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
      : await discoverRepoPlugins(
          searchRoot,
          Boolean(options.includeDeprecated),
        );
    const pluginBySkillDir = new Map<string, string[]>();
    for (const pl of plugins) {
      for (const d of pl.skillDirs) {
        const list = pluginBySkillDir.get(d) ?? [];
        list.push(pl.name);
        pluginBySkillDir.set(d, list);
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
        const available = plugins
          .map((pl) => sanitizeTerminalText(pl.name))
          .join(", ");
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
            pc.yellow(
              `Skipping duplicate skill "${sanitizeTerminalText(skillName)}" from ${dir}.`,
            ),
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
        plugins: pluginBySkillDir.get(dir) ?? [],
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
          selected.map(
            async (s) => [s.name, await auditSkillDir(s.dir, s.name)] as const,
          ),
        ),
      );
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              source: npmPkgSpec ? `npm:${npmPkgSpec}` : source,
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
          sanitizeTerminalText(npmPkgSpec ? `npm:${npmPkgSpec}` : source),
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
    const skipped: string[] = [];
    const skippedPrivateShadow: string[] = [];
    const blocked: Array<{ name: string; reasons: BlockedAuditReason[] }> = [];
    const auditWarnings: Array<{ name: string; count: number }> = [];
    const overriddenAuditCodes = new Map<string, string[]>();
    const preIndex = await loadLibraryIndex(config.libraryPath);

    for (const item of selected) {
      const skillName = item.name;
      const destDir = resolveSafeChildPath(destBaseDir, skillName);

      // Guard against installing a public copy that would be silently shadowed by an existing private skill
      let existingPrivDirToRemove: string | null = null;
      if (!isPrivateInstall) {
        const existingPrivDir = resolveSafeChildPath(privateLibraryDir, skillName);
        if (
          (await pathExists(existingPrivDir)) ||
          preIndex.skills[skillName]?.private
        ) {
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
      if (audit.criticalCount > 0 && !options.allowUnsafe) {
        blocked.push({
          name: skillName,
          reasons: extractBlockedReasons(audit),
        });
        continue;
      }
      if (audit.criticalCount > 0 && options.allowUnsafe) {
        const critCodes = [
          ...new Set(
            audit.findings
              .filter((f) => f.severity === "critical" && isValidAuditRuleCode(f.code))
              .map((f) => f.code),
          ),
        ].sort();
        if (critCodes.length > 0) {
          overriddenAuditCodes.set(skillName, critCodes);
        }
      }
      if (audit.warnCount > 0) {
        auditWarnings.push({ name: skillName, count: audit.warnCount });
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

      await copySkillDir(item.dir, destDir);
      if (existingPrivDirToRemove) {
        await fs.rm(existingPrivDirToRemove, { recursive: true, force: true });
      }
      installed.push(skillName);
    }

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
      if (
        !shouldRemovePublic &&
        !options.yes &&
        !options.json &&
        isInteractiveTty()
      ) {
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
      if (
        !shouldSaveIgnore &&
        !options.yes &&
        !options.json &&
        isInteractiveTty()
      ) {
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
            ? localResolved
            : redactUrlCredentials(parsedCanonicalSource ?? source);
      for (const skillName of installed) {
        const extraIgnores = overriddenAuditCodes.get(skillName);
        const mergedAuditIgnore = extraIgnores
          ? [
              ...new Set([
                ...(index.skills[skillName]?.auditIgnore ?? []),
                ...extraIgnores,
              ]),
            ].sort()
          : index.skills[skillName]?.auditIgnore;
        if (extraIgnores) {
          savedIgnoreRulesCount += extraIgnores.length;
        }
        const nextEntry = {
          ...(index.skills[skillName] ?? {}),
          source: recordedSource,
          ...(isPrivateInstall ? { private: true } : {}),
          ...(headSha ? { commit: headSha } : {}),
          ...(pinRef && options.recordPin !== false
            ? { pinned: true, ref: pinRef }
            : {}),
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
            notFound,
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
          pc.green(
            `Installed ${installed.length} skill(s) into library: ${installed.join(", ")}`,
          ),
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
    if (auditWarnings.length > 0) {
      console.log(
        pc.yellow(
          `Security audit warning(s) for: ${auditWarnings.map((w) => `${sanitizeTerminalText(w.name)} (${w.count})`).join(", ")}. Run \`skillctl audit\` for details.`,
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
        pc.dim(
          "  Review the source before installing, or pass --allow-unsafe to override.",
        ),
      );
      process.exitCode = 1;
    }
    if (skipped.length > 0) {
      console.log(
        pc.yellow(
          `Skipped existing skill(s) (pass --overwrite to replace): ${skipped.join(", ")}`,
        ),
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
        const tokenNote =
          descTokens > 0
            ? ` (~${descTokens} desc tokens in every session)`
            : "";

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
        await runProjectAddCommand(installed, {
          dir: options.dir ?? resolvedProjectForPrompt,
          link: true,
        });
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

async function collectRelativeFiles(
  rootDir: string,
): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      const lstat = await fs.lstat(full);
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        await walk(full);
      } else if (lstat.isFile()) {
        out.set(rel, await fs.readFile(full));
      }
    }
  }

  await walk(rootDir);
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

  for (const [rel, upContent] of upstreamFiles) {
    const localContent = localFiles.get(rel);
    if (!localContent) {
      added.push(rel);
    } else if (!localContent.equals(upContent)) {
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

export interface UpdateCommandOptions {
  dryRun?: boolean;
  json?: boolean;
  token?: string;
  force?: boolean;
  allowUnsafe?: boolean;
  saveIgnore?: boolean;
  npmInstallerRunner?: NpmInstallerRunner;
}

export async function runUpdateCommand(
  skillNames: string[],
  options: UpdateCommandOptions = {},
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const effectiveToken = options.token ?? process.env.SKILLCTL_INSTALL_TOKEN;
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  const candidates =
    skillNames.length > 0
      ? skillNames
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
      pc.yellow(`No upstream source recorded for: ${noSource.join(", ")}`),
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
      source: index.skills[name]?.source ?? "",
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
      const localResolved = await resolveLocalSkillSource(source);
      const isLocal = localResolved !== null;
      if (localResolved) {
        searchRoot = localResolved;
        repoRootForGit = localResolved;
      }

      if (!isLocal) {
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
          tempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "skillctl-npm-update-"),
          );
          const workDir = path.join(tempDir, "workspace");
          await fs.mkdir(workDir, { recursive: true });
          if (!options.json) {
            console.log(pc.dim(`Checking npm installer ${npmPkgSpec}...`));
          }
          const runner =
            options.npmInstallerRunner ?? defaultRunNpmSkillInstaller;
          await runner({
            pkgSpec: npmPkgSpec,
            token: effectiveToken,
            sandboxRoot: tempDir,
            workDir,
            silent: Boolean(options.json),
          });
          repoRootForGit = tempDir;
          searchRoot = tempDir;
        } else {
          const parsed = parseGitSource(source);
          if (!parsed) {
            if (!options.json) {
              console.error(
                pc.red(
                  `Invalid source "${sanitizeTerminalText(safeSource)}", skipping.`,
                ),
              );
            }
            continue;
          }
          tempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "skillctl-update-"),
          );
          if (!options.json) {
            console.log(
              pc.dim(
                `Checking ${sanitizeTerminalText(redactUrlCredentials(parsed.repoUrl))}...`,
              ),
            );
          }
          const cloneArgs = ["clone", "--depth", "1"];
          if (parsed.branch) {
            cloneArgs.push("--branch", parsed.branch);
          }
          cloneArgs.push("--", parsed.repoUrl, tempDir);
          await execFileAsync("git", cloneArgs);
          repoRootForGit = tempDir;
          searchRoot = parsed.subpath
            ? path.resolve(tempDir, parsed.subpath)
            : tempDir;
          if (
            !pathsEqual(searchRoot, tempDir) &&
            !isPathInside(searchRoot, tempDir)
          ) {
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
            if (
              !pathsEqual(realSearch, realTemp) &&
              !isPathInside(realSearch, realTemp)
            ) {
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

      const upstreamSha = npmPkgSpec
        ? undefined
        : await getGitHeadSha(repoRootForGit);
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
            source,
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
        if (audit.criticalCount > 0 && !options.allowUnsafe) {
          const blockedFindings = extractBlockedReasons(audit);
          blocked.push(name);
          details.push({
            name,
            source,
            status: "blocked",
            previousCommit: prevCommit,
            upstreamCommit: upstreamSha,
            ...diff,
            auditBlockedReasons: blockedFindings.map((f) => f.summary),
            auditBlockedFindings: blockedFindings,
          });
          continue;
        }
        if (!dryRun && audit.criticalCount > 0 && options.allowUnsafe) {
          const critCodes = [
            ...new Set(
              audit.findings
                .filter((f) => f.severity === "critical" && isValidAuditRuleCode(f.code))
                .map((f) => f.code),
            ),
          ].sort();
          if (critCodes.length > 0) {
            overriddenUpdateCodes.set(name, critCodes);
          }
        }

        if (!dryRun) {
          if (isPrivate) {
            await fs.mkdir(privateLibraryDir, { recursive: true });
            await ensurePrivateLibraryIgnored(privateLibraryDir);
          }
          await copySkillDir(dir, destDir);
          const nextEntry = {
            ...(index.skills[name] ?? {}),
            source,
            ...(upstreamSha ? { commit: upstreamSha } : {}),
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
          source,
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
    if (
      !shouldSaveIgnore &&
      !options.json &&
      isInteractiveTty()
    ) {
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
            ...new Set([
              ...(index.skills[skillName]?.auditIgnore ?? []),
              ...codes,
            ]),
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

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          dryRun,
          updated: updated.sort(),
          unchanged: unchanged.sort(),
          blocked: blocked.sort(),
          pinned: pinnedSkipped.sort(),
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
    if (item.status === "unchanged") continue;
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
        pc.dim(
          "Tip: run `skillctl sync --all` if any projects use --copy mode for these skills.",
        ),
      );
    }
  } else if (unchanged.length > 0) {
    console.log(
      pc.green(`All ${unchanged.length} tracked skill(s) are already up to date.`),
    );
  } else if (pinnedSkipped.length > 0 && blocked.length === 0) {
    console.log(
      pc.dim(
        `Skipped ${pinnedSkipped.length} pinned skill(s). Pass --force to override pins.`,
      ),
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
    console.error(
      pc.red("Cannot combine --list with skill names on `skillctl pin`."),
    );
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
      const unpinned = librarySkills.filter(
        (s) => !index.skills[s.name]?.pinned,
      );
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
        const refLabel = item.ref
          ? item.ref
          : item.commit
            ? item.commit.slice(0, 7)
            : "current";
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
      pc.green(`Unpinned ${unpinned.length} skill(s): ${unpinned.map(sanitizeTerminalText).join(", ")}`),
    );
  }
  if (notPinned.length > 0) {
    console.log(
      pc.dim(`Not pinned: ${notPinned.map(sanitizeTerminalText).join(", ")}`),
    );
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
      if (audit.criticalCount > 0 && !options.allowUnsafe) {
        blocked.push({
          name: entry.name,
          reasons: extractBlockedReasons(audit),
        });
        continue;
      }

      await copySkillDir(fullPath, destDir);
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
    console.error(
      pc.dim("  Review the source folder, or pass --allow-unsafe to override."),
    );
    process.exitCode = 1;
  }
}
