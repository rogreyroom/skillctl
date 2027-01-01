---
name: skillctl
description: Manage global, per-project, private, temporary, and Raycast AI agent skills with the skillctl CLI (`@rogreyroom/skillctl`). Use when configuring a dotfiles skill library, discovering or trying community skills, linking or copying skills into a repo, auditing security, validating evals, pinning versions, extracting CLAUDE.md/AGENTS.md sections, or syncing agent targets.
---

# skillctl

Use `skillctl` to manage AI agent skills (`SKILL.md` directories) from one central dotfiles library across VS Code (Copilot), Cursor, Antigravity, T3 Code (Codex + Claude Code), Windsurf, OpenCode, Gemini CLI, and Raycast.

## Core Concepts

- **Central library:** `~/dotfiles/agent-skills/` (`skills/<kebab-case>/SKILL.md` + `index.yaml`).
- **Private / paid skills:** `~/dotfiles/private-skills/` (auto-gitignored, symlink-only — never copied into repos or exported; teammates opt in via `--private-ref`).
- **Global skills:** Linked into `~/.agents/skills/` (plus enabled Claude Code, Antigravity, and `extraTargets.global`). Keep global skills lean (<= 10 skills / <= 4,000 desc chars).
- **Personal project skills:** Recorded in `.skillctl.local.json` with `mode: "link"` (symlinked into `.agents/skills/` and excluded via `.git/info/exclude`).
- **Shared team skills:** Recorded in `.skillctl.json` with `mode: "copy"` (real files committed to git, with SHA-256 hash & commit SHA verification).
- **Ephemeral tryout skills:** Stored in `~/.config/skillctl/temp/<projectHash>/` (`skillctl try`), tracked in `.skillctl.local.json` (`temp: true`), audited without allowlist, and graduated via `try --keep` or wiped via `try --clean`.
- **Raycast bridge (macOS):** `~/.config/raycast/skills/` exposes the active project's skills (`skillctl raycast use` / `raycast hook`) without duplicating global skills.

## Common Workflows

```bash
# Inspect setup, library, project skills, and metadata (prefer --json programmatically)
skillctl status [--workspaces] --json
skillctl list --json [--tag <tag>]
skillctl list -p --json              # active project skills (including temp descriptions & globals)
skillctl list --private --json
skillctl info [skill] [--json]       # interactive picker in TTY when omitted
skillctl search <query> [--tag <tag>] [--remote] [--offline] [--json]
skillctl budget [--global|--project] [--dir <path>] [--json]  # visual token budget & split/demote actions
skillctl route "<prompt>" [--all] [--dir <path>] [--json]     # simulate prompt routing & detect collisions

# First-time setup, migration, and target configuration
skillctl setup                       # supports --yes, --library, --extra-global, --extra-project
skillctl migrate [--overwrite] [--allow-unsafe]
skillctl completion <zsh|bash|fish|powershell>

# Detect stack (including monorepo workspaces), capture unmanaged skills, and sync
skillctl init [--workspace <relPath>]

# Add/remove project skills or @group bundles (supports --workspace <relPath> in monorepos)
skillctl add <skill|@group> [--workspace <relPath>]  # personal symlink (.skillctl.local.json)
skillctl add <skill|@group> --copy                   # committed team copy (.skillctl.json)
skillctl add <skill> --temp                          # temporary project-only link
skillctl add <private-skill> --private-ref           # opt-in reference for licensed teammates
skillctl rm <skill|@group> [--workspace <relPath>]

# Manage globals, @groups, private skills, and git-backed library
skillctl global list [--json] | add | rm | sync
skillctl group list [--json] | add <group> [skills...] [--deps <list>] [--files <list>] [--clear-match] | rm | match <group> [--deps <list>] [--files <list>] [--clear] [--json]
skillctl private list|add|rm
skillctl library sync [--push]
skillctl library export-plugin
skillctl uninstall <skills...> --yes [--json]  # alias: skillctl library rm (cleans index, groups, global & Raycast)
skillctl rename <old> <new> [--json]           # rename skill folder, frontmatter name, index/groups/globals & tracked projects
skillctl rollback [skill] [--list] [--to <id>] [--json]  # list or restore pre-mutation snapshots (last 5 per skill)

# Re-sync symlinks/copies & maintain tracked projects
skillctl sync
skillctl sync --install-missing [--strict] [--offline]  # restore locked commit SHAs & verify lock hashes
skillctl sync --from-packages               # link skills bundled in node_modules
skillctl sync [--all|--workspaces|--workspace <relPath>]
skillctl sync --force                       # overwrite locally modified copied skills
skillctl prune [--dry-run] [--json]         # remove deleted repos from trackedProjects

# Compare and push local edits in --copy skills back to the central library
skillctl diff [skill] [--exit-code] [--json]
skillctl promote [skill] [--yes] [--allow-unsafe]

# Health, quality lints, budgets, AGENTS/CLAUDE drift, evals.yaml & trigger collisions
skillctl doctor [skills...] --json
skillctl doctor --all --fix                  # audit & repair links, scripts, unquoted YAML colons, duplicates
skillctl doctor --workspaces [--json]        # audit monorepo root + nested workspaces (duplicates & combined budgets)
skillctl doctor <skill> --ignore <code>      # manage doctorIgnore warning allowlist in index.yaml (or --unignore)
skillctl doctor --strict|--ci --no-allowlist [--offline] [--format text|json|github]

# Local static security scan (40 rules, 100% offline; prints matched snippets on BLOCKED)
skillctl audit --json
skillctl audit --all                 # also scan unmanaged global skills in ~/.agents, ~/.claude, ~/.cursor, ~/.codex, ~/.gemini
skillctl audit --project --since origin/main --domains --policy .skillctl-audit.yaml  # PR-scoped diff audit, domain inventory & additive org policy
skillctl audit --project --ci [--format sarif|github]  # SARIF 2.1.0 or GitHub workflow annotations
skillctl audit --ignore              # interactively add exact rule codes to index.yaml auditIgnore
skillctl audit <skill> --ignore <rule>
skillctl audit <skill> --unignore <rule>
skillctl audit --verbose             # include INFO and suppressed auditIgnore findings
skillctl audit --no-allowlist        # bypass auditIgnore for a full raw scan (default in CI action)

# Suggest, scaffold, edit, and extract skills
skillctl suggest --json              # stack gaps, bloated docs, MCP recipes, match rules
skillctl suggest --apply-rules
skillctl suggest --prompt
skillctl new [name] --template <basic|workflow|scripted|reference> --deps <pkgs> --files <globs> --tags <tags> [--yes]
skillctl edit [skill]
skillctl extract CLAUDE.md --section "<heading>" --replace --link [--dry-run] [--json]
skillctl split [skill] [--section "<heading>"] [--dry-run] [--json]  # move heavy ## sections into references/<slug>.md

# Library usage analytics & hygiene
skillctl stats --json
skillctl unused --json

# Discover community & custom-registry skills & try temporarily without modifying dotfiles
skillctl find <query> --limit 10 [--owner <org>] [--registry <name>] [--trusted-only] [--include-untrusted] [--try|--install] [--offline] [--json]
skillctl registry list|add <name> <https://...> [--trusted]|rm <name> [--json]
skillctl try <owner/repo|https://skills.sh/owner/repo/skill|archive.skill|path> [--skill <name>] [--strict]
skillctl try --list [--json]
skillctl try --keep <name> [--project|--global|--library] [--overwrite] [--allow-unsafe --save-ignore]
skillctl try --clean

# Import, pin, and update upstream skills
skillctl install --bundled --global  # install built-in skillctl, extract-skill & write-skill offline
skillctl install owner/repo --list
skillctl install owner/repo --plugin <name> --group <name> [--pin <tag|sha>] [--project|--global|--yes]
skillctl install @scope/pkg@latest --token=<YOUR_TOKEN>
skillctl update [skills...] [-i|--interactive] [--group @name] [--dry-run] [--force] [--allow-unsafe --save-ignore] [--json]
skillctl outdated [--group @name] [--json]       # lightweight git ls-remote check without full clones
skillctl pin [skill...] [--ref <tag|sha>] [--list] [--json]
skillctl unpin [skill...] [--json]

# Skill evaluation harness (evals.yaml — expect_contains/matches, expect_files/not_files, expect_command, expect_rubric)
skillctl eval init [skill] [--overwrite] [--json]
skillctl eval [skills...] [--strict|--ci] [--format text|json|junit|markdown] [--json]
skillctl eval <skill> --agent <claude|codex|gemini|opencode> [--compare baseline|snapshot:<id>] [--live-triggers] [--judge-agent <agent>] [--allow-commands] [--concurrency <n>] [--timeout <seconds>]

# Lockfile integrity, unified CI gate & resident token budget
skillctl lock [--dir <path>] [--file <path>] [--dry-run] [--json]
skillctl lock verify [--dir <path>] [--file <path>] [--json]          # exit 0=ok, 1=drift, 2=usage error
skillctl ci [--dir <path>] [--limit-resident <n>] [--require-lock|--skip-lock] [--policy <file>] [--format text|json|sarif] [--json]
skillctl budget [--global|--project] [--dir <path>] [--limit-resident <n>] [--json]

# Static offline HTML report & local read-only Web Inspector (127.0.0.1)
skillctl report [--html] [--out <path>] [--open] [--project] [--dir <path>] [--policy <path>] [--json]
skillctl web [--port <port>] [--project] [--dir <path>] [--policy <path>] [--no-private] [--no-open]

# Portable skill archives & one-way rule exporters
skillctl pack [skill] [--out <path>] [--format skill|zip|tar.gz] [--include-private] [--allow-unsafe] [--json]
skillctl install <archive.skill|.zip|.tar.gz|gitlab-url|bitbucket-url|owner/repo> [--yes]
skillctl export [skills...] --format <cursor-mdc|copilot-instructions> [--project] [--dir <path>] [--out <dir>] [--include-private] [--allow-unsafe] [--overwrite] [--dry-run] [--json]

# Automation hooks, Raycast bridge (macOS), TUI dashboard, MCP server, named profiles, and self-upgrade
skillctl hook install|uninstall|status
skillctl raycast use|clear|add|rm|status [--json]|hook <zsh|bash|fish>
skillctl ui                          # scalable interactive TUI dashboard (default bare `skillctl` in TTY)
skillctl watch [skill] [--sync --dir <project>] [--no-eval]  # live authoring loop (lints, token deltas, audit, evals)
skillctl mcp [--dir <path>] [--offline] [--no-private]                      # local read-only stdio MCP server (9 annotated tools: list_skills, search_skills, read_skill, get_project_status, get_budget, suggest_skills, route_prompt, doctor_check, audit_skill; prompts & skill:// resource templates)
skillctl mcp config [--client claude|cursor|codex|windsurf|gemini|vscode|opencode|cline] [--no-private]  # print MCP client config (read-only)
skillctl profile list|create|use|rm [--json]                 # switch personal/work libraries, extraLibraries & targets
skillctl upgrade [--check] [--bundled|--no-bundled] [--global] [--offline] [--manager <npm|pnpm|bun>]  # upgrades CLI & auto-refreshes installed bundled skills
```

## Rules When Running `skillctl` as an Agent

- Keep skill folder names in `kebab-case` (<= 64 chars) matching the `name` field in `SKILL.md` YAML frontmatter.
- Never commit `.skillctl.local.json`, symlinked personal skills, or private skills; use `--copy` (`.skillctl.json`) for shared repo skills.
- Prefer `--json` (`status --json`, `list --json`, `doctor --json`, `audit --json`, `eval --json`) when inspecting state programmatically, and pass `--yes` / explicit arguments (`new`, `install`, `promote`) so commands never wait on interactive TTY prompts.
- Never pass `--project` or run `skillctl add` with `$HOME` as the project directory (`~/.agents/skills` is global); use `skillctl global add` or `--global` instead.
- Never pass `--allow-unsafe` blindly: inspect the printed `BLOCKED` line snippets first and confirm with the user.
- Never automatically execute bundled scripts from newly installed or unfamiliar skills without explicit user confirmation, and prefer `skillctl find` / `skillctl try` + `skillctl audit` over `npx skills add`.
