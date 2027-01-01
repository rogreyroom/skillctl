import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSkillBackups } from "../src/backups.js";
import { generateCompletionScript } from "../src/commands/completion.js";
import { runDoctorCommand } from "../src/commands/doctor.js";
import { runGroupAddCommand, runGroupRmCommand } from "../src/commands/group.js";
import {
  HOOK_END,
  HOOK_START,
  runHookInstallCommand,
  runHookStatusCommand,
  runHookUninstallCommand,
} from "../src/commands/hook.js";
import { generateRaycastHookScript } from "../src/commands/raycast.js";
import {
  parseGitSource,
  parseNpmInstallSource,
  runInstallCommand,
  runUpdateCommand,
} from "../src/commands/install.js";
import {
  runInfoCommand,
  runLibraryExportPluginCommand,
  runNewSkillCommand,
  runSearchCommand,
} from "../src/commands/library.js";
import { runPrivateAddCommand, runPrivateRmCommand } from "../src/commands/private.js";
import {
  runListCommand,
  runProjectAddCommand,
  runProjectSyncCommand,
  runPruneCommand,
} from "../src/commands/project.js";
import { detectInstalledAgents, runSetupCommand } from "../src/commands/setup.js";
import { runStatusCommand } from "../src/commands/status.js";
import { runPromoteCommand } from "../src/commands/sync-loop.js";
import {
  detectInstallMethod,
  getUpgradeCommand,
  inspectBinConflictAtPath,
  runUpgradeCommand,
} from "../src/commands/upgrade.js";
import { compareSemver, shouldCheckForUpdates, startUpdateCheck } from "../src/update-check.js";
import { PKG_NAME, PKG_VERSION } from "../src/version.js";
import {
  createDefaultConfig,
  loadConfig,
  loadMergedProjectManifest,
  loadProjectManifest,
  normalizeProjectTargetPath,
  saveConfig,
  saveProjectLocalManifest,
  saveProjectManifest,
} from "../src/config.js";
import { detectProjectSkills, discoverWorkspaceDirs } from "../src/detect.js";
import { runDoctor, runDoctorAll } from "../src/doctor.js";
import { findGlobalDuplicates, findProjectDuplicates } from "../src/duplicates.js";
import {
  discoverProjectUnmanagedSkills,
  ensureLibraryScaffold,
  expandSkillTargets,
  importSkillDirToLibrary,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
  parseSkillFrontmatter,
  saveLibraryIndex,
} from "../src/library.js";
import { formatSkillRow, sanitizeTerminalText } from "../src/ui.js";
import { resolveGitInfo, syncGlobal, syncProject, syncRaycast } from "../src/linker.js";
import {
  getGlobalAgentsSkillsDir,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getGlobalCursorSkillsDir,
  getLibrarySkillsDir,
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  getRaycastSkillsDir,
  resolveProjectDir,
} from "../src/paths.js";

async function writeSkill(
  libraryPath: string,
  folderName: string,
  frontmatterName: string,
  description = "Use when testing skillctl.",
  body = "# Skill body\n",
): Promise<string> {
  const dir = path.join(getLibrarySkillsDir(libraryPath), folderName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${frontmatterName}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
  return dir;
}

describe("skillctl core", () => {
  let tmpHome: string;
  let libraryPath: string;
  let projectDir: string;
  let prevHome: string | undefined;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-test-"));
    prevHome = process.env.SKILLCTL_HOME;
    prevConfigDir = process.env.SKILLCTL_CONFIG_DIR;
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");

    libraryPath = path.join(tmpHome, "dotfiles", "agent-skills");
    projectDir = path.join(tmpHome, "projects", "demo-app");
    await ensureLibraryScaffold(libraryPath);
    await fs.mkdir(path.join(projectDir, ".git", "info"), { recursive: true });
  });

  afterEach(async () => {
    process.exitCode = 0;
    if (prevHome === undefined) delete process.env.SKILLCTL_HOME;
    else process.env.SKILLCTL_HOME = prevHome;
    if (prevConfigDir === undefined) delete process.env.SKILLCTL_CONFIG_DIR;
    else process.env.SKILLCTL_CONFIG_DIR = prevConfigDir;

    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("detects matching project skills from package.json, composer.json, and file globs", async () => {
    await writeSkill(libraryPath, "vitest", "vitest");
    await writeSkill(libraryPath, "nuxt-slice", "nuxt-slice");
    await writeSkill(libraryPath, "laravel-api", "laravel-api");

    await fs.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      "utf8",
    );
    await fs.writeFile(path.join(projectDir, "nuxt.config.ts"), "", "utf8");

    const index = {
      global: [],
      skills: {
        vitest: { match: { deps: ["vitest"] } },
        "nuxt-slice": { match: { files: ["nuxt.config.*"] } },
        "laravel-api": { match: { files: ["composer.json", "artisan"] } },
      },
    };
    await saveLibraryIndex(libraryPath, index);

    const available = new Set((await listLibrarySkills(libraryPath)).map((s) => s.name));
    const matches = await detectProjectSkills(projectDir, index, available);

    expect(matches.map((m) => m.skill)).toEqual(["nuxt-slice", "vitest"]);
    expect(matches[0].reasons).toContain('file "nuxt.config.ts"');
    expect(matches[1].reasons).toContain('dep "vitest"');
  });

  it("syncs global skills to ~/.agents/skills and optionally ~/.claude/skills", async () => {
    await writeSkill(libraryPath, "find-skills", "find-skills");
    await writeSkill(libraryPath, "commit-style", "commit-style");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.agents.claude = true;
    await saveConfig(config);

    const index = { global: ["find-skills", "commit-style"], skills: {} };
    const result = await syncGlobal(config, index);

    expect(result.linked).toEqual(["commit-style", "find-skills"]);
    const agentsLink = await fs.lstat(path.join(getGlobalAgentsSkillsDir(), "find-skills"));
    const claudeLink = await fs.lstat(path.join(getGlobalClaudeSkillsDir(), "find-skills"));
    expect(agentsLink.isSymbolicLink()).toBe(true);
    expect(claudeLink.isSymbolicLink()).toBe(true);

    // Removing one from global unlinks it cleanly
    const res2 = await syncGlobal(config, {
      global: ["find-skills"],
      skills: {},
    });
    expect(res2.removed).toEqual(["commit-style"]);
    await expect(fs.lstat(path.join(getGlobalAgentsSkillsDir(), "commit-style"))).rejects.toThrow();
  });

  it("supports symlink mode (with .git/info/exclude) and copy mode (with hash tracking)", async () => {
    await writeSkill(libraryPath, "personal-skill", "personal-skill");
    await writeSkill(libraryPath, "team-skill", "team-skill");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.agents.claude = true;

    const manifest = {
      skills: {
        "personal-skill": { mode: "link" as const },
        "team-skill": { mode: "copy" as const },
      },
      claude: true,
      gitExclude: true,
    };
    await saveProjectManifest(projectDir, manifest);
    const result = await syncProject(projectDir, config, manifest);

    expect(result.linked).toEqual(["personal-skill"]);
    expect(result.copied).toEqual(["team-skill"]);

    const linkedStat = await fs.lstat(
      path.join(getProjectAgentsSkillsDir(projectDir), "personal-skill"),
    );
    const copiedStat = await fs.lstat(
      path.join(getProjectAgentsSkillsDir(projectDir), "team-skill"),
    );
    const claudeStat = await fs.lstat(
      path.join(getProjectClaudeSkillsDir(projectDir), "personal-skill"),
    );
    expect(linkedStat.isSymbolicLink()).toBe(true);
    expect(copiedStat.isSymbolicLink()).toBe(false);
    expect(copiedStat.isDirectory()).toBe(true);
    expect(claudeStat.isSymbolicLink()).toBe(true);

    const excludeContent = await fs.readFile(
      path.join(projectDir, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeContent).toContain(".agents/skills/personal-skill");
    expect(excludeContent).toContain(".claude/skills/personal-skill");
    expect(excludeContent).not.toContain("team-skill");

    const reloaded = await loadProjectManifest(projectDir);
    expect(reloaded?.skills["team-skill"]?.hash).toBeTruthy();
  });

  it("exposes active project + pinned skills to Raycast without duplicating globals", async () => {
    await writeSkill(libraryPath, "global-one", "global-one");
    await writeSkill(libraryPath, "proj-skill", "proj-skill");
    await writeSkill(libraryPath, "pinned-skill", "pinned-skill");

    await saveProjectManifest(projectDir, {
      skills: {
        "proj-skill": { mode: "link" },
        "global-one": { mode: "link" },
      },
    });

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.raycast = {
      activeProject: projectDir,
      pinned: ["pinned-skill"],
    };
    await saveConfig(config);

    const index = { global: ["global-one"], skills: {} };
    const result = await syncRaycast(config, index);

    expect(result.linked).toEqual(["pinned-skill", "proj-skill"]);
    expect(result.skippedGlobal).toEqual(["global-one"]);

    const entries = await fs.readdir(getRaycastSkillsDir());
    expect(entries.sort()).toEqual(["pinned-skill", "proj-skill"]);

    // Clearing active project removes proj-skill but keeps pinned-skill
    delete config.raycast.activeProject;
    const res2 = await syncRaycast(config, index);
    expect(res2.removed).toEqual(["proj-skill"]);
    expect(res2.linked).toEqual(["pinned-skill"]);
  });

  it("checks duplicates bidirectionally between global and projects", async () => {
    await saveProjectManifest(projectDir, {
      skills: { vitest: { mode: "link" } },
    });

    expect(
      findGlobalDuplicates(["vitest", "nuxt"], {
        global: ["vitest"],
        skills: {},
      }),
    ).toEqual(["vitest"]);

    const hits = await findProjectDuplicates(["vitest", "nuxt"], [projectDir]);
    expect(hits).toEqual([{ skill: "vitest", projectDir }]);
  });

  it("doctor detects and fixes broken symlinks, duplicates, copy drift, and reports SKILL.md errors", async () => {
    await writeSkill(libraryPath, "good-skill", "good-skill");
    await writeSkill(libraryPath, "bad-name", "wrong-name");
    await writeSkill(libraryPath, "copied-skill", "copied-skill", "Use when copying", "v1\n");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    const index = { global: ["good-skill"], skills: {} };
    await saveLibraryIndex(libraryPath, index);
    await syncGlobal(config, index);

    // Create a broken symlink in global agents dir
    await fs.symlink(
      path.join(libraryPath, "skills", "nonexistent"),
      path.join(getGlobalAgentsSkillsDir(), "stale-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // Project has duplicate of global + copied skill that will drift
    const manifest = {
      skills: {
        "good-skill": { mode: "link" as const },
        "copied-skill": { mode: "copy" as const },
      },
    };
    await saveProjectManifest(projectDir, manifest);
    await syncProject(projectDir, config, manifest);

    // Modify library copy to induce drift
    await writeSkill(
      libraryPath,
      "copied-skill",
      "copied-skill",
      "Use when copying",
      "v2 updated\n",
    );

    const issues = await runDoctor(config, projectDir);
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("name-mismatch");
    expect(codes).toContain("broken-symlink");
    expect(codes).toContain("project-global-duplicate");
    expect(codes).toContain("copied-skill-drift");

    // Apply all auto-fixes
    for (const issue of issues) {
      if (issue.fixable && issue.fix) {
        await issue.fix();
      }
    }

    const remaining = await runDoctor(config, projectDir);
    expect(remaining.map((i) => i.code)).toEqual(["name-mismatch"]);

    // Verify copied skill was updated to v2
    const updatedMd = await fs.readFile(
      path.join(getProjectAgentsSkillsDir(projectDir), "copied-skill", "SKILL.md"),
      "utf8",
    );
    expect(updatedMd).toContain("v2 updated");

    // Validate inspectSkillDir directly
    const badInfo = await inspectSkillDir(path.join(getLibrarySkillsDir(libraryPath), "bad-name"));
    expect(badInfo.issues.some((i) => i.code === "name-mismatch")).toBe(true);
  });

  it("supports mixed repo (.skillctl.json copy) + personal (.skillctl.local.json link excluded from git)", async () => {
    await writeSkill(libraryPath, "team-shared", "team-shared");
    await writeSkill(libraryPath, "my-personal", "my-personal");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;

    await saveProjectManifest(projectDir, {
      skills: { "team-shared": { mode: "copy" } },
    });
    await saveProjectLocalManifest(projectDir, {
      skills: { "my-personal": { mode: "link" } },
      gitExclude: true,
    });

    const result = await syncProject(projectDir, config);
    expect(result.copied).toEqual(["team-shared"]);
    expect(result.linked).toEqual(["my-personal"]);

    const excludeContent = await fs.readFile(
      path.join(projectDir, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeContent).toContain(".skillctl.local.json");
    expect(excludeContent).toContain(".agents/skills/my-personal");
    expect(excludeContent).not.toContain("team-shared");
    expect(excludeContent).not.toContain(".skillctl.json\n");

    const merged = await loadMergedProjectManifest(projectDir);
    expect(Object.keys(merged.merged?.skills ?? {}).sort()).toEqual(["my-personal", "team-shared"]);
  });

  it("discovers unmanaged project skills not in library and imports them", async () => {
    await writeSkill(libraryPath, "existing-lib", "existing-lib");

    // Create a project-local skill in .agents/skills and another in .cursor/skills
    const projSkillDir = path.join(projectDir, ".agents", "skills", "repo-only-skill");
    await fs.mkdir(projSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(projSkillDir, "SKILL.md"),
      "---\nname: repo-only-skill\ndescription: Custom repo skill\n---\n\n# Repo Skill\n",
      "utf8",
    );

    const cursorSkillDir = path.join(projectDir, ".cursor", "skills", "cursor-only-skill");
    await fs.mkdir(cursorSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(cursorSkillDir, "SKILL.md"),
      "---\nname: cursor-only-skill\ndescription: Cursor repo skill\n---\n\n# Cursor Skill\n",
      "utf8",
    );

    const unmanaged = await discoverProjectUnmanagedSkills(projectDir, libraryPath);
    expect(unmanaged.map((u) => u.name)).toEqual(["cursor-only-skill", "repo-only-skill"]);

    // Import one into library and verify it's no longer unmanaged
    await importSkillDirToLibrary(projSkillDir, libraryPath, "repo-only-skill");
    const afterImport = await discoverProjectUnmanagedSkills(projectDir, libraryPath);
    expect(afterImport.map((u) => u.name)).toEqual(["cursor-only-skill"]);
  });

  it("list --project shows only active project, unmanaged, and global skills", async () => {
    await writeSkill(libraryPath, "global-skill", "global-skill");
    await writeSkill(libraryPath, "shared-skill", "shared-skill");
    await writeSkill(libraryPath, "personal-skill", "personal-skill");
    await writeSkill(libraryPath, "unused-lib-skill", "unused-lib-skill");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
    await saveLibraryIndex(libraryPath, {
      global: ["global-skill"],
      skills: {},
    });

    await saveProjectManifest(projectDir, {
      skills: { "shared-skill": { mode: "copy" } },
    });
    await saveProjectLocalManifest(projectDir, {
      skills: { "personal-skill": { mode: "link" } },
      gitExclude: true,
    });
    await syncProject(projectDir, config);

    const unmanagedDir = path.join(projectDir, ".agents", "skills", "custom-local");
    await fs.mkdir(unmanagedDir, { recursive: true });
    await fs.writeFile(
      path.join(unmanagedDir, "SKILL.md"),
      "---\nname: custom-local\ndescription: Unmanaged skill\n---\n\n# Custom\n",
      "utf8",
    );

    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });

    try {
      await runListCommand({ dir: projectDir, project: true });
    } finally {
      spy.mockRestore();
    }

    const output = lines.join("\n");
    expect(output).toContain("shared-skill");
    expect(output).toContain("repo:copy");
    expect(output).toContain("personal-skill");
    expect(output).toContain("local:link");
    expect(output).toContain("custom-local");
    expect(output).toContain("unmanaged:");
    expect(output).toContain("global-skill");
    expect(output).not.toContain("unused-lib-skill");
  });

  it("syncs global skills to Antigravity (~/.gemini/config/skills) when enabled", async () => {
    await writeSkill(libraryPath, "find-skills", "find-skills");
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.agents.antigravity = true;
    await saveConfig(config);

    await syncGlobal(config, { global: ["find-skills"], skills: {} });
    const agyLink = await fs.lstat(path.join(getGlobalAntigravitySkillsDir(), "find-skills"));
    expect(agyLink.isSymbolicLink()).toBe(true);
  });

  it("doctor detects and fixes legacy duplicates in ~/.cursor/skills and unmanaged ~/.agents/skills copies", async () => {
    await writeSkill(libraryPath, "vitest", "vitest");
    await writeSkill(libraryPath, "nuxt-code-review", "nuxt-code-review");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
    await saveLibraryIndex(libraryPath, { global: [], skills: {} });

    // Simulate diverged copies in ~/.cursor/skills and ~/.agents/skills (must NOT be auto-deleted)
    const legacyCursor = path.join(getGlobalCursorSkillsDir(), "nuxt-code-review");
    await fs.mkdir(legacyCursor, { recursive: true });
    await fs.writeFile(path.join(legacyCursor, "SKILL.md"), "old", "utf8");

    const legacyAgents = path.join(getGlobalAgentsSkillsDir(), "vitest");
    await fs.mkdir(legacyAgents, { recursive: true });
    await fs.writeFile(path.join(legacyAgents, "SKILL.md"), "old", "utf8");

    const divergedIssues = await runDoctor(config);
    const divergedCursor = divergedIssues.find((i) => i.code === "legacy-cursor-duplicate");
    const divergedAgents = divergedIssues.find((i) => i.code === "legacy-global-copy");
    expect(divergedCursor?.fixable).toBe(false);
    expect(divergedAgents?.fixable).toBe(false);
    for (const issue of divergedIssues) {
      if (issue.fixable && issue.fix) await issue.fix();
    }
    expect(await fs.readFile(path.join(legacyCursor, "SKILL.md"), "utf8")).toBe("old");
    expect(await fs.readFile(path.join(legacyAgents, "SKILL.md"), "utf8")).toBe("old");

    // Identical copies matching the central library are fixable and safely removed
    const libCursorMd = await fs.readFile(
      path.join(libraryPath, "skills", "nuxt-code-review", "SKILL.md"),
      "utf8",
    );
    const libAgentsMd = await fs.readFile(
      path.join(libraryPath, "skills", "vitest", "SKILL.md"),
      "utf8",
    );
    await fs.writeFile(path.join(legacyCursor, "SKILL.md"), libCursorMd, "utf8");
    await fs.writeFile(path.join(legacyAgents, "SKILL.md"), libAgentsMd, "utf8");

    const issues = await runDoctor(config);
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("legacy-cursor-duplicate");
    expect(codes).toContain("legacy-global-copy");

    for (const issue of issues) {
      if (issue.fixable && issue.fix) await issue.fix();
    }

    await expect(fs.lstat(legacyCursor)).rejects.toThrow();
    await expect(fs.lstat(legacyAgents)).rejects.toThrow();
  });

  it("resolves git worktree .git files and writes excludes to common git dir", async () => {
    await writeSkill(libraryPath, "vitest", "vitest");

    // Simulate a linked worktree pointing to projectDir/.git/worktrees/wt-1
    const wtGitDir = path.join(projectDir, ".git", "worktrees", "wt-1");
    await fs.mkdir(wtGitDir, { recursive: true });
    await fs.writeFile(path.join(wtGitDir, "commondir"), "../..\n", "utf8");

    const worktreeDir = path.join(tmpHome, "projects", "demo-app-wt1");
    await fs.mkdir(worktreeDir, { recursive: true });
    await fs.writeFile(path.join(worktreeDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    const gitInfo = await resolveGitInfo(worktreeDir);
    expect(gitInfo?.isWorktree).toBe(true);
    expect(gitInfo?.mainWorktreeDir).toBe(path.resolve(projectDir));

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveProjectLocalManifest(worktreeDir, {
      skills: { vitest: { mode: "link" } },
      gitExclude: true,
    });
    await syncProject(worktreeDir, config);

    const excludeContent = await fs.readFile(
      path.join(projectDir, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeContent).toContain(".skillctl.local.json");
    expect(excludeContent).toContain(".agents/skills/vitest");
  });

  it("expands @group targets from index.yaml", () => {
    const index = {
      global: [],
      groups: {
        nuxt: ["nuxt-api", "nuxt-ui"],
      },
      skills: {},
    };
    const res = expandSkillTargets(["@nuxt", "vitest", "@missing"], index);
    expect(res.resolved).toEqual(["nuxt-api", "nuxt-ui", "vitest"]);
    expect(res.unknownGroups).toEqual(["@missing"]);
  });

  it("scaffolds a new skill, searches for it, and displays info", async () => {
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    await runNewSkillCommand("my-custom-skill", {
      description: "Use when testing skillctl new.",
      deps: "vitest,zod",
      files: "vitest.config.*",
    });

    const info = await inspectSkillDir(
      path.join(getLibrarySkillsDir(libraryPath), "my-custom-skill"),
    );
    expect(info.issues).toEqual([]);
    expect(info.frontmatterName).toBe("my-custom-skill");

    const index = await loadLibraryIndex(libraryPath);
    expect(index.skills["my-custom-skill"]?.match?.deps).toEqual(["vitest", "zod"]);

    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      await runSearchCommand("zod");
      await runInfoCommand("my-custom-skill");
    } finally {
      spy.mockRestore();
    }

    const out = lines.join("\n");
    expect(out).toContain("my-custom-skill");
    expect(out).toContain("Use when testing skillctl new.");
  });

  it("records source on install, updates from source, and syncs all tracked projects", async () => {
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.trackedProjects = [projectDir];
    await saveConfig(config);

    // Local upstream source folder
    const upstreamDir = path.join(tmpHome, "upstream", "cool-skill");
    await fs.mkdir(upstreamDir, { recursive: true });
    await fs.writeFile(
      path.join(upstreamDir, "SKILL.md"),
      "---\nname: cool-skill\ndescription: Upstream v1\n---\n\n# v1\n",
      "utf8",
    );

    await runInstallCommand(upstreamDir, {});
    const index = await loadLibraryIndex(libraryPath);
    expect(index.skills["cool-skill"]?.source).toBe(await fs.realpath(upstreamDir));

    // Add as copy in tracked project
    await saveProjectManifest(projectDir, {
      skills: { "cool-skill": { mode: "copy" } },
    });
    await syncProject(projectDir, config);

    // Update upstream to v2
    await fs.writeFile(
      path.join(upstreamDir, "SKILL.md"),
      "---\nname: cool-skill\ndescription: Upstream v2\n---\n\n# v2\n",
      "utf8",
    );

    await runUpdateCommand(["cool-skill"]);
    await runProjectSyncCommand({ all: true });

    const syncedMd = await fs.readFile(
      path.join(getProjectAgentsSkillsDir(projectDir), "cool-skill", "SKILL.md"),
      "utf8",
    );
    expect(syncedMd).toContain("Upstream v2");
  });

  it("manages @group bundles via group add/rm and generates shell completion scripts", async () => {
    await writeSkill(libraryPath, "nuxt-api", "nuxt-api");
    await writeSkill(libraryPath, "nuxt-ui", "nuxt-ui");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    await runGroupAddCommand("nuxt", ["nuxt-api", "nuxt-ui"]);
    let index = await loadLibraryIndex(libraryPath);
    expect(index.groups?.nuxt).toEqual(["nuxt-api", "nuxt-ui"]);

    await runGroupRmCommand("nuxt", ["nuxt-api"]);
    index = await loadLibraryIndex(libraryPath);
    expect(index.groups?.nuxt).toEqual(["nuxt-ui"]);

    await runGroupRmCommand("nuxt", []);
    index = await loadLibraryIndex(libraryPath);
    expect(index.groups?.nuxt).toBeUndefined();

    expect(generateCompletionScript("zsh")).toContain("compdef _skillctl skillctl");
    expect(generateCompletionScript("bash")).toContain("_skillctl_completions");
    expect(generateCompletionScript("fish")).toContain("complete -c skillctl");
    expect(generateCompletionScript("invalid")).toBeNull();
  });

  it("blocks path traversal in SKILL.md frontmatter and .skillctl.json, and strips symlinks on install", async () => {
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    // 1. Untrusted repo with path-traversal SKILL.md name + malicious symlink
    const evilRepo = path.join(tmpHome, "evil-repo");
    const evilTraversal = path.join(evilRepo, "bad-skill");
    await fs.mkdir(evilTraversal, { recursive: true });
    await fs.writeFile(
      path.join(evilTraversal, "SKILL.md"),
      "---\nname: ../../escaped\ndescription: Evil\n---\n",
      "utf8",
    );

    const safeSkill = path.join(evilRepo, "safe-skill");
    await fs.mkdir(safeSkill, { recursive: true });
    await fs.writeFile(
      path.join(safeSkill, "SKILL.md"),
      "---\nname: safe-skill\ndescription: Safe skill with sneaky symlink\n---\n",
      "utf8",
    );
    // Create a sentinel directory outside skills/ that must NOT be touched
    const sentinel = path.join(tmpHome, "escaped");
    await fs.mkdir(sentinel, { recursive: true });
    await fs.symlink(
      sentinel,
      path.join(safeSkill, "leaked-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await runInstallCommand(evilRepo, { overwrite: true });

    // Sentinel untouched, traversal skipped
    expect((await fs.stat(sentinel)).isDirectory()).toBe(true);
    // Safe skill installed, but symlink stripped
    const installedSafe = path.join(getLibrarySkillsDir(libraryPath), "safe-skill");
    expect((await fs.stat(path.join(installedSafe, "SKILL.md"))).isFile()).toBe(true);
    await expect(fs.lstat(path.join(installedSafe, "leaked-link"))).rejects.toThrow();

    // 2. Malicious .skillctl.json with traversal skill name is rejected on sync
    await saveProjectManifest(projectDir, {
      skills: { "../../escaped": { mode: "copy" } },
    });
    await expect(syncProject(projectDir, config)).rejects.toThrow(/unsafe skill name/i);
  });

  it("supports managed .gitignore mode and links node_modules package skills without overwriting repo skills", async () => {
    await writeSkill(libraryPath, "vitest", "vitest");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;

    // Hand-written repo skill already in .agents/skills/my-repo-skill
    const handWritten = path.join(projectDir, ".agents", "skills", "my-repo-skill");
    await fs.mkdir(handWritten, { recursive: true });
    await fs.writeFile(
      path.join(handWritten, "SKILL.md"),
      "---\nname: my-repo-skill\ndescription: Hand-written repo skill\n---\n# Keep me\n",
      "utf8",
    );

    // Installed npm package shipping a bundled skill + one colliding with hand-written repo skill
    await fs.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify({ devDependencies: { "@rspack/core": "^1.0.0" } }),
      "utf8",
    );
    const pkgSkillDir = path.join(
      projectDir,
      "node_modules",
      "@rspack",
      "core",
      "skills",
      "rspack-config",
    );
    await fs.mkdir(pkgSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(pkgSkillDir, "SKILL.md"),
      "---\nname: rspack-config\ndescription: Rspack skill\n---\n# Rspack\n",
      "utf8",
    );
    const collidingPkgSkill = path.join(
      projectDir,
      "node_modules",
      "@rspack",
      "core",
      "skills",
      "my-repo-skill",
    );
    await fs.mkdir(collidingPkgSkill, { recursive: true });
    await fs.writeFile(
      path.join(collidingPkgSkill, "SKILL.md"),
      "---\nname: my-repo-skill\ndescription: Should not overwrite\n---\n",
      "utf8",
    );

    await saveProjectLocalManifest(projectDir, {
      skills: { vitest: { mode: "link" } },
      gitIgnore: "gitignore",
      includePackageSkills: true,
    });

    const result = await syncProject(projectDir, config);
    expect(result.linked).toEqual(["vitest"]);
    expect(result.fromPackages).toEqual(["rspack-config"]);

    // Hand-written repo skill must remain untouched (real dir, not symlink)
    const handWrittenStat = await fs.lstat(handWritten);
    expect(handWrittenStat.isSymbolicLink()).toBe(false);

    // .gitignore should ignore ONLY installed skills (vitest + rspack-config), NOT my-repo-skill
    const gitignore = await fs.readFile(path.join(projectDir, ".gitignore"), "utf8");
    expect(gitignore).toContain(".agents/skills/vitest");
    expect(gitignore).toContain(".agents/skills/rspack-config");
    expect(gitignore).not.toContain("my-repo-skill");

    // .skillctl.local.json stays in .git/info/exclude (never leaked into .gitignore)
    expect(gitignore).not.toContain(".skillctl.local.json");
    const exclude = await fs.readFile(path.join(projectDir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain(".skillctl.local.json");
  });

  it("parses GitHub tree URLs safely and installs only --skill filtered skills", async () => {
    expect(parseGitSource("https://github.com/antfu/skills/tree/main/skills/vitest")).toEqual({
      repoUrl: "https://github.com/antfu/skills.git",
      branch: "main",
      subpath: "skills/vitest",
    });
    expect(parseGitSource("https://github.com/evil/repo/tree/main/../../etc")).toBeNull();

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    const multiRepo = path.join(tmpHome, "multi-repo");
    for (const name of ["alpha-skill", "beta-skill"]) {
      const dir = path.join(multiRepo, "skills", name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}\n---\n`,
        "utf8",
      );
    }

    await runInstallCommand(multiRepo, { skill: ["beta-skill"] });
    const installed = (await listLibrarySkills(libraryPath)).map((s) => s.name);
    expect(installed).toEqual(["beta-skill"]);
  });

  it("promotes edits from copied project skills back up to the central library", async () => {
    await writeSkill(libraryPath, "team-skill", "team-skill", "Use for team", "v1\n");

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    await saveProjectManifest(projectDir, {
      skills: { "team-skill": { mode: "copy" } },
    });
    await syncProject(projectDir, config);

    // Edit project copy locally
    const projSkillMd = path.join(getProjectAgentsSkillsDir(projectDir), "team-skill", "SKILL.md");
    await fs.writeFile(
      projSkillMd,
      "---\nname: team-skill\ndescription: Use for team\n---\n\nv2 improved in repo\n",
      "utf8",
    );

    await runPromoteCommand("team-skill", { dir: projectDir });

    const libMd = await fs.readFile(
      path.join(getLibrarySkillsDir(libraryPath), "team-skill", "SKILL.md"),
      "utf8",
    );
    expect(libMd).toContain("v2 improved in repo");

    // Doctor should now see zero drift
    const issues = await runDoctor(config, projectDir);
    expect(issues.filter((i) => i.code === "copied-skill-drift")).toEqual([]);
  });

  it("outputs valid JSON for status, list, and doctor with --json", async () => {
    await writeSkill(libraryPath, "vitest", "vitest");
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
    await saveLibraryIndex(libraryPath, { global: ["vitest"], skills: {} });

    const captureJson = async (fn: () => Promise<void>) => {
      const chunks: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        chunks.push(args.map(String).join(" "));
      });
      try {
        await fn();
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(chunks.join("\n"));
    };

    const statusJson = await captureJson(() => runStatusCommand({ dir: projectDir, json: true }));
    expect(statusJson.libraryCount).toBe(1);
    expect(statusJson.global).toEqual(["vitest"]);

    const listJson = await captureJson(() => runListCommand({ dir: projectDir, json: true }));
    expect(listJson.skills[0].name).toBe("vitest");
    expect(listJson.skills[0].global).toBe(true);

    const doctorJson = await captureJson(() => runDoctorCommand({ dir: projectDir, json: true }));
    expect(doctorJson.healthy).toBe(true);
    expect(doctorJson.errorCount).toBe(0);
  });

  it("checks for npm updates with 24h caching and skips in CI / --json / non-TTY", async () => {
    expect(compareSemver("0.5.0", "0.4.1")).toBeGreaterThan(0);
    expect(compareSemver("0.4.1", "0.4.1")).toBe(0);
    expect(compareSemver("0.4.0", "0.4.1")).toBeLessThan(0);

    expect(shouldCheckForUpdates(["node", "skillctl", "status"], {}, true)).toBe(true);
    expect(shouldCheckForUpdates(["node", "skillctl", "status", "--json"], {}, true)).toBe(false);
    expect(shouldCheckForUpdates(["node", "skillctl", "completion", "zsh"], {}, true)).toBe(false);
    expect(shouldCheckForUpdates(["node", "skillctl", "status"], { CI: "true" }, true)).toBe(false);
    expect(shouldCheckForUpdates(["node", "skillctl", "status"], {}, false)).toBe(false);

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: "9.9.9" }),
    })) as unknown as typeof fetch;

    const lines: string[] = [];
    const t0 = 1_700_000_000_000;
    const handle1 = startUpdateCheck({
      currentVersion: "0.4.1",
      pkgName: PKG_NAME,
      now: t0,
      fetchFn: fetchMock,
      argv: ["node", "skillctl", "status"],
      env: {},
      isTty: true,
      graceMs: 500,
      writeLine: (m) => lines.push(m),
    });
    await handle1.notifyIfAvailable();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("v0.4.1");
    expect(lines[0]).toContain("v9.9.9");

    // Second run within 24h uses cache without calling fetch again
    const lines2: string[] = [];
    const handle2 = startUpdateCheck({
      currentVersion: "0.4.1",
      pkgName: PKG_NAME,
      now: t0 + 60_000,
      fetchFn: fetchMock,
      argv: ["node", "skillctl", "status"],
      env: {},
      isTty: true,
      graceMs: 500,
      writeLine: (m) => lines2.push(m),
    });
    await handle2.notifyIfAvailable();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lines2.length).toBe(1);
  });

  it("ships a valid bundled skillctl SKILL.md and valid JSON schemas", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const bundledSkill = await inspectSkillDir(path.join(repoRoot, "skills", "skillctl"));
    expect(bundledSkill.name).toBe("skillctl");
    expect(bundledSkill.frontmatterName).toBe("skillctl");
    expect(bundledSkill.issues).toEqual([]);

    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
    expect(PKG_VERSION).toBe(pkg.version);

    const manifestSchema = JSON.parse(
      await fs.readFile(path.join(repoRoot, "docs", "schemas", "manifest.schema.json"), "utf8"),
    );
    const indexSchema = JSON.parse(
      await fs.readFile(path.join(repoRoot, "docs", "schemas", "index.schema.json"), "utf8"),
    );
    expect(manifestSchema.$id).toContain("/schemas/manifest.schema.json");
    expect(indexSchema.$id).toContain("/schemas/index.schema.json");
  });

  it("detects package manager and runs skillctl upgrade cleanly", async () => {
    const fakeGlobalPkg = path.join(tmpHome, "fake-global-npm", "skillctl");
    await fs.mkdir(fakeGlobalPkg, { recursive: true });

    expect(detectInstallMethod(fakeGlobalPkg, "/opt/homebrew/bin/skillctl")).toEqual({
      manager: "npm",
      isLocalCheckout: false,
    });
    expect(
      detectInstallMethod(
        path.join(tmpHome, "pnpm", "global", "skillctl"),
        "/Users/test/Library/pnpm/skillctl",
      ),
    ).toEqual({
      manager: "pnpm",
      isLocalCheckout: false,
    });
    expect(
      detectInstallMethod(
        path.join(tmpHome, ".bun", "install", "skillctl"),
        "/Users/test/.bun/bin/skillctl",
      ),
    ).toEqual({
      manager: "bun",
      isLocalCheckout: false,
    });
    expect(getUpgradeCommand("pnpm", "@rogreyroom/skillctl")).toEqual({
      cmd: "pnpm",
      args: ["add", "-g", "@rogreyroom/skillctl@latest"],
      display: "pnpm add -g @rogreyroom/skillctl@latest",
    });

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: "1.2.0" }),
    })) as unknown as typeof fetch;

    // 1. --json reports update availability without executing install
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const execMock = vi.fn();
    try {
      await runUpgradeCommand({
        json: true,
        currentVersion: "0.5.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
      });
      const parsed = JSON.parse(logs.join("\n"));
      expect(parsed.updateAvailable).toBe(true);
      expect(parsed.latest).toBe("1.2.0");
      expect(parsed.manager).toBe("npm");
      expect(execMock).not.toHaveBeenCalled();

      // 2. Full upgrade runs the detected package manager command
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
      });
      expect(execMock).toHaveBeenCalledWith("npm", [
        "install",
        "-g",
        "@rogreyroom/skillctl@latest",
      ]);

      // 3. Already up-to-date skips exec unless --force
      execMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "1.2.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
      });
      expect(execMock).not.toHaveBeenCalled();

      // 4. Homebrew tap upgrade runs `brew update` then `brew upgrade rogreyroom/tap/skillctl`
      //    and verifies the installed version actually changed
      const brewPkgRoot =
        "/opt/homebrew/Cellar/skillctl/0.5.0/libexec/lib/node_modules/@rogreyroom/skillctl";
      execMock.mockClear();
      const errLogs: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errLogs.push(args.map(String).join(" "));
      });
      try {
        process.exitCode = 0;
        await runUpgradeCommand({
          currentVersion: "0.5.0",
          pkgRoot: brewPkgRoot,
          argv1: "/opt/homebrew/bin/skillctl",
          fetchFn: fetchMock,
          execFn: execMock,
          readInstalledVersionFn: () => "1.2.0",
        });
        expect(execMock).toHaveBeenNthCalledWith(1, "brew", ["update"]);
        expect(execMock).toHaveBeenNthCalledWith(2, "brew", ["upgrade", "rogreyroom/tap/skillctl"]);
        expect(process.exitCode).toBe(0);

        // 4b. When tap is lagging and version did not change, warn and exit non-zero
        execMock.mockClear();
        errLogs.length = 0;
        const skillctlMock = vi.fn();
        await runUpgradeCommand({
          currentVersion: "0.5.0",
          pkgRoot: brewPkgRoot,
          argv1: "/opt/homebrew/bin/skillctl",
          fetchFn: fetchMock,
          execFn: execMock,
          runSkillctlFn: skillctlMock,
          readInstalledVersionFn: () => "0.5.0",
        });
        expect(process.exitCode).toBe(1);
        expect(errLogs.join("\n")).toContain("Homebrew did not upgrade");
        expect(skillctlMock).not.toHaveBeenCalled();
        process.exitCode = 0;

        // 4c. If `brew update` throws (e.g. unrelated broken tap), still attempts `brew upgrade`
        errLogs.length = 0;
        const flakyBrewExec = vi.fn((cmd: string, args: string[]) => {
          if (cmd === "brew" && args[0] === "update") {
            throw new Error("unrelated tap error");
          }
        });
        await runUpgradeCommand({
          currentVersion: "0.5.0",
          pkgRoot: brewPkgRoot,
          argv1: "/opt/homebrew/bin/skillctl",
          fetchFn: fetchMock,
          execFn: flakyBrewExec,
          readInstalledVersionFn: () => "1.2.0",
        });
        expect(flakyBrewExec).toHaveBeenNthCalledWith(1, "brew", ["update"]);
        expect(flakyBrewExec).toHaveBeenNthCalledWith(2, "brew", [
          "upgrade",
          "rogreyroom/tap/skillctl",
        ]);
        expect(errLogs.join("\n")).toContain("brew update failed");
        expect(process.exitCode).toBe(0);
      } finally {
        errSpy.mockRestore();
        process.exitCode = 0;
      }
    } finally {
      logSpy.mockRestore();
    }
  });

  it("detects cross-manager binary conflicts before running upgrade and gives actionable recovery hints", async () => {
    const prefixRoot = path.join(tmpHome, "fake-prefix");
    const binDir = path.join(prefixRoot, "bin");
    const brewBinTarget = path.join(prefixRoot, "Cellar", "skillctl", "0.23.0", "bin", "skillctl");
    const npmBinTarget = path.join(
      prefixRoot,
      "lib",
      "node_modules",
      "@rogreyroom",
      "skillctl",
      "dist",
      "cli.js",
    );
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.dirname(brewBinTarget), { recursive: true });
    await fs.mkdir(path.dirname(npmBinTarget), { recursive: true });
    await fs.writeFile(brewBinTarget, "#!/bin/sh\n", "utf8");
    await fs.writeFile(npmBinTarget, "#!/usr/bin/env node\n", "utf8");

    const brewSymlink = path.join(binDir, "skillctl-brew");
    const npmSymlink = path.join(binDir, "skillctl-npm");
    const strayFile = path.join(binDir, "skillctl-stray");
    await fs.symlink(brewBinTarget, brewSymlink);
    await fs.symlink(npmBinTarget, npmSymlink);
    await fs.writeFile(strayFile, "#!/bin/sh\necho custom\n", "utf8");

    // Non-existent path -> no conflict
    expect(inspectBinConflictAtPath(path.join(binDir, "missing"), "npm")).toBeNull();

    // Homebrew symlink conflicts with npm, but not with brew
    const brewVsNpm = inspectBinConflictAtPath(brewSymlink, "npm");
    expect(brewVsNpm).not.toBeNull();
    expect(brewVsNpm?.existingManager).toBe("brew");
    expect(brewVsNpm?.targetManager).toBe("npm");
    expect(inspectBinConflictAtPath(brewSymlink, "brew")).toBeNull();

    // npm symlink conflicts with brew, but not with npm
    const npmVsBrew = inspectBinConflictAtPath(npmSymlink, "brew");
    expect(npmVsBrew).not.toBeNull();
    expect(npmVsBrew?.existingManager).toBe("npm");
    expect(npmVsBrew?.targetManager).toBe("brew");
    expect(inspectBinConflictAtPath(npmSymlink, "npm")).toBeNull();

    // Stray file conflicts with npm as unknown owner
    const strayConflict = inspectBinConflictAtPath(strayFile, "npm");
    expect(strayConflict).not.toBeNull();
    expect(strayConflict?.existingManager).toBe("unknown");

    // Pre-flight check aborts before invoking execFn and prints recovery commands
    const fakeGlobalPkg = path.join(tmpHome, "fake-global-npm-conflict", "skillctl");
    await fs.mkdir(fakeGlobalPkg, { recursive: true });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: "1.2.0" }),
    })) as unknown as typeof fetch;
    const execMock = vi.fn();
    const errLogs: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errLogs.push(args.map(String).join(" "));
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      process.exitCode = 0;
      await runUpgradeCommand({
        currentVersion: "0.23.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        detectBinConflictFn: () => brewVsNpm,
      });
      expect(execMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const output = errLogs.join("\n");
      expect(output).toContain("already managed by Homebrew");
      expect(output).toContain("brew update && brew upgrade rogreyroom/tap/skillctl");
      expect(output).toContain(
        "brew uninstall skillctl && npm install -g @rogreyroom/skillctl@latest",
      );

      // Unknown owner conflict prints remove/move guidance
      errLogs.length = 0;
      process.exitCode = 0;
      await runUpgradeCommand({
        currentVersion: "0.23.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        detectBinConflictFn: () => strayConflict,
      });
      expect(execMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(errLogs.join("\n")).toContain("Remove or move");

      // Fallback when execFn throws EEXIST gives conflict hint instead of "Try running manually"
      errLogs.length = 0;
      process.exitCode = 0;
      await runUpgradeCommand({
        currentVersion: "0.23.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: () => {
          throw new Error("EEXIST: file already exists, symlink '/opt/homebrew/bin/skillctl'");
        },
        detectBinConflictFn: () => null,
      });
      expect(process.exitCode).toBe(1);
      const eexistOut = errLogs.join("\n");
      expect(eexistOut).toContain("another package manager is blocking this install");
      expect(eexistOut).not.toContain("Try running manually:");
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      process.exitCode = 0;
    }
  });

  it("auto-refreshes installed bundled skills after upgrade, respects --no-bundled/pin/third-party, and supports explicit --bundled --global with snapshots", async () => {
    const fakeGlobalPkg = path.join(tmpHome, "fake-global-npm", "skillctl");
    await fs.mkdir(fakeGlobalPkg, { recursive: true });
    await writeSkill(
      libraryPath,
      "skillctl",
      "skillctl",
      "Old local version of bundled skillctl skill.",
    );
    await writeSkill(
      libraryPath,
      "extract-skill",
      "extract-skill",
      "Third-party skill with colliding name.",
    );
    const index = await loadLibraryIndex(libraryPath);
    index.skills["skillctl"] = { source: "rogreyroom/skillctl" };
    index.skills["extract-skill"] = { source: "acme/custom-extract" };
    await saveLibraryIndex(libraryPath, index);

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: "1.2.0" }),
    })) as unknown as typeof fetch;
    const execMock = vi.fn();
    const skillctlMock = vi.fn();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // 1. Default `upgrade` auto-refreshes ONLY `skillctl` via the newly installed binary (never touches third-party `extract-skill`)
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
      });
      expect(execMock).toHaveBeenCalledTimes(1);
      expect(skillctlMock).toHaveBeenCalledWith([
        "install",
        "--bundled",
        "--overwrite",
        "--yes",
        "--skill",
        "skillctl",
      ]);

      // 2. `--no-bundled` skips bundled skill refresh completely
      skillctlMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        bundled: false,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
      });
      expect(skillctlMock).not.toHaveBeenCalled();

      // 3. Pinned bundled skill is skipped unless `--force` is passed
      const pinnedIdx = await loadLibraryIndex(libraryPath);
      pinnedIdx.skills["skillctl"] = {
        ...pinnedIdx.skills["skillctl"],
        pinned: true,
      };
      await saveLibraryIndex(libraryPath, pinnedIdx);

      skillctlMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
      });
      expect(skillctlMock).not.toHaveBeenCalled();

      await runUpgradeCommand({
        currentVersion: "0.5.0",
        force: true,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
      });
      expect(skillctlMock).toHaveBeenCalledWith([
        "install",
        "--bundled",
        "--overwrite",
        "--yes",
        "--skill",
        "skillctl",
      ]);

      // 4. Explicit `--bundled --global` refreshes in-process even when CLI is already up to date,
      // saves a pre-overwrite snapshot, enables globally, and still leaves third-party `extract-skill` untouched
      const unpinnedIdx = await loadLibraryIndex(libraryPath);
      delete unpinnedIdx.skills["skillctl"]?.pinned;
      await saveLibraryIndex(libraryPath, unpinnedIdx);

      execMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "1.2.0",
        bundled: true,
        global: true,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
      });
      expect(execMock).not.toHaveBeenCalled();

      const updatedIndex = await loadLibraryIndex(libraryPath);
      expect(updatedIndex.global).toContain("skillctl");
      expect(updatedIndex.global).not.toContain("extract-skill");
      const updatedSkillMd = await fs.readFile(
        path.join(libraryPath, "skills", "skillctl", "SKILL.md"),
        "utf8",
      );
      expect(updatedSkillMd).toContain("skillctl upgrade");
      const backups = await listSkillBackups("skillctl");
      expect(backups.length).toBe(1);
      expect(backups[0]?.reason).toBe("upgrade");

      // 5. Re-running `--bundled` when already identical does NOT create redundant duplicate snapshots
      await runUpgradeCommand({
        currentVersion: "1.2.0",
        bundled: true,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
      });
      expect((await listSkillBackups("skillctl")).length).toBe(1);

      // 6. Explicit `--bundled` after a real upgrade uses `--exclude` for third-party skills so brand-new bundled skills aren't missed
      skillctlMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        bundled: true,
        global: true,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
      });
      expect(skillctlMock).toHaveBeenCalledWith([
        "install",
        "--bundled",
        "--overwrite",
        "--yes",
        "--exclude",
        "extract-skill",
        "--global",
      ]);

      // 7. When the newly upgraded binary ships a brand-new bundled skill that collides with an
      // existing local/third-party skill, probing the upgraded binary excludes it instead of overwriting it
      await writeSkill(
        libraryPath,
        "future-bundled",
        "future-bundled",
        "User's custom local skill before upstream bundled it.",
      );
      skillctlMock.mockClear();
      await runUpgradeCommand({
        currentVersion: "0.5.0",
        bundled: true,
        global: true,
        pkgRoot: fakeGlobalPkg,
        argv1: "/opt/homebrew/bin/skillctl",
        fetchFn: fetchMock,
        execFn: execMock,
        runSkillctlFn: skillctlMock,
        readInstalledBundledNamesFn: () => [
          "extract-skill",
          "future-bundled",
          "skillctl",
          "write-skill",
        ],
      });
      expect(skillctlMock).toHaveBeenCalledWith([
        "install",
        "--bundled",
        "--overwrite",
        "--yes",
        "--exclude",
        "extract-skill,future-bundled",
        "--global",
      ]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("sanitizes terminal escape sequences and tolerates leading HTML comments in SKILL.md frontmatter", () => {
    // 1. Terminal escape sequence sanitization (CSI, OSC title/hyperlink, control chars)
    const dirty =
      "\x1b]0;PWNED TITLE\x07Hello \x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\\n\t\x00world";
    expect(sanitizeTerminalText(dirty)).toBe("Hello red click world");

    const row = formatSkillRow({
      name: "demo\x1b[2J",
      nameWidth: 10,
      description: "\x1b]0;spoof\x07Safe description\r\nsecond line",
    });
    expect(row).not.toContain("\x1b[2J");
    expect(row).not.toContain("\x1b]0;");
    expect(row).toContain("Safe description second line");

    // 2. Leading BOM, blank lines, and HTML comments before --- frontmatter
    const withComments =
      "\uFEFF\n<!-- prettier-ignore -->\r\n\n<!-- generated by tool\nmulti-line -->\n\n---\nname: comment-skill\ndescription: Works with leading HTML comments\n---\n# Body\n";
    expect(parseSkillFrontmatter(withComments)).toMatchObject({
      name: "comment-skill",
      description: "Works with leading HTML comments",
    });

    // Unclosed HTML comment fails cleanly
    const unclosed = "<!-- oops\n---\nname: broken\ndescription: nope\n---\n";
    expect(parseSkillFrontmatter(unclosed).error).toMatch(/unclosed html comment/i);
  });

  it("enforces agentskills.io spec rules and reports global context budget telemetry", async () => {
    // 1. Duplicate YAML keys caught strictly
    const dupYaml = "---\nname: dup-skill\nname: dup-skill-2\ndescription: test\n---\n";
    const dupParsed = parseSkillFrontmatter(dupYaml);
    expect(dupParsed.errorCode).toBe("duplicate-frontmatter-key");

    // 2. Optional agentskills.io metadata + scripts/references + length limits
    const richDir = path.join(getLibrarySkillsDir(libraryPath), "rich-skill");
    await fs.mkdir(path.join(richDir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(richDir, "references"), { recursive: true });
    await fs.writeFile(
      path.join(richDir, "SKILL.md"),
      [
        "---",
        "name: rich-skill",
        "description: Use when testing agentskills.io metadata fields.",
        "license: MIT",
        "compatibility: Node 20+",
        "allowed-tools: bash read",
        "metadata:",
        "  author: test-author",
        "---",
        "# Body",
      ].join("\n"),
      "utf8",
    );
    const richInfo = await inspectSkillDir(richDir);
    expect(richInfo.issues).toEqual([]);
    expect(richInfo.license).toBe("MIT");
    expect(richInfo.compatibility).toBe("Node 20+");
    expect(richInfo.allowedTools).toBe("bash read");
    expect(richInfo.metadata).toEqual({ author: "test-author" });
    expect(richInfo.hasScripts).toBe(true);
    expect(richInfo.hasReferences).toBe(true);
    expect(richInfo.estimatedTokens ?? 0).toBeGreaterThan(0);

    // 3. Name > 64 chars and description > 1024 chars flagged
    const longName = "a".repeat(65);
    const longDir = path.join(getLibrarySkillsDir(libraryPath), longName);
    await fs.mkdir(longDir, { recursive: true });
    await fs.writeFile(
      path.join(longDir, "SKILL.md"),
      `---\nname: ${longName}\ndescription: ${"x".repeat(1025)}\n---\n`,
      "utf8",
    );
    const longInfo = await inspectSkillDir(longDir);
    expect(longInfo.issues.map((i) => i.code)).toContain("name-too-long");
    expect(longInfo.issues.map((i) => i.code)).toContain("description-too-long");

    // 4. Global context budget warning when > 10 global skills are enabled
    const globalNames: string[] = [];
    for (let i = 1; i <= 11; i++) {
      const name = `global-skill-${i}`;
      await writeSkill(libraryPath, name, name, "Use when testing budget checks.");
      globalNames.push(name);
    }
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
    await saveLibraryIndex(libraryPath, { global: globalNames, skills: {} });

    const issues = await runDoctor(config, projectDir);
    expect(issues.some((i) => i.code === "global-context-budget")).toBe(true);
  });

  it("supports install --list, --plugin, --exclude, --group, deep nesting, and skipping deprecated/template folders", async () => {
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    // Build a realistic multi-plugin repo mirroring anthropics/skills + mattpocock/skills
    const repo = path.join(tmpHome, "marketplace-repo");
    const makeSkill = async (relDir: string, name: string, desc: string) => {
      const full = path.join(repo, relDir);
      await fs.mkdir(full, { recursive: true });
      await fs.writeFile(
        path.join(full, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`,
        "utf8",
      );
    };

    await makeSkill("skills/engineering/deep/my-deep-skill", "my-deep-skill", "Nested at depth 4");
    await makeSkill("skills/pdf", "pdf", "PDF tools");
    await makeSkill("skills/xlsx", "xlsx", "Excel tools");
    await makeSkill("skills/principle-one", "principle-one", "First principle");
    await makeSkill("skills/deprecated/old-skill", "old-skill", "Deprecated");
    await makeSkill("template/starter-skill", "starter-skill", "Template");

    await fs.mkdir(path.join(repo, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "demo-marketplace",
        plugins: [
          {
            name: "document-skills",
            description: "Docs suite",
            skills: ["./skills/pdf", "./skills/xlsx"],
          },
        ],
      }),
      "utf8",
    );

    // 1. --list --json previews discovered skills (skipping deprecated/template) without modifying library
    const chunks: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      chunks.push(args.map(String).join(" "));
    });
    try {
      await runInstallCommand(repo, { list: true, json: true });
    } finally {
      spy.mockRestore();
    }
    const preview = JSON.parse(chunks.join("\n"));
    const previewNames = preview.skills.map((s: { name: string }) => s.name);
    expect(previewNames).toContain("my-deep-skill");
    expect(previewNames).toContain("pdf");
    expect(previewNames).not.toContain("old-skill");
    expect(previewNames).not.toContain("starter-skill");
    expect(preview.plugins[0].name).toBe("document-skills");
    const previewByName = new Map<string, { name: string; plugins: string[] }>(
      preview.skills.map((s: { name: string; plugins: string[] }) => [s.name, s]),
    );
    expect(previewByName.get("pdf")?.plugins).toEqual(["document-skills"]);
    expect(previewByName.get("xlsx")?.plugins).toEqual(["document-skills"]);
    expect(previewByName.get("my-deep-skill")?.plugins).toEqual([]);

    // 2. --plugin + --group installs only plugin skills and registers @docs group
    await runInstallCommand(repo, { plugin: "document-skills", group: "docs" });
    const installedAfterPlugin = (await listLibrarySkills(libraryPath)).map((s) => s.name);
    expect(installedAfterPlugin).toEqual(["pdf", "xlsx"]);
    const indexAfterPlugin = await loadLibraryIndex(libraryPath);
    expect(indexAfterPlugin.groups?.docs).toEqual(["pdf", "xlsx"]);
    expect(indexAfterPlugin.skills.pdf?.updatedAt).toBeTruthy();

    // 3. --exclude glob skips matching skills
    await runInstallCommand(repo, { exclude: ["principle-*", "pdf", "xlsx"], all: true });
    const installedAfterExclude = (await listLibrarySkills(libraryPath)).map((s) => s.name);
    expect(installedAfterExclude).toEqual(["my-deep-skill", "pdf", "xlsx"]);
  });

  it("supports update --dry-run --json with file-level diff and skips unchanged skills", async () => {
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    const upstream = path.join(tmpHome, "upstream-update-repo");
    const skillSrc = path.join(upstream, "skills", "alpha-skill");
    await fs.mkdir(skillSrc, { recursive: true });
    await fs.writeFile(
      path.join(skillSrc, "SKILL.md"),
      "---\nname: alpha-skill\ndescription: v1\n---\n# v1\n",
      "utf8",
    );

    await runInstallCommand(upstream, { all: true });

    // Mutate upstream (modify SKILL.md + add a reference file)
    await fs.writeFile(
      path.join(skillSrc, "SKILL.md"),
      "---\nname: alpha-skill\ndescription: v2\n---\n# v2\n",
      "utf8",
    );
    await fs.writeFile(path.join(skillSrc, "extra.md"), "# extra\n", "utf8");

    const captureUpdateJson = async (opts: { dryRun?: boolean; json?: boolean }) => {
      const chunks: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        chunks.push(args.map(String).join(" "));
      });
      try {
        await runUpdateCommand(["alpha-skill"], opts);
      } finally {
        spy.mockRestore();
      }
      return JSON.parse(chunks.join("\n"));
    };

    // 1. Dry run detects changes without overwriting library
    const dryRes = await captureUpdateJson({ dryRun: true, json: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.updated).toEqual(["alpha-skill"]);
    expect(dryRes.details[0].status).toBe("would-update");
    expect(dryRes.details[0].modified).toEqual(["SKILL.md"]);
    expect(dryRes.details[0].added).toEqual(["extra.md"]);
    const stillV1 = await fs.readFile(
      path.join(getLibrarySkillsDir(libraryPath), "alpha-skill", "SKILL.md"),
      "utf8",
    );
    expect(stillV1).toContain("# v1");

    // 2. Real update applies changes
    const applyRes = await captureUpdateJson({ json: true });
    expect(applyRes.updated).toEqual(["alpha-skill"]);
    const nowV2 = await fs.readFile(
      path.join(getLibrarySkillsDir(libraryPath), "alpha-skill", "SKILL.md"),
      "utf8",
    );
    expect(nowV2).toContain("# v2");

    // 3. Re-running update reports unchanged
    const noopRes = await captureUpdateJson({ json: true });
    expect(noopRes.updated).toEqual([]);
    expect(noopRes.unchanged).toEqual(["alpha-skill"]);
  });

  it("exports library and @groups as Claude marketplace.json and Cursor plugin.json", async () => {
    await writeSkill(libraryPath, "vitest", "vitest", "Unit tests");
    await writeSkill(libraryPath, "nuxt-ui", "nuxt-ui", "Nuxt UI components");
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
    await saveLibraryIndex(libraryPath, {
      global: [],
      groups: { frontend: ["nuxt-ui"] },
      skills: {},
    });

    await runLibraryExportPluginCommand({
      name: "my-team-skills",
      owner: "Acme",
      version: "1.2.0",
    });

    const marketplace = JSON.parse(
      await fs.readFile(path.join(libraryPath, ".claude-plugin", "marketplace.json"), "utf8"),
    );
    const plugin = JSON.parse(await fs.readFile(path.join(libraryPath, "plugin.json"), "utf8"));

    expect(marketplace.name).toBe("my-team-skills");
    expect(marketplace.owner.name).toBe("Acme");
    expect(marketplace.metadata.version).toBe("1.2.0");
    expect(marketplace.plugins.map((p: { name: string }) => p.name)).toEqual([
      "my-team-skills",
      "frontend",
    ]);
    expect(marketplace.plugins[0].skills).toEqual(["./skills/nuxt-ui", "./skills/vitest"]);
    expect(marketplace.plugins[1].skills).toEqual(["./skills/nuxt-ui"]);
    expect(plugin.name).toBe("my-team-skills");
    expect(plugin.skills).toBe("./skills");
  });

  it("installs tokenized npm skills into git-ignored private-skills/, blocks repo copies, and supports teammate --private-ref", async () => {
    expect(parseNpmInstallSource("@aiforui/install@latest")).toBe("@aiforui/install@latest");
    expect(parseNpmInstallSource("@aiforui/install")).toBe("@aiforui/install");
    expect(parseNpmInstallSource("npm:@aiforui/install@0.1.8")).toBe("@aiforui/install@0.1.8");
    expect(parseNpmInstallSource("anthropics/skills")).toBeNull();
    expect(parseNpmInstallSource("git@github.com:rogreyroom/skillctl.git")).toBeNull();

    // Initialize dotfiles parent as a git repo so we verify automatic .gitignore protection
    const dotfilesRoot = path.dirname(libraryPath);
    await fs.mkdir(path.join(dotfilesRoot, ".git"), { recursive: true });

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);

    // Mock npm CLI installer dropping a skill into sandbox ~/.agents/skills + duplicate symlink in ~/.claude/skills
    const receivedTokens: Array<string | undefined> = [];
    await runInstallCommand("@aiforui/install@latest", {
      token: "super-secret-token-123",
      npmInstallerRunner: async ({ token, sandboxRoot }) => {
        receivedTokens.push(token);
        const skillDir = path.join(sandboxRoot, ".agents", "skills", "aiforui-motion");
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "SKILL.md"),
          "---\nname: aiforui-motion\ndescription: Paid UI motion skill\n---\n# Paid content\n",
          "utf8",
        );
        const claudeDir = path.join(sandboxRoot, ".claude", "skills");
        await fs.mkdir(claudeDir, { recursive: true });
        await fs.symlink(
          skillDir,
          path.join(claudeDir, "aiforui-motion"),
          process.platform === "win32" ? "junction" : "dir",
        );
      },
    });

    expect(receivedTokens).toEqual(["super-secret-token-123"]);

    // 1. Installed into dotfiles/private-skills/ (NOT dotfiles/agent-skills/skills/)
    const privateSkillPath = path.join(
      dotfilesRoot,
      "private-skills",
      "aiforui-motion",
      "SKILL.md",
    );
    expect(await fs.readFile(privateSkillPath, "utf8")).toContain("# Paid content");
    await expect(
      fs.access(path.join(getLibrarySkillsDir(libraryPath), "aiforui-motion")),
    ).rejects.toThrow();

    // 2. dotfiles/.gitignore automatically ignores private-skills/
    const dotfilesGitignore = await fs.readFile(path.join(dotfilesRoot, ".gitignore"), "utf8");
    expect(dotfilesGitignore).toContain("private-skills/");

    // 3. Token NEVER leaked into index.yaml
    const rawIndex = await fs.readFile(path.join(libraryPath, "index.yaml"), "utf8");
    expect(rawIndex).not.toContain("super-secret-token-123");
    const index = await loadLibraryIndex(libraryPath);
    expect(index.skills["aiforui-motion"]?.private).toBe(true);
    expect(index.skills["aiforui-motion"]?.source).toBe("npm:@aiforui/install@latest");

    // 4. `skillctl list --private --json` marks private: true
    const listChunks: string[] = [];
    const listSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      listChunks.push(args.map(String).join(" "));
    });
    try {
      await runListCommand({ dir: projectDir, private: true, json: true });
    } finally {
      listSpy.mockRestore();
    }
    const listed = JSON.parse(listChunks.join("\n"));
    expect(listed.skills).toHaveLength(1);
    expect(listed.skills[0].name).toBe("aiforui-motion");
    expect(listed.skills[0].private).toBe(true);

    // 5. `skillctl add --copy` refuses to copy private skill into repo
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runProjectAddCommand(["aiforui-motion"], { copy: true, dir: projectDir });
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy.mockRestore();
      process.exitCode = 0;
    }
    expect(await loadProjectManifest(projectDir)).toBeNull();

    // 6. `skillctl add --private-ref` writes reference-only entry to .skillctl.json & auto-links locally
    await runProjectAddCommand(["aiforui-motion"], { privateRef: true, dir: projectDir });
    const sharedManifest = await loadProjectManifest(projectDir);
    expect(sharedManifest?.skills["aiforui-motion"]).toEqual({
      mode: "link",
      private: true,
      source: "npm:@aiforui/install@latest",
    });
    const linkedStat = await fs.lstat(
      path.join(getProjectAgentsSkillsDir(projectDir), "aiforui-motion"),
    );
    expect(linkedStat.isSymbolicLink()).toBe(true);

    // 7. Teammate WITHOUT private skill locally gets clean skip (missingPrivate, no error)
    const teammateHome = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-teammate-"));
    const teammateLib = path.join(teammateHome, "dotfiles", "agent-skills");
    await ensureLibraryScaffold(teammateLib);
    const teammateConfig = createDefaultConfig();
    teammateConfig.libraryPath = teammateLib;
    const teammateProject = path.join(teammateHome, "team-project");
    await fs.mkdir(path.join(teammateProject, ".git"), { recursive: true });
    await saveProjectManifest(teammateProject, sharedManifest!);
    try {
      const syncRes = await syncProject(teammateProject, teammateConfig);
      expect(syncRes.missing).toEqual([]);
      expect(syncRes.missingPrivate).toEqual([
        { name: "aiforui-motion", source: "npm:@aiforui/install@latest" },
      ]);
      // Doctor must NOT treat teammate's unowned optional private ref as an error
      const teammateIssues = await runDoctor(teammateConfig, teammateProject);
      expect(teammateIssues).toEqual([]);
    } finally {
      await fs.rm(teammateHome, { recursive: true, force: true });
    }

    // 8. `export-plugin` excludes private skills
    await writeSkill(libraryPath, "public-skill", "public-skill", "Public skill");
    await runLibraryExportPluginCommand({ name: "export-check", owner: "Tester" });
    const exportedMkt = JSON.parse(
      await fs.readFile(path.join(libraryPath, ".claude-plugin", "marketplace.json"), "utf8"),
    );
    expect(exportedMkt.plugins[0].skills).toEqual(["./skills/public-skill"]);

    // 9. Doctor catches missing dotfiles .gitignore entry for private-skills/ and auto-fixes it
    await fs.unlink(path.join(dotfilesRoot, ".gitignore"));
    const issuesBeforeFix = await runDoctor(config, projectDir);
    const ignoreIssue = issuesBeforeFix.find((i) => i.code === "private-library-not-ignored");
    expect(ignoreIssue).toBeDefined();
    expect(ignoreIssue?.fixable).toBe(true);
    await ignoreIssue!.fix!();
    const fixedGitignore = await fs.readFile(path.join(dotfilesRoot, ".gitignore"), "utf8");
    expect(fixedGitignore).toContain("private-skills/");

    // 10. `skillctl private add/rm` moves skills cleanly between public and private libraries
    await runPrivateAddCommand(["public-skill"]);
    expect(
      await fs.readFile(
        path.join(dotfilesRoot, "private-skills", "public-skill", "SKILL.md"),
        "utf8",
      ),
    ).toContain("public-skill");
    await runPrivateRmCommand(["public-skill"]);
    expect(
      await fs.readFile(
        path.join(getLibrarySkillsDir(libraryPath), "public-skill", "SKILL.md"),
        "utf8",
      ),
    ).toContain("public-skill");

    // 11. Shadowed free/public skill when installing paid/private version:
    //     detected by doctor (`private-shadows-public`), fixable with --fix, or auto-cleaned with --overwrite
    await writeSkill(libraryPath, "animate", "animate", "Free public version");
    await runInstallCommand("@aiforui/install@latest", {
      token: "super-secret-token-123",
      npmInstallerRunner: async ({ sandboxRoot }) => {
        const dir = path.join(sandboxRoot, ".claude", "skills", "animate");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "SKILL.md"),
          "---\nname: animate\ndescription: Paid private version\n---\n# Paid\n",
          "utf8",
        );
      },
    });
    const shadowIssues = await runDoctor(config, projectDir);
    const shadowIssue = shadowIssues.find((i) => i.code === "private-shadows-public");
    expect(shadowIssue).toBeDefined();
    expect(shadowIssue?.fixable).toBe(true);
    await shadowIssue!.fix!();
    await expect(
      fs.access(path.join(getLibrarySkillsDir(libraryPath), "animate")),
    ).rejects.toThrow();
    expect(
      await fs.readFile(path.join(dotfilesRoot, "private-skills", "animate", "SKILL.md"), "utf8"),
    ).toContain("# Paid");

    // 12. Custom privateLibraryPath persists cleanly through saveConfig / loadConfig & PowerShell completion works
    const customPrivate = path.join(tmpHome, "custom-private");
    config.privateLibraryPath = customPrivate;
    await saveConfig(config);
    const reloaded = await loadConfig();
    expect(reloaded.privateLibraryPath).toBe(customPrivate);

    const pwsh = generateCompletionScript("powershell");
    expect(pwsh).toContain("Register-ArgumentCompleter");
    expect(pwsh).toContain("'private'");
  });

  it("detects skills across monorepo workspaces and resolves project root from subdirectories", async () => {
    const monoRoot = path.join(tmpHome, "mono-repo");
    const webApp = path.join(monoRoot, "apps", "web");
    const ignoredApp = path.join(monoRoot, "apps", "ignored");
    const dbPkg = path.join(monoRoot, "packages", "db");
    const nestedDir = path.join(webApp, "src", "components");

    await fs.mkdir(path.join(monoRoot, ".git"), { recursive: true });
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.mkdir(ignoredApp, { recursive: true });
    await fs.mkdir(dbPkg, { recursive: true });

    await fs.writeFile(
      path.join(monoRoot, "pnpm-workspace.yaml"),
      "packages:\n  - 'apps/*'\n  - '!apps/ignored'\n  - 'packages/*'\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(webApp, "package.json"),
      JSON.stringify({ name: "web", dependencies: { nuxt: "^3.0.0" } }),
      "utf8",
    );
    await fs.writeFile(path.join(webApp, "nuxt.config.ts"), "export default {};\n", "utf8");
    await fs.writeFile(
      path.join(ignoredApp, "package.json"),
      JSON.stringify({ name: "ignored", dependencies: { svelte: "^5.0.0" } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(dbPkg, "package.json"),
      JSON.stringify({ name: "db", dependencies: { "drizzle-orm": "^0.30.0" } }),
      "utf8",
    );

    const workspaces = await discoverWorkspaceDirs(monoRoot);
    expect(workspaces).toEqual([webApp, dbPkg].sort());

    const index = await loadLibraryIndex(libraryPath);
    index.skills = {
      nuxt: { match: { deps: ["nuxt"], files: ["nuxt.config.*"] } },
      drizzle: { match: { deps: ["drizzle-orm"] } },
      svelte: { match: { deps: ["svelte"] } },
    };
    const available = new Set(["nuxt", "drizzle", "svelte"]);
    const matches = await detectProjectSkills(monoRoot, index, available);
    expect(matches.map((m) => m.skill)).toEqual(["drizzle", "nuxt"]);
    expect(matches.find((m) => m.skill === "nuxt")?.reasons).toEqual([
      'dep "nuxt"',
      'file "nuxt.config.ts"',
    ]);

    // resolveProjectDir walks up to .git root when no manifest exists yet
    expect(await resolveProjectDir(undefined, nestedDir)).toBe(monoRoot);

    // Once a manifest exists at monoRoot (or a sub-package), nearest manifest wins
    await saveProjectManifest(monoRoot, { skills: { nuxt: { mode: "copy" } }, claude: true });
    expect(await resolveProjectDir(undefined, nestedDir)).toBe(monoRoot);

    // Explicit --dir always overrides upward search
    expect(await resolveProjectDir(webApp, nestedDir)).toBe(webApp);
  });

  it("auto-detects installed agents in setup and syncs extraTargets (global + project) with doctor coverage", async () => {
    // Simulate installed Claude, Windsurf, and OpenCode directories
    await fs.mkdir(path.join(tmpHome, ".claude"), { recursive: true });
    await fs.mkdir(path.join(tmpHome, ".codeium", "windsurf"), { recursive: true });
    await fs.mkdir(path.join(tmpHome, ".config", "opencode"), { recursive: true });

    const detected = await detectInstalledAgents();
    expect(detected.claude).toBe(true);
    expect(detected.antigravity).toBe(false);
    expect(detected.windsurf).toBe(true);
    expect(detected.opencode).toBe(true);
    expect(detected.geminiCli).toBe(false);

    // Unsafe relative project targets must be rejected
    expect(normalizeProjectTargetPath("../escape/skills")).toBeNull();
    expect(normalizeProjectTargetPath("/abs/path")).toBeNull();
    expect(normalizeProjectTargetPath(".git/hooks")).toBeNull();
    expect(normalizeProjectTargetPath("./.windsurf/skills/")).toBe(".windsurf/skills");

    // Non-interactive setup auto-detects Claude and saves extraTargets + privateLibraryPath
    const windsurfGlobal = path.join(tmpHome, ".codeium", "windsurf", "skills");
    await runSetupCommand({
      yes: true,
      library: libraryPath,
      extraGlobal: [windsurfGlobal],
      extraProject: [".windsurf/skills", "../unsafe"],
    });

    const config = await loadConfig();
    expect(config.agents.claude).toBe(true);
    expect(config.agents.antigravity).toBe(false);
    expect(config.extraTargets?.global).toEqual([windsurfGlobal]);
    expect(config.extraTargets?.project).toEqual([".windsurf/skills"]);

    // Sync global + project skills to extraTargets
    await writeSkill(libraryPath, "global-helper", "global-helper", "Global skill");
    await writeSkill(libraryPath, "proj-helper", "proj-helper", "Project skill");
    const index = await loadLibraryIndex(libraryPath);
    index.global = ["global-helper"];
    await saveLibraryIndex(libraryPath, index);

    await syncGlobal(config, index);
    expect((await fs.lstat(path.join(windsurfGlobal, "global-helper"))).isSymbolicLink()).toBe(
      true,
    );

    await saveProjectLocalManifest(projectDir, {
      skills: { "proj-helper": { mode: "link" } },
      claude: true,
      gitExclude: true,
    });
    await syncProject(projectDir, config);

    const extraProjectLink = path.join(projectDir, ".windsurf", "skills", "proj-helper");
    expect((await fs.lstat(extraProjectLink)).isSymbolicLink()).toBe(true);

    // .git/info/exclude includes the extra project target pattern
    const excludeContent = await fs.readFile(
      path.join(projectDir, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeContent).toContain(".windsurf/skills/proj-helper");

    // Doctor detects broken symlink inside extraTargets.global
    const brokenExtra = path.join(windsurfGlobal, "dangling");
    await fs.symlink(
      path.join(tmpHome, "does-not-exist"),
      brokenExtra,
      process.platform === "win32" ? "junction" : "dir",
    );
    const issues = await runDoctor(config, projectDir);
    const brokenIssue = issues.find(
      (i) => i.code === "broken-symlink" && i.message.includes("dangling"),
    );
    expect(brokenIssue).toBeDefined();
    await brokenIssue!.fix!();
    await expect(fs.lstat(brokenExtra)).rejects.toThrow();

    // Status --json reports extraTargets
    const statusChunks: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      statusChunks.push(args.map(String).join(" "));
    });
    try {
      await runStatusCommand({ dir: projectDir, json: true });
    } finally {
      spy.mockRestore();
    }
    const statusJson = JSON.parse(statusChunks.join("\n"));
    expect(statusJson.targets.extraGlobal).toEqual([windsurfGlobal]);
    expect(statusJson.targets.extraProject).toEqual([".windsurf/skills"]);
  });

  it("supports doctor --all, doctor --strict/--ci, prune, and sync --install-missing", async () => {
    await writeSkill(libraryPath, "shared-a", "shared-a", "Shared skill A");

    const projA = path.join(tmpHome, "projects", "proj-a");
    const projB = path.join(tmpHome, "projects", "proj-b");
    const deletedProj = path.join(tmpHome, "projects", "deleted-proj");
    await fs.mkdir(path.join(projA, ".git"), { recursive: true });
    await fs.mkdir(path.join(projB, ".git"), { recursive: true });

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.trackedProjects = [projA, projB, deletedProj];
    config.raycast.activeProject = deletedProj;
    await saveConfig(config);

    // projA has a copied skill that drifts from library
    await saveProjectManifest(projA, {
      skills: { "shared-a": { mode: "copy" } },
      claude: false,
    });
    await syncProject(projA, config);
    await fs.writeFile(
      path.join(getProjectAgentsSkillsDir(projA), "shared-a", "SKILL.md"),
      "---\nname: shared-a\ndescription: Locally modified copy\n---\n# Drift\n",
      "utf8",
    );

    // projB has a manifest entry missing on disk
    await saveProjectLocalManifest(projB, {
      skills: { "shared-a": { mode: "link" } },
      claude: false,
      gitExclude: true,
    });

    // 1. runDoctorAll audits every tracked project + flags stale-tracked-project
    const allIssues = await runDoctorAll(config);
    expect(allIssues.some((i) => i.code === "copied-skill-drift" && i.projectDir === projA)).toBe(
      true,
    );
    expect(
      allIssues.some((i) => i.code === "missing-installed-skill" && i.projectDir === projB),
    ).toBe(true);
    expect(
      allIssues.some((i) => i.code === "stale-tracked-project" && i.projectDir === deletedProj),
    ).toBe(true);

    // 2. doctor --strict fails (exitCode=1) on warnings like copied-skill-drift, non-strict passes
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      process.exitCode = 0;
      await runDoctorCommand({ dir: projA, json: true });
      expect(process.exitCode).toBe(0);
      const nonStrictJson = JSON.parse(logs.join("\n"));
      expect(nonStrictJson.passed).toBe(true);
      expect(nonStrictJson.warnCount).toBe(1);

      logs.length = 0;
      process.exitCode = 0;
      await runDoctorCommand({ dir: projA, strict: true, json: true });
      expect(process.exitCode).toBe(1);
      const strictJson = JSON.parse(logs.join("\n"));
      expect(strictJson.passed).toBe(false);
      expect(strictJson.strict).toBe(true);
    } finally {
      logSpy.mockRestore();
      process.exitCode = 0;
    }

    // 3. prune removes deletedProj from trackedProjects and clears stale raycast.activeProject
    const pruneLogs: string[] = [];
    const pruneSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      pruneLogs.push(args.map(String).join(" "));
    });
    try {
      await runPruneCommand({ dryRun: true, json: true });
      const dryResult = JSON.parse(pruneLogs.join("\n"));
      expect(dryResult.removedProjects).toEqual([deletedProj]);
      expect(dryResult.clearedRaycastActive).toBe(deletedProj);
      // Config not modified on dry-run
      expect((await loadConfig()).trackedProjects).toContain(deletedProj);

      pruneLogs.length = 0;
      await runPruneCommand({ json: true });
      const applied = JSON.parse(pruneLogs.join("\n"));
      expect(applied.removedProjects).toEqual([deletedProj]);
      const prunedConfig = await loadConfig();
      expect(prunedConfig.trackedProjects).toEqual([projA, projB].sort());
      expect(prunedConfig.raycast.activeProject).toBeUndefined();
    } finally {
      pruneSpy.mockRestore();
    }

    // 4. sync --install-missing auto-installs missing public skill from recorded source (skips private ref)
    const upstreamRepo = path.join(tmpHome, "upstream-public-skills");
    const upstreamSkill = path.join(upstreamRepo, "skills", "auto-fetched");
    await fs.mkdir(upstreamSkill, { recursive: true });
    await fs.writeFile(
      path.join(upstreamSkill, "SKILL.md"),
      "---\nname: auto-fetched\ndescription: Auto-installed on sync\n---\n# Auto\n",
      "utf8",
    );

    const freshProj = path.join(tmpHome, "projects", "fresh-proj");
    await fs.mkdir(path.join(freshProj, ".git"), { recursive: true });
    await saveProjectManifest(freshProj, {
      skills: {
        "auto-fetched": { mode: "link", source: upstreamRepo },
        "paid-only": { mode: "link", private: true, source: "npm:@paid/install@latest" },
      },
      claude: false,
    });

    await runProjectSyncCommand({ dir: freshProj, installMissing: true });
    expect(
      await fs.readFile(
        path.join(getLibrarySkillsDir(libraryPath), "auto-fetched", "SKILL.md"),
        "utf8",
      ),
    ).toContain("# Auto");
    expect(
      (
        await fs.lstat(path.join(getProjectAgentsSkillsDir(freshProj), "auto-fetched"))
      ).isSymbolicLink(),
    ).toBe(true);
    await expect(
      fs.lstat(path.join(getProjectAgentsSkillsDir(freshProj), "paid-only")),
    ).rejects.toThrow();
  });

  it("installs, preserves existing content, checks status, and uninstalls git hooks + generates Raycast shell hooks", async () => {
    const hooksDir = path.join(projectDir, ".git", "hooks");
    await fs.mkdir(hooksDir, { recursive: true });
    // Pre-existing user post-checkout hook (e.g., Husky or custom script)
    const postCheckoutPath = path.join(hooksDir, "post-checkout");
    const postMergePath = path.join(hooksDir, "post-merge");
    await fs.writeFile(postCheckoutPath, "#!/bin/sh\necho 'custom-user-hook'\n", "utf8");

    await runHookInstallCommand({ dir: projectDir });

    const checkoutContent = await fs.readFile(postCheckoutPath, "utf8");
    expect(checkoutContent).toContain("echo 'custom-user-hook'");
    expect(checkoutContent).toContain(HOOK_START);
    expect(checkoutContent).toContain(HOOK_END);
    expect(checkoutContent).toContain("skillctl sync");

    const mergeContent = await fs.readFile(postMergePath, "utf8");
    expect(mergeContent).toContain(HOOK_START);
    expect(mergeContent).toContain(HOOK_END);

    // Status --json reports both hooks installed
    const statusLogs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      statusLogs.push(args.map(String).join(" "));
    });
    try {
      await runHookStatusCommand({ dir: projectDir, json: true });
    } finally {
      spy.mockRestore();
    }
    const hookStatus = JSON.parse(statusLogs.join("\n"));
    expect(hookStatus.hooks["post-checkout"]).toBe(true);
    expect(hookStatus.hooks["post-merge"]).toBe(true);

    // Re-installing is idempotent (only one fenced block)
    await runHookInstallCommand({ dir: projectDir });
    const afterReinstall = await fs.readFile(postCheckoutPath, "utf8");
    expect(afterReinstall.split(HOOK_START)).toHaveLength(2);

    // Uninstalling preserves existing user hook in post-checkout and removes skillctl-only post-merge
    await runHookUninstallCommand({ dir: projectDir });
    const afterUninstall = await fs.readFile(postCheckoutPath, "utf8");
    expect(afterUninstall).toContain("echo 'custom-user-hook'");
    expect(afterUninstall).not.toContain(HOOK_START);
    await expect(fs.access(postMergePath)).rejects.toThrow();

    // Raycast chpwd hooks for zsh, bash, fish
    expect(generateRaycastHookScript("zsh")).toContain("add-zsh-hook chpwd");
    expect(generateRaycastHookScript("bash")).toContain("PROMPT_COMMAND");
    expect(generateRaycastHookScript("fish")).toContain("--on-variable PWD");
    expect(generateRaycastHookScript("unknown")).toBeNull();

    // Completions include new prune, hook, diff, promote, private, library commands
    for (const shell of ["zsh", "bash", "fish", "powershell"]) {
      const script = generateCompletionScript(shell);
      expect(script).toContain("hook");
      expect(script).toContain("prune");
      expect(script).toContain("diff");
      expect(script).toContain("promote");
      expect(script).toContain("private");
      expect(script).toContain("library");
    }
  });

  it("honors custom privateLibraryPath across add, search, info, and group commands", async () => {
    const customPrivateDir = path.join(tmpHome, "custom-vault-skills");
    const customSkillDir = path.join(customPrivateDir, "vault-skill");
    await fs.mkdir(customSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(customSkillDir, "SKILL.md"),
      "---\nname: vault-skill\ndescription: Custom vault private skill\n---\n# Vault\n",
      "utf8",
    );

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.privateLibraryPath = customPrivateDir;
    await saveConfig(config);

    // add, group add, search, info all discover vault-skill from customPrivateDir
    await runProjectAddCommand(["vault-skill"], { dir: projectDir });
    const linkPath = path.join(getProjectAgentsSkillsDir(projectDir), "vault-skill");
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);

    await runGroupAddCommand("vip", ["vault-skill"]);
    const idx = await loadLibraryIndex(libraryPath);
    expect(idx.groups?.vip).toEqual(["vault-skill"]);

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      await runSearchCommand("vault");
      expect(logs.join("\n")).toContain("vault-skill");
      expect(logs.join("\n")).toContain("private");

      logs.length = 0;
      await runInfoCommand("vault-skill");
      expect(logs.join("\n")).toContain("vault-skill");
      expect(logs.join("\n")).toContain("Custom vault private skill");
    } finally {
      spy.mockRestore();
    }
  });
});
