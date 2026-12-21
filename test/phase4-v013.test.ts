import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultConfig,
  loadConfig,
  saveConfig,
} from "../src/config.js";
import {
  ensureLibraryScaffold,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../src/library.js";
import { syncGlobal, syncRaycast } from "../src/linker.js";
import {
  getGlobalAgentsSkillsDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getRaycastSkillsDir,
} from "../src/paths.js";
import { generateCompletionScript } from "../src/commands/completion.js";
import { runUninstallSkillCommand } from "../src/commands/lifecycle.js";
import { runProjectAddCommand } from "../src/commands/project.js";
import { runTryCommand } from "../src/commands/try.js";

async function writeSkill(
  baseDir: string,
  name: string,
  description = "Helps with testing skillctl workflows. Use when testing.",
  body = "# Skill\n\nInstructions.\n",
): Promise<string> {
  const dir = path.join(baseDir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
  return dir;
}

describe("Phase 4 (v0.13.0): library lifecycle, doctor auto-fixes, and doctorIgnore", () => {
  let tmpHome: string;
  let libraryPath: string;
  let projectDir: string;
  let prevHome: string | undefined;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-p4-"));
    prevHome = process.env.SKILLCTL_HOME;
    prevConfigDir = process.env.SKILLCTL_CONFIG_DIR;
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");

    libraryPath = path.join(tmpHome, "dotfiles", "agent-skills");
    projectDir = path.join(tmpHome, "projects", "demo-app");
    await ensureLibraryScaffold(libraryPath);
    await fs.mkdir(path.join(projectDir, ".git", "info"), { recursive: true });

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
  });

  afterEach(async () => {
    process.exitCode = 0;
    if (prevHome === undefined) delete process.env.SKILLCTL_HOME;
    else process.env.SKILLCTL_HOME = prevHome;
    if (prevConfigDir === undefined) delete process.env.SKILLCTL_CONFIG_DIR;
    else process.env.SKILLCTL_CONFIG_DIR = prevConfigDir;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("uninstall refuses non-interactive removal without --yes, cleans metadata & links with --yes, handles private skills, and never deletes repo --copy files", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const config = await loadConfig();
    const privSkillsDir = getPrivateLibraryPath(config);

    const alphaDir = await writeSkill(pubSkillsDir, "alpha-skill");
    const betaDir = await writeSkill(pubSkillsDir, "beta-skill");
    const privDir = await writeSkill(privSkillsDir, "paid-skill");

    // Configure global, groups, raycast pin, and tracked project (--copy + --link)
    await saveLibraryIndex(libraryPath, {
      global: ["alpha-skill"],
      groups: {
        solo: ["alpha-skill"],
        shared: ["alpha-skill", "beta-skill"],
      },
      skills: {
        "alpha-skill": { source: "owner/repo" },
        "beta-skill": {},
        "paid-skill": { private: true },
      },
    });
    config.raycast.pinned = ["alpha-skill"];
    await saveConfig(config);
    await syncGlobal(config, await loadLibraryIndex(libraryPath));
    await syncRaycast(config, await loadLibraryIndex(libraryPath));

    await runProjectAddCommand(["beta-skill"], { copy: true, dir: projectDir });
    await runProjectAddCommand(["paid-skill"], { link: true, dir: projectDir });

    // 1. Non-interactive without --yes must fail and NOT delete anything
    const origStdinTty = process.stdin.isTTY;
    const origStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const blockedLines: string[] = [];
    const logSpy1 = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => blockedLines.push(args.join(" ")));
    try {
      await runUninstallSkillCommand(["alpha-skill"], { json: true });
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy1.mockRestore();
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTty, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: origStdoutTty, configurable: true });
      process.exitCode = 0;
    }
    expect(JSON.parse(blockedLines.join("\n")).error).toMatch(/--yes/);
    await expect(fs.stat(alphaDir)).resolves.toBeTruthy();

    // 2. Uninstall alpha-skill, beta-skill, paid-skill, and one missing/unsafe skill with --yes --json
    const jsonLines: string[] = [];
    const logSpy2 = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => jsonLines.push(args.join(" ")));
    try {
      await runUninstallSkillCommand(
        ["alpha-skill", "beta-skill", "paid-skill", "../evil"],
        { yes: true, json: true },
      );
      expect(process.exitCode).toBe(1); // because ../evil is missing/unsafe
    } finally {
      logSpy2.mockRestore();
      process.exitCode = 0;
    }

    const report = JSON.parse(jsonLines.join("\n"));
    expect(report.removed).toEqual(["alpha-skill", "beta-skill", "paid-skill"]);
    expect(report.missing).toEqual(["../evil"]);
    expect(report.removedFromGlobal).toEqual(["alpha-skill"]);
    expect(report.removedFromGroups).toEqual(["shared", "solo"]);
    expect(report.removedFromRaycast).toEqual(["alpha-skill"]);
    expect(report.referencedProjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ skill: "beta-skill", scope: "repo:copy" }),
        expect.objectContaining({ skill: "paid-skill", scope: "local:link" }),
      ]),
    );

    // Library directories deleted
    await expect(fs.stat(alphaDir)).rejects.toThrow();
    await expect(fs.stat(betaDir)).rejects.toThrow();
    await expect(fs.stat(privDir)).rejects.toThrow();

    // Index & config cleaned (empty groups removed)
    const afterIdx = await loadLibraryIndex(libraryPath);
    expect(afterIdx.global).toEqual([]);
    expect(afterIdx.groups).toBeUndefined();
    expect(afterIdx.skills["alpha-skill"]).toBeUndefined();
    expect(afterIdx.skills["paid-skill"]).toBeUndefined();
    expect((await loadConfig()).raycast.pinned).toEqual([]);

    // Global & Raycast symlinks pruned
    await expect(
      fs.lstat(path.join(getGlobalAgentsSkillsDir(), "alpha-skill")),
    ).rejects.toThrow();
    await expect(
      fs.lstat(path.join(getRaycastSkillsDir(), "alpha-skill")),
    ).rejects.toThrow();

    // Repo --copy files must remain untouched!
    expect(
      await fs.readFile(
        path.join(getProjectAgentsSkillsDir(projectDir), "beta-skill", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: beta-skill");
  });

  it("uninstall handles edge cases: regular files, symlinks, @group, starter rules, raycast activeProject, try temp, CI=true, partial groups, and Fish completion", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const config = await loadConfig();

    await writeSkill(pubSkillsDir, "keep-me");
    await writeSkill(pubSkillsDir, "remove-me");
    await writeSkill(pubSkillsDir, "ray-proj-skill");

    // Regular file inside skills/ must NOT be deleted as a skill
    const readmeFile = path.join(pubSkillsDir, "README.md");
    await fs.writeFile(readmeFile, "# Notes\n", "utf8");

    // Symlink inside skills/ pointing outside library: target must survive
    const externalDir = path.join(tmpHome, "external-skill-target");
    await fs.mkdir(externalDir, { recursive: true });
    await fs.writeFile(path.join(externalDir, "SKILL.md"), "---\nname: ext\ndescription: Ext.\n---\n", "utf8");
    const linkedSkillEntry = path.join(pubSkillsDir, "symlinked-skill");
    await fs.symlink(
      externalDir,
      linkedSkillEntry,
      process.platform === "win32" ? "junction" : "dir",
    );

    // Partial group + starter match-rule-only entry (`starter-only`)
    await saveLibraryIndex(libraryPath, {
      global: [],
      groups: { mix: ["keep-me", "remove-me"] },
      skills: {
        "starter-only": { match: { deps: ["react"] } },
      },
    });

    // Expose ray-proj-skill via raycast.activeProject
    await runProjectAddCommand(["ray-proj-skill"], { link: true, dir: projectDir });
    const freshCfg = await loadConfig();
    freshCfg.raycast.activeProject = projectDir;
    await saveConfig(freshCfg);
    await syncRaycast(freshCfg, await loadLibraryIndex(libraryPath));
    expect(
      (await fs.lstat(path.join(getRaycastSkillsDir(), "ray-proj-skill"))).isSymbolicLink(),
    ).toBe(true);

    // Create an ephemeral `skillctl try` skill with the same name as `remove-me`
    const trySrc = path.join(tmpHome, "try-src", "remove-me");
    await fs.mkdir(trySrc, { recursive: true });
    await fs.writeFile(
      path.join(trySrc, "SKILL.md"),
      "---\nname: remove-me\ndescription: Ephemeral tryout.\n---\n",
      "utf8",
    );
    const tryLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runTryCommand(trySrc, { dir: projectDir });
    } finally {
      tryLog.mockRestore();
    }

    // 1. Regular file README.md is refused as not found and preserved
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runUninstallSkillCommand(["README.md"], { yes: true });
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy.mockRestore();
      process.exitCode = 0;
    }
    expect(await fs.readFile(readmeFile, "utf8")).toBe("# Notes\n");

    // 2. Starter match-rule-only entry is NOT treated as an installed skill
    const errSpy2 = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runUninstallSkillCommand(["starter-only"], { yes: true });
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy2.mockRestore();
      process.exitCode = 0;
    }
    expect((await loadLibraryIndex(libraryPath)).skills["starter-only"]).toBeDefined();

    // 3. @group target is explicitly rejected without deleting group members
    const errSpy3 = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runUninstallSkillCommand(["@mix"], { yes: true });
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy3.mockRestore();
      process.exitCode = 0;
    }
    expect(await fs.stat(path.join(pubSkillsDir, "keep-me"))).toBeTruthy();

    // 4. CI=true blocks non---yes even when isTTY=true
    const origCi = process.env.CI;
    const origStdinTty = process.stdin.isTTY;
    const origStdoutTty = process.stdout.isTTY;
    process.env.CI = "true";
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    const errSpy4 = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runUninstallSkillCommand(["remove-me"], {});
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy4.mockRestore();
      if (origCi === undefined) delete process.env.CI;
      else process.env.CI = origCi;
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTty, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: origStdoutTty, configurable: true });
      process.exitCode = 0;
    }

    // 5. Uninstall remove-me, ray-proj-skill, symlinked-skill (text output path + JSON verification)
    const jsonLines: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => jsonLines.push(args.join(" ")));
    try {
      await runUninstallSkillCommand(["remove-me", "ray-proj-skill", "symlinked-skill"], {
        yes: true,
        json: true,
      });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    const report = JSON.parse(jsonLines.join("\n"));
    expect(report.removed).toEqual(["ray-proj-skill", "remove-me", "symlinked-skill"]);
    // `try` temp skill must NOT be falsely flagged in referencedProjects
    expect(report.referencedProjects.some((r: { skill: string }) => r.skill === "remove-me")).toBe(false);
    // Partial group retains `keep-me`
    expect((await loadLibraryIndex(libraryPath)).groups?.mix).toEqual(["keep-me"]);
    // External symlink target survives untouched
    expect(await fs.readFile(path.join(externalDir, "SKILL.md"), "utf8")).toContain("name: ext");
    // Raycast activeProject dangling symlink was pruned!
    await expect(
      fs.lstat(path.join(getRaycastSkillsDir(), "ray-proj-skill")),
    ).rejects.toThrow();

    // 6. Fish completion excludes `hook` from `uninstall` skill completion
    const fish = generateCompletionScript("fish") ?? "";
    expect(fish).toContain(
      '__fish_seen_subcommand_from uninstall; and not __fish_seen_subcommand_from hook',
    );
  });
});
