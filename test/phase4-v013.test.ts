import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultConfig,
  loadConfig,
  loadMergedProjectManifest,
  saveConfig,
} from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import {
  ensureLibraryScaffold,
  loadLibraryIndex,
  saveLibraryIndex,
  tryFixSingleLineFrontmatterDescription,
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
import { runDoctorCommand } from "../src/commands/doctor.js";
import { runInstallCommand } from "../src/commands/install.js";
import { runRenameSkillCommand, runUninstallSkillCommand } from "../src/commands/lifecycle.js";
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
      await runUninstallSkillCommand(["alpha-skill", "beta-skill", "paid-skill", "../evil"], {
        yes: true,
        json: true,
      });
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
    await expect(fs.lstat(path.join(getGlobalAgentsSkillsDir(), "alpha-skill"))).rejects.toThrow();
    await expect(fs.lstat(path.join(getRaycastSkillsDir(), "alpha-skill"))).rejects.toThrow();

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

    await writeSkill(pubSkillsDir, "keep-me");
    await writeSkill(pubSkillsDir, "remove-me");
    await writeSkill(pubSkillsDir, "ray-proj-skill");

    // Regular file inside skills/ must NOT be deleted as a skill
    const readmeFile = path.join(pubSkillsDir, "README.md");
    await fs.writeFile(readmeFile, "# Notes\n", "utf8");

    // Symlink inside skills/ pointing outside library: target must survive
    const externalDir = path.join(tmpHome, "external-skill-target");
    await fs.mkdir(externalDir, { recursive: true });
    await fs.writeFile(
      path.join(externalDir, "SKILL.md"),
      "---\nname: ext\ndescription: Ext.\n---\n",
      "utf8",
    );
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
    expect(report.referencedProjects.some((r: { skill: string }) => r.skill === "remove-me")).toBe(
      false,
    );
    // Partial group retains `keep-me`
    expect((await loadLibraryIndex(libraryPath)).groups?.mix).toEqual(["keep-me"]);
    // External symlink target survives untouched
    expect(await fs.readFile(path.join(externalDir, "SKILL.md"), "utf8")).toContain("name: ext");
    // Raycast activeProject dangling symlink was pruned!
    await expect(fs.lstat(path.join(getRaycastSkillsDir(), "ray-proj-skill"))).rejects.toThrow();

    // 6. Fish completion excludes `hook` from `uninstall` skill completion
    const fish = generateCompletionScript("fish") ?? "";
    expect(fish).toContain(
      "__fish_seen_subcommand_from uninstall; and not __fish_seen_subcommand_from hook",
    );
  });

  it("rename updates folder, SKILL.md frontmatter, index, groups, global, Raycast, and tracked projects (link & copy), and validates collisions", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const config = await loadConfig();
    const privSkillsDir = getPrivateLibraryPath(config);

    // Public skill with CRLF + leading HTML comment + custom YAML field
    const oldDir = path.join(pubSkillsDir, "legacy-helper");
    await fs.mkdir(oldDir, { recursive: true });
    await fs.writeFile(
      path.join(oldDir, "SKILL.md"),
      "<!-- header note -->\r\n---\r\nname: legacy-helper\r\ndescription: Helps run legacy checks. Use when checking legacy flows.\r\nlicense: MIT\r\n---\r\n\r\n# Legacy Helper\r\n",
      "utf8",
    );
    await writeSkill(pubSkillsDir, "existing-target");
    await writeSkill(privSkillsDir, "priv-old");

    await saveLibraryIndex(libraryPath, {
      global: ["legacy-helper"],
      groups: { core: ["existing-target", "legacy-helper"] },
      skills: {
        "legacy-helper": { source: "owner/repo", match: { deps: ["vitest"] } },
        "priv-old": { private: true },
      },
    });
    config.raycast.pinned = ["legacy-helper"];
    await saveConfig(config);
    await syncGlobal(config, await loadLibraryIndex(libraryPath));
    await syncRaycast(config, await loadLibraryIndex(libraryPath));

    // Two tracked projects: projectDir uses --copy, project2 uses --link
    const project2 = path.join(tmpHome, "projects", "link-app");
    await fs.mkdir(path.join(project2, ".git", "info"), { recursive: true });
    await runProjectAddCommand(["legacy-helper"], { copy: true, force: true, dir: projectDir });
    await runProjectAddCommand(["legacy-helper"], { link: true, force: true, dir: project2 });

    // Invalid names & collision checks
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("legacy-helper", "Bad_Name");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;

      await runRenameSkillCommand("legacy-helper", "constructor");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;

      await runRenameSkillCommand("legacy-helper", "existing-target");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;

      await runRenameSkillCommand("does-not-exist", "fresh-name");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    } finally {
      errSpy.mockRestore();
    }

    // Valid rename of public skill
    const jsonLines: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => jsonLines.push(args.join(" ")));
    try {
      await runRenameSkillCommand("legacy-helper", "modern-helper", { json: true });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy.mockRestore();
    }

    const res = JSON.parse(jsonLines.join("\n"));
    expect(res.renamed).toBe(true);
    expect(res.isPrivate).toBe(false);
    expect(res.updatedGlobal).toBe(true);
    expect(res.updatedGroups).toEqual(["core"]);
    expect(res.updatedRaycast).toBe(true);
    expect(res.updatedProjects).toEqual([projectDir, project2].sort());

    // Old dir gone, new dir exists with updated frontmatter preserving CRLF & HTML comment
    await expect(fs.stat(oldDir)).rejects.toThrow();
    const newMd = await fs.readFile(path.join(pubSkillsDir, "modern-helper", "SKILL.md"), "utf8");
    expect(newMd).toContain("<!-- header note -->\r\n");
    expect(newMd).toContain("name: modern-helper\r\n");
    expect(newMd).toContain("license: MIT\r\n");

    // Index, global, Raycast, and both projects updated cleanly
    const afterIdx = await loadLibraryIndex(libraryPath);
    expect(afterIdx.global).toEqual(["modern-helper"]);
    expect(afterIdx.groups?.core).toEqual(["existing-target", "modern-helper"]);
    expect(afterIdx.skills["legacy-helper"]).toBeUndefined();
    expect(afterIdx.skills["modern-helper"]?.source).toBe("owner/repo");
    expect((await loadConfig()).raycast.pinned).toEqual(["modern-helper"]);

    expect(
      (await fs.lstat(path.join(getGlobalAgentsSkillsDir(), "modern-helper"))).isSymbolicLink(),
    ).toBe(true);
    await expect(
      fs.lstat(path.join(getGlobalAgentsSkillsDir(), "legacy-helper")),
    ).rejects.toThrow();

    // Copy project has renamed copy with updated frontmatter & matching hash
    const copyManifest = await loadMergedProjectManifest(projectDir);
    expect(copyManifest.shared?.skills["legacy-helper"]).toBeUndefined();
    expect(copyManifest.shared?.skills["modern-helper"]?.mode).toBe("copy");
    expect(
      await fs.readFile(
        path.join(getProjectAgentsSkillsDir(projectDir), "modern-helper", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: modern-helper");

    // Link project has renamed symlink
    const linkManifest = await loadMergedProjectManifest(project2);
    expect(linkManifest.local?.skills["legacy-helper"]).toBeUndefined();
    expect(linkManifest.local?.skills["modern-helper"]?.mode).toBe("link");
    expect(
      (
        await fs.lstat(path.join(getProjectAgentsSkillsDir(project2), "modern-helper"))
      ).isSymbolicLink(),
    ).toBe(true);

    // Zero doctor errors on the renamed copy project (no name-mismatch or missing-library-skill)
    const docIssues = await runDoctor(await loadConfig(), projectDir);
    expect(docIssues.filter((i) => i.severity === "error")).toEqual([]);

    // Rename a private skill
    const privJson: string[] = [];
    const logSpy2 = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => privJson.push(args.join(" ")));
    try {
      await runRenameSkillCommand("priv-old", "priv-new", { json: true });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy2.mockRestore();
    }
    expect(JSON.parse(privJson.join("\n")).isPrivate).toBe(true);
    expect(await fs.readFile(path.join(privSkillsDir, "priv-new", "SKILL.md"), "utf8")).toContain(
      "name: priv-new",
    );
  });

  it("rename preserves drifted --copy edits, handles case-only renames, nested/multiline/scalar YAML, symlinks, collisions, and arg-1 completion", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);

    // 1. Drifted --copy user edits must NOT be overwritten on rename!
    await writeSkill(pubSkillsDir, "drifted-old", "Drifted skill.", "Original body.\n");
    await runProjectAddCommand(["drifted-old"], { copy: true, dir: projectDir });
    const projCopyMd = path.join(getProjectAgentsSkillsDir(projectDir), "drifted-old", "SKILL.md");
    await fs.writeFile(
      projCopyMd,
      "---\nname: drifted-old\ndescription: Drifted skill.\n---\n\nUser custom local edit!\n",
      "utf8",
    );
    const logSpy1 = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("drifted-old", "drifted-new", { json: true });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy1.mockRestore();
    }
    const renamedCopyMd = await fs.readFile(
      path.join(getProjectAgentsSkillsDir(projectDir), "drifted-new", "SKILL.md"),
      "utf8",
    );
    expect(renamedCopyMd).toContain("name: drifted-new");
    expect(renamedCopyMd).toContain("User custom local edit!");

    // 2. Case-only rename (`My-Skill` -> `my-skill`) succeeds without dot-prefix error
    await writeSkill(pubSkillsDir, "My-Skill");
    const logSpy2 = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("My-Skill", "my-skill", { json: true });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy2.mockRestore();
    }
    const entriesAfterCase = await fs.readdir(pubSkillsDir);
    expect(entriesAfterCase).toContain("my-skill");
    expect(await fs.readFile(path.join(pubSkillsDir, "my-skill", "SKILL.md"), "utf8")).toContain(
      "name: my-skill",
    );

    // 3. Frontmatter edge cases: nested metadata.name, multiline block scalar, inline comment, YAML scalar target ("123")
    const nestedDir = path.join(pubSkillsDir, "nested-fm");
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(
      path.join(nestedDir, "SKILL.md"),
      "---\nmetadata:\n  name: Acme Corp\nname: >-\n  nested-fm\ndescription: Nested test.\n...\n\nBody.\n",
      "utf8",
    );
    const logSpy3 = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("nested-fm", "123", { json: true });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy3.mockRestore();
    }
    const scalarMd = await fs.readFile(path.join(pubSkillsDir, "123", "SKILL.md"), "utf8");
    expect(scalarMd).toContain("  name: Acme Corp"); // nested metadata.name preserved!
    expect(scalarMd).toContain('name: "123"'); // quoted so YAML keeps it string!
    expect(scalarMd).not.toContain("nested-fm"); // multiline continuation removed!

    // 4. Symlinked library skill is refused; Windows reserved name `con` fails cleanly via fail()
    const extTarget = path.join(tmpHome, "ext-rename-target");
    await fs.mkdir(extTarget, { recursive: true });
    await fs.writeFile(
      path.join(extTarget, "SKILL.md"),
      "---\nname: ext\ndescription: Ext.\n---\n",
      "utf8",
    );
    await fs.symlink(
      extTarget,
      path.join(pubSkillsDir, "link-skill"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("link-skill", "link-skill-2");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;

      await runRenameSkillCommand("my-skill", "con");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    } finally {
      errSpy.mockRestore();
    }
    expect(await fs.readFile(path.join(extTarget, "SKILL.md"), "utf8")).toContain("name: ext");

    // 5. Shell completions restrict `rename` to first positional arg only
    expect(generateCompletionScript("zsh")).toContain("rename)\n      if (( CURRENT == 3 )); then");
    expect(generateCompletionScript("bash")).toContain(
      "rename)\n      if [[ ${COMP_CWORD} -eq 2 ]]; then",
    );
    expect(generateCompletionScript("fish")).toContain(
      "rename; and test (count (commandline -opc)) -eq 2",
    );
  });

  it("doctor --fix repairs script-not-executable and unambiguous unquoted description colons, while preserving complex invalid YAML and enforcing doctorIgnore / --no-allowlist", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);

    // 1. Skill with non-executable script in scripts/
    const scriptSkillDir = await writeSkill(pubSkillsDir, "scripted-skill");
    const scriptFile = path.join(scriptSkillDir, "scripts", "run.sh");
    await fs.mkdir(path.dirname(scriptFile), { recursive: true });
    await fs.writeFile(scriptFile, "#!/usr/bin/env bash\necho ok\n", { mode: 0o600 });

    // 2. Skill with unambiguous single-line unquoted `: ` in description (fixable!)
    const fixableFmDir = path.join(pubSkillsDir, "fixable-yaml");
    await fs.mkdir(fixableFmDir, { recursive: true });
    await fs.writeFile(
      path.join(fixableFmDir, "SKILL.md"),
      "---\nname: fixable-yaml\ndescription: Builds apps fast: checks types, runs tests. Use when shipping.\n---\n\n# Body\n",
      "utf8",
    );

    // 3. Skill with complex broken YAML (unclosed bracket) — must NOT be marked fixable
    const complexFmDir = path.join(pubSkillsDir, "complex-broken");
    await fs.mkdir(complexFmDir, { recursive: true });
    const complexOrig = "---\nname: complex-broken\ndescription: [unclosed\n---\n\n# Body\n";
    await fs.writeFile(path.join(complexFmDir, "SKILL.md"), complexOrig, "utf8");

    // 4. Heavy skill suppressed via `doctorIgnore` (plus wildcard `*` and error code which must be ignored)
    const heavyDir = path.join(pubSkillsDir, "heavy-third-party");
    await fs.mkdir(heavyDir, { recursive: true });
    const heavyBody = Array.from({ length: 520 }, (_, i) => `Line ${i + 1}`).join("\n");
    await fs.writeFile(
      path.join(heavyDir, "SKILL.md"),
      `---\nname: heavy-third-party\ndescription: Third-party design guide. Use when designing.\n---\n\n${heavyBody}\n`,
      "utf8",
    );

    await saveLibraryIndex(libraryPath, {
      global: [],
      skills: {
        "heavy-third-party": {
          doctorIgnore: ["skill-body-too-large", "*"],
        },
        "complex-broken": {
          // Error codes and wildcards must NEVER be suppressed by doctorIgnore
          doctorIgnore: ["invalid-frontmatter", "*"],
        },
      },
    });

    const config = await loadConfig();
    const issuesDefault = await runDoctor(config);

    // `heavy-third-party` body warning is suppressed by doctorIgnore
    expect(
      issuesDefault.some(
        (i) => i.message.includes("[heavy-third-party]") && i.code === "skill-body-too-large",
      ),
    ).toBe(false);
    // `complex-broken` error is NOT suppressed and NOT fixable
    const complexIssue = issuesDefault.find(
      (i) => i.message.includes("[complex-broken]") && i.code === "invalid-frontmatter",
    );
    expect(complexIssue).toBeDefined();
    expect(complexIssue?.fixable).toBe(false);

    // `fixable-yaml` invalid-frontmatter IS fixable
    const fixableFmIssue = issuesDefault.find(
      (i) => i.message.includes("[fixable-yaml]") && i.code === "invalid-frontmatter",
    );
    expect(fixableFmIssue?.fixable).toBe(true);

    // `scripted-skill` script-not-executable IS fixable on POSIX
    if (process.platform !== "win32") {
      const scriptIssue = issuesDefault.find(
        (i) => i.message.includes("[scripted-skill]") && i.code === "script-not-executable",
      );
      expect(scriptIssue?.fixable).toBe(true);
    }

    // `--no-allowlist` surfaces the suppressed `heavy-third-party` warning
    const issuesNoAllow = await runDoctor(config, undefined, { noAllowlist: true });
    expect(
      issuesNoAllow.some(
        (i) => i.message.includes("[heavy-third-party]") && i.code === "skill-body-too-large",
      ),
    ).toBe(true);

    // Run `doctor --fix --json` via command wrapper
    const docLines: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => docLines.push(args.join(" ")));
    try {
      await runDoctorCommand({ fix: true, json: true });
    } finally {
      logSpy.mockRestore();
      process.exitCode = 0;
    }
    const docReport = JSON.parse(docLines.join("\n"));
    expect(docReport.fixedCount).toBeGreaterThanOrEqual(process.platform === "win32" ? 1 : 2);

    // Verify `fixable-yaml` now parses cleanly and `complex-broken` was untouched
    const fixedMd = await fs.readFile(path.join(fixableFmDir, "SKILL.md"), "utf8");
    expect(fixedMd).toContain(
      'description: "Builds apps fast: checks types, runs tests. Use when shipping."',
    );
    expect(await fs.readFile(path.join(complexFmDir, "SKILL.md"), "utf8")).toBe(complexOrig);

    // Verify `run.sh` became 0700 (respecting original 0600, NOT world-executable 0711!)
    if (process.platform !== "win32") {
      expect((await fs.stat(scriptFile)).mode & 0o777).toBe(0o700);
    }

    // Verify `runDoctorCommand({ allowlist: false, json: true })` mirrors Commander's `--no-allowlist`
    const noAllowLines: string[] = [];
    const logSpy2 = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => noAllowLines.push(args.join(" ")));
    try {
      await runDoctorCommand({ allowlist: false, json: true });
    } finally {
      logSpy2.mockRestore();
      process.exitCode = 0;
    }
    const noAllowReport = JSON.parse(noAllowLines.join("\n"));
    expect(noAllowReport.allowlistApplied).toBe(false);
    expect(noAllowReport.ignoredCount).toBe(0);
    expect(
      noAllowReport.issues.some(
        (i: { code: string; message: string }) =>
          i.code === "skill-body-too-large" && i.message.includes("[heavy-third-party]"),
      ),
    ).toBe(true);

    // Verify `doctor --json` with allowlist reports `allowlistApplied: true` & `ignoredCount: 1`
    const allowLines: string[] = [];
    const logSpy3 = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => allowLines.push(args.join(" ")));
    try {
      await runDoctorCommand({ json: true });
    } finally {
      logSpy3.mockRestore();
      process.exitCode = 0;
    }
    const allowReport = JSON.parse(allowLines.join("\n"));
    expect(allowReport.allowlistApplied).toBe(true);
    expect(allowReport.ignoredCount).toBe(1);

    // Verify `install` prints frontmatter hint (and exposes frontmatterWarnings in --json)
    const srcBadFm = path.join(tmpHome, "src-bad-fm", "colon-skill");
    await fs.mkdir(srcBadFm, { recursive: true });
    await fs.writeFile(
      path.join(srcBadFm, "SKILL.md"),
      "---\nname: colon-skill\ndescription: Handles ops: deploys and verifies.\n---\n\n# Ops\n",
      "utf8",
    );
    const instLines: string[] = [];
    const instSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => instLines.push(args.join(" ")));
    try {
      await runInstallCommand(srcBadFm, { yes: true });
    } finally {
      instSpy.mockRestore();
      process.exitCode = 0;
    }
    expect(instLines.join("\n")).toContain("Frontmatter YAML issue(s) detected");

    const instJsonLines: string[] = [];
    const instJsonSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => instJsonLines.push(args.join(" ")));
    try {
      await runInstallCommand(srcBadFm, { yes: true, overwrite: true, json: true });
    } finally {
      instJsonSpy.mockRestore();
      process.exitCode = 0;
    }
    expect(JSON.parse(instJsonLines.join("\n")).frontmatterWarnings).toEqual(["colon-skill"]);
  });

  it("hardens frontmatter auto-fixer against comments/indicators, refuses symlink escapes in doctor --fix, normalizes doctorIgnore, and protects rename doctorIgnore collisions", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);

    // 1. tryFixSingleLineFrontmatterDescription rejects YAML comments and indicator prefixes
    expect(
      tryFixSingleLineFrontmatterDescription(
        "--- \nname: foo\ndescription: # TODO: write this\n---\n",
      ),
    ).toBeNull();
    expect(
      tryFixSingleLineFrontmatterDescription(
        "---\nname: foo\ndescription: Builds apps: fast # TODO: refine\n---\n",
      ),
    ).toBeNull();
    expect(
      tryFixSingleLineFrontmatterDescription(
        "---\nname: foo\ndescription: &anchor foo: bar\n---\n",
      ),
    ).toBeNull();
    expect(
      tryFixSingleLineFrontmatterDescription("---\nname: foo\ndescription: - item: val\n---\n"),
    ).toBeNull();
    // Preserves LF frontmatter even when body contains CRLF + BOM + HTML comment + `...` closer
    const mixed =
      "\uFEFF<!-- note -->\n---\nname: foo\ndescription: Fast: clean\n...\n\r\nBody line\r\n";
    const repairedMixed = tryFixSingleLineFrontmatterDescription(mixed);
    expect(repairedMixed).toBe(
      '\uFEFF<!-- note -->\n---\nname: foo\ndescription: "Fast: clean"\n...\n\r\nBody line\r\n',
    );

    // 2. doctor --fix refuses to chmod scripts inside a symlinked scripts/ directory
    if (process.platform !== "win32") {
      const extScriptsDir = path.join(tmpHome, "external-scripts");
      await fs.mkdir(extScriptsDir, { recursive: true });
      const extScript = path.join(extScriptsDir, "outside.sh");
      await fs.writeFile(extScript, "#!/bin/sh\necho hi\n", { mode: 0o600 });
      const symSkillDir = await writeSkill(pubSkillsDir, "sym-scripts-skill");
      await fs.symlink(extScriptsDir, path.join(symSkillDir, "scripts"), "dir");

      const docIssues = await runDoctor(await loadConfig());
      expect(
        docIssues.some(
          (i) => i.message.includes("[sym-scripts-skill]") && i.code === "script-not-executable",
        ),
      ).toBe(false);
      expect((await fs.stat(extScript)).mode & 0o777).toBe(0o600);
    }

    // 3. loadLibraryIndex normalizes malformed / whitespace-padded doctorIgnore
    await fs.writeFile(
      path.join(libraryPath, "index.yaml"),
      [
        "global: []",
        "skills:",
        "  padded-skill:",
        '    doctorIgnore: [" skill-body-too-large ", "skill-body-too-large", 42]',
        "  bad-skill:",
        '    doctorIgnore: "skill-body-too-large"',
      ].join("\n") + "\n",
      "utf8",
    );
    const loadedIdx = await loadLibraryIndex(libraryPath);
    expect(loadedIdx.skills["padded-skill"]?.doctorIgnore).toEqual(["skill-body-too-large"]);
    expect(loadedIdx.skills["bad-skill"]?.doctorIgnore).toBeUndefined();

    // 4. rename refuses clobbering a target name with active doctorIgnore metadata
    await writeSkill(pubSkillsDir, "src-rename");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runRenameSkillCommand("src-rename", "padded-skill");
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy.mockRestore();
      process.exitCode = 0;
    }
  });
});
