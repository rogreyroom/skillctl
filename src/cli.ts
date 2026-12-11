#!/usr/bin/env node
import { Command } from "commander";
import pc from "picocolors";
import {
  runCompletionCommand,
  runInternalCompleteCommand,
} from "./commands/completion.js";
import { runDoctorCommand } from "./commands/doctor.js";
import {
  runGlobalAddCommand,
  runGlobalListCommand,
  runGlobalRmCommand,
  runGlobalSyncCommand,
} from "./commands/global.js";
import {
  runGroupAddCommand,
  runGroupListCommand,
  runGroupRmCommand,
} from "./commands/group.js";
import { runInitCommand } from "./commands/init.js";
import {
  runInstallCommand,
  runMigrateCommand,
  runUpdateCommand,
} from "./commands/install.js";
import {
  runEditCommand,
  runInfoCommand,
  runLibrarySyncCommand,
  runNewSkillCommand,
  runSearchCommand,
} from "./commands/library.js";
import {
  runListCommand,
  runProjectAddCommand,
  runProjectRmCommand,
  runProjectSyncCommand,
} from "./commands/project.js";
import {
  runRaycastAddCommand,
  runRaycastClearCommand,
  runRaycastRmCommand,
  runRaycastStatusCommand,
  runRaycastUseCommand,
} from "./commands/raycast.js";
import { runSetupCommand } from "./commands/setup.js";
import { runStatusCommand } from "./commands/status.js";
import { runDiffCommand, runPromoteCommand } from "./commands/sync-loop.js";
import { runUpgradeCommand } from "./commands/upgrade.js";
import { startUpdateCheck } from "./update-check.js";
import { PKG_VERSION } from "./version.js";

const program = new Command();

program
  .name("skillctl")
  .description(
    "Manage global, per-project, and Raycast AI agent skills from a central library",
  )
  .version(PKG_VERSION)
  .addHelpText(
    "beforeAll",
    `\n${pc.cyan("◆")} ${pc.bold("skillctl")} ${pc.dim(`v${PKG_VERSION}`)} ${pc.dim("— central AI agent skill manager")}\n`,
  );

program
  .command("setup")
  .description("Configure central library path, agent targets, and migrate existing skills")
  .option("--library <path>", "Central skill library path")
  .option("--claude", "Enable Claude Code (~/.claude/skills & .claude/skills)")
  .option("--no-claude", "Disable Claude Code sync")
  .option("--antigravity", "Enable Antigravity global skills (~/.gemini/config/skills)")
  .option("--no-antigravity", "Disable Antigravity global sync")
  .option("-y, --yes", "Run non-interactively with defaults")
  .action(runSetupCommand);

program
  .command("status")
  .description("Show library path, enabled targets, global/project counts, and Raycast state")
  .option("--dir <path>", "Target project directory")
  .option("--json", "Output machine-readable JSON")
  .action(runStatusCommand);

program
  .command("init")
  .description("Detect project stack, suggest matching skills, and sync to this project")
  .option("--copy", "Copy skills into repo (for team/shared repos)")
  .option("--link", "Symlink skills into repo (personal)")
  .option("--claude", "Also sync into .claude/skills/")
  .option("--no-claude", "Do not sync into .claude/skills/")
  .option("-y, --yes", "Accept detected matches non-interactively")
  .option("--dir <path>", "Target project directory")
  .action(runInitCommand);

program
  .command("add [skills...]")
  .description("Add one or more library skills to the current project")
  .option("--copy", "Copy skill files instead of symlinking")
  .option("--link", "Symlink skill from library")
  .option("-f, --force", "Add even if the skill is already active globally")
  .option("--dir <path>", "Target project directory")
  .action(runProjectAddCommand);

program
  .command("rm [skills...]")
  .description("Remove one or more skills from the current project")
  .option("--dir <path>", "Target project directory")
  .action(runProjectRmCommand);

program
  .command("sync")
  .description("Rebuild project skill symlinks/copies from .skillctl.json, .skillctl.local.json, or node_modules")
  .option("-a, --all", "Sync all tracked projects")
  .option("--from-packages", "Also link skills bundled inside installed node_modules packages")
  .option("--gitignore", "Write managed ignore block to .gitignore instead of .git/info/exclude")
  .option("--dir <path>", "Target project directory")
  .action(runProjectSyncCommand);

program
  .command("new <name>")
  .description("Scaffold a new kebab-case skill in your central library")
  .option("-d, --description <text>", 'Skill description (start with "Use when...")')
  .option("--deps <list>", "Comma-separated dependency match rules (e.g. nuxt,vitest)")
  .option("--files <list>", "Comma-separated file match rules (e.g. nuxt.config.*)")
  .option("-g, --global", "Also enable the new skill globally")
  .action(runNewSkillCommand);

program
  .command("edit [skill]")
  .description("Open a skill's SKILL.md in $EDITOR and validate frontmatter on save")
  .action(runEditCommand);

program
  .command("search <query>")
  .description("Search library skills by name, description, group, or match rules")
  .action(runSearchCommand);

program
  .command("info <skill>")
  .description("Show details, rules, and tracked project usage for a skill")
  .action(runInfoCommand);

const groupCmd = program
  .command("group")
  .description("Manage @group skill bundles in index.yaml");

groupCmd
  .command("list")
  .alias("ls")
  .description("List all skill groups")
  .action(runGroupListCommand);

groupCmd
  .command("add <group> [skills...]")
  .description("Create or add skills to a @group bundle")
  .action(runGroupAddCommand);

groupCmd
  .command("rm <group> [skills...]")
  .description("Remove skills from a group (or delete the group if no skills given)")
  .action(runGroupRmCommand);

program
  .command("list")
  .alias("ls")
  .description("List library skills or only skills active in the current project (-p)")
  .option("-p, --project", "Show only skills active in the current project (plus unmanaged & global)")
  .option("--dir <path>", "Target project directory")
  .option("--json", "Output machine-readable JSON")
  .action(runListCommand);

program
  .command("diff [skill]")
  .description("Compare copied (--copy) project skill(s) against your central library")
  .option("--dir <path>", "Target project directory")
  .action(runDiffCommand);

program
  .command("promote [skill]")
  .description("Push improvements from copied (--copy) project skill(s) back up to your library")
  .option("--dir <path>", "Target project directory")
  .action(runPromoteCommand);

const globalCmd = program
  .command("global")
  .description("Manage global skills linked in ~/.agents/skills");

globalCmd
  .command("list")
  .alias("ls")
  .description("List active global skills")
  .action(runGlobalListCommand);

globalCmd
  .command("add [skills...]")
  .description("Enable skill(s) globally")
  .option(
    "--clean-project-duplicates",
    "Automatically remove duplicate entries from tracked projects",
  )
  .action(runGlobalAddCommand);

globalCmd
  .command("rm [skills...]")
  .description("Remove skill(s) from global skills")
  .action(runGlobalRmCommand);

globalCmd
  .command("sync")
  .description("Sync global skill symlinks from library index.yaml")
  .action(runGlobalSyncCommand);

const raycastCmd = program
  .command("raycast")
  .description("Expose project or pinned skills to Raycast via ~/.config/raycast/skills");

raycastCmd
  .command("use [projectPath]")
  .description("Expose a project's skills to Raycast (defaults to current directory)")
  .action(runRaycastUseCommand);

raycastCmd
  .command("clear")
  .description("Clear the active Raycast project (keeps pinned skills)")
  .action(runRaycastClearCommand);

raycastCmd
  .command("add <skills...>")
  .description("Pin library skill(s) to Raycast without making them global for other tools")
  .action(runRaycastAddCommand);

raycastCmd
  .command("rm <skills...>")
  .description("Unpin skill(s) from Raycast")
  .action(runRaycastRmCommand);

raycastCmd
  .command("status")
  .description("Show active Raycast project and pinned skills")
  .action(runRaycastStatusCommand);

program
  .command("install <source>")
  .description("Import skill(s) from GitHub (owner/repo, tree URL, git URL) or local folder into library")
  .option("--overwrite", "Overwrite existing skills with the same name")
  .option("--select", "Interactively pick which skills to install from a multi-skill repo")
  .option(
    "-s, --skill <name>",
    "Install only specific skill name(s) (repeatable or comma-separated)",
    (val: string, prev: string[]) => [...prev, val],
    [] as string[],
  )
  .action(runInstallCommand);

const libraryCmd = program
  .command("library")
  .description("Manage your central git-backed skill library");

libraryCmd
  .command("sync")
  .description("Pull latest library commits (git pull --rebase) and re-sync global & Raycast skills")
  .option("--push", "Also push local library commits to origin")
  .action(runLibrarySyncCommand);

program
  .command("update [skills...]")
  .description("Re-pull installed skill(s) from their recorded upstream source in index.yaml")
  .action(runUpdateCommand);

program
  .command("migrate")
  .description("Import existing skills from ~/.agents, ~/.claude, ~/.cursor, and ~/.codegpt into library")
  .option("--overwrite", "Overwrite existing skills with the same name")
  .action(runMigrateCommand);

program
  .command("doctor")
  .description("Check for broken symlinks, duplicates, invalid SKILL.md files, and copy drift")
  .option("--fix", "Automatically repair fixable issues")
  .option("--dir <path>", "Target project directory")
  .option("--json", "Output machine-readable JSON (useful for CI)")
  .action(runDoctorCommand);

program
  .command("upgrade")
  .description("Check for and install the latest version of skillctl from npm")
  .option("--check", "Only check if a newer version is available without installing")
  .option("--force", "Reinstall @latest even if already on the latest version")
  .option("--manager <npm|pnpm|bun>", "Override auto-detected global package manager")
  .option("--json", "Output machine-readable JSON (implies --check)")
  .action(runUpgradeCommand);

program
  .command("completion <shell>")
  .description("Print shell autocompletion script (zsh, bash, or fish)")
  .action(runCompletionCommand);

program
  .command("__complete <kind>", { hidden: true })
  .action(runInternalCompleteCommand);

program.addHelpText(
  "after",
  `
Examples:
  $ skillctl setup                     Configure library & migrate existing skills
  $ skillctl global add find-skills    Enable a skill globally (~/.agents/skills)
  $ skillctl init                      Detect project stack & link/copy matching skills
  $ skillctl add vitest                Add personal skill (.skillctl.local.json, git-excluded)
  $ skillctl add vitest --copy         Add shared skill (.skillctl.json, committed to repo)
  $ skillctl add @nuxt                 Add all skills in the "nuxt" group from index.yaml
  $ skillctl new my-skill              Scaffold a new Raycast-valid skill in your library
  $ skillctl search nuxt               Search library skills by keyword or group
  $ skillctl list --project            Verify all skills active in the current project
  $ skillctl sync --all                Re-sync all tracked projects
  $ skillctl update                    Update remotely installed skills from upstream
  $ skillctl raycast use               Expose current project's skills to Raycast
  $ skillctl doctor --fix              Find and auto-repair broken links, duplicates, or drift
  $ skillctl upgrade                   Upgrade skillctl itself to the latest npm version
`,
);

const updateNotifier = startUpdateCheck();

program
  .parseAsync(process.argv)
  .then(() => updateNotifier.notifyIfAvailable())
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
