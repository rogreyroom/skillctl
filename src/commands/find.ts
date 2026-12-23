import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  findSimilarLibrarySkills,
  type SimilarSkillMatch,
} from "../collisions.js";
import { configExists, loadConfig } from "../config.js";
import { listLibrarySkills } from "../library.js";
import { getPrivateLibraryPath } from "../paths.js";
import {
  checkSkillTyposquatting,
  isTrustedGitHubOwner,
} from "../provenance.js";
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
  url: string;
}

export interface FindCommandOptions {
  limit?: number;
  owner?: string;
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

function getRegistryBaseUrl(): string {
  const raw = (
    process.env.SKILLCTL_REGISTRY_URL ||
    process.env.SKILLS_API_URL ||
    DEFAULT_REGISTRY_BASE
  ).trim();
  try {
    const parsed = new URL(raw);
    const isLocalHost =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLocalHost)
    ) {
      return DEFAULT_REGISTRY_BASE;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return DEFAULT_REGISTRY_BASE;
  }
}

function formatInstallCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export async function searchRemoteSkills(
  query: string,
  options: { limit?: number; owner?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ results: RemoteSkillResult[]; registry: string }> {
  if (process.env.SKILLCTL_OFFLINE === "1") {
    throw new Error("Offline mode (SKILLCTL_OFFLINE=1): remote registry queries are disabled.");
  }
  if (
    options.limit !== undefined &&
    (!Number.isFinite(options.limit) || options.limit < 1)
  ) {
    throw new Error("Invalid --limit value. Must be a positive integer.");
  }
  const base = getRegistryBaseUrl();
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

  const rawSkills = Array.isArray(data?.skills) ? data.skills : [];
  const ownerNeedle = options.owner?.trim().toLowerCase();
  const results: RemoteSkillResult[] = [];

  for (const item of rawSkills) {
    const name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.skillId === "string"
          ? item.skillId.trim()
          : "";
    const source = typeof item.source === "string" ? item.source.trim() : "";
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${source}/${name}`;
    const installs =
      typeof item.installs === "number" && Number.isFinite(item.installs)
        ? item.installs
        : 0;

    if (!name || !source) continue;

    const isGitHubRepo = isValidGitHubOwnerRepo(source);
    if (ownerNeedle) {
      const repoOwner = isGitHubRepo ? source.split("/")[0]!.toLowerCase() : "";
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

  const isOffline = Boolean(
    options.offline || process.env.SKILLCTL_OFFLINE === "1",
  );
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

  let searchResult: { results: RemoteSkillResult[]; registry: string };
  try {
    searchResult = await searchRemoteSkills(cleaned, {
      limit: options.limit,
      owner: options.owner,
      fetchImpl: options.fetchImpl,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(pc.red(`Failed to query remote skill registry: ${sanitizeTerminalText(msg)}`));
    process.exitCode = 1;
    return;
  }

  const { results: rawResults, registry } = searchResult;

  // Load config (non-fatal) for trustedOwners and local similar-skill overlap checks
  let trustedOwners: string[] | undefined;
  const similarByCandidate = new Map<string, SimilarSkillMatch[]>();
  try {
    if (await configExists()) {
      const config = await loadConfig();
      trustedOwners = config.trustedOwners;
      const localSkills = await listLibrarySkills(
        config.libraryPath,
        getPrivateLibraryPath(config),
        config.extraLibraries,
      );
      if (localSkills.length > 0 && rawResults.length > 0) {
        const uniqueCandidates = [...new Map(rawResults.map((r) => [r.name, r])).values()];
        const matches = findSimilarLibrarySkills(uniqueCandidates, localSkills, {
          includeNameOnly: true,
        });
        for (const m of matches) {
          const list = similarByCandidate.get(m.candidate) ?? [];
          list.push(m);
          similarByCandidate.set(m.candidate, list);
        }
      }
    }
  } catch {
    // Non-fatal: `find` should still work if config/library is unreadable
  }

  // Filter out untrusted non-GitHub hosts (e.g. surge.sh, trycloudflare.com, loca.lt) by default
  const hiddenUntrustedCount = options.includeUntrusted
    ? 0
    : rawResults.filter((r) => !r.isGitHubRepo).length;
  let results = options.includeUntrusted
    ? rawResults
    : rawResults.filter((r) => r.isGitHubRepo);

  const enriched = results.map((r) => {
    const owner = r.isGitHubRepo ? r.source.split("/")[0] ?? null : null;
    const isTrustedOwner = owner
      ? isTrustedGitHubOwner(owner, trustedOwners)
      : false;
    const typosquatWarning = checkSkillTyposquatting(
      r.name,
      owner,
      trustedOwners,
    );
    return {
      ...r,
      isTrustedOwner,
      untrustedHost: !r.isGitHubRepo,
      ...(typosquatWarning ? { typosquatWarning } : {}),
    };
  });

  const visibleResults = options.trustedOnly
    ? enriched.filter((r) => r.isTrustedOwner)
    : enriched;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          query: cleaned,
          registry,
          count: visibleResults.length,
          hiddenUntrustedCount,
          installCountsUnverified: true,
          results: visibleResults.map((r) => {
            const safeInstallable =
              r.isGitHubRepo && SAFE_REMOTE_SKILL_RE.test(r.name);
            const similar = similarByCandidate.get(r.name) ?? [];
            return {
              ...r,
              installCommand: safeInstallable
                ? `skillctl install ${r.source} --skill ${r.name}`
                : null,
              tryCommand: safeInstallable
                ? `skillctl try ${r.source} --skill ${r.name}`
                : null,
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

  console.log(
    sectionHeader(
      `Remote skills: "${sanitizeTerminalText(cleaned)}"`,
      `${visibleResults.length} result(s) · ${registry}`,
    ),
  );

  if (visibleResults.length === 0) {
    console.log(
      `  ${pc.yellow("No matching skills found in the remote registry.")}`,
    );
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
      r.isGitHubRepo
        ? badge(r.isTrustedOwner ? "trusted" : "github", r.isTrustedOwner ? "green" : "cyan")
        : badge("UNTRUSTED", "red"),
    ];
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
    visibleResults
      .filter((r) => similarByCandidate.has(r.name))
      .map((r) => r.name),
  ).size;
  if (visibleSimilarCount > 0) {
    console.log(
      pc.yellow(
        `  ${icons.warn} ${visibleSimilarCount} result(s) overlap with skills already in your library (marked above).`,
      ),
    );
  }

  const installable = visibleResults.filter(
    (r) => r.isGitHubRepo && SAFE_REMOTE_SKILL_RE.test(r.name),
  );

  if (options.install || options.try) {
    const modeLabel = options.try ? "try" : "install";
    if (installable.length === 0) {
      console.log(
        `\n  ${pc.yellow("No directly installable GitHub skills in these results.")}\n`,
      );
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
    // Pass full HTTPS GitHub URL so a matching local `owner/repo` directory cannot shadow remote install
    if (options.try) {
      await runTryCommand(`https://github.com/${src}.git`, {
        skill: [skillName],
        dir: options.dir,
      });
    } else {
      await runInstallCommand(`https://github.com/${src}.git`, {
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
