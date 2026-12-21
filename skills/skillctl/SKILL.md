---
name: skillctl
description: Manage global, per-project, and Raycast AI agent skills with the skillctl CLI (`@rogreyroom/skillctl`). Use when configuring a dotfiles skill library, linking or copying skills into a repo, syncing manifests, checking health, or exposing project skills to Raycast.
---

# skillctl

Use `skillctl` to manage AI agent skills (`SKILL.md` directories) from one central dotfiles library across VS Code (Copilot), Cursor, Antigravity, T3 Code (Codex + Claude Code), and Raycast.

## Core Concepts

- **Central library:** `~/dotfiles/agent-skills/` (`skills/<kebab-case>/SKILL.md` + `index.yaml`).
- **Global skills:** Linked into `~/.agents/skills/` (and optionally `~/.claude/skills/` and `~/.gemini/config/skills/`). Keep global skills lean.
- **Personal project skills:** Recorded in `.skillctl.local.json` with `mode: "link"` (symlinked into `.agents/skills/` and excluded via `.git/info/exclude`).
- **Shared team skills:** Recorded in `.skillctl.json` with `mode: "copy"` (real files committed to git, with SHA-256 drift checks).
- **Raycast bridge (macOS):** `~/.config/raycast/skills/` exposes the active project's skills (`skillctl raycast use`) without duplicating global skills.

## Common Workflows

```bash
# Inspect current setup (pass --json for scripting)
skillctl status --json

# First-time setup or target configuration
skillctl setup

# Detect stack, capture unmanaged repo skills, and sync project skills
skillctl init

# Add personal symlink or shared committed copy (supports @group bundles)
skillctl add <skill|@group>
skillctl add <skill|@group> --copy
skillctl rm <skill|@group>

# Re-sync symlinks/copies (supports monorepos & running from subdirectories)
skillctl sync
skillctl sync --install-missing      # auto-install missing public skills with recorded source
skillctl sync --from-packages
skillctl sync --all
skillctl prune                       # remove deleted repos from trackedProjects

# Compare and push local edits in --copy skills back to the central library
skillctl diff [skill]
skillctl promote [skill] [--yes]

# Validate frontmatter, quality lints, context budgets, trigger collisions, broken symlinks, duplicates, and copy drift
skillctl doctor --json
skillctl doctor --all --fix          # audit & repair across all tracked projects
skillctl doctor --strict --json      # CI mode: fail on warnings & copy drift

# Security scan for prompt injection, hidden Unicode, credential exfiltration, and unsafe shell patterns
skillctl audit --json
skillctl audit --project --ci
skillctl audit --ignore              # interactively suppress verified false positives in index.yaml
skillctl audit <skill> --ignore <rule>
skillctl audit --verbose             # also display info-level and ignored findings
skillctl audit --no-allowlist        # bypass auditIgnore in index.yaml for a full scan

# Suggest skills to create/enable (uncovered stack, bloated CLAUDE.md/AGENTS.md, MCP recipes, match rules)
skillctl suggest --json
skillctl suggest --apply-rules
skillctl suggest --prompt

# Scaffold a new best-practice skill in the central library (interactive wizard in TTY when flags omitted)
skillctl new [name] --template workflow --deps <pkgs> --files <globs> [--yes]

# Inspect library usage analytics, unused skills, and global promote/demote candidates
skillctl stats --json
skillctl unused --json

# Install git post-checkout/post-merge sync hooks & Raycast auto-switch shell hook
skillctl hook install
skillctl raycast hook zsh

# Import skills from GitHub, skills.sh URLs, offline --bundled companion skills, or tokenized npm installers
skillctl install --bundled --global  # install built-in skillctl & extract-skill offline
skillctl install owner/repo --list
skillctl install owner/repo --plugin <name> --group <name> [--project|--global|--yes]
skillctl install @aiforui/install@latest --token=<YOUR_TOKEN>
skillctl add <private-skill> --private-ref   # reference-only in .skillctl.json for licensed teammates
skillctl private list
skillctl update --dry-run

# Export your dotfiles library as a Claude Code / Cursor plugin marketplace
skillctl library export-plugin

# Expose current project skills to Raycast (macOS)
skillctl raycast use

# Discover remote community skills & try temporarily without adding to dotfiles
skillctl find <query> --limit 10 [--try|--install]
skillctl try <owner/repo> --skill <name>
skillctl try --keep <name> [--project|--global|--library] [--save-ignore]
skillctl try --clean                 # remove all temporary skills from project

# Pin / unpin upstream versions & verify lockfile hashes on install-missing
skillctl install <owner/repo> --pin <tag|sha> [--yes]
skillctl pin [skill...] [--ref <tag|sha>] [--list]
skillctl unpin [skill...]
skillctl sync --install-missing --strict

# Extract bloated CLAUDE.md / AGENTS.md sections into on-demand skills
skillctl extract CLAUDE.md --section "<heading>" --replace --link

# Validate & run skill evals (evals.yaml)
skillctl eval init [skill]
skillctl eval --json
skillctl eval <skill> --agent claude

# Interactive terminal dashboard (or run bare `skillctl` in a TTY)
skillctl ui

# Upgrade skillctl itself to the latest version from npm
skillctl upgrade
```

## Rules When Editing Skill Files

- Keep skill folder names in `kebab-case` matching the `name` field in `SKILL.md` YAML frontmatter (required by Raycast and validated by `skillctl doctor`).
- Never commit `.skillctl.local.json` or symlinked personal skills; use `--copy` (`.skillctl.json`) when teammates or CI need a skill in git.
- Prefer `--json` flags (`status --json`, `list --json`, `doctor --json`) when inspecting state programmatically.
