import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pc from "picocolors";
import { isArchiveFileName } from "../archive.js";
import { loadConfig } from "../config.js";
import {
  getGitHeadSha,
  isValidGitRef,
  parseGitSource,
  parseNpmInstallSource,
  resolveLocalSkillSource,
} from "../install/sources.js";
import { isOfflineMode, loadLibraryIndex } from "../library.js";
import { redactUrlCredentials } from "../paths.js";
import type { AppConfig, LibraryIndex } from "../types.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

const execFileAsync = promisify(execFile);

export type OutdatedStatus =
  | "outdated"
  | "up-to-date"
  | "pinned"
  | "unknown"
  | "unsupported"
  | "error";

export interface OutdatedSkillDetail {
  name: string;
  source: string;
  status: OutdatedStatus;
  localCommit?: string;
  remoteCommit?: string;
  compareUrl?: string;
  pinned?: boolean;
  ref?: string;
  hasNewerUpstream?: boolean;
  note?: string;
}

export type LsRemoteRunner = (repoUrl: string, ref?: string) => Promise<string | null>;

export interface OutdatedCommandOptions {
  group?: string;
  offline?: boolean;
  json?: boolean;
  lsRemoteRunner?: LsRemoteRunner;
}

export interface CollectOutdatedOptions {
  skillNames?: string[];
  group?: string;
  offline?: boolean;
  lsRemoteRunner?: LsRemoteRunner;
  config?: AppConfig;
  index?: LibraryIndex;
}

export interface CollectOutdatedResult {
  isOffline: boolean;
  missingGroup?: string;
  details: OutdatedSkillDetail[];
}

const VALID_HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Build a safe HTTPS compare URL for GitHub or GitLab repositories when both
 * local and remote commit SHAs are known and differ. Never leaks credentials
 * and returns null for local paths, npm packages, or unrecognized hosts.
 */
export function buildUpstreamCompareUrl(
  source: string,
  fromCommit?: string,
  toCommit?: string,
): string | null {
  if (
    !fromCommit ||
    !toCommit ||
    !VALID_HEX_SHA_RE.test(fromCommit) ||
    !VALID_HEX_SHA_RE.test(toCommit)
  ) {
    return null;
  }
  const fromLower = fromCommit.toLowerCase();
  const toLower = toCommit.toLowerCase();
  if (fromLower === toLower || fromLower.startsWith(toLower) || toLower.startsWith(fromLower)) {
    return null;
  }
  const parsed = parseGitSource(source);
  if (!parsed) return null;

  const repoUrl = parsed.repoUrl.trim();
  const fromShort = fromLower.slice(0, 12);
  const toShort = toLower.slice(0, 12);

  let host: string | null = null;
  let repoPath: string | null = null;

  const scpMatch = repoUrl.match(/^git@([A-Za-z0-9.-]+):(.+?)\/?(?:\.git)?\/?$/i);
  if (scpMatch) {
    host = scpMatch[1]!.toLowerCase();
    repoPath = scpMatch[2]!.replace(/\/+$/, "").replace(/\.git$/i, "");
  } else {
    try {
      const url = new URL(repoUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        return null;
      }
      host = url.hostname.toLowerCase();
      repoPath = url.pathname
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .replace(/\.git$/i, "");
    } catch {
      return null;
    }
  }

  if (!host || !repoPath) return null;
  const segments = repoPath.split("/").filter(Boolean);
  if (
    segments.length < 2 ||
    segments.some((seg) => seg === "." || seg === ".." || !SAFE_REPO_SEGMENT_RE.test(seg))
  ) {
    return null;
  }

  if (host === "github.com") {
    if (segments.length !== 2) return null;
    return `https://github.com/${segments[0]}/${segments[1]}/compare/${fromShort}...${toShort}`;
  }

  if (host === "gitlab.com") {
    return `https://gitlab.com/${segments.join("/")}/-/compare/${fromShort}...${toShort}`;
  }

  if (host === "bitbucket.org") {
    if (segments.length !== 2) return null;
    return `https://bitbucket.org/${segments[0]}/${segments[1]}/branches/compare/${toShort}..${fromShort}`;
  }

  // Self-hosted HTTPS GitLab instances identified via `/-/tree/` browser URLs
  if (repoUrl.startsWith("https://") && source.includes("/-/tree/")) {
    return `https://${host}/${segments.join("/")}/-/compare/${fromShort}...${toShort}`;
  }

  return null;
}

function parseLsRemoteSha(stdout: string): string | null {
  // Prefer peeled annotated-tag commit SHA (`^{}`) if present
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let fallback: string | null = null;
  for (const line of lines) {
    const match = line.match(/^([0-9a-f]{40})\t(.+)$/);
    if (!match) continue;
    const [, sha, refName] = match;
    if (refName!.endsWith("^{}")) {
      return sha!;
    }
    if (!fallback) {
      fallback = sha!;
    }
  }
  return fallback;
}

export async function defaultLsRemote(repoUrl: string, ref?: string): Promise<string | null> {
  if (ref && !isValidGitRef(ref)) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  const refSpec = ref ? `refs/heads/${ref}` : "HEAD";
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const { stdout } = await execFileAsync("git", ["ls-remote", "--", repoUrl, refSpec], {
    timeout: 15_000,
    env,
  });
  const branchSha = parseLsRemoteSha(stdout);
  if (branchSha) return branchSha;

  // Fallback for tags (including peeled annotated tags `^{}`) or explicit refs if refs/heads/<ref> returned empty
  if (ref) {
    const fallback = await execFileAsync(
      "git",
      ["ls-remote", "--", repoUrl, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, ref],
      { timeout: 15_000, env },
    );
    return parseLsRemoteSha(fallback.stdout);
  }
  return null;
}

export async function collectOutdatedDetails(
  options: CollectOutdatedOptions = {},
): Promise<CollectOutdatedResult> {
  const isOffline = isOfflineMode(options.offline);
  const config = options.config ?? (await loadConfig());
  const index = options.index ?? (await loadLibraryIndex(config.libraryPath));
  const lsRemote = options.lsRemoteRunner ?? defaultLsRemote;

  let candidateNames: string[];
  if (options.skillNames !== undefined) {
    candidateNames = options.skillNames.filter(
      (name) => Object.hasOwn(index.skills, name) && Boolean(index.skills[name]?.source),
    );
  } else if (options.group !== undefined) {
    const groupName = options.group.trim().replace(/^@/, "");
    const members =
      index.groups && Object.hasOwn(index.groups, groupName) ? index.groups[groupName] : undefined;
    if (!Array.isArray(members)) {
      return {
        isOffline,
        missingGroup: groupName,
        details: [],
      };
    }
    candidateNames = members.filter((name) => Boolean(index.skills[name]?.source));
  } else {
    candidateNames = Object.entries(index.skills)
      .filter(([, entry]) => Boolean(entry.source))
      .map(([name]) => name);
  }

  candidateNames = [...new Set(candidateNames)].sort();
  if (candidateNames.length === 0) {
    return { isOffline, details: [] };
  }

  // Group by source so each upstream repository is queried only once
  const bySource = new Map<string, string[]>();
  for (const name of candidateNames) {
    const src = index.skills[name]!.source!;
    const list = bySource.get(src) ?? [];
    list.push(name);
    bySource.set(src, list);
  }

  const details: OutdatedSkillDetail[] = [];

  for (const [source, names] of bySource) {
    const safeSource = redactUrlCredentials(source);
    if (isArchiveFileName(source) && !/^https?:\/\//i.test(source) && !/^git@/i.test(source)) {
      for (const name of names) {
        const entry = index.skills[name]!;
        details.push({
          name,
          source: safeSource,
          status: "unsupported",
          ...(entry.commit ? { localCommit: entry.commit } : {}),
          ...(entry.pinned ? { pinned: true } : {}),
          note: "installed from local archive (re-install with `skillctl install <archive> --overwrite`)",
        });
      }
      continue;
    }

    const localResolved = await resolveLocalSkillSource(source);

    if (localResolved) {
      const headSha = await getGitHeadSha(localResolved);
      for (const name of names) {
        const entry = index.skills[name]!;
        const localCommit = entry.commit;
        if (!headSha) {
          details.push({
            name,
            source: safeSource,
            status: "unknown",
            ...(localCommit ? { localCommit } : {}),
            ...(entry.pinned ? { pinned: true } : {}),
            ...(entry.ref ? { ref: entry.ref } : {}),
            note: "local non-git directory (run `skillctl update --dry-run` to diff)",
          });
          continue;
        }
        if (localCommit && localCommit === headSha) {
          details.push({
            name,
            source: safeSource,
            status: "up-to-date",
            localCommit,
            remoteCommit: headSha,
            ...(entry.pinned ? { pinned: true } : {}),
            ...(entry.ref ? { ref: entry.ref } : {}),
          });
        } else if (entry.pinned) {
          details.push({
            name,
            source: safeSource,
            status: "pinned",
            ...(localCommit ? { localCommit } : {}),
            remoteCommit: headSha,
            pinned: true,
            ...(entry.ref ? { ref: entry.ref } : {}),
            hasNewerUpstream: Boolean(!localCommit || localCommit !== headSha),
          });
        } else if (!localCommit) {
          details.push({
            name,
            source: safeSource,
            status: "unknown",
            remoteCommit: headSha,
            note: "no local commit recorded",
          });
        } else {
          details.push({
            name,
            source: safeSource,
            status: "outdated",
            localCommit,
            remoteCommit: headSha,
          });
        }
      }
      continue;
    }

    const npmPkg = parseNpmInstallSource(source);
    if (npmPkg) {
      for (const name of names) {
        const entry = index.skills[name]!;
        details.push({
          name,
          source: safeSource,
          status: "unsupported",
          ...(entry.commit ? { localCommit: entry.commit } : {}),
          ...(entry.pinned ? { pinned: true } : {}),
          note: "npm installer (run `skillctl update --dry-run` to check)",
        });
      }
      continue;
    }

    const parsed = parseGitSource(source);
    if (!parsed) {
      for (const name of names) {
        details.push({
          name,
          source: safeSource,
          status: "error",
          note: "unrecognized upstream source format",
        });
      }
      continue;
    }

    if (isOffline) {
      for (const name of names) {
        const entry = index.skills[name]!;
        details.push({
          name,
          source: safeSource,
          status: "unknown",
          ...(entry.commit ? { localCommit: entry.commit } : {}),
          ...(entry.pinned ? { pinned: true } : {}),
          ...(entry.ref ? { ref: entry.ref } : {}),
          note: "skipped in --offline mode (remote git check disabled)",
        });
      }
      continue;
    }

    let remoteSha: string | null = null;
    let queryError: string | null = null;
    try {
      remoteSha = await lsRemote(parsed.repoUrl, parsed.branch);
    } catch (err) {
      queryError = redactUrlCredentials(err instanceof Error ? err.message : String(err));
    }

    for (const name of names) {
      const entry = index.skills[name]!;
      const localCommit = entry.commit;
      if (queryError) {
        details.push({
          name,
          source: safeSource,
          status: "error",
          ...(localCommit ? { localCommit } : {}),
          ...(entry.pinned ? { pinned: true } : {}),
          note: queryError.split("\n")[0] ?? "git ls-remote failed",
        });
        continue;
      }
      if (!remoteSha) {
        details.push({
          name,
          source: safeSource,
          status: "error",
          ...(localCommit ? { localCommit } : {}),
          ...(entry.pinned ? { pinned: true } : {}),
          note: `ref "${parsed.branch ?? "HEAD"}" not found on remote`,
        });
        continue;
      }
      const compareUrl = buildUpstreamCompareUrl(source, localCommit, remoteSha);
      if (localCommit && localCommit === remoteSha) {
        details.push({
          name,
          source: safeSource,
          status: "up-to-date",
          localCommit,
          remoteCommit: remoteSha,
          ...(entry.pinned ? { pinned: true } : {}),
          ...(entry.ref ? { ref: entry.ref } : {}),
        });
      } else if (entry.pinned) {
        details.push({
          name,
          source: safeSource,
          status: "pinned",
          ...(localCommit ? { localCommit } : {}),
          remoteCommit: remoteSha,
          ...(compareUrl ? { compareUrl } : {}),
          pinned: true,
          ...(entry.ref ? { ref: entry.ref } : {}),
          hasNewerUpstream: true,
        });
      } else if (!localCommit) {
        details.push({
          name,
          source: safeSource,
          status: "unknown",
          remoteCommit: remoteSha,
          note: "no local commit recorded",
        });
      } else {
        details.push({
          name,
          source: safeSource,
          status: "outdated",
          localCommit,
          remoteCommit: remoteSha,
          ...(compareUrl ? { compareUrl } : {}),
        });
      }
    }
  }

  details.sort((a, b) => a.name.localeCompare(b.name));
  return { isOffline, details };
}

export async function runOutdatedCommand(options: OutdatedCommandOptions = {}): Promise<void> {
  const { isOffline, missingGroup, details } = await collectOutdatedDetails({
    group: options.group,
    offline: options.offline,
    lsRemoteRunner: options.lsRemoteRunner,
  });

  if (missingGroup !== undefined) {
    const msg = `Group "@${sanitizeTerminalText(missingGroup)}" not found in index.yaml.`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg, checked: 0, skills: [] }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  if (details.length === 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ...(isOffline ? { offline: true } : {}),
            checked: 0,
            outdated: [],
            upToDate: [],
            pinned: [],
            unknown: [],
            errors: [],
            skills: [],
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      pc.yellow(
        options.group
          ? `No skills with a tracked upstream source in group @${sanitizeTerminalText(options.group.replace(/^@/, ""))}.`
          : "No skills with a tracked upstream source in index.yaml.",
      ),
    );
    return;
  }

  const outdated = details.filter((d) => d.status === "outdated").map((d) => d.name);
  const upToDate = details.filter((d) => d.status === "up-to-date").map((d) => d.name);
  const pinned = details.filter((d) => d.status === "pinned").map((d) => d.name);
  const unknown = details
    .filter((d) => d.status === "unknown" || d.status === "unsupported")
    .map((d) => d.name);
  const errors = details.filter((d) => d.status === "error").map((d) => d.name);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ...(isOffline ? { offline: true } : {}),
          checked: details.length,
          outdated,
          upToDate,
          pinned,
          unknown,
          errors,
          skills: details,
        },
        null,
        2,
      ),
    );
    if (errors.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  console.log(sectionHeader("Upstream Status"));
  for (const item of details) {
    const shortLocal = item.localCommit ? item.localCommit.slice(0, 7) : "none";
    const shortRemote = item.remoteCommit ? item.remoteCommit.slice(0, 7) : "—";
    const safeName = pc.bold(sanitizeTerminalText(item.name));

    if (item.status === "outdated") {
      console.log(
        `  ${badge("OUTDATED", "yellow")} ${safeName} ${pc.dim(`${shortLocal} → ${shortRemote}`)}`,
      );
    } else if (item.status === "pinned") {
      const refNote = item.ref ? `@ ${sanitizeTerminalText(item.ref)} ` : "";
      console.log(
        `  ${badge("PINNED", "cyan")} ${safeName} ${pc.dim(`${refNote}(${shortLocal}, upstream ${shortRemote})`)}`,
      );
    } else if (item.status === "up-to-date") {
      console.log(`  ${icons.ok} ${safeName} ${pc.dim(`up-to-date (${shortLocal})`)}`);
    } else if (item.status === "error") {
      console.log(
        `  ${badge("ERROR", "red")} ${safeName} ${pc.dim(sanitizeTerminalText(item.note ?? "failed to query remote"))}`,
      );
    } else {
      console.log(
        `  ${badge("UNKNOWN", "dim")} ${safeName} ${pc.dim(sanitizeTerminalText(item.note ?? ""))}`,
      );
    }
  }

  if (outdated.length > 0) {
    console.log(
      pc.dim(
        `\n${outdated.length} skill(s) have upstream updates. Run \`skillctl update\` (or \`skillctl update ${outdated.map((n) => sanitizeTerminalText(n)).join(" ")}\`).`,
      ),
    );
  } else if (errors.length === 0 && unknown.length === 0) {
    console.log(pc.green("\nAll tracked skills are up to date."));
  } else if (errors.length === 0 && unknown.length > 0) {
    console.log(
      pc.dim(
        `\nNo outdated skills detected (${unknown.length} could not be checked via git ls-remote).`,
      ),
    );
  }
  if (errors.length > 0) {
    process.exitCode = 1;
  }
}
