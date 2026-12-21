import * as p from "@clack/prompts";
import pc from "picocolors";
import { badge, formatSkillRow, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";
import { runInstallCommand } from "./install.js";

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
  json?: boolean;
  fetchImpl?: typeof fetch;
}

const DEFAULT_REGISTRY_BASE = "https://skills.sh";
const GITHUB_OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

function getRegistryBaseUrl(): string {
  const raw = (
    process.env.SKILLCTL_REGISTRY_URL ||
    process.env.SKILLS_API_URL ||
    DEFAULT_REGISTRY_BASE
  ).trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return DEFAULT_REGISTRY_BASE;
    }
    return parsed.origin;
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
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`Registry search failed (HTTP ${res.status})`);
  }

  const data = (await res.json()) as {
    skills?: Array<{
      id?: unknown;
      name?: unknown;
      skillId?: unknown;
      source?: unknown;
      installs?: unknown;
    }>;
  };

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

    const isGitHubRepo = GITHUB_OWNER_REPO_RE.test(source);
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

  const { results, registry } = searchResult;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          query: cleaned,
          registry,
          count: results.length,
          results: results.map((r) => ({
            ...r,
            installCommand:
              r.isGitHubRepo && SAFE_SEGMENT_RE.test(r.name)
                ? `skillctl install ${r.source} --skill ${r.name}`
                : null,
          })),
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
      `${results.length} result(s) · ${registry}`,
    ),
  );

  if (results.length === 0) {
    console.log(
      `  ${pc.yellow("No matching skills found in the remote registry.")}\n`,
    );
    return;
  }

  const nameWidth = Math.min(
    32,
    Math.max(14, ...results.map((r) => sanitizeTerminalText(r.name).length)),
  );

  for (const r of results) {
    const badges: string[] = [
      badge(r.isGitHubRepo ? "github" : "web", r.isGitHubRepo ? "cyan" : "dim"),
    ];
    if (r.installs > 0) {
      badges.push(badge(`${formatInstallCount(r.installs)} installs`, "dim"));
    }
    const hint = r.isGitHubRepo
      ? `${r.source}  →  skillctl install ${r.source} --skill ${r.name}`
      : `${r.source}  (${r.url})`;
    console.log(
      formatSkillRow({
        name: r.name,
        nameWidth,
        badges,
        description: hint,
      }),
    );
  }

  if (options.install) {
    const installable = results.filter(
      (r) => r.isGitHubRepo && SAFE_SEGMENT_RE.test(r.name),
    );
    if (installable.length === 0) {
      console.log(
        `\n  ${pc.yellow("No directly installable GitHub skills in these results.")}\n`,
      );
      return;
    }
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      console.error(
        pc.red(
          "\nInteractive --install requires a TTY. Run `skillctl install <owner/repo> --skill <name>` directly.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    console.log("");
    const chosen = await p.select({
      message: "Select a remote skill to install (scanned by skillctl audit):",
      options: installable.map((r) => ({
        value: `${r.source}\0${r.name}`,
        label: `${sanitizeTerminalText(r.name)} ${pc.dim(`(${sanitizeTerminalText(r.source)})`)}`,
        hint: r.installs > 0 ? `${formatInstallCount(r.installs)} installs` : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    const [src, skillName] = String(chosen).split("\0") as [string, string];
    await runInstallCommand(src, { skill: [skillName] });
    return;
  }

  console.log(
    `\n  ${icons.arrow} ${pc.dim("Tip: run `skillctl try <owner/repo> --skill <name>` to test in this project without adding to your dotfiles, or `skillctl install <owner/repo> --skill <name>`.")}\n`,
  );
}
