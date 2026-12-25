import * as p from "@clack/prompts";
import pc from "picocolors";
import { findSimilarLibrarySkills, type SimilarSkillMatch } from "../collisions.js";
import { configExists, loadConfig, normalizeRegistryUrl } from "../config.js";
import { listLibrarySkills } from "../library.js";
import { getPrivateLibraryPath } from "../paths.js";
import { checkSkillTyposquatting, isTrustedGitHubOwner } from "../provenance.js";
import {
  badge,
  formatSkillRow,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";
import { runInstallCommand } from "./install.js";
import { runTryCommand } from "./try.js";

export interface RemoteSkillResult {
  id: string;
  name: string;
  source: string;
  installs: number;
  isGitHubRepo: boolean;
  isKnownForgeRepo?: boolean;
  registryName?: string;
  registryUrl?: string;
  url: string;
}

export interface FindCommandOptions {
  limit?: number;
  owner?: string;
  registry?: string;
  install?: boolean;
  try?: boolean;
  includeUntrusted?: boolean;
  trustedOnly?: boolean;
  offline?: boolean;
  dir?: string;
  json?: boolean;
  fetchImpl?: typeof fetch;
}

const DEFAULT_REGISTRY_BASE = "https://skills.sh";
const GITHUB_OWNER_REPO_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const SAFE_REMOTE_SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_REGISTRY_RESPONSE_BYTES = 2 * 1024 * 1024;

function isValidGitHubOwnerRepo(value: string): boolean {
  if (!GITHUB_OWNER_REPO_RE.test(value)) return false;
  const [, repo] = value.split("/");
  return Boolean(repo && repo !== "." && repo !== "..");
}

const SAFE_FORGE_PATH_SEG_RE = /^[A-Za-z0-9._-]+$/;

function isValidKnownForgeHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "gitlab.com" && host !== "bitbucket.org") {
      return false;
    }
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length < 2) return false;
    return segs.every((s) => s !== "." && s !== ".." && SAFE_FORGE_PATH_SEG_RE.test(s));
  } catch {
    return false;
  }
}

function extractSourceOwner(
  source: string,
  isGitHubRepo: boolean,
): { owner: string | null; isGitHubHost: boolean } {
  if (isGitHubRepo) {
    return { owner: source.split("/")[0] ?? null, isGitHubHost: true };
  }
  if (!isValidKnownForgeHttpsUrl(source)) {
    return { owner: null, isGitHubHost: false };
  }
  try {
    const parsed = new URL(source);
    const segs = parsed.pathname.split("/").filter(Boolean);
    return {
      owner: segs[0] ?? null,
      isGitHubHost: parsed.hostname.toLowerCase() === "github.com",
    };
  } catch {
    return { owner: null, isGitHubHost: false };
  }
}

function getRegistryBaseUrl(): string {
  const raw = (
    process.env.SKILLCTL_REGISTRY_URL ||
    process.env.SKILLS_API_URL ||
    DEFAULT_REGISTRY_BASE
  ).trim();
  return normalizeRegistryUrl(raw) ?? DEFAULT_REGISTRY_BASE;
}

function formatInstallCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export async function searchRemoteSkills(
  query: string,
  options: {
    limit?: number;
    owner?: string;
    baseUrl?: string;
    registryName?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ results: RemoteSkillResult[]; registry: string }> {
  if (process.env.SKILLCTL_OFFLINE === "1") {
    throw new Error("Offline mode (SKILLCTL_OFFLINE=1): remote registry queries are disabled.");
  }
  if (options.limit !== undefined && (!Number.isFinite(options.limit) || options.limit < 1)) {
    throw new Error("Invalid --limit value. Must be a positive integer.");
  }
  let base: string;
  if (options.baseUrl) {
    const validated = normalizeRegistryUrl(options.baseUrl);
    if (!validated) {
      throw new Error(
        `Unsafe registry URL "${options.baseUrl}". Only HTTPS (or http://localhost) URLs without credentials are allowed.`,
      );
    }
    base = validated;
  } else {
    base = getRegistryBaseUrl();
  }
  const registryName = options.registryName ?? "skills.sh";
  const requestedLimit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 15)));
  const fetchLimit = options.owner ? Math.min(50, requestedLimit * 3) : requestedLimit;
  const endpoint = `${base}/api/search?q=${encodeURIComponent(query)}&limit=${fetchLimit}`;
  const fetcher = options.fetchImpl ?? fetch;

  const res = await fetcher(endpoint, {
    headers: {
      accept: "application/json",
      "user-agent": "skillctl-cli",
    },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`Registry search failed (HTTP ${res.status})`);
  }

  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_REGISTRY_RESPONSE_BYTES) {
      throw new Error("Registry response exceeded size limit.");
    }
  }

  let data: {
    skills?: Array<{
      id?: unknown;
      name?: unknown;
      skillId?: unknown;
      source?: unknown;
      installs?: unknown;
    }>;
  };
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_REGISTRY_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error("Registry response exceeded size limit.");
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const rawText = Buffer.concat(chunks).toString("utf8");
    data = JSON.parse(rawText);
  } else if (typeof res.text === "function") {
    const rawText = await res.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_REGISTRY_RESPONSE_BYTES) {
      throw new Error("Registry response exceeded size limit.");
    }
    data = JSON.parse(rawText);
  } else {
    data = (await res.json()) as typeof data;
  }

  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.skills)) {
    throw new Error(
      "Registry response has invalid schema (expected JSON object with skills array).",
    );
  }

  const rawSkills = data.skills;
  const ownerNeedle = options.owner?.trim().toLowerCase();
  const results: RemoteSkillResult[] = [];

  for (const item of rawSkills) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.skillId === "string"
          ? item.skillId.trim()
          : "";
    const source = typeof item.source === "string" ? item.source.trim() : "";
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${source}/${name}`;
    const installs =
      typeof item.installs === "number" && Number.isFinite(item.installs) ? item.installs : 0;

    if (!name || !source) continue;

    const isGitHubRepo = isValidGitHubOwnerRepo(source);
    const isKnownForgeRepo = isGitHubRepo || isValidKnownForgeHttpsUrl(source);
    if (ownerNeedle) {
      const { owner: extractedOwner } = extractSourceOwner(source, isGitHubRepo);
      const repoOwner = extractedOwner ? extractedOwner.toLowerCase() : "";
      if (repoOwner !== ownerNeedle) continue;
    }

    const encodedId = id
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    results.push({
      id,
      name,
      source,
      installs,
      isGitHubRepo,
      isKnownForgeRepo,
      registryName,
      registryUrl: base,
      url: `${base}/${encodedId}`,
    });

    if (results.length >= requestedLimit) break;
  }

  return { results, registry: base };
}

export async function runFindCommand(
  query: string,
  options: FindCommandOptions = {},
): Promise<void> {
  const cleaned = query.trim();
  if (!cleaned) {
    console.error(pc.red("Search query cannot be empty."));
    process.exitCode = 1;
    return;
  }
  if (options.install && options.try) {
    console.error(pc.red("Cannot combine --install with --try. Pick one."));
    process.exitCode = 1;
    return;
  }

  const isOffline = Boolean(options.offline || process.env.SKILLCTL_OFFLINE === "1");
  if (isOffline) {
    const msg =
      "Offline mode (--offline): cannot query remote skill registry. Use `skillctl search <query>` to search your local library.";
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            offline: true,
            query: cleaned,
            count: 0,
            results: [],
            error: msg,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`${badge("offline", "yellow")} ${pc.red(msg)}`);
    }
    process.exitCode = 1;
    return;
  }

  // Load config (non-fatal) for custom registries, trustedOwners, and local similar-skill overlap checks
  let trustedOwners: string[] | undefined;
  let configuredRegistries: Record<string, { url: string; trusted?: boolean }> = {};
  let localSkillsCache: Awaited<ReturnType<typeof listLibrarySkills>> = [];
  try {
    if (await configExists()) {
      const config = await loadConfig();
      trustedOwners = config.trustedOwners;
      configuredRegistries = config.registries ?? {};
      localSkillsCache = await listLibrarySkills(
        config.libraryPath,
        getPrivateLibraryPath(config),
        config.extraLibraries,
      );
    }
  } catch {
    // Non-fatal: `find` should still work if config/library is unreadable
  }

  // Resolve target registries to query
  const targets: Array<{ name: string; url?: string; trustedRegistry: boolean }> = [];
  if (options.registry?.trim()) {
    const requested = options.registry.trim().toLowerCase();
    if (requested === "default" || requested === "skills.sh") {
      targets.push({ name: "skills.sh", trustedRegistry: false });
    } else if (Object.hasOwn(configuredRegistries, requested)) {
      const entry = configuredRegistries[requested]!;
      targets.push({ name: requested, url: entry.url, trustedRegistry: Boolean(entry.trusted) });
    } else {
      const available = ["skills.sh", ...Object.keys(configuredRegistries).sort()].join(", ");
      const msg = `Unknown registry "${options.registry}". Configured registries: ${available}. Add one with \`skillctl registry add <name> <url>\`.`;
      if (options.json) {
        console.log(JSON.stringify({ query: cleaned, count: 0, results: [], error: msg }, null, 2));
      } else {
        console.error(pc.red(sanitizeTerminalText(msg)));
      }
      process.exitCode = 1;
      return;
    }
  } else {
    targets.push({ name: "skills.sh", trustedRegistry: false });
    for (const [regName, entry] of Object.entries(configuredRegistries).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      targets.push({ name: regName, url: entry.url, trustedRegistry: Boolean(entry.trusted) });
    }
  }

  const rawResults: RemoteSkillResult[] = [];
  const queriedRegistries: string[] = [];
  const registryErrors: Array<{ registry: string; error: string }> = [];
  const trustedRegistryNames = new Set<string>(
    targets.filter((t) => t.trustedRegistry).map((t) => t.name),
  );

  for (const target of targets) {
    try {
      const res = await searchRemoteSkills(cleaned, {
        limit: options.limit,
        owner: options.owner,
        baseUrl: target.url,
        registryName: target.name,
        fetchImpl: options.fetchImpl,
      });
      queriedRegistries.push(res.registry);
      rawResults.push(...res.results);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      registryErrors.push({ registry: target.name, error: msg });
    }
  }

  if (queriedRegistries.length === 0) {
    const firstErr = registryErrors[0]?.error ?? "Unknown error";
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            query: cleaned,
            count: 0,
            results: [],
            error: `Failed to query remote skill registry: ${firstErr}`,
            registryErrors,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(
        pc.red(`Failed to query remote skill registry: ${sanitizeTerminalText(firstErr)}`),
      );
    }
    process.exitCode = 1;
    return;
  }

  const registry = queriedRegistries.join(", ");

  // Deduplicate merged results across registries by (source, name), preferring trusted registries then higher installs
  const dedupedMap = new Map<string, RemoteSkillResult>();
  for (const item of rawResults) {
    const key = `${item.source.toLowerCase()}\0${item.name.toLowerCase()}`;
    const existing = dedupedMap.get(key);
    if (!existing) {
      dedupedMap.set(key, item);
      continue;
    }
    const existingTrusted = Boolean(
      existing.registryName && trustedRegistryNames.has(existing.registryName),
    );
    const itemTrusted = Boolean(item.registryName && trustedRegistryNames.has(item.registryName));
    if (
      (itemTrusted && !existingTrusted) ||
      (itemTrusted === existingTrusted && item.installs > existing.installs)
    ) {
      dedupedMap.set(key, item);
    }
  }
  const mergedResults = [...dedupedMap.values()];

  const similarByCandidate = new Map<string, SimilarSkillMatch[]>();
  if (localSkillsCache.length > 0 && mergedResults.length > 0) {
    const uniqueCandidates = [...new Map(mergedResults.map((r) => [r.name, r])).values()];
    const matches = findSimilarLibrarySkills(uniqueCandidates, localSkillsCache, {
      includeNameOnly: true,
    });
    for (const m of matches) {
      const list = similarByCandidate.get(m.candidate) ?? [];
      list.push(m);
      similarByCandidate.set(m.candidate, list);
    }
  }

  // Filter out untrusted non-forge hosts (e.g. surge.sh, trycloudflare.com, loca.lt) by default
  const isAllowedHost = (r: RemoteSkillResult): boolean =>
    r.isGitHubRepo ||
    (Boolean(r.isKnownForgeRepo) && Boolean(r.registryName && r.registryName !== "skills.sh"));

  const hiddenUntrustedCount = options.includeUntrusted
    ? 0
    : mergedResults.filter((r) => !isAllowedHost(r)).length;
  const results = options.includeUntrusted ? mergedResults : mergedResults.filter(isAllowedHost);

  const enriched = results.map((r) => {
    const { owner, isGitHubHost } = extractSourceOwner(r.source, r.isGitHubRepo);
    const isFromTrustedRegistry = Boolean(
      r.registryName && trustedRegistryNames.has(r.registryName),
    );
    const isTrustedOwner =
      isFromTrustedRegistry ||
      (isGitHubHost && owner ? isTrustedGitHubOwner(owner, trustedOwners) : false);
    const typosquatWarning = isFromTrustedRegistry
      ? null
      : isGitHubHost
        ? checkSkillTyposquatting(r.name, owner, trustedOwners)
        : null;
    return {
      ...r,
      isTrustedOwner,
      untrustedHost: !isAllowedHost(r),
      ...(typosquatWarning ? { typosquatWarning } : {}),
    };
  });

  const maxVisible = Math.max(1, Math.min(50, Math.floor(options.limit ?? 15)));
  const visibleResults = (
    options.trustedOnly ? enriched.filter((r) => r.isTrustedOwner) : enriched
  ).slice(0, maxVisible);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          query: cleaned,
          registry,
          ...(queriedRegistries.length > 1 ? { registries: queriedRegistries } : {}),
          ...(registryErrors.length > 0 ? { registryErrors } : {}),
          count: visibleResults.length,
          hiddenUntrustedCount,
          installCountsUnverified: true,
          results: visibleResults.map((r) => {
            const safeInstallable = isAllowedHost(r) && SAFE_REMOTE_SKILL_RE.test(r.name);
            const similar = similarByCandidate.get(r.name) ?? [];
            return {
              ...r,
              installCommand: safeInstallable
                ? `skillctl install ${r.source} --skill ${r.name}`
                : null,
              tryCommand: safeInstallable ? `skillctl try ${r.source} --skill ${r.name}` : null,
              ...(similar.length > 0
                ? {
                    similarInLibrary: similar.map((s) => ({
                      skill: s.existingSkill,
                      similarity: s.similarity,
                      reason: s.reason,
                      sharedKeywords: s.sharedKeywords,
                    })),
                  }
                : {}),
            };
          }),
        },
        null,
        2,
      ),
    );
    return;
  }

  for (const err of registryErrors) {
    console.warn(
      pc.yellow(
        `${icons.warn} Registry "${sanitizeTerminalText(err.registry)}" failed: ${sanitizeTerminalText(err.error)}`,
      ),
    );
  }

  console.log(
    sectionHeader(
      `Remote skills: "${sanitizeTerminalText(cleaned)}"`,
      `${visibleResults.length} result(s) · ${registry}`,
    ),
  );

  if (visibleResults.length === 0) {
    console.log(`  ${pc.yellow("No matching skills found in the remote registry.")}`);
    if (hiddenUntrustedCount > 0) {
      console.log(
        pc.dim(
          `  Filtered out ${hiddenUntrustedCount} untrusted non-GitHub host(s) (pass --include-untrusted to inspect).`,
        ),
      );
    }
    console.log("");
    return;
  }

  const nameWidth = Math.min(
    32,
    Math.max(14, ...visibleResults.map((r) => sanitizeTerminalText(r.name).length)),
  );

  for (const r of visibleResults) {
    const badges: string[] = [
      !r.untrustedHost
        ? badge(
            r.isTrustedOwner ? "trusted" : r.isGitHubRepo ? "github" : "forge",
            r.isTrustedOwner ? "green" : "cyan",
          )
        : badge("UNTRUSTED", "red"),
    ];
    if (r.registryName && r.registryName !== "skills.sh") {
      badges.push(badge(r.registryName, "magenta"));
    }
    if (r.installs > 0) {
      badges.push(badge(`${formatInstallCount(r.installs)} installs`, "dim"));
    }
    if (r.typosquatWarning) {
      badges.push(badge("TYPOSQUAT?", "red"));
    }
    const similar = similarByCandidate.get(r.name);
    if (similar && similar.length > 0) {
      const top = similar[0]!;
      badges.push(
        top.reason === "same-name"
          ? badge("in library", "yellow")
          : badge(`similar: ${sanitizeTerminalText(top.existingSkill)}`, "yellow"),
      );
    }
    // Keep the row concise so repository names are never awkwardly truncated
    const hint = r.isGitHubRepo ? r.source : `${r.source} (${r.url})`;
    console.log(
      formatSkillRow({
        name: r.name,
        nameWidth,
        badges,
        description: hint,
      }),
    );
  }

  console.log(
    pc.dim(
      "\n  Note: skills.sh install counts are unverified anonymous telemetry. Always inspect unfamiliar repos.",
    ),
  );
  if (hiddenUntrustedCount > 0) {
    console.log(
      pc.dim(
        `  Filtered out ${hiddenUntrustedCount} untrusted non-GitHub host(s) (pass --include-untrusted to inspect).`,
      ),
    );
  }

  const visibleSimilarCount = new Set(
    visibleResults.filter((r) => similarByCandidate.has(r.name)).map((r) => r.name),
  ).size;
  if (visibleSimilarCount > 0) {
    console.log(
      pc.yellow(
        `  ${icons.warn} ${visibleSimilarCount} result(s) overlap with skills already in your library (marked above).`,
      ),
    );
  }

  const installable = visibleResults.filter(
    (r) => !r.untrustedHost && SAFE_REMOTE_SKILL_RE.test(r.name),
  );

  if (options.install || options.try) {
    const modeLabel = options.try ? "try" : "install";
    if (installable.length === 0) {
      console.log(`\n  ${pc.yellow("No directly installable GitHub skills in these results.")}\n`);
      return;
    }
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          `\nInteractive --${modeLabel} requires a TTY. Run \`skillctl ${modeLabel} <owner/repo> --skill <name>\` directly.`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    console.log("");
    const chosen = await p.select({
      message: options.try
        ? "Select a remote skill to try temporarily in this project (scanned by skillctl audit):"
        : "Select a remote skill to install into your library (scanned by skillctl audit):",
      options: installable.map((r) => ({
        value: `${r.source}\0${r.name}`,
        label: `${sanitizeTerminalText(r.name)} ${pc.dim(`(${sanitizeTerminalText(r.source)})`)}${r.isTrustedOwner ? pc.green(" [trusted]") : ""}`,
        hint: r.installs > 0 ? `${formatInstallCount(r.installs)} unverified installs` : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    const [src, skillName] = String(chosen).split("\0") as [string, string];
    // Wrap GitHub `owner/repo` shorthand in full HTTPS URL so a matching local directory cannot shadow remote install;
    // pass full HTTPS forge URLs (e.g. GitLab/Bitbucket from custom registries) directly.
    const installSource = isValidGitHubOwnerRepo(src) ? `https://github.com/${src}.git` : src;
    if (options.try) {
      await runTryCommand(installSource, {
        skill: [skillName],
        dir: options.dir,
      });
    } else {
      await runInstallCommand(installSource, {
        skill: [skillName],
        dir: options.dir,
      });
    }
    return;
  }

  const top = installable.find((r) => r.isTrustedOwner) ?? installable[0];
  if (top) {
    const safeQueryArg = sanitizeTerminalText(cleaned);
    const quotedQuery = /\s/.test(safeQueryArg)
      ? `"${safeQueryArg.replace(/"/g, '\\"')}"`
      : safeQueryArg;
    console.log("");
    console.log(
      `  ${icons.arrow} ${pc.dim("Try in this project:")}  ${pc.cyan(`skillctl try ${top.source} --skill ${top.name}`)}`,
    );
    console.log(
      `  ${icons.arrow} ${pc.dim("Install to library:")}  ${pc.cyan(`skillctl install ${top.source} --skill ${top.name}`)}`,
    );
    console.log(
      `  ${icons.arrow} ${pc.dim("Interactive picker:")}  ${pc.dim(`skillctl find ${quotedQuery} --try`)} ${pc.dim("or")} ${pc.dim(`--install`)}\n`,
    );
  } else {
    console.log(
      `\n  ${icons.arrow} ${pc.dim("Tip: run `skillctl try <owner/repo> --skill <name>` or `skillctl install <owner/repo> --skill <name>`.")}\n`,
    );
  }
}
