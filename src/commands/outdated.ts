import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pc from "picocolors";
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
  pinned?: boolean;
  ref?: string;
  hasNewerUpstream?: boolean;
  note?: string;
}

export type LsRemoteRunner = (
  repoUrl: string,
  ref?: string,
) => Promise<string | null>;

export interface OutdatedCommandOptions {
  group?: string;
  offline?: boolean;
  json?: boolean;
  lsRemoteRunner?: LsRemoteRunner;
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

export async function defaultLsRemote(
  repoUrl: string,
  ref?: string,
): Promise<string | null> {
  if (ref && !isValidGitRef(ref)) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  const refSpec = ref ? `refs/heads/${ref}` : "HEAD";
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const { stdout } = await execFileAsync(
    "git",
    ["ls-remote", "--", repoUrl, refSpec],
    { timeout: 15_000, env },
  );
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

export async function runOutdatedCommand(
  options: OutdatedCommandOptions = {},
): Promise<void> {
  const isOffline = isOfflineMode(options.offline);
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const lsRemote = options.lsRemoteRunner ?? defaultLsRemote;

  let candidateNames: string[];
  if (options.group !== undefined) {
    const groupName = options.group.trim().replace(/^@/, "");
    const members =
      index.groups && Object.hasOwn(index.groups, groupName)
        ? index.groups[groupName]
        : undefined;
    if (!Array.isArray(members)) {
      const msg = `Group "@${sanitizeTerminalText(groupName)}" not found in index.yaml.`;
      if (options.json) {
        console.log(JSON.stringify({ error: msg, checked: 0, skills: [] }, null, 2));
      } else {
        console.error(pc.red(msg));
      }
      process.exitCode = 1;
      return;
    }
    candidateNames = members.filter((name) => Boolean(index.skills[name]?.source));
  } else {
    candidateNames = Object.entries(index.skills)
      .filter(([, entry]) => Boolean(entry.source))
      .map(([name]) => name);
  }

  candidateNames = [...new Set(candidateNames)].sort();

  if (candidateNames.length === 0) {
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
      queryError = redactUrlCredentials(
        err instanceof Error ? err.message : String(err),
      );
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
        });
      }
    }
  }

  details.sort((a, b) => a.name.localeCompare(b.name));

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
      console.log(
        `  ${icons.ok} ${safeName} ${pc.dim(`up-to-date (${shortLocal})`)}`,
      );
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
