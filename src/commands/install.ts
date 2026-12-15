import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { loadConfig } from "../config.js";
import {
  ensureLibraryScaffold,
  inspectSkillDir,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import {
  getGlobalAgentsSkillsDir,
  getGlobalClaudeSkillsDir,
  getHomeDir,
  getLibrarySkillsDir,
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "../paths.js";
import { copySkillDir } from "../linker.js";
import { sanitizeTerminalText } from "../ui.js";

const execFileAsync = promisify(execFile);

async function findSkillDirsRecursive(
  rootDir: string,
  maxDepth = 3,
): Promise<string[]> {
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
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  await walk(rootDir, 0);
  return found;
}

export interface ParsedGitSource {
  repoUrl: string;
  branch?: string;
  subpath?: string;
}

export function parseGitSource(source: string): ParsedGitSource | null {
  // GitHub browser tree URL: https://github.com/owner/repo/tree/<branch>/<subpath...>
  const treeMatch = source.match(
    /^https?:\/\/github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\/tree\/([^/\s]+)(?:\/(.+))?$/,
  );
  if (treeMatch) {
    const [, ownerRepo, branch, rawSubpath] = treeMatch;
    if (branch.startsWith("-")) return null;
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
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(source)) {
    return { repoUrl: `https://github.com/${source}.git` };
  }
  return null;
}

export interface InstallOptions {
  overwrite?: boolean;
  select?: boolean;
  skill?: string[];
}

export async function runInstallCommand(
  source: string,
  options: InstallOptions,
): Promise<void> {
  const config = await loadConfig();
  await ensureLibraryScaffold(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);

  let searchRoot = path.resolve(source);
  let tempDir: string | null = null;

  try {
    let isLocal = false;
    try {
      await fs.access(searchRoot);
      isLocal = true;
    } catch {
      isLocal = false;
    }

    if (!isLocal) {
      const parsed = parseGitSource(source);
      if (!parsed) {
        console.error(
          pc.red(
            `Source "${source}" is neither an existing local path nor a valid git URL / owner/repo.`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-install-"));
      console.log(pc.dim(`Cloning ${parsed.repoUrl}...`));
      const cloneArgs = ["clone", "--depth", "1"];
      if (parsed.branch) {
        cloneArgs.push("--branch", parsed.branch);
      }
      cloneArgs.push("--", parsed.repoUrl, tempDir);
      await execFileAsync("git", cloneArgs);
      searchRoot = parsed.subpath
        ? path.resolve(tempDir, parsed.subpath)
        : tempDir;
      if (
        searchRoot !== tempDir &&
        !searchRoot.startsWith(tempDir + path.sep)
      ) {
        console.error(pc.red(`Unsafe subpath "${parsed.subpath}" in URL.`));
        process.exitCode = 1;
        return;
      }
    }

    const skillDirs = await findSkillDirsRecursive(searchRoot);
    if (skillDirs.length === 0) {
      console.error(pc.red(`No SKILL.md folders found in ${source}.`));
      process.exitCode = 1;
      return;
    }

    const inspected: Array<{ dir: string; name: string; description?: string }> = [];
    for (const dir of skillDirs) {
      const info = await inspectSkillDir(dir);
      const skillName = info.frontmatterName || info.name;
      if (!isSafeSkillSegment(skillName)) {
        console.warn(
          pc.yellow(`Skipping unsafe skill name "${skillName}" from ${dir}.`),
        );
        continue;
      }
      inspected.push({ dir, name: skillName, description: info.description });
    }

    let selected = inspected;

    // Filter by --skill flag(s)
    if (options.skill && options.skill.length > 0) {
      const wanted = new Set(
        options.skill
          .flatMap((s) => s.split(","))
          .map((s) => s.trim())
          .filter(Boolean),
      );
      selected = inspected.filter((item) => wanted.has(item.name));
      const foundNames = new Set(selected.map((s) => s.name));
      const notFound = [...wanted].filter((n) => !foundNames.has(n));
      if (notFound.length > 0) {
        console.log(
          pc.yellow(
            `Requested skill(s) not found in source: ${notFound.join(", ")}`,
          ),
        );
      }
    } else if (options.select && inspected.length > 1) {
      const chosen = await p.multiselect({
        message: `Select skills to install from ${source}:`,
        options: inspected.map((item) => ({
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
      selected = inspected.filter((item) => chosenSet.has(item.name));
    }

    const installed: string[] = [];
    const skipped: string[] = [];

    for (const item of selected) {
      const skillName = item.name;
      const destDir = resolveSafeChildPath(librarySkillsDir, skillName);

      let exists = false;
      try {
        await fs.access(destDir);
        exists = true;
      } catch {
        exists = false;
      }

      if (exists && !options.overwrite) {
        skipped.push(skillName);
        continue;
      }

      await copySkillDir(item.dir, destDir);
      installed.push(skillName);
    }

    if (installed.length > 0) {
      const index = await loadLibraryIndex(config.libraryPath);
      const recordedSource = isLocal ? path.resolve(source) : source;
      for (const skillName of installed) {
        index.skills[skillName] = {
          ...(index.skills[skillName] ?? {}),
          source: recordedSource,
        };
      }
      await saveLibraryIndex(config.libraryPath, index);
      console.log(
        pc.green(
          `Installed ${installed.length} skill(s) into library: ${installed.join(", ")}`,
        ),
      );
    }
    if (skipped.length > 0) {
      console.log(
        pc.yellow(
          `Skipped existing skill(s) (pass --overwrite to replace): ${skipped.join(", ")}`,
        ),
      );
    }
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}

export async function runUpdateCommand(skillNames: string[]): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  const candidates =
    skillNames.length > 0
      ? skillNames
      : Object.entries(index.skills)
          .filter(([, entry]) => Boolean(entry.source))
          .map(([name]) => name);

  if (candidates.length === 0) {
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
  for (const name of candidates) {
    const src = index.skills[name]?.source;
    if (!src) {
      noSource.push(name);
      continue;
    }
    const list = bySource.get(src) ?? [];
    list.push(name);
    bySource.set(src, list);
  }

  if (noSource.length > 0) {
    console.log(
      pc.yellow(`No upstream source recorded for: ${noSource.join(", ")}`),
    );
  }

  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  const updated: string[] = [];

  for (const [source, wanted] of bySource) {
    let searchRoot = path.resolve(source);
    let tempDir: string | null = null;
    try {
      let isLocal = false;
      try {
        await fs.access(searchRoot);
        isLocal = true;
      } catch {
        isLocal = false;
      }

      if (!isLocal) {
        const parsed = parseGitSource(source);
        if (!parsed) {
          console.error(pc.red(`Invalid source "${source}", skipping.`));
          continue;
        }
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-update-"));
        console.log(pc.dim(`Updating from ${parsed.repoUrl}...`));
        const cloneArgs = ["clone", "--depth", "1"];
        if (parsed.branch) {
          cloneArgs.push("--branch", parsed.branch);
        }
        cloneArgs.push("--", parsed.repoUrl, tempDir);
        await execFileAsync("git", cloneArgs);
        searchRoot = parsed.subpath
          ? path.resolve(tempDir, parsed.subpath)
          : tempDir;
      }

      const skillDirs = await findSkillDirsRecursive(searchRoot);
      const wantedSet = new Set(wanted);

      for (const dir of skillDirs) {
        const info = await inspectSkillDir(dir);
        const name = info.frontmatterName || info.name;
        if (!wantedSet.has(name) || !isSafeSkillSegment(name)) continue;

        const destDir = resolveSafeChildPath(librarySkillsDir, name);
        await copySkillDir(dir, destDir);
        updated.push(name);
      }
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }
  }

  if (updated.length > 0) {
    console.log(
      pc.green(
        `Updated ${updated.length} skill(s): ${updated.sort().join(", ")}`,
      ),
    );
    console.log(
      pc.dim(
        "Tip: run `skillctl sync --all` if any projects use --copy mode for these skills.",
      ),
    );
  } else {
    console.log(pc.yellow("No skills were updated."));
  }
}

export async function runMigrateCommand(options: {
  overwrite?: boolean;
}): Promise<void> {
  const config = await loadConfig();
  await ensureLibraryScaffold(config.libraryPath);
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);

  const home = getHomeDir();
  const sources = [
    getGlobalAgentsSkillsDir(),
    getGlobalClaudeSkillsDir(),
    path.join(home, ".cursor", "skills"),
    path.join(home, ".codegpt", "skills"),
  ];
  const migrated: string[] = [];
  const skipped: string[] = [];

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
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(srcRoot, entry.name);
      try {
        const lstat = await fs.lstat(fullPath);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
        await fs.access(path.join(fullPath, "SKILL.md"));
      } catch {
        continue;
      }

      const destDir = path.join(librarySkillsDir, entry.name);
      let exists = false;
      try {
        await fs.access(destDir);
        exists = true;
      } catch {
        exists = false;
      }

      if (exists && !options.overwrite) {
        skipped.push(entry.name);
        continue;
      }

      await fs.rm(destDir, { recursive: true, force: true });
      await fs.cp(fullPath, destDir, { recursive: true });
      migrated.push(entry.name);
    }
  }

  if (migrated.length > 0) {
    console.log(
      pc.green(
        `Migrated ${migrated.length} skill(s) into ${librarySkillsDir}: ${migrated.join(", ")}`,
      ),
    );
  } else {
    console.log(pc.dim("No new skills found to migrate."));
  }
  if (skipped.length > 0) {
    console.log(pc.yellow(`Skipped (already in library): ${skipped.join(", ")}`));
  }
}
