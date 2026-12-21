import fs from "node:fs/promises";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { loadConfig } from "../config.js";
import {
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import {
  copySkillDir,
  ensurePrivateLibraryIgnored,
  pathExists,
  syncGlobal,
  syncRaycast,
} from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  formatSkillRow,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export async function runPrivateListCommand(options: {
  json?: boolean;
} = {}): Promise<void> {
  const config = await loadConfig();
  const privateDir = getPrivateLibraryPath(config);
  const skills = (
    await listLibrarySkills(config.libraryPath, privateDir)
  ).filter((s) => s.isPrivate);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          privateLibraryPath: privateDir,
          skills: skills.map((s) => ({
            name: s.name,
            description: s.description ?? null,
            path: s.dirPath,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(sectionHeader(`Private Skills (${skills.length})`, privateDir));
  if (skills.length === 0) {
    console.log(
      pc.dim(
        "  (none — install with `skillctl install <source> --private` or `--token=...`)",
      ),
    );
    console.log("");
    return;
  }

  const nameWidth = Math.min(
    30,
    Math.max(14, ...skills.map((s) => s.name.length)),
  );
  for (const skill of skills) {
    console.log(
      formatSkillRow({
        name: skill.name,
        nameWidth,
        badges: [badge("private", "yellow")],
        description: skill.description,
      }),
    );
  }
  console.log("");
}

export async function runPrivateAddCommand(skillNames: string[]): Promise<void> {
  const config = await loadConfig();
  const privateDir = getPrivateLibraryPath(config);
  const publicSkillsDir = getLibrarySkillsDir(config.libraryPath);
  const allSkills = await listLibrarySkills(config.libraryPath, privateDir);
  const index = await loadLibraryIndex(config.libraryPath);

  let targets = skillNames;
  if (targets.length === 0) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Provide at least one library skill name (`skillctl private add <skill>`) in non-interactive mode.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const publicOnly = allSkills.filter((s) => !s.isPrivate);
    if (publicOnly.length === 0) {
      console.log(pc.yellow("All library skills are already private."));
      return;
    }
    const chosen = await p.multiselect({
      message: "Select skill(s) to move into private-skills/ (git-ignored):",
      options: publicOnly.map((s) => ({
        value: s.name,
        label: s.name,
        hint: s.description ? sanitizeTerminalText(s.description) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targets = chosen as string[];
  }

  const moved: string[] = [];
  await fs.mkdir(privateDir, { recursive: true });
  await ensurePrivateLibraryIgnored(privateDir);

  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      console.error(
        pc.red(
          `Invalid skill name "${sanitizeTerminalText(name)}". Pass an existing library skill name (not a file path).`,
        ),
      );
      process.exitCode = 1;
      continue;
    }
    const pubPath = resolveSafeChildPath(publicSkillsDir, name);
    const privPath = resolveSafeChildPath(privateDir, name);

    if (await pathExists(pubPath)) {
      await copySkillDir(pubPath, privPath);
      await fs.rm(pubPath, { recursive: true, force: true });
      moved.push(name);
    } else if (await pathExists(privPath)) {
      moved.push(name);
    } else {
      console.error(
        pc.red(`Skill "${sanitizeTerminalText(name)}" not found in library.`),
      );
      process.exitCode = 1;
      continue;
    }

    index.skills[name] = {
      ...(index.skills[name] ?? {}),
      private: true,
    };
  }

  if (moved.length > 0) {
    await saveLibraryIndex(config.libraryPath, index);
    await syncGlobal(config, index);
    await syncRaycast(config, index);
    console.log(
      `${icons.ok} ${pc.green(`Marked private (stored in ${privateDir}): ${moved.join(", ")}`)}`,
    );
    console.log(
      pc.dim(
        "  Tip: run `skillctl sync --all` so tracked project symlinks point to private-skills/.",
      ),
    );
  }
}

export async function runPrivateRmCommand(skillNames: string[]): Promise<void> {
  const config = await loadConfig();
  const privateDir = getPrivateLibraryPath(config);
  const publicSkillsDir = getLibrarySkillsDir(config.libraryPath);
  const allSkills = await listLibrarySkills(config.libraryPath, privateDir);
  const index = await loadLibraryIndex(config.libraryPath);

  let targets = skillNames;
  if (targets.length === 0) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Provide at least one private skill name (`skillctl private rm <skill>`) in non-interactive mode.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const privateOnly = allSkills.filter((s) => s.isPrivate);
    if (privateOnly.length === 0) {
      console.log(pc.yellow("No private skills found."));
      return;
    }
    const chosen = await p.multiselect({
      message: "Select private skill(s) to move back to your regular library:",
      options: privateOnly.map((s) => ({
        value: s.name,
        label: s.name,
        hint: s.description ? sanitizeTerminalText(s.description) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targets = chosen as string[];
  }

  const moved: string[] = [];
  for (const name of targets) {
    if (!isSafeSkillSegment(name)) {
      console.error(
        pc.red(`Invalid skill name "${sanitizeTerminalText(name)}".`),
      );
      process.exitCode = 1;
      continue;
    }
    const privPath = resolveSafeChildPath(privateDir, name);
    const pubPath = resolveSafeChildPath(publicSkillsDir, name);

    if (await pathExists(privPath)) {
      await copySkillDir(privPath, pubPath);
      await fs.rm(privPath, { recursive: true, force: true });
      moved.push(name);
    } else if (await pathExists(pubPath)) {
      moved.push(name);
    } else {
      console.error(
        pc.red(`Private skill "${sanitizeTerminalText(name)}" not found.`),
      );
      process.exitCode = 1;
      continue;
    }

    if (index.skills[name]) {
      delete index.skills[name].private;
    }
  }

  if (moved.length > 0) {
    await saveLibraryIndex(config.libraryPath, index);
    await syncGlobal(config, index);
    await syncRaycast(config, index);
    console.log(
      `${icons.ok} ${pc.green(`Moved back to public library: ${moved.join(", ")}`)}`,
    );
    console.log(
      pc.dim(
        "  Tip: run `skillctl sync --all` to refresh tracked project symlinks.",
      ),
    );
  }
}
