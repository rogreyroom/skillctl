import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as prompts from "@clack/prompts";
import { runEvalInitCommand } from "../src/commands/eval.js";
import { runInstallCommand, runPinCommand, runUnpinCommand } from "../src/commands/install.js";
import { runInfoCommand, runNewSkillCommand } from "../src/commands/library.js";
import { runListCommand, runProjectAddCommand } from "../src/commands/project.js";
import { runPromoteCommand } from "../src/commands/sync-loop.js";
import { runTryCommand } from "../src/commands/try.js";
import { createDefaultConfig, loadMergedProjectManifest, saveConfig } from "../src/config.js";
import { loadLibraryIndex } from "../src/library.js";
import {
  getGlobalAgentsSkillsDir,
  getLibrarySkillsDir,
  getProjectAgentsSkillsDir,
} from "../src/paths.js";

vi.mock("@clack/prompts", async () => {
  const actual = await vi.importActual<typeof import("@clack/prompts")>("@clack/prompts");
  return {
    ...actual,
    select: vi.fn(),
    multiselect: vi.fn(),
    text: vi.fn(),
    confirm: vi.fn(),
    cancel: vi.fn(),
  };
});

async function writeSkill(
  libraryPath: string,
  name: string,
  description = "Handles automated testing workflows. Use when running Vitest.",
  body = "# Skill body\n",
): Promise<string> {
  const dir = path.join(getLibrarySkillsDir(libraryPath), name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    "utf8",
  );
  return dir;
}

function setTty(enabled: boolean): () => void {
  const origOut = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const origIn = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const origCi = process.env.CI;
  Object.defineProperty(process.stdout, "isTTY", {
    value: enabled,
    configurable: true,
  });
  Object.defineProperty(process.stdin, "isTTY", {
    value: enabled,
    configurable: true,
  });
  if (enabled) {
    delete process.env.CI;
  }
  return () => {
    if (origOut) Object.defineProperty(process.stdout, "isTTY", origOut);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (origIn) Object.defineProperty(process.stdin, "isTTY", origIn);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (origCi === undefined) delete process.env.CI;
    else process.env.CI = origCi;
  };
}

describe("Phase 3 Interactive DX & Ergonomic Polish", () => {
  let tmpHome: string;
  let libraryPath: string;
  let projectDir: string;
  let prevHome: string | undefined;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-p3-"));
    prevHome = process.env.SKILLCTL_HOME;
    prevConfigDir = process.env.SKILLCTL_CONFIG_DIR;
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");
    libraryPath = path.join(tmpHome, "dotfiles", "agent-skills");
    projectDir = path.join(tmpHome, "projects", "dx-app");
    await fs.mkdir(path.join(projectDir, ".git", "info"), { recursive: true });
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    config.agents.claude = false;
    await saveConfig(config);
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.SKILLCTL_HOME;
    else process.env.SKILLCTL_HOME = prevHome;
    if (prevConfigDir === undefined) delete process.env.SKILLCTL_CONFIG_DIR;
    else process.env.SKILLCTL_CONFIG_DIR = prevConfigDir;
    process.exitCode = 0;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("supports interactive pickers for info, eval init, pin (--list), and unpin in TTY and clean errors in non-TTY", async () => {
    await writeSkill(libraryPath, "alpha-skill", "Alpha helper skill. Use on alpha tasks.");
    await writeSkill(libraryPath, "beta-skill", "Beta helper skill. Use on beta tasks.");

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // Non-TTY: info & eval init & unpin require explicit skill names
      let restoreTty = setTty(false);
      try {
        process.exitCode = 0;
        await runInfoCommand(undefined);
        expect(process.exitCode).toBe(1);

        process.exitCode = 0;
        await runEvalInitCommand(undefined, {});
        expect(process.exitCode).toBe(1);

        process.exitCode = 0;
        await runUnpinCommand([], {});
        expect(process.exitCode).toBe(1);
      } finally {
        restoreTty();
      }

      // Interactive TTY: pickers work seamlessly
      restoreTty = setTty(true);
      try {
        // 1. `info` without args picks beta-skill
        vi.mocked(prompts.select).mockResolvedValueOnce("beta-skill");
        logs.length = 0;
        process.exitCode = 0;
        await runInfoCommand(undefined);
        expect(process.exitCode).toBe(0);
        expect(logs.join("\n")).toContain("beta-skill");

        // 2. `eval init` without args picks alpha-skill and creates evals.yaml
        vi.mocked(prompts.select).mockResolvedValueOnce("alpha-skill");
        process.exitCode = 0;
        await runEvalInitCommand(undefined, {});
        expect(process.exitCode).toBe(0);
        await expect(
          fs.access(path.join(getLibrarySkillsDir(libraryPath), "alpha-skill", "evals.yaml")),
        ).resolves.toBeUndefined();

        // 3. `pin` without args opens multiselect, pins alpha-skill; `pin --list` prints pinned without prompting
        vi.mocked(prompts.multiselect).mockResolvedValueOnce(["alpha-skill"]);
        await runPinCommand([], {});
        expect((await loadLibraryIndex(libraryPath)).skills["alpha-skill"]?.pinned).toBe(true);

        vi.mocked(prompts.multiselect).mockClear();
        logs.length = 0;
        await runPinCommand([], { list: true });
        expect(prompts.multiselect).not.toHaveBeenCalled();
        expect(logs.join("\n")).toContain("alpha-skill");

        // 4. `unpin` without args opens multiselect of pinned skills and unpins alpha-skill
        vi.mocked(prompts.multiselect).mockResolvedValueOnce(["alpha-skill"]);
        await runUnpinCommand([], {});
        expect((await loadLibraryIndex(libraryPath)).skills["alpha-skill"]?.pinned).toBeUndefined();
      } finally {
        restoreTty();
      }
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("runs interactive wizard for `new` and post-install activation for `install` (--project, --global, and TTY picker)", async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // 1. `new` interactive wizard (no name, no --template)
      const restoreTty = setTty(true);
      try {
        vi.mocked(prompts.text)
          .mockResolvedValueOnce("wizard-skill")
          .mockResolvedValueOnce("Runs wizard workflow steps. Use when scaffolding skills.");
        vi.mocked(prompts.select).mockResolvedValueOnce("workflow");
        vi.mocked(prompts.multiselect).mockResolvedValueOnce(["scripts", "references"]);

        await runNewSkillCommand(undefined, {});
        const skillDir = path.join(getLibrarySkillsDir(libraryPath), "wizard-skill");
        const md = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
        expect(md).toContain("## Workflow");
        await expect(fs.access(path.join(skillDir, "scripts", "run.sh"))).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(skillDir, "references", "guide.md")),
        ).resolves.toBeUndefined();
      } finally {
        restoreTty();
      }

      // 2. `install --project` and `install --global` + TTY post-install scope prompt
      const srcRepo = path.join(tmpHome, "src-repo");
      await fs.mkdir(path.join(srcRepo, "proj-skill"), { recursive: true });
      await fs.writeFile(
        path.join(srcRepo, "proj-skill", "SKILL.md"),
        "---\nname: proj-skill\ndescription: Project helper skill. Use on project tasks.\n---\n# Proj\n",
        "utf8",
      );
      await fs.mkdir(path.join(srcRepo, "glob-skill"), { recursive: true });
      await fs.writeFile(
        path.join(srcRepo, "glob-skill", "SKILL.md"),
        "---\nname: glob-skill\ndescription: Global helper skill. Use across all repos.\n---\n# Glob\n",
        "utf8",
      );

      // Explicit --project links into projectDir
      await runInstallCommand(srcRepo, {
        skill: ["proj-skill"],
        project: true,
        dir: projectDir,
      });
      const manifestAfter = await loadMergedProjectManifest(projectDir);
      expect(manifestAfter.local?.skills["proj-skill"]?.mode).toBe("link");

      // Explicit --global enables globally
      await runInstallCommand(srcRepo, {
        skill: ["glob-skill"],
        global: true,
      });
      expect((await loadLibraryIndex(libraryPath)).global).toContain("glob-skill");
      await expect(
        fs.access(path.join(getGlobalAgentsSkillsDir(), "glob-skill", "SKILL.md")),
      ).resolves.toBeUndefined();

      // Conflicting --project + --global rejected cleanly
      process.exitCode = 0;
      await runInstallCommand(srcRepo, { project: true, global: true });
      expect(process.exitCode).toBe(1);

      // Interactive TTY post-install prompt activates chosen scope
      await fs.mkdir(path.join(srcRepo, "tty-skill"), { recursive: true });
      await fs.writeFile(
        path.join(srcRepo, "tty-skill", "SKILL.md"),
        "---\nname: tty-skill\ndescription: TTY activated skill. Use in tests.\n---\n# TTY\n",
        "utf8",
      );
      const restoreTty2 = setTty(true);
      try {
        vi.mocked(prompts.select).mockResolvedValueOnce("project");
        await runInstallCommand(srcRepo, {
          skill: ["tty-skill"],
          dir: projectDir,
        });
        const afterTty = await loadMergedProjectManifest(projectDir);
        expect(afterTty.local?.skills["tty-skill"]?.mode).toBe("link");
      } finally {
        restoreTty2();
      }
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("offers interactive picker for `promote` on multiple drifted copied skills and displays temp skill descriptions in `list -p`", async () => {
    await writeSkill(libraryPath, "copy-one", "First copied skill. Use on task one.", "# V1\n");
    await writeSkill(libraryPath, "copy-two", "Second copied skill. Use on task two.", "# V1\n");

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await runProjectAddCommand(["copy-one", "copy-two"], {
        copy: true,
        dir: projectDir,
      });

      // Drift both copied skills in project
      await fs.writeFile(
        path.join(getProjectAgentsSkillsDir(projectDir), "copy-one", "SKILL.md"),
        "---\nname: copy-one\ndescription: First copied skill. Use on task one.\n---\n# V2 promoted\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(getProjectAgentsSkillsDir(projectDir), "copy-two", "SKILL.md"),
        "---\nname: copy-two\ndescription: Second copied skill. Use on task two.\n---\n# V2 unpromoted\n",
        "utf8",
      );

      // In TTY, promote prompts multiselect and promotes ONLY the selected skill
      const restoreTty = setTty(true);
      try {
        vi.mocked(prompts.multiselect).mockResolvedValueOnce(["copy-one"]);
        await runPromoteCommand(undefined, { dir: projectDir });

        const libOne = await fs.readFile(
          path.join(getLibrarySkillsDir(libraryPath), "copy-one", "SKILL.md"),
          "utf8",
        );
        const libTwo = await fs.readFile(
          path.join(getLibrarySkillsDir(libraryPath), "copy-two", "SKILL.md"),
          "utf8",
        );
        expect(libOne).toContain("# V2 promoted");
        expect(libTwo).toContain("# V1");
      } finally {
        restoreTty();
      }

      // Temp skill description & metadata displayed in `list -p` and `list -p --json`
      const tempSrc = path.join(tmpHome, "temp-src", "ephemeral-net");
      await fs.mkdir(tempSrc, { recursive: true });
      await fs.writeFile(
        path.join(tempSrc, "SKILL.md"),
        "---\nname: ephemeral-net\ndescription: Configures temporary mesh VPN routing cleanly. Use on network trials.\n---\n# Mesh\n",
        "utf8",
      );
      await runTryCommand(tempSrc, { dir: projectDir, json: true });

      logs.length = 0;
      await runListCommand({ project: true, dir: projectDir, json: true });
      const listJson = JSON.parse(logs.join("\n"));
      const tempRow = listJson.skills.find((s: { name: string }) => s.name === "ephemeral-net");
      expect(tempRow).toBeDefined();
      expect(tempRow.temp).toBe(true);
      expect(tempRow.description).toContain("Configures temporary mesh VPN routing cleanly");

      logs.length = 0;
      await runListCommand({ project: true, dir: projectDir });
      const humanList = logs.join("\n");
      expect(humanList).toContain("ephemeral-net");
      expect(humanList).toContain("Configures temporary mesh VPN");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("enforces Phase 3 review hardening (new --yes without -d, $HOME --project guard, CI=true no-prompt, promote missing-on-disk, list library isolation, pin --list conflict)", async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origCi = process.env.CI;

    try {
      // 1. `new --yes` without `-d` never prompts and generates a valid default description
      const restoreTty = setTty(true);
      try {
        await runNewSkillCommand("auto-desc-skill", { yes: true });
        expect(prompts.text).not.toHaveBeenCalled();
        expect(prompts.select).not.toHaveBeenCalled();
        const createdMd = await fs.readFile(
          path.join(getLibrarySkillsDir(libraryPath), "auto-desc-skill", "SKILL.md"),
          "utf8",
        );
        expect(createdMd).toContain("Handles auto desc skill workflows");

        // Non-TTY without `-d` and without `--yes` fails cleanly instead of hanging
        const restoreNonTty = setTty(false);
        try {
          process.exitCode = 0;
          await runNewSkillCommand("needs-desc", {});
          expect(process.exitCode).toBe(1);
          expect(prompts.text).not.toHaveBeenCalled();
        } finally {
          restoreNonTty();
        }

        // 2. `install --project --dir $HOME` is refused (protects global ~/.agents/skills)
        const srcRepo = path.join(tmpHome, "home-guard-src");
        await fs.mkdir(path.join(srcRepo, "safe-one"), { recursive: true });
        await fs.writeFile(
          path.join(srcRepo, "safe-one", "SKILL.md"),
          "---\nname: safe-one\ndescription: Safe skill. Use when testing.\n---\n# Safe\n",
          "utf8",
        );
        process.exitCode = 0;
        await runInstallCommand(srcRepo, { project: true, dir: tmpHome });
        expect(process.exitCode).toBe(1);

        // 3. `CI=true` suppresses interactive prompts even when isTTY is true
        process.env.CI = "true";
        vi.mocked(prompts.select).mockClear();
        await runInstallCommand(srcRepo, { skill: ["safe-one"], dir: projectDir });
        expect(prompts.select).not.toHaveBeenCalled();
        delete process.env.CI;

        // 4. `pin --list <skill>` and `pin --ref --bad` fail upfront without prompting
        vi.mocked(prompts.multiselect).mockClear();
        process.exitCode = 0;
        await runPinCommand(["safe-one"], { list: true });
        expect(process.exitCode).toBe(1);

        process.exitCode = 0;
        await runPinCommand([], { ref: "--evil-flag" });
        expect(process.exitCode).toBe(1);
        expect(prompts.multiselect).not.toHaveBeenCalled();

        // 5. `promote` in TTY catches missing-on-disk copied skills instead of reporting in-sync
        await runProjectAddCommand(["safe-one"], { copy: true, dir: projectDir });
        await fs.rm(path.join(getProjectAgentsSkillsDir(projectDir), "safe-one"), {
          recursive: true,
          force: true,
        });
        process.exitCode = 0;
        await runPromoteCommand(undefined, { dir: projectDir });
        expect(process.exitCode).toBe(1);

        // 6. `list --json` (library mode, without `-p`) is NOT shadowed by a local temp skill of the same name
        const shadowTemp = path.join(tmpHome, "shadow-temp", "safe-one");
        await fs.mkdir(shadowTemp, { recursive: true });
        await fs.writeFile(
          path.join(shadowTemp, "SKILL.md"),
          "---\nname: safe-one\ndescription: SHADOWED TEMP DESCRIPTION\n---\n# Temp\n",
          "utf8",
        );
        await runTryCommand(shadowTemp, { dir: projectDir, json: true });
        logs.length = 0;
        await runListCommand({ dir: projectDir, json: true });
        const libListJson = JSON.parse(logs.join("\n"));
        const libEntry = libListJson.skills.find((s: { name: string }) => s.name === "safe-one");
        expect(libEntry.description).toBe("Safe skill. Use when testing.");

        // 7. `install --bundled --global` installs all built-in companion skills offline
        process.exitCode = 0;
        await runInstallCommand(undefined, { bundled: true, global: true });
        expect(process.exitCode).toBe(0);
        await expect(
          fs.access(path.join(getLibrarySkillsDir(libraryPath), "skillctl", "SKILL.md")),
        ).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(getLibrarySkillsDir(libraryPath), "extract-skill", "SKILL.md")),
        ).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(getLibrarySkillsDir(libraryPath), "write-skill", "SKILL.md")),
        ).resolves.toBeUndefined();
        const idxAfterBundled = await loadLibraryIndex(libraryPath);
        expect(idxAfterBundled.global).toContain("skillctl");
        expect(idxAfterBundled.global).toContain("extract-skill");
        expect(idxAfterBundled.global).toContain("write-skill");
        expect(idxAfterBundled.skills["extract-skill"]?.source).toBe("rogreyroom/skillctl");
        expect(idxAfterBundled.skills["write-skill"]?.source).toBe("rogreyroom/skillctl");

        // Conflicting `--bundled` + explicit source, and missing source without `--bundled`, both fail cleanly
        process.exitCode = 0;
        await runInstallCommand("owner/repo", { bundled: true });
        expect(process.exitCode).toBe(1);

        process.exitCode = 0;
        await runInstallCommand(undefined, {});
        expect(process.exitCode).toBe(1);
      } finally {
        restoreTty();
      }
    } finally {
      if (origCi === undefined) delete process.env.CI;
      else process.env.CI = origCi;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
