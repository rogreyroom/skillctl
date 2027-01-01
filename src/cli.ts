#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import pc from "picocolors";
import { pathsEqual, realpathSyncCanonical, redactUrlCredentials } from "./paths.js";
import { sanitizeTerminalText } from "./ui.js";
import { startUpdateCheck } from "./update-check.js";
import { PKG_VERSION } from "./version.js";

function parseStrictPositiveInt(val: string): number {
  if (!/^\d+$/.test(val.trim())) {
    throw new InvalidArgumentError(`Expected a positive integer, got "${val}".`);
  }
  const parsed = Number.parseInt(val.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`Expected a positive integer, got "${val}".`);
  }
  return parsed;
}

function parseStrictPort(val: string): number {
  if (!/^\d+$/.test(val.trim())) {
    throw new InvalidArgumentError(`Expected an integer port (0-65535), got "${val}".`);
  }
  const parsed = Number.parseInt(val.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new InvalidArgumentError(`Port must be between 0 and 65535, got "${val}".`);
  }
  return parsed;
}

function parseStrictPositiveFloat(val: string): number {
  if (!/^\d+(?:\.\d+)?$/.test(val.trim())) {
    throw new InvalidArgumentError(`Expected a positive number, got "${val}".`);
  }
  const parsed = Number.parseFloat(val.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`Expected a positive number, got "${val}".`);
  }
  return parsed;
}

function lazy<TArgs extends unknown[]>(
  load: () => Promise<(...args: TArgs) => Promise<void> | void>,
): (...args: TArgs) => Promise<void> {
  return async (...args: TArgs) => {
    const fn = await load();
    await fn(...args);
  };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("skillctl")
    .description("Manage, audit & sync AI agent skills (SKILL.md) from one library")
    .version(PKG_VERSION)
    .addHelpText(
      "beforeAll",
      `\n${pc.cyan("◆")} ${pc.bold("skillctl")} ${pc.dim(`v${PKG_VERSION}`)} ${pc.dim("— manage, audit & sync AI agent skills")}\n`,
    );

  program
    .command("setup")
    .description("Configure central library path, agent targets, and migrate existing skills")
    .option("--library <path>", "Central skill library path")
    .option("--private-library <path>", "Custom private skills directory path")
    .option("--claude", "Enable Claude Code (~/.claude/skills & .claude/skills)")
    .option("--no-claude", "Disable Claude Code sync")
    .option("--antigravity", "Enable Antigravity global skills (~/.gemini/config/skills)")
    .option("--no-antigravity", "Disable Antigravity global sync")
    .option(
      "--extra-global <path>",
      "Additional global skills target directory (repeatable, e.g. ~/.codeium/windsurf/skills)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      "--extra-project <relPath>",
      "Additional relative project skills target directory (repeatable, e.g. .windsurf/skills)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("-y, --yes", "Run non-interactively with defaults (auto-detects installed agents)")
    .action(lazy(() => import("./commands/setup.js").then((m) => m.runSetupCommand)));

  program
    .command("status")
    .description("Show library path, enabled targets, global/project counts, and Raycast state")
    .option("--dir <path>", "Target project directory")
    .option("--workspaces", "Also report per-workspace monorepo manifests and combined budgets")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/status.js").then((m) => m.runStatusCommand)));

  program
    .command("init")
    .description("Detect project stack, suggest matching skills, and sync to this project")
    .option("--copy", "Copy skills into repo (for team/shared repos)")
    .option("--link", "Symlink skills into repo (personal)")
    .option("--claude", "Also sync into .claude/skills/")
    .option("--no-claude", "Do not sync into .claude/skills/")
    .option("-y, --yes", "Accept detected matches non-interactively")
    .option("--dir <path>", "Target project directory")
    .option(
      "--workspace <relPath>",
      "Initialize a nested monorepo workspace manifest (e.g. apps/web)",
    )
    .action(lazy(() => import("./commands/init.js").then((m) => m.runInitCommand)));

  program
    .command("add [skills...]")
    .description("Add one or more library skills to the current project")
    .option("--copy", "Copy skill files instead of symlinking")
    .option("--link", "Symlink skill from library")
    .option("--temp", "Add as a temporary personal symlink (removable with `skillctl try --clean`)")
    .option(
      "--private-ref",
      "Record an optional reference-only private skill in .skillctl.json (no files/tokens committed; auto-links for teammates with their own token)",
    )
    .option("-f, --force", "Add even if the skill is already active globally")
    .option("--dir <path>", "Target project directory")
    .option("--workspace <relPath>", "Target a nested monorepo workspace (e.g. apps/web)")
    .action(lazy(() => import("./commands/project.js").then((m) => m.runProjectAddCommand)));

  program
    .command("rm [skills...]")
    .description("Remove one or more skills from the current project")
    .option("--dir <path>", "Target project directory")
    .option("--workspace <relPath>", "Target a nested monorepo workspace (e.g. apps/web)")
    .action(lazy(() => import("./commands/project.js").then((m) => m.runProjectRmCommand)));

  program
    .command("sync")
    .description(
      "Rebuild project skill symlinks/copies from .skillctl.json, .skillctl.local.json, or node_modules",
    )
    .option("-a, --all", "Sync all tracked projects")
    .option("--workspaces", "Sync monorepo root and all nested workspace skill manifests")
    .option("--workspace <relPath>", "Sync a specific nested monorepo workspace (e.g. apps/web)")
    .option("--from-packages", "Also link skills bundled inside installed node_modules packages")
    .option(
      "--install-missing",
      "Auto-install missing public skills that have a recorded source (honoring pinned commit & verifying lock hashes)",
    )
    .option("--strict", "Exit with code 1 on lockfile hash mismatch during --install-missing")
    .option("--offline", "Strict no-network mode (skip remote fetches during --install-missing)")
    .option("-f, --force", "Overwrite locally modified copied skills or non-symlink directories")
    .option("--gitignore", "Write managed ignore block to .gitignore instead of .git/info/exclude")
    .option("--dir <path>", "Target project directory")
    .action(lazy(() => import("./commands/project.js").then((m) => m.runProjectSyncCommand)));

  program
    .command("prune")
    .description(
      "Remove deleted project directories from trackedProjects and clear stale Raycast active project",
    )
    .option("--dry-run", "Show what would be pruned without modifying config")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/project.js").then((m) => m.runPruneCommand)));

  program
    .command("new [name]")
    .description(
      "Scaffold a new kebab-case skill in your central library (interactive wizard in TTY when flags are omitted)",
    )
    .option("-d, --description <text>", 'Skill description (third person + "Use when...")')
    .option(
      "--template <type>",
      "Skill template: basic, workflow, scripted, or reference (default: basic)",
    )
    .option("--with-scripts", "Also scaffold scripts/run.sh")
    .option("--with-references", "Also scaffold references/guide.md")
    .option("--with-assets", "Also scaffold assets/template.txt")
    .option("--license <spdx>", "Optional SPDX license in frontmatter (e.g. MIT)")
    .option("--compatibility <text>", "Optional compatibility note in frontmatter")
    .option("--deps <list>", "Comma-separated dependency match rules (e.g. nuxt,vitest)")
    .option("--files <list>", "Comma-separated file match rules (e.g. nuxt.config.*)")
    .option(
      "--tags <list>",
      "Comma-separated kebab-case tags for organizing skills (e.g. frontend,testing)",
    )
    .option("-g, --global", "Also enable the new skill globally")
    .option("-y, --yes", "Skip interactive prompts and use defaults")
    .action(lazy(() => import("./commands/library.js").then((m) => m.runNewSkillCommand)));

  program
    .command("suggest")
    .description(
      "Analyze current project for uncovered stack gaps, bloated CLAUDE.md/AGENTS.md sections, MCP recipes, and missing match rules",
    )
    .option("--dir <path>", "Target project directory")
    .option("--prompt", "Output a ready-to-paste prompt for your AI coding agent")
    .option("--apply-rules", "Write inferred match rules for library skills into index.yaml")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/suggest.js").then((m) => m.runSuggestCommand)));

  program
    .command("extract <file>")
    .description(
      "Extract a bloated ## / ### section from CLAUDE.md or AGENTS.md into a reusable library skill",
    )
    .option("--section <heading>", "Heading text (exact or substring) to extract")
    .option("--name <kebab-case>", "Target skill name (defaults to kebab-case of heading)")
    .option("-d, --description <text>", "Custom third-person skill description")
    .option("--replace", "Replace the extracted section in the source file with a concise pointer")
    .option(
      "--link",
      "Also attach the extracted skill to the current project as a personal symlink",
    )
    .option("--copy", "Also attach the extracted skill to the current project as a committed copy")
    .option("--overwrite", "Overwrite if a skill with the same name already exists in library")
    .option("--allow-unsafe", "Extract even if security audit reports critical findings")
    .option("--dry-run", "Preview extraction without writing files")
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/extract.js").then((m) => m.runExtractCommand)));

  program
    .command("split [skill]")
    .description(
      "Move heavy ## sections from SKILL.md into references/<slug>.md with relative links (auto-snapshot)",
    )
    .option(
      "--section <heading>",
      "Heading text of a ## section to move (repeatable; interactive multiselect in TTY when omitted)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--dry-run", "Preview planned reference files without modifying SKILL.md")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/split.js").then((m) => m.runSplitCommand)));

  program
    .command("ui")
    .alias("dashboard")
    .description(
      "Open interactive terminal dashboard (filterable 100+ skills, @group toggles, link/copy switch, token deltas, tools)",
    )
    .option("--dir <path>", "Target project directory")
    .action(lazy(() => import("./commands/dashboard.js").then((m) => m.runDashboardCommand)));

  program
    .command("watch [skill]")
    .description(
      "Watch a library skill live on save (lints, token deltas, security audit, eval triggers, optional --copy sync)",
    )
    .option("--dir <path>", "Target project directory (with --sync)")
    .option(
      "--sync",
      "Automatically re-sync modified --copy skill into the target project directory",
    )
    .option("--no-eval", "Skip offline evals.yaml trigger heuristics on each save")
    .action(lazy(() => import("./commands/watch.js").then((m) => m.runWatchCommand)));

  program
    .command("edit [skill]")
    .description("Open a skill's SKILL.md in $EDITOR and validate frontmatter on save")
    .action(lazy(() => import("./commands/library.js").then((m) => m.runEditCommand)));

  program
    .command("search <query>")
    .description(
      "Search library skills by name, description, group, or match rules (or pass --remote for skills.sh)",
    )
    .option("-r, --remote", "Search the public skills.sh registry instead of your local library")
    .option("--limit <n>", "Maximum remote results (1-50)", parseStrictPositiveInt)
    .option("--owner <owner>", "Filter remote results by GitHub owner")
    .option("--registry <name>", "Query a specific configured registry (or 'skills.sh')")
    .option("--install", "With --remote, interactively pick a result to install into your library")
    .option(
      "--try",
      "With --remote, interactively pick a result to try temporarily in this project",
    )
    .option(
      "--include-untrusted",
      "With --remote, also display untrusted non-GitHub hosts (e.g. surge.sh, tunnels)",
    )
    .option("--trusted-only", "With --remote, show only skills from trusted GitHub owners")
    .option(
      "--offline",
      "Strict no-network mode (blocks --remote queries; local search still works)",
    )
    .option("--tag <tag>", "Filter local library results by a kebab-case tag in index.yaml")
    .option("--dir <path>", "Target project directory (with --remote --try or --install)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/library.js").then((m) => m.runSearchCommand)));

  program
    .command("find <query>")
    .description("Search skills.sh and configured custom registries for Agent Skills")
    .option("--limit <n>", "Maximum results to show (1-50)", parseStrictPositiveInt)
    .option("--owner <owner>", "Filter results by GitHub owner")
    .option("--registry <name>", "Query a specific configured registry (or 'skills.sh')")
    .option("--install", "Interactively pick a result to install into your library")
    .option("--try", "Interactively pick a result to try temporarily in this project")
    .option(
      "--include-untrusted",
      "Also display untrusted non-GitHub hosts (e.g. surge.sh, tunnels)",
    )
    .option("--trusted-only", "Show only skills from trusted GitHub owners")
    .option("--offline", "Strict no-network mode (refuses remote registry queries)")
    .option("--dir <path>", "Target project directory (with --try or --install)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/find.js").then((m) => m.runFindCommand)));

  program
    .command("try [source]")
    .description(
      "Try a remote or local skill temporarily in this project without adding it to your dotfiles library",
    )
    .option(
      "-s, --skill <name>",
      "Try only specific skill name(s) from source (repeatable or comma-separated)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--list", "List temporary skills active in this project")
    .option(
      "--keep <skill>",
      "Graduate a temporary skill into your central library (prompts for project/global/library in TTY)",
    )
    .option(
      "-g, --global",
      "With --keep, enable globally (~/.agents/skills) and detach from this project",
    )
    .option("--library", "With --keep, save to central library only and detach from this project")
    .option("-p, --project", "With --keep, keep linked in this project without prompting")
    .option("--overwrite", "With --keep, overwrite an existing library skill of the same name")
    .option("--clean", "Remove all temporary skills from this project")
    .option(
      "--allow-unsafe",
      "Allow trying or keeping a skill even if security audit reports critical findings",
    )
    .option("--strict", "Also block warning-level audit findings (in addition to critical)")
    .option(
      "--save-ignore",
      "With --keep --allow-unsafe, save overridden audit rule codes into auditIgnore in index.yaml",
    )
    .option(
      "--offline",
      "Strict no-network mode (refuses remote sources; local folders, --list, --keep, and --clean still work)",
    )
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/try.js").then((m) => m.runTryCommand)));

  program
    .command("info [skill]")
    .description(
      "Show details, rules, tags, and tracked project usage for a skill (interactive picker in TTY when omitted)",
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/library.js").then((m) => m.runInfoCommand)));

  program
    .command("budget")
    .description(
      "Visualize always-on description and full-body token budgets with split and global-demotion recommendations",
    )
    .option("-g, --global", "Inspect only global always-on skills")
    .option("-p, --project", "Inspect only project-specific skills (excluding global)")
    .option("--dir <path>", "Target project directory")
    .option(
      "--limit-resident <tokens>",
      "Fail with exit code 1 if estimated always-on resident description tokens exceed this limit",
      (v) => (/^\d+$/.test(v.trim()) ? Number.parseInt(v.trim(), 10) : Number.NaN),
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/budget.js").then((m) => m.runBudgetCommand)));

  program
    .command("route <prompt...>")
    .description(
      "Simulate prompt routing against active global + project skills (or --all library skills)",
    )
    .option("-a, --all", "Evaluate all skills in the central library instead of only active skills")
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/route.js").then((m) => m.runRouteCommand)));

  program
    .command("stats")
    .description(
      "Show library usage analytics, unused skills, and global promote/demote recommendations",
    )
    .option("--unused", "Show only unused library skills")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/stats.js").then((m) => m.runStatsCommand)));

  program
    .command("unused")
    .description(
      "List library skills not active globally, pinned in Raycast, or used in any tracked project",
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/stats.js").then((m) => m.runUnusedCommand)));

  const groupCmd = program
    .command("group")
    .description("Manage @group skill bundles in index.yaml");

  groupCmd
    .command("list")
    .alias("ls")
    .description("List all skill groups")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/group.js").then((m) => m.runGroupListCommand)));

  groupCmd
    .command("add <group> [skills...]")
    .description(
      "Create or add skills to a @group bundle (with optional auto-detection match rules)",
    )
    .option(
      "--deps <list>",
      "Comma-separated dependency match rules for auto-detecting this @group",
    )
    .option(
      "--files <list>",
      "Comma-separated file/glob match rules for auto-detecting this @group",
    )
    .option("--clear-match", "Remove auto-detection match rules from this @group")
    .action(lazy(() => import("./commands/group.js").then((m) => m.runGroupAddCommand)));

  groupCmd
    .command("match <group>")
    .description(
      "View, set, or clear auto-detection match rules (deps/files) for a @group in index.yaml",
    )
    .option("--deps <list>", "Comma-separated dependency match rules")
    .option("--files <list>", "Comma-separated file/glob match rules")
    .option("--clear", "Remove auto-detection match rules from this @group")
    .option("--clear-match", "Alias for --clear")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/group.js").then((m) => m.runGroupMatchCommand)));

  groupCmd
    .command("rm <group> [skills...]")
    .description("Remove skills from a group (or delete the group if no skills given)")
    .action(lazy(() => import("./commands/group.js").then((m) => m.runGroupRmCommand)));

  program
    .command("list")
    .alias("ls")
    .description("List library skills or only skills active in the current project (-p)")
    .option(
      "-p, --project",
      "Show only skills active in the current project (plus unmanaged & global)",
    )
    .option("--private", "Show only private skills")
    .option("--tag <tag>", "Filter skills by a kebab-case tag in index.yaml")
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/project.js").then((m) => m.runListCommand)));

  program
    .command("diff [skill]")
    .description("Compare copied (--copy) project skill(s) against your central library")
    .option(
      "--exit-code",
      "Exit with code 1 when any copied skill is drifted or missing (useful for CI)",
    )
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/sync-loop.js").then((m) => m.runDiffCommand)));

  program
    .command("promote [skill]")
    .description(
      "Push improvements from copied (--copy) project skill(s) back up to your library (interactive picker when multiple drifted)",
    )
    .option("--dir <path>", "Target project directory")
    .option("-y, --yes", "Promote all copied skills without prompting")
    .option("--allow-unsafe", "Promote even if security audit reports critical findings")
    .action(lazy(() => import("./commands/sync-loop.js").then((m) => m.runPromoteCommand)));

  const globalCmd = program
    .command("global")
    .description("Manage global skills linked in ~/.agents/skills");

  globalCmd
    .command("list")
    .alias("ls")
    .description("List active global skills")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/global.js").then((m) => m.runGlobalListCommand)));

  globalCmd
    .command("add [skills...]")
    .description("Enable skill(s) globally")
    .option(
      "--clean-project-duplicates",
      "Automatically remove duplicate entries from tracked projects",
    )
    .action(lazy(() => import("./commands/global.js").then((m) => m.runGlobalAddCommand)));

  globalCmd
    .command("rm [skills...]")
    .description("Remove skill(s) from global skills")
    .action(lazy(() => import("./commands/global.js").then((m) => m.runGlobalRmCommand)));

  globalCmd
    .command("sync")
    .description("Sync global skill symlinks from library index.yaml")
    .action(lazy(() => import("./commands/global.js").then((m) => m.runGlobalSyncCommand)));

  const raycastCmd = program
    .command("raycast")
    .description("Expose project or pinned skills to Raycast via ~/.config/raycast/skills");

  raycastCmd
    .command("use [projectPath]")
    .description("Expose a project's skills to Raycast (defaults to current directory)")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastUseCommand)));

  raycastCmd
    .command("clear")
    .description("Clear the active Raycast project (keeps pinned skills)")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastClearCommand)));

  raycastCmd
    .command("add <skills...>")
    .description("Pin library skill(s) to Raycast without making them global for other tools")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastAddCommand)));

  raycastCmd
    .command("rm <skills...>")
    .description("Unpin skill(s) from Raycast")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastRmCommand)));

  raycastCmd
    .command("status")
    .description("Show active Raycast project and pinned skills")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastStatusCommand)));

  raycastCmd
    .command("hook <shell>")
    .description("Print shell chpwd hook to auto-switch Raycast project on cd (zsh, bash, or fish)")
    .action(lazy(() => import("./commands/raycast.js").then((m) => m.runRaycastHookCommand)));

  const hookCmd = program
    .command("hook")
    .description("Manage git post-checkout / post-merge hooks that auto-run skillctl sync");

  hookCmd
    .command("install")
    .description("Install fenced post-checkout and post-merge git hooks in the current repo")
    .option("--dir <path>", "Target project directory")
    .action(lazy(() => import("./commands/hook.js").then((m) => m.runHookInstallCommand)));

  hookCmd
    .command("uninstall")
    .description("Remove skillctl blocks from git hooks in the current repo")
    .option("--dir <path>", "Target project directory")
    .action(lazy(() => import("./commands/hook.js").then((m) => m.runHookUninstallCommand)));

  hookCmd
    .command("status")
    .description("Show whether skillctl git hooks are installed in the current repo")
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/hook.js").then((m) => m.runHookStatusCommand)));

  program
    .command("install [source]")
    .description(
      "Import skill(s) from GitHub (owner/repo, tree URL, skills.sh URL), npm installer, local folder, or --bundled",
    )
    .option(
      "--bundled",
      "Install skillctl's built-in companion skills (skillctl, extract-skill, write-skill) offline from this package",
    )
    .option("--overwrite", "Overwrite existing skills with the same name")
    .option("--select", "Interactively pick which skills to install from a multi-skill repo")
    .option("--all", "Install all discovered skills without interactive selection")
    .option("--list", "Preview available skills and plugins in source without installing")
    .option("--dry-run", "Alias for --list (preview without modifying library)")
    .option("--json", "Output machine-readable JSON (with --list)")
    .option(
      "--plugin <name>",
      "Install only skills belonging to a named plugin in marketplace.json / plugin.json",
    )
    .option("--group <name>", "Automatically add installed skills to a @group bundle in index.yaml")
    .option("--pin <ref>", "Checkout and pin skill(s) to a specific git tag, branch, or commit SHA")
    .option(
      "--include-deprecated",
      "Include skills inside deprecated/, in-progress/, or template/ folders",
    )
    .option(
      "--private",
      "Install into git-ignored private-skills/ (never copied to repos or exported)",
    )
    .option(
      "--token <token>",
      "Access token passed to npm CLI installers (never stored; implies --private; or set SKILLCTL_INSTALL_TOKEN)",
    )
    .option("--allow-unsafe", "Install even if security audit reports critical findings")
    .option("--strict", "Also block warning-level audit findings (in addition to critical)")
    .option(
      "--save-ignore",
      "With --allow-unsafe, save overridden audit rule codes into auditIgnore in index.yaml",
    )
    .option(
      "-p, --project",
      "After installing, link installed skill(s) into the current project (.skillctl.local.json)",
    )
    .option(
      "-g, --global",
      "After installing, enable installed skill(s) globally (~/.agents/skills)",
    )
    .option(
      "-y, --yes",
      "Keep installed skill(s) in library only without post-install activation prompt",
    )
    .option(
      "--offline",
      "Strict no-network mode (allows --bundled and local paths; refuses remote git/npm sources)",
    )
    .option("--dir <path>", "Target project directory (with --project)")
    .option(
      "-s, --skill <name>",
      "Install only specific skill name(s) (repeatable or comma-separated)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      "-e, --exclude <pattern>",
      "Exclude skill name(s) or globs (repeatable or comma-separated, e.g. 'principle-*')",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .action(lazy(() => import("./commands/install.js").then((m) => m.runInstallCommand)));

  program
    .command("uninstall [skills...]")
    .description(
      "Remove skill(s) from your central public/private library and clean index, groups, and global links",
    )
    .option("-y, --yes", "Skip confirmation prompt (required in non-interactive shells)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/lifecycle.js").then((m) => m.runUninstallSkillCommand)));

  program
    .command("rename <oldName> <newName>")
    .description(
      "Rename a library skill folder, SKILL.md frontmatter name, index/group/global/Raycast refs, and tracked projects",
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/lifecycle.js").then((m) => m.runRenameSkillCommand)));

  program
    .command("rollback [skill]")
    .description("List or restore pre-mutation skill snapshots from ~/.config/skillctl/backups/")
    .option("--list", "List available snapshots without restoring")
    .option("--to <id>", "Restore a specific snapshot ID (defaults to latest)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/rollback.js").then((m) => m.runRollbackCommand)));

  const privateCmd = program
    .command("private")
    .description("Manage private/licensed skills stored in git-ignored private-skills/");

  privateCmd
    .command("list")
    .alias("ls")
    .description("List all private skills")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/private.js").then((m) => m.runPrivateListCommand)));

  privateCmd
    .command("add [skills...]")
    .description("Move existing library skill(s) into git-ignored private-skills/")
    .action(lazy(() => import("./commands/private.js").then((m) => m.runPrivateAddCommand)));

  privateCmd
    .command("rm [skills...]")
    .description("Move private skill(s) back to your regular library")
    .action(lazy(() => import("./commands/private.js").then((m) => m.runPrivateRmCommand)));

  const libraryCmd = program
    .command("library")
    .description("Manage your central git-backed skill library");

  libraryCmd
    .command("sync")
    .description(
      "Pull latest library commits (git pull --rebase) and re-sync global & Raycast skills",
    )
    .option("--push", "Also push local library commits to origin")
    .option("--offline", "Strict no-network mode (refuses git pull/push)")
    .action(lazy(() => import("./commands/library.js").then((m) => m.runLibrarySyncCommand)));

  libraryCmd
    .command("export-plugin")
    .description(
      "Generate .claude-plugin/marketplace.json and plugin.json from your library and @groups",
    )
    .option("--name <name>", "Plugin / marketplace name (defaults to library folder name)")
    .option("--owner <name>", "Author / owner name (defaults to git user.name)")
    .option("--description <text>", "Plugin description")
    .option("--version <version>", "Plugin version (default: 1.0.0)")
    .option("--dry-run", "Preview generated manifests without writing files")
    .option("--json", "Output generated manifests as JSON")
    .action(
      lazy(() => import("./commands/library.js").then((m) => m.runLibraryExportPluginCommand)),
    );

  libraryCmd
    .command("rm [skills...]")
    .description("Alias for `skillctl uninstall` — remove skill(s) from your central library")
    .option("-y, --yes", "Skip confirmation prompt (required in non-interactive shells)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/lifecycle.js").then((m) => m.runUninstallSkillCommand)));

  program
    .command("update [skills...]")
    .description("Re-pull installed skill(s) from their recorded upstream source in index.yaml")
    .option(
      "-i, --interactive",
      "Interactively review outdated skills (compare links, diff preview, update, pin at current commit, or skip)",
    )
    .option("--group <name>", "Update all skills belonging to a @group in index.yaml")
    .option("--dry-run", "Preview upstream changes without overwriting local library files")
    .option("-f, --force", "Update even if a skill is pinned in index.yaml")
    .option(
      "--token <token>",
      "Access token for updating private npm CLI installer sources (or set SKILLCTL_INSTALL_TOKEN)",
    )
    .option("--allow-unsafe", "Allow updating even if security audit reports critical findings")
    .option("--strict", "Also block warning-level audit findings (in addition to critical)")
    .option(
      "--save-ignore",
      "With --allow-unsafe, save overridden audit rule codes into auditIgnore in index.yaml",
    )
    .option(
      "--offline",
      "Strict no-network mode (skips remote git/npm updates; local folder sources still work)",
    )
    .option("--json", "Output machine-readable JSON summary")
    .action(lazy(() => import("./commands/update.js").then((m) => m.runUpdateCommand)));

  program
    .command("outdated")
    .description(
      "Check tracked upstream skills for newer commits using lightweight git ls-remote (no full clones)",
    )
    .option("--group <name>", "Only check skills belonging to a @group in index.yaml")
    .option("--offline", "Strict no-network mode (skips remote git ls-remote queries)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/outdated.js").then((m) => m.runOutdatedCommand)));

  program
    .command("pin [skills...]")
    .description(
      "Pin library skill(s) in index.yaml so `skillctl update` skips them (interactive picker in TTY; pass --list to view pinned)",
    )
    .option("--ref <ref>", "Optional git tag, branch, or commit SHA metadata to record")
    .option("-l, --list", "List currently pinned skills without opening the picker")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/update.js").then((m) => m.runPinCommand)));

  program
    .command("unpin [skills...]")
    .description(
      "Unpin library skill(s) in index.yaml so `skillctl update` tracks latest upstream again (interactive picker in TTY)",
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/update.js").then((m) => m.runUnpinCommand)));

  program
    .command("migrate")
    .description(
      "Import existing skills from ~/.agents, ~/.claude, ~/.cursor, and ~/.codegpt into library (with security audit & symlink stripping)",
    )
    .option("--overwrite", "Overwrite existing skills with the same name")
    .option("--allow-unsafe", "Migrate even if security audit reports critical findings")
    .action(lazy(() => import("./commands/update.js").then((m) => m.runMigrateCommand)));

  program
    .command("audit [skills...]")
    .description(
      "Scan skills for prompt injection, hidden Unicode, credential exfiltration, and dangerous shell patterns",
    )
    .option(
      "-p, --project",
      "Audit skills active in the current project (repo, local, global, unmanaged)",
    )
    .option(
      "-a, --all",
      "Audit central library plus unmanaged global skills in ~/.agents, ~/.claude, ~/.cursor, ~/.codex, ~/.gemini",
    )
    .option(
      "-v, --verbose",
      "Show info-level and ignored findings in addition to critical/warnings",
    )
    .option(
      "--ignore [rules]",
      "Suppress verified false-positive rule(s) in index.yaml (omit value for interactive picker, or pass comma-separated rule codes)",
    )
    .option(
      "--unignore [rules]",
      "Remove suppressed audit rule(s) from index.yaml (omit value for interactive picker, or pass comma-separated rule codes)",
    )
    .option(
      "--no-allowlist",
      "Bypass auditIgnore suppressions in index.yaml and report all findings",
    )
    .option("--strict", "Exit with code 1 on warnings as well as critical findings")
    .option("--ci", "Alias for --strict (recommended for CI pipelines)")
    .option(
      "--since <git-ref>",
      "Audit only skills added or modified since <git-ref> (e.g. origin/main, HEAD~1)",
    )
    .option("--domains", "List every external hostname referenced across audited skills")
    .option(
      "--policy <path>",
      "Path to an additive organization audit policy file (.skillctl-audit.yaml)",
    )
    .option("--dir <path>", "Target project directory (with --project)")
    .option(
      "--format <text|json|sarif|github>",
      "Output format: text (default), json, sarif (SARIF 2.1.0), or github (workflow annotations)",
    )
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/audit.js").then((m) => m.runAuditCommand)));

  const evalCmd = program
    .command("eval [skills...]")
    .enablePositionalOptions()
    .description(
      "Validate evals.yaml harnesses, score trigger heuristics, and optionally run live cases via claude, codex, gemini, or opencode",
    )
    .option(
      "-p, --project",
      "Evaluate skills active in the current project (committed --copy, local, temp, and unmanaged)",
    )
    .option("--dir <path>", "Target project directory (with --project)")
    .option(
      "--agent <claude|codex|gemini|opencode>",
      "Run eval task cases live using your local authenticated agent CLI",
    )
    .option(
      "--judge-agent <claude|codex|gemini|opencode>",
      "Grade expect_rubric assertions using an LLM-as-a-Judge agent CLI",
    )
    .option(
      "--allow-commands",
      "Opt in to executing expect_command verification commands inside isolated eval workspaces",
    )
    .option(
      "--compare <baseline|snapshot:id>",
      "Compare current skill against no-skill baseline or a rollback snapshot (e.g. baseline, snapshot:latest)",
    )
    .option(
      "--live-triggers",
      "Evaluate real agent trigger activation against should_trigger / should_not_trigger prompts (requires --agent)",
    )
    .option(
      "--timeout <seconds>",
      "Per-case timeout in seconds (default: 60)",
      parseStrictPositiveFloat,
    )
    .option(
      "--concurrency <n>",
      "Bounded parallel case execution (1-16, default: 1)",
      parseStrictPositiveInt,
    )
    .option(
      "--format <text|json|junit|markdown>",
      "Output format: text (default), json, junit, or markdown",
    )
    .option("--strict", "Exit with code 1 if any heuristic trigger check warns")
    .option("--ci", "Alias for --strict (recommended for CI pipelines)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/eval.js").then((m) => m.runEvalCommand)));

  evalCmd
    .command("init [skill]")
    .description(
      "Scaffold a starter evals.yaml inside a library skill directory (interactive picker in TTY when omitted)",
    )
    .option("--overwrite", "Overwrite an existing evals.yaml")
    .option("--json", "Output machine-readable JSON")
    .action(
      async (
        skill: string | undefined,
        opts: { overwrite?: boolean; json?: boolean },
        cmd: Command,
      ) => {
        const parentJson = Boolean(cmd.parent?.opts?.().json);
        const { runEvalInitCommand } = await import("./commands/eval.js");
        await runEvalInitCommand(skill, {
          ...opts,
          json: Boolean(opts.json || parentJson),
        });
      },
    );

  program
    .command("report")
    .description(
      "Generate a self-contained offline HTML dashboard (token budget, security audit, domains, collisions, and evals)",
    )
    .option("--html", "Generate static offline HTML report (default)")
    .option("-o, --out <path>", "Output HTML file path (default: skillctl-report.html)")
    .option("--open", "Open the generated HTML report in your default browser")
    .option(
      "-p, --project",
      "Report on skills active in the current project instead of full library",
    )
    .option("--dir <path>", "Target project directory (with --project)")
    .option(
      "--policy <path>",
      "Path to an additive organization audit policy file (.skillctl-audit.yaml)",
    )
    .option("--no-allowlist", "Bypass auditIgnore suppressions in index.yaml")
    .option("--no-private", "Exclude private skills from the generated report")
    .option("--json", "Output structured report data as JSON instead of HTML")
    .action(lazy(() => import("./commands/report.js").then((m) => m.runReportCommand)));

  program
    .command("web")
    .description(
      "Launch a local read-only Web Inspector (127.0.0.1) to browse skills, budgets, audits, collisions, and evals",
    )
    .option(
      "--port <port>",
      "Local port to bind on 127.0.0.1 (0 for ephemeral port)",
      parseStrictPort,
    )
    .option("-p, --project", "Inspect skills active in the current project instead of full library")
    .option("--dir <path>", "Target project directory (with --project)")
    .option(
      "--policy <path>",
      "Path to an additive organization audit policy file (.skillctl-audit.yaml)",
    )
    .option("--no-allowlist", "Bypass auditIgnore suppressions in index.yaml")
    .option("--no-private", "Exclude private skills from the Web Inspector")
    .option("--no-open", "Do not automatically open the Web Inspector in your browser")
    .action(lazy(() => import("./commands/web.js").then((m) => m.runWebCommand)));

  program
    .command("doctor [skills...]")
    .description("Check for broken symlinks, duplicates, invalid SKILL.md files, and copy drift")
    .option("--fix", "Automatically repair fixable issues")
    .option("-a, --all", "Audit library, globals, Raycast, and every tracked project")
    .option(
      "--workspaces",
      "Audit monorepo root and all nested workspace manifests (detects root↔workspace duplicates and combined budgets)",
    )
    .option(
      "--ignore [codes]",
      "Suppress verified doctor warning code(s) in index.yaml (omit value for interactive picker, or pass comma-separated codes)",
    )
    .option(
      "--unignore [codes]",
      "Remove suppressed doctor warning code(s) from index.yaml (omit value for interactive picker, or pass comma-separated codes)",
    )
    .option(
      "--no-allowlist",
      "Bypass doctorIgnore suppressions in index.yaml and report all findings",
    )
    .option("--offline", "Strict no-network mode (guarantees zero outbound network requests)")
    .option(
      "--strict",
      "Exit with code 1 on warnings as well as errors (drift, missing links, etc.)",
    )
    .option("--ci", "Alias for --strict (recommended for CI pipelines)")
    .option(
      "--format <text|json|github>",
      "Output format: text (default), json, or github (workflow annotations)",
    )
    .option("--dir <path>", "Target project directory")
    .option("--json", "Output machine-readable JSON (useful for CI)")
    .action(lazy(() => import("./commands/doctor.js").then((m) => m.runDoctorCommand)));

  program
    .command("upgrade")
    .description(
      "Check for and install the latest version of skillctl from npm (auto-refreshes installed bundled skills)",
    )
    .option("--check", "Only check if a newer version is available without installing")
    .option(
      "--force",
      "Reinstall @latest even if already on the latest version (also overrides pinned bundled skills)",
    )
    .option(
      "--bundled",
      "Install or refresh all built-in companion skills (even if not yet installed or CLI is already up to date)",
    )
    .option(
      "--no-bundled",
      "Skip automatic refresh of already-installed built-in skills after upgrading",
    )
    .option("--global", "Also enable refreshed built-in skills globally")
    .option("--manager <npm|pnpm|bun|brew>", "Override auto-detected global package manager")
    .option("--offline", "Strict no-network mode (refuses contacting registry.npmjs.org)")
    .option("--json", "Output machine-readable JSON (implies --check)")
    .action(lazy(() => import("./commands/upgrade.js").then((m) => m.runUpgradeCommand)));

  const mcpCmd = program
    .command("mcp")
    .enablePositionalOptions()
    .description(
      "Run local read-only stdio MCP server (or print client config via `skillctl mcp config`)",
    )
    .option("--dir <path>", "Default project directory for project-scoped MCP tools/resources")
    .option("--offline", "Strict no-network mode (MCP server is already 100% local/offline)")
    .option("--no-private", "Hide private skills across all MCP tools and resources")
    .action(lazy(() => import("./commands/mcp.js").then((m) => m.runMcpCommand)));

  mcpCmd
    .command("config")
    .description(
      "Print ready-to-paste MCP client configuration (read-only; never mutates editor config)",
    )
    .option(
      "--client <claude|cursor|codex|windsurf|gemini|vscode|opencode|cline>",
      "Target MCP client format",
    )
    .option("--dir <path>", "Pin default project directory in generated args")
    .option("--offline", "Include --offline flag in generated args")
    .option("--no-private", "Include --no-private flag in generated args")
    .action(
      async (
        opts: { client?: string; dir?: string; offline?: boolean; private?: boolean },
        cmd: Command,
      ) => {
        const parentOpts = (cmd.parent?.opts?.() ?? {}) as {
          dir?: string;
          offline?: boolean;
          private?: boolean;
        };
        const { runMcpConfigCommand } = await import("./commands/mcp.js");
        await runMcpConfigCommand({
          client: opts.client,
          dir: opts.dir ?? parentOpts.dir,
          offline: Boolean(opts.offline || parentOpts.offline),
          private: opts.private === false || parentOpts.private === false ? false : undefined,
        });
      },
    );

  const profileCmd = program
    .command("profile")
    .description(
      "Manage named profiles (personal/work library sets, extraLibraries overlays, and agent targets)",
    );

  profileCmd
    .command("list")
    .alias("ls")
    .description("List all named profiles")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/profile.js").then((m) => m.runProfileListCommand)));

  profileCmd
    .command("create <name>")
    .description("Create a named profile (defaults to cloning current library and agent targets)")
    .option("--library <path>", "Primary library path for this profile")
    .option("--private-library <path>", "Custom private skills directory path")
    .option(
      "--extra-library <path>",
      "Read-only secondary/team overlay library path (repeatable, ordered)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--claude", "Enable Claude Code sync in this profile")
    .option("--no-claude", "Disable Claude Code sync in this profile")
    .option("--antigravity", "Enable Antigravity global sync in this profile")
    .option("--no-antigravity", "Disable Antigravity global sync in this profile")
    .option("--use", "Activate this profile immediately")
    .option("--overwrite", "Overwrite an existing profile of the same name")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/profile.js").then((m) => m.runProfileCreateCommand)));

  profileCmd
    .command("use <name>")
    .description("Switch active profile (updates libraryPath, extraLibraries, and agent targets)")
    .option("--sync", "Also re-sync global and Raycast skill symlinks after switching")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/profile.js").then((m) => m.runProfileUseCommand)));

  profileCmd
    .command("rm <name>")
    .description("Delete a saved profile (must not be currently active)")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/profile.js").then((m) => m.runProfileRmCommand)));

  program
    .command("pack [skill]")
    .description(
      "Pack a validated, audited skill into a deterministic .skill, .zip, or .tar.gz archive",
    )
    .option("--out <path>", "Output archive file path (default: ./<skill>.<format>)")
    .option("--format <skill|zip|tar.gz>", "Archive format: skill (default), zip, or tar.gz")
    .option("--include-private", "Explicitly allow packing a private skill")
    .option("--allow-unsafe", "Allow packing even if security audit reports critical findings")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/pack.js").then((m) => m.runPackCommand)));

  const registryCmd = program
    .command("registry")
    .description("Manage named custom/team skill registries for `skillctl find`");

  registryCmd
    .command("list")
    .alias("ls")
    .description("List built-in and configured custom skill registries")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/registry.js").then((m) => m.runRegistryListCommand)));

  registryCmd
    .command("add <name> <url>")
    .description("Add or update a named HTTPS skill registry")
    .option("--trusted", "Mark skills from this registry as trusted")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/registry.js").then((m) => m.runRegistryAddCommand)));

  registryCmd
    .command("rm <name>")
    .description("Remove a configured custom registry")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/registry.js").then((m) => m.runRegistryRmCommand)));

  program
    .command("export [skills...]")
    .description(
      "One-way export of skills to Cursor (.cursor/rules/*.mdc) or GitHub Copilot (.github/instructions/*.instructions.md)",
    )
    .option(
      "--format <cursor-mdc|copilot-instructions>",
      "Target rule format: cursor-mdc or copilot-instructions",
    )
    .option("--out <dir>", "Override destination directory")
    .option("--project", "Export active skills from the current project manifest")
    .option("--dir <path>", "Target project directory")
    .option("--include-private", "Explicitly allow exporting private skills")
    .option("--allow-unsafe", "Allow exporting even if security audit reports critical findings")
    .option("--overwrite", "Overwrite existing non-skillctl files in the destination directory")
    .option("--dry-run", "Preview exported files without writing")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/export.js").then((m) => m.runExportCommand)));

  const lockCmd = program
    .command("lock")
    .enablePositionalOptions()
    .description("Generate or verify deterministic SHA-256 skillctl.lock integrity hashes")
    .option("--dir <path>", "Target project directory")
    .option("--file <path>", "Custom lockfile path inside the project (default: skillctl.lock)")
    .option("--dry-run", "Preview lockfile entries without writing to disk")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/lock.js").then((m) => m.runLockGenerateCommand)));

  lockCmd
    .command("verify")
    .description(
      "Verify on-disk project skills against skillctl.lock (0=ok, 1=drift, 2=usage error)",
    )
    .option("--dir <path>", "Target project directory")
    .option("--file <path>", "Custom lockfile path inside the project (default: skillctl.lock)")
    .option("--json", "Output machine-readable JSON")
    .action(async (opts: { dir?: string; file?: string; json?: boolean }, cmd: Command) => {
      const parentOpts = (cmd.parent?.opts?.() ?? {}) as {
        dir?: string;
        file?: string;
        dryRun?: boolean;
        json?: boolean;
      };
      if (parentOpts.dryRun) {
        const msg = "Unknown option '--dry-run' for `skillctl lock verify`.";
        if (opts.json || parentOpts.json) {
          console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
        } else {
          console.error(msg);
        }
        process.exitCode = 2;
        return;
      }
      const { runLockVerifyCommand } = await import("./commands/lock.js");
      await runLockVerifyCommand({
        dir: opts.dir ?? parentOpts.dir,
        file: opts.file ?? parentOpts.file,
        json: Boolean(opts.json || parentOpts.json),
      });
    });

  program
    .command("ci")
    .description(
      "Run unified offline CI checks (doctor --strict, audit --strict, lock verify, optional resident budget gate)",
    )
    .option("--dir <path>", "Target project directory")
    .option(
      "--limit-resident <tokens>",
      "Fail with exit code 1 if estimated resident description tokens exceed this limit",
      (v) => (/^\d+$/.test(v.trim()) ? Number.parseInt(v.trim(), 10) : Number.NaN),
    )
    .option("--require-lock", "Fail with exit code 2 if skillctl.lock is missing")
    .option("--skip-lock", "Skip skillctl.lock verification")
    .option(
      "--policy <file>",
      "Path to an additive organization audit policy (.skillctl-audit.yaml)",
    )
    .option(
      "--allowlist",
      "Honor local index.yaml doctorIgnore/auditIgnore suppressions (off by default in CI)",
    )
    .option("--no-allowlist", "Bypass index.yaml doctorIgnore/auditIgnore suppressions (default)")
    .option("--offline", "Strict no-network mode (ci is already 100% local/offline)")
    .option("--format <text|json|sarif>", "Output format: text (default), json, or sarif")
    .option("--json", "Output machine-readable JSON")
    .action(lazy(() => import("./commands/ci.js").then((m) => m.runCiCommand)));

  program
    .command("completion <shell>")
    .description("Print shell autocompletion script (zsh, bash, fish, or powershell)")
    .action(lazy(() => import("./commands/completion.js").then((m) => m.runCompletionCommand)));

  program
    .command("__complete <kind>", { hidden: true })
    .action(
      lazy(() => import("./commands/completion.js").then((m) => m.runInternalCompleteCommand)),
    );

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
  $ skillctl new my-skill --template workflow   Scaffold a best-practice skill in your library
  $ skillctl suggest                   Find uncovered stack gaps, bloated docs, and MCP recipes
  $ skillctl audit                     Scan skills for prompt injection and unsafe patterns
  $ skillctl stats                     Show library usage, unused skills, and global recommendations
  $ skillctl search nuxt               Search library skills by keyword or group
  $ skillctl list --project            Verify all skills active in the current project
  $ skillctl sync --all                Re-sync all tracked projects
  $ skillctl update                    Update remotely installed skills from upstream
  $ skillctl raycast use               Expose current project's skills to Raycast
  $ skillctl doctor --fix              Find and auto-repair broken links, duplicates, or drift
  $ skillctl upgrade                   Upgrade skillctl itself to the latest npm version
`,
  );

  return program;
}

function isCliEntrypoint(): boolean {
  const argvEntry = process.argv[1];
  if (!argvEntry) return false;
  try {
    const selfPath = realpathSyncCanonical(fileURLToPath(import.meta.url));
    const entryPath = realpathSyncCanonical(argvEntry);
    return pathsEqual(selfPath, entryPath);
  } catch {
    return pathsEqual(path.resolve(fileURLToPath(import.meta.url)), path.resolve(argvEntry));
  }
}

if (isCliEntrypoint()) {
  const program = createProgram();
  const isOfflineCommand =
    process.argv[2] === "mcp" || process.argv[2] === "ci" || process.argv[2] === "lock";
  const isOfflineInvocation =
    isOfflineCommand || process.argv.includes("--offline") || process.env.SKILLCTL_OFFLINE === "1";
  const updateNotifier = isOfflineInvocation ? { notifyIfAvailable: () => {} } : startUpdateCheck();

  const isBareInteractiveRun =
    process.argv.length <= 2 &&
    Boolean(process.stdout.isTTY && process.stdin.isTTY) &&
    !process.env.CI;

  const runPromise = isBareInteractiveRun
    ? import("./commands/dashboard.js").then((m) => m.runDashboardCommand({}))
    : program.parseAsync(process.argv);

  runPromise
    .then(() => updateNotifier.notifyIfAvailable())
    .catch((err) => {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error(sanitizeTerminalText(redactUrlCredentials(rawMsg)));
      process.exitCode = 1;
    });
}
