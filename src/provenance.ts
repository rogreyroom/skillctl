import fs from "node:fs/promises";
import path from "node:path";

/**
 * Default set of well-known official skill publishers (lowercase GitHub owners).
 * Users can extend this via `trustedOwners` in `~/.config/skillctl/config.json`.
 */
export const DEFAULT_TRUSTED_OWNERS = new Set<string>([
  "anthropics",
  "vercel-labs",
  "vercel",
  "openai",
  "google",
  "google-gemini",
  "github",
  "microsoft",
  "cloudflare",
  "supabase",
  "stripe",
  "tailwindlabs",
  "nuxt",
  "vuejs",
  "sveltejs",
  "withastro",
  "remix-run",
  "modelcontextprotocol",
  "mattpocock",
  "rogreyroom",
]);

/**
 * Widely targeted popular skill names mapped to their canonical GitHub owner(s).
 * Used to warn against leaderboard typosquatting / name-shadowing from unknown owners.
 */
export const POPULAR_CANONICAL_OWNERS: Record<string, string[]> = {
  "vercel-react-best-practices": ["vercel-labs", "vercel"],
  "agent-browser": ["vercel-labs", "vercel"],
  "web-design-guidelines": ["vercel-labs", "vercel"],
  "frontend-design": ["anthropics"],
  "mcp-builder": ["anthropics", "modelcontextprotocol"],
  "skill-creator": ["anthropics"],
  "webapp-testing": ["anthropics"],
  pdf: ["anthropics"],
  docx: ["anthropics"],
  xlsx: ["anthropics"],
  pptx: ["anthropics"],
};

export const NEW_REPO_AGE_THRESHOLD_DAYS = 14;

const GITHUB_OWNER_SEG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_SEG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const GITHUB_SSH_OWNER_REPO_RE =
  /^git@github\.com:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})(?:\.git)?$/i;
const GITHUB_SHORTHAND_RE =
  /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})$/;

export function extractGitHubOwnerRepo(
  source: string,
): { owner: string; repo: string; ownerRepo: string } | null {
  const trimmed = source.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return null;
    if (parsed.port && parsed.port !== "443" && parsed.port !== "80") return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0]!;
    const rawRepo = segments[1]!;
    const repo = rawRepo.replace(/\.git$/i, "");
    if (
      !GITHUB_OWNER_SEG_RE.test(owner) ||
      !GITHUB_REPO_SEG_RE.test(repo) ||
      repo === "." ||
      repo === ".."
    ) {
      return null;
    }
    return { owner, repo, ownerRepo: `${owner}/${repo}` };
  }
  const m = GITHUB_SSH_OWNER_REPO_RE.exec(trimmed) ?? GITHUB_SHORTHAND_RE.exec(trimmed);
  if (!m?.[1] || !m?.[2]) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, "");
  if (!repo || repo === "." || repo === "..") return null;
  return { owner, repo, ownerRepo: `${owner}/${repo}` };
}

export function buildTrustedOwnerSet(extraTrusted?: string[]): Set<string> {
  const set = new Set(DEFAULT_TRUSTED_OWNERS);
  if (Array.isArray(extraTrusted)) {
    for (const item of extraTrusted) {
      if (typeof item === "string" && item.trim()) {
        set.add(item.trim().toLowerCase());
      }
    }
  }
  return set;
}

export function isTrustedGitHubOwner(owner: string, extraTrusted?: string[]): boolean {
  return buildTrustedOwnerSet(extraTrusted).has(owner.trim().toLowerCase());
}

export function checkSkillTyposquatting(
  skillName: string,
  owner: string | null,
  extraTrusted?: string[],
): string | null {
  const key = skillName.toLowerCase();
  if (!Object.hasOwn(POPULAR_CANONICAL_OWNERS, key)) return null;
  const canonical = POPULAR_CANONICAL_OWNERS[key];
  if (!canonical || canonical.length === 0 || !owner) return null;
  const lowerOwner = owner.trim().toLowerCase();
  if (canonical.includes(lowerOwner)) return null;
  if (isTrustedGitHubOwner(lowerOwner, extraTrusted)) return null;
  return `Skill name "${skillName}" shadows a popular official skill (canonical: ${canonical.join(" / ")}), but comes from untrusted owner "${owner}".`;
}

export interface RepoProvenance {
  ownerRepo: string;
  owner: string;
  isTrustedOwner: boolean;
  checked: boolean;
  repoCreatedAt?: string;
  repoAgeDays?: number;
  stars?: number;
  archived?: boolean;
  isNewRepo: boolean;
  hasPopularityAnomaly: boolean;
  warnings: string[];
  checkError?: string;
}

interface CachedRepoMeta {
  createdAt?: string;
  stars?: number;
  archived?: boolean;
  fetchedAt: number;
}

const PROVENANCE_CACHE_TTL_MS = 5 * 60 * 1000;
const provenanceCache = new Map<string, CachedRepoMeta>();

export function clearProvenanceCache(): void {
  provenanceCache.clear();
}

export async function checkGitHubRepoProvenance(
  source: string,
  options: {
    fetchImpl?: typeof fetch;
    offline?: boolean;
    installs?: number;
    trustedOwners?: string[];
    nowMs?: number;
  } = {},
): Promise<RepoProvenance | null> {
  const extracted = extractGitHubOwnerRepo(source);
  if (!extracted) return null;

  const { owner, ownerRepo } = extracted;
  const isTrustedOwner = isTrustedGitHubOwner(owner, options.trustedOwners);
  const nowMs = options.nowMs ?? Date.now();

  const evaluate = (meta: CachedRepoMeta): RepoProvenance => {
    const warnings: string[] = [];
    let repoAgeDays: number | undefined;
    if (meta.createdAt) {
      const createdMs = Date.parse(meta.createdAt);
      if (Number.isFinite(createdMs)) {
        repoAgeDays = Math.max(0, Math.floor((nowMs - createdMs) / 86_400_000));
      }
    }
    const isNewRepo =
      !isTrustedOwner && repoAgeDays !== undefined && repoAgeDays < NEW_REPO_AGE_THRESHOLD_DAYS;
    if (isNewRepo) {
      warnings.push(
        `Repository "${ownerRepo}" was created ${repoAgeDays} day(s) ago (< ${NEW_REPO_AGE_THRESHOLD_DAYS} days). Verify contents carefully before trusting.`,
      );
    }

    const installs = options.installs ?? 0;
    const hasPopularityAnomaly =
      !isTrustedOwner &&
      installs >= 1000 &&
      ((repoAgeDays !== undefined && repoAgeDays < NEW_REPO_AGE_THRESHOLD_DAYS) ||
        (meta.stars !== undefined && meta.stars < 5 && installs >= 5000));
    if (hasPopularityAnomaly) {
      warnings.push(
        `Anomalous popularity for "${ownerRepo}" (${installs} registry installs vs ${meta.stars ?? "?"} GitHub stars, age ${repoAgeDays ?? "?"}d) — possible leaderboard manipulation.`,
      );
    }
    if (meta.archived) {
      warnings.push(`Repository "${ownerRepo}" is archived on GitHub.`);
    }

    return {
      ownerRepo,
      owner,
      isTrustedOwner,
      checked: true,
      ...(meta.createdAt ? { repoCreatedAt: meta.createdAt } : {}),
      ...(repoAgeDays !== undefined ? { repoAgeDays } : {}),
      ...(meta.stars !== undefined ? { stars: meta.stars } : {}),
      ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
      isNewRepo,
      hasPopularityAnomaly,
      warnings,
    };
  };

  const isOffline = Boolean(options.offline || process.env.SKILLCTL_OFFLINE === "1");
  if (isOffline) {
    return {
      ownerRepo,
      owner,
      isTrustedOwner,
      checked: false,
      isNewRepo: false,
      hasPopularityAnomaly: false,
      warnings: [],
      checkError: "offline",
    };
  }

  const cacheKey = ownerRepo.toLowerCase();
  const cached = provenanceCache.get(cacheKey);
  if (cached && nowMs - cached.fetchedAt < PROVENANCE_CACHE_TTL_MS && !options.fetchImpl) {
    return evaluate(cached);
  }

  const fetcher = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "skillctl-cli",
  };
  const ghToken = process.env.GITHUB_TOKEN?.trim();
  if (ghToken) {
    headers.authorization = `Bearer ${ghToken}`;
  }

  try {
    const res = await fetcher(`https://api.github.com/repos/${ownerRepo}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      return {
        ownerRepo,
        owner,
        isTrustedOwner,
        checked: false,
        isNewRepo: false,
        hasPopularityAnomaly: false,
        warnings: [],
        checkError: `HTTP ${res.status}`,
      };
    }
    const MAX_PROVENANCE_RESPONSE_BYTES = 1024 * 1024;
    const contentLen = res.headers?.get?.("content-length");
    if (contentLen) {
      const declared = Number.parseInt(contentLen, 10);
      if (Number.isFinite(declared) && declared > MAX_PROVENANCE_RESPONSE_BYTES) {
        return {
          ownerRepo,
          owner,
          isTrustedOwner,
          checked: false,
          isNewRepo: false,
          hasPopularityAnomaly: false,
          warnings: [],
          checkError: "response too large",
        };
      }
    }
    let data: {
      created_at?: unknown;
      stargazers_count?: unknown;
      archived?: unknown;
    };
    if (typeof res.text === "function") {
      const rawText = await res.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_PROVENANCE_RESPONSE_BYTES) {
        return {
          ownerRepo,
          owner,
          isTrustedOwner,
          checked: false,
          isNewRepo: false,
          hasPopularityAnomaly: false,
          warnings: [],
          checkError: "response too large",
        };
      }
      data = JSON.parse(rawText) as typeof data;
    } else {
      data = (await res.json()) as typeof data;
    }
    const meta: CachedRepoMeta = {
      createdAt: typeof data.created_at === "string" ? data.created_at : undefined,
      stars:
        typeof data.stargazers_count === "number" && Number.isFinite(data.stargazers_count)
          ? data.stargazers_count
          : undefined,
      archived: typeof data.archived === "boolean" ? data.archived : undefined,
      fetchedAt: nowMs,
    };
    if (!options.fetchImpl) {
      provenanceCache.set(cacheKey, meta);
    }
    return evaluate(meta);
  } catch (err) {
    return {
      ownerRepo,
      owner,
      isTrustedOwner,
      checked: false,
      isNewRepo: false,
      hasPopularityAnomaly: false,
      warnings: [],
      checkError: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface SkillContentSummary {
  totalFiles: number;
  totalBytes: number;
  scriptFiles: string[];
  hasNodeModules: boolean;
  nodeModulesFiles: number;
}

const SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|mts|cts|rb|pl|php|ps1|bat|cmd)$/i;

/**
 * Inspect a skill directory's file inventory for pre-install "Zero-Surprise" summaries.
 */
export async function inspectSkillContentsSummary(skillDir: string): Promise<SkillContentSummary> {
  let totalFiles = 0;
  let nonNodeModulesFiles = 0;
  let totalBytes = 0;
  const scriptFiles: string[] = [];
  let hasNodeModules = false;
  let nodeModulesFiles = 0;
  const maxRegularFiles = 500;
  const maxNodeModulesFiles = 500;

  async function walk(dir: string, depth: number, inNodeModules: boolean): Promise<void> {
    if (depth > 8) return;
    if (inNodeModules && nodeModulesFiles >= maxNodeModulesFiles) return;
    if (!inNodeModules && nonNodeModulesFiles >= maxRegularFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort deterministically, visiting non-node_modules entries first
    entries.sort((a, b) => {
      const aNm = a.name.toLowerCase() === "node_modules" ? 1 : 0;
      const bNm = b.name.toLowerCase() === "node_modules" ? 1 : 0;
      if (aNm !== bNm) return aNm - bNm;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (inNodeModules && nodeModulesFiles >= maxNodeModulesFiles) break;
      if (!inNodeModules && nonNodeModulesFiles >= maxRegularFiles) break;
      if (entry.name === ".git" || entry.name === ".DS_Store") continue;
      const full = path.join(dir, entry.name);
      let lstat;
      try {
        lstat = await fs.lstat(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        const nextInNm = inNodeModules || entry.name.toLowerCase() === "node_modules";
        if (nextInNm) hasNodeModules = true;
        await walk(full, depth + 1, nextInNm);
      } else if (lstat.isFile()) {
        totalFiles++;
        totalBytes += lstat.size;
        const rel = path.relative(skillDir, full).split(path.sep).join("/");
        if (inNodeModules) {
          nodeModulesFiles++;
        } else {
          nonNodeModulesFiles++;
          if (rel.toLowerCase().startsWith("scripts/") || SCRIPT_EXT_RE.test(rel)) {
            scriptFiles.push(rel);
          }
        }
      }
    }
  }

  await walk(path.resolve(skillDir), 0, false);
  return {
    totalFiles,
    totalBytes,
    scriptFiles: scriptFiles.sort(),
    hasNodeModules,
    nodeModulesFiles,
  };
}
