<div align="center">

# ◆ skillctl

**Manage, audit & sync AI agent skills from one library.**

Stop copying `SKILL.md` folders across editors. `skillctl` is an open-source CLI & TUI for keeping one dotfiles skill library in sync across **Claude Code**, **Cursor**, **Codex**, **VS Code (Copilot)**, **Windsurf**, **OpenCode**, **Gemini CLI**, and **Raycast** — with built-in security auditing, token budgets, evals, version pinning, and instant rollback.

[![npm version](https://img.shields.io/npm/v/@rogreyroom/skillctl.svg?color=ff5500)](https://www.npmjs.com/package/@rogreyroom/skillctl)
[![npm weekly downloads](https://img.shields.io/npm/dw/@rogreyroom/skillctl.svg?color=ff5500)](https://www.npmjs.com/package/@rogreyroom/skillctl)
[![npm total downloads](https://img.shields.io/npm/dt/@rogreyroom/skillctl.svg?color=ff5500)](https://www.npmjs.com/package/@rogreyroom/skillctl)
[![CI](https://github.com/rogreyroom/skillctl/actions/workflows/main.yml/badge.svg)](https://github.com/rogreyroom/skillctl/actions/workflows/main.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.x-3178C6.svg)](https://www.typescriptlang.org/)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20WSL-lightgrey.svg)](#requirements--environments)

Works across **VS Code (Copilot)**, **Cursor**, **Raycast**, **Antigravity**, **T3 Code (Codex + Claude Code)**, **Windsurf**, **OpenCode**, **Gemini CLI**, **Cline**, **Roo Code**, and **Kiro**.

[Interactive Docs & Config Builder](https://rogreyroom.github.io/skillctl/) · [npm Package](https://www.npmjs.com/package/@rogreyroom/skillctl) · [Changelog](./CHANGELOG.md)

</div>

---

## How It Works

```mermaid
flowchart LR
  LIB["~/dotfiles/agent-skills<br/>(public skills/ + index.yaml)"]
  PRIV["~/dotfiles/private-skills<br/>(git-ignored paid / private skills)"]
  EXTRA["extraLibraries &amp; profiles<br/>(read-only team overlays)"]
  TEMP["~/.config/skillctl/temp/<br/>(ephemeral try / add --temp)"]

  EXTRA -. "read-only fallback" .-> LIB

  LIB -- "global symlinks" --> G1["~/.agents/skills<br/>(VS Code, Cursor, Codex, T3 Code, Raycast)"]
  LIB -- "optional global" --> G2["~/.gemini/config/skills<br/>(Antigravity)"]
  LIB -- "optional global" --> G3["~/.claude/skills + extraTargets<br/>(Windsurf, OpenCode, Gemini CLI, Codex,<br/>Copilot, Cline, Roo Code, Kiro)"]
  LIB -- "raycast use / add" --> RC["~/.config/raycast/skills<br/>(Raycast-only bridge)"]
  LIB -- "link (.skillctl.local.json)<br/>git-excluded" --> P1["project/.agents/skills/<br/>(+ .claude/skills, extraTargets, workspaces)<br/>personal symlinks"]
  LIB -- "copy (.skillctl.json)<br/>committed to git" --> P2["project/.agents/skills/<br/>(+ .claude/skills, extraTargets, workspaces)<br/>shared team copies"]
  LIB -- "read-only stdio / 127.0.0.1" --> LOCAL["skillctl mcp &amp; skillctl web<br/>(local MCP server &amp; Web Inspector)"]

  PRIV -- "symlink only (global)" --> G1
  PRIV -- "symlink only (raycast)" --> RC
  PRIV -- "link or --private-ref<br/>(never copied to git)" --> P1
  TEMP -. "temporary personal symlink" .-> P1
```

## Features

- **Central skill library, read-only overlays & named profiles** (`~/dotfiles/agent-skills` by default, configurable via `skillctl setup`) with project-matching rules and tags kept in `index.yaml` so `SKILL.md` stays untouched and Raycast-compatible. Layer team/secondary libraries via `extraLibraries` (`private-skills` > primary > overlays, strictly read-only) and switch between personal/work setups with `skillctl profile list|create|use|rm`.
- **Local read-only MCP server (`skillctl mcp`)** — zero-dependency JSON-RPC 2.0 stdio MCP server exposing 9 read-only annotated tools (`list_skills`, `search_skills`, `read_skill`, `get_project_status`, `get_budget`, `suggest_skills`, `route_prompt`, `doctor_check`, `audit_skill` with `.skillctl-audit.yaml` policy support), MCP Prompts (`prompts/list`, `prompts/get` for slash-command skill loading), and `skill://` resources + resource templates with progressive disclosure, `--dir` pinning, `--offline`, and `--no-private` isolation, plus `skillctl mcp config --client <claude|cursor|codex|windsurf|gemini|vscode|opencode|cline>`.
- **Private / licensed skills (`~/dotfiles/private-skills`)** — install paid or tokenized npm skill packs (`skillctl install @scope/pkg@latest --token=...`) into an isolated, auto-git-ignored sibling folder. Tokens are never stored, private skills can never be `--copy`ed into repos or exported to plugins, and teammates with their own license can opt in via `--private-ref`.
- **Smart project & monorepo per-workspace manifests (`skillctl init`, `--workspace`, `--workspaces`)** — scans `package.json`, `composer.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Gemfile`, `pubspec.yaml`, `Package.swift`, config files, and monorepo workspaces (`pnpm-workspace.yaml`, `package.json#workspaces`) to suggest matching skills. Manage isolated nested workspace manifests (`--workspace apps/web`) and sync/status/doctor all workspaces (`--workspaces`) with root↔workspace duplicate detection and combined context budgets.
- **Token budget diagnostics & trigger routing simulator (`skillctl budget`, `skillctl route`)** — visualize always-on description and full-body (`SKILL.md` + `references/`) token budgets with bar charts, `split` candidates, and global-demotion savings, and simulate prompt routing against active or library skills to catch trigger ambiguity before it hits production.
- **Interactive power-user workflows (`skillctl ui`, `skillctl web`, `skillctl update -i`, `skillctl watch`)** — scalable terminal dashboard for 100+ skills (keyword/`#tag`/`@group` filtering, `@group` toggles, `link`↔`copy` switching, live token deltas), local read-only Web Inspector (`skillctl web`, bound strictly to `127.0.0.1` with per-session token, Host/Origin checks, strict CSP, and safe Markdown rendering), interactive upstream updater with GitHub/GitLab compare links and isolated diff/audit previews, and a live authoring loop watching `SKILL.md`, `references/`, `scripts/`, and `evals.yaml` on save with optional scoped `--copy` sync.
- **Security auditing & install gates (`skillctl audit`)** — 40 local static rules scanning `SKILL.md`, `references/`, `scripts/`, and bundled `node_modules/` for prompt injection, hidden Unicode (Trojan Source bidi & Unicode tag smuggling), supply-chain loaders, credential exfiltration, hardcoded private keys/secrets, dangerous shell/dynamic `!` commands, and broad `allowed-tools`. Automatically gates `install`, `try`, `update`, `pack`, `export`, `promote`, `extract`, and `migrate` (`--strict`, `--allow-unsafe`, `--save-ignore`, `--all` global unmanaged scan, SARIF 2.1.0 & GitHub workflow annotations).
- **Actionable skill suggestions (`skillctl suggest`)** — detects uncovered stack gaps, bloated `CLAUDE.md`/`AGENTS.md` sections worth extracting into on-demand skills, configured MCP servers missing a companion recipe skill, repo workflow scripts, and missing `index.yaml` auto-match rules (`--apply-rules`), plus `--prompt` for coding agents.
- **Library hygiene & usage analytics (`skillctl stats`, `skillctl unused`)** — surfaces unused library skills across tracked projects and suggests promoting frequently-used project skills to global or moving stack-specific globals back to projects.
- **Auto-detected agent targets & extensible `extraTargets`** — `skillctl setup` detects installed agents (Claude Code, Antigravity, Windsurf, OpenCode, Gemini CLI) and lets you configure extra global/project target directories (`--extra-global`, `--extra-project`).
- **Mixed personal & team/repo skills** — split cleanly between `.skillctl.local.json` (personal symlinks, auto-excluded via `.git/info/exclude`) and `.skillctl.json` (shared `copy` mode, committed for teammates & CI with hash-based drift detection).
- **Automation hooks** — `skillctl hook install` keeps project skills synced automatically on `git checkout` / `git merge` (preserving existing/Husky hooks), and `skillctl raycast hook <zsh|bash|fish>` switches the active Raycast project automatically on `cd`.
- **Capture existing project skills** — `skillctl init` detects skills already inside `.agents/skills/`, `.claude/skills/`, or `.cursor/skills/` that aren't in your library yet, lets you save them to your library, and lets you decide whether they stay in the repo, become personal symlinks, or are removed from the project.
- **Raycast bridge (`~/.config/raycast/skills`)** — expose an active project's skills (`skillctl raycast use`) or pin specific skills (`skillctl raycast add`) to Raycast without polluting `~/.agents/skills` for Cursor, VS Code, or Codex.
- **Bidirectional duplicate checks** — prevents or warns on overlap between global and project skills in both directions.
- **Health checks & quality linting (`skillctl doctor --fix`)** — finds and repairs broken symlinks, global/project/Raycast duplicates, invalid `SKILL.md` files (kebab-case, name mismatch, description style/length, bloated bodies, broken relative links, path traversal, non-executable scripts), combined global + project context budgets, trigger collisions, and drifted copied skills.
- **Import & Migrate** — install remote skills from GitHub (`skillctl install owner/repo`) or migrate existing skills from `~/.agents/skills`, `~/.claude/skills`, `~/.cursor/skills`, and `~/.codegpt/skills`.

## Requirements & Environments

- **Node.js** `>= 20`
- **pnpm** (or `npm`)
- **git** (optional, needed for `skillctl install <repo>` and `.git/info/exclude` integration)

### macOS
Full support for all agents and commands, including the Raycast bridge (`~/.config/raycast/skills`).

### Linux
Full support for VS Code, Cursor, Antigravity, Codex, Claude Code, Windsurf, OpenCode, and Gemini CLI (`~/.agents/skills`, `~/.claude/skills`, `~/.gemini/config/skills`, and `extraTargets`). Raycast is not available on Linux, so `skillctl raycast` subcommands are simply unused.

### Windows (Native & WSL)
- **Native Windows (PowerShell / cmd):** Full native support using NTFS directory junctions (`"junction"`), which work **without Administrator privileges or Developer Mode**. Includes PowerShell tab completion (`skillctl completion powershell | Out-String | Invoke-Expression`).
- **WSL:** Works out of the box inside the WSL Linux filesystem (`~/projects/...`), where POSIX symlinks work natively and fast.
- As on Linux, `skillctl raycast` subcommands are macOS-only and simply unused on Windows/WSL.

### Supported Agent Targets

| Agent | Global target | Project target | Setup |
|---|---|---|---|
| **VS Code (Copilot), Cursor, Codex, T3 Code** | `~/.agents/skills` | `.agents/skills` | Built-in default |
| **Claude Code / T3 Code (Claude)** | `~/.claude/skills` | `.claude/skills` | Auto-detected in `setup` |
| **Antigravity** | `~/.gemini/config/skills` | `.agents/skills` | Auto-detected in `setup` |
| **Raycast (macOS)** | `~/.agents/skills` + `~/.config/raycast/skills` | `raycast use` / `raycast hook` | Built-in macOS bridge |
| **Windsurf** | `~/.codeium/windsurf/skills` | `.windsurf/skills` | `extraTargets` (auto-detected) |
| **OpenCode** | `~/.config/opencode/skills` | `.opencode/skills` | `extraTargets` (auto-detected) |
| **Gemini CLI** | `~/.gemini/skills` | `.gemini/skills` | `extraTargets` (auto-detected) |
| **Codex** | `~/.codex/skills` | `.codex/skills` | `extraTargets` (auto-detected) |
| **GitHub Copilot** | `~/.copilot/skills` | `.github/skills` | `extraTargets` (auto-detected) |
| **Cline** | `~/.cline/skills` | `.cline/skills` | `extraTargets` (auto-detected) |
| **Roo Code** | `~/.roo/skills` | `.roo/skills` | `extraTargets` (auto-detected) |
| **Kiro** | `~/.kiro/skills` | `.kiro/skills` | `extraTargets` (auto-detected) |

## Installation

Try it without installing globally:

```bash
npx @rogreyroom/skillctl --help
# or
pnpm dlx @rogreyroom/skillctl status
```

Install globally via **npm**, **pnpm**, or **Homebrew** (macOS / Linux):

```bash
npm install -g @rogreyroom/skillctl
# or
pnpm add -g @rogreyroom/skillctl
# or
brew install rogreyroom/tap/skillctl
```

Or build from source:

```bash
git clone https://github.com/rogreyroom/skillctl.git
cd skillctl
pnpm install
pnpm build
npm link
```

Verify the install:

```bash
skillctl --help
```

## Quick Start

```bash
# 1. Configure library path (default ~/dotfiles/agent-skills) & optionally migrate existing skills
skillctl setup

# 2. Pick global skills (linked into ~/.agents/skills, and ~/.claude/skills if enabled)
skillctl global add

# 3. Inside any project, detect stack, capture unknown project skills, and link/copy matches
cd /path/to/your-project
skillctl init

# 4. (macOS) Expose the current project's skills to Raycast via ~/.config/raycast/skills
skillctl raycast use

# 5. Check health and auto-fix stale links, duplicates, or drifted copies
skillctl doctor --fix
```

### Setting Up on a Second Machine (macOS / Linux / Windows / WSL)

If your library (`~/dotfiles/agent-skills`) is a git repo:

```bash
git clone <your-dotfiles-repo> ~/dotfiles
skillctl setup --yes --library ~/dotfiles/agent-skills
skillctl global sync
```

Then in any cloned project:

```bash
skillctl sync --install-missing   # restores skills & installs missing public ones from recorded sources
skillctl hook install             # optional: auto-run sync after git checkout / merge
```

## Personal vs. Repo-Committed Project Skills

You can mix personal and team-shared skills in the same repository:

| Scope | Manifest | Mode | Git Behavior |
|---|---|---|---|
| **Personal** | `.skillctl.local.json` | `link` (symlink to library) | Automatically added to `.git/info/exclude` — `git status` stays clean |
| **Shared / Team** | `.skillctl.json` | `copy` (real files) | Committed to git so teammates and CI get the skills |

- `skillctl init` offers **All personal**, **All shared in repo**, or **Mixed**.
- `skillctl add <skill>` (or `--link`) adds a personal symlink to `.skillctl.local.json`.
- `skillctl add <skill> --copy` adds a committed copy to `.skillctl.json`.
- **Private / licensed skills** (e.g. `skillctl install @aiforui/install@latest --token=...` or `--private`): stored in sibling `~/dotfiles/private-skills/` (automatically added to `~/dotfiles/.gitignore`), never store your token, can never be `--copy`ed into repos or exported to plugins, and show a **`PRIVATE`** badge in `skillctl list`. To let teammates who have their own token opt in on a shared repo, run `skillctl add <skill> --private-ref` — `.skillctl.json` stores only a reference (no files, no token), auto-linking for teammates who installed it locally and skipping cleanly with an install hint for everyone else.

### Monorepo Per-Workspace Manifests

In a monorepo (`pnpm-workspace.yaml`, `package.json#workspaces`, or nested apps), keep each package's skills isolated so backend skills don't pollute frontend apps and vice versa:

```bash
# Detect and configure skills for a single workspace (writes apps/web/.skillctl*.json)
skillctl init --workspace apps/web
skillctl add nextjs-app-router --workspace apps/web --copy

# Sync, inspect budgets, and lint root + all nested workspaces in one pass
skillctl sync --workspaces
skillctl status --workspaces
skillctl doctor --workspaces   # catches root ↔ workspace duplicates & combined context budgets
```

## Command Reference

Run `skillctl --help` or `skillctl <command> --help` for all flags.

| Command | Description |
|---|---|
| `skillctl setup` | Configure library path, auto-detect installed agents (Claude Code, Antigravity, Windsurf, OpenCode, Gemini CLI, Codex, Copilot, Cline, Roo Code, Kiro), configure `extraTargets`, and migrate existing skills |
| `skillctl status [--workspaces] [--json]` | Show library path, active profile, `extraLibraries` overlays, enabled targets, global/project skill counts, worktree state, Raycast bridge, and optional monorepo `--workspaces` budgets |
| `skillctl init [--workspace <relPath>]` | Scan project (or a specific monorepo `--workspace <relPath>` without cross-polluting sibling apps), capture unknown local skills, suggest matches, and sync (auto-runs setup on first run) |
| `skillctl add [skills...] [--workspace <relPath>]` | Add skill(s) to current project or monorepo workspace (`--link` personal / `--copy` shared / `--temp` temporary personal symlink / `--private-ref` optional private reference for licensed teammates) |
| `skillctl rm [skills...] [--workspace <relPath>]` | Remove skill(s) from current project or monorepo workspace |
| `skillctl sync` | Rebuild symlinks/copies (`--all` for all tracked projects; `--workspaces` for monorepo root + nested workspaces; `--workspace <relPath>` for a single workspace; `--install-missing [--strict] [--offline]` to restore missing public skills at locked commits and verify lock hashes; `--from-packages` for `node_modules` bundled skills; `--force` to overwrite locally drifted copies; `--gitignore` to manage `.gitignore` instead of `.git/info/exclude`) |
| `skillctl prune [--dry-run] [--json]` | Remove deleted project directories from `trackedProjects` and clear stale Raycast active project |
| `skillctl diff [skill]` | Compare copied (`--copy`) project skills against your central library (`--exit-code` returns 1 on drift for CI; `--json`) |
| `skillctl promote [skill]` | Push improvements from copied (`--copy`) project skill(s) back up to your library (audited automatically; interactive picker in TTY when multiple skills drifted; `--yes`, `--allow-unsafe`) |
| `skillctl list` (`ls`) | List all library skills (`-p, --project` for current project including temp skill descriptions; `--private` for private skills only; `--tag <tag>` to filter by `index.yaml` tags; `--json` for scripting) |
| `skillctl new [name]` | Scaffold a new kebab-case skill with best-practice templates (`--template basic\|workflow\|scripted\|reference`, `--with-scripts`, `--with-references`, `--with-assets`, `--tags <list>`, `--license`, `--compatibility`, `--yes`) — interactive wizard in TTY when flags are omitted |
| `skillctl suggest` | Analyze current project for uncovered stack gaps, bloated `CLAUDE.md`/`AGENTS.md` sections, MCP servers without recipe skills, and missing `index.yaml` match rules (`--apply-rules`, `--prompt`, `--json`) |
| `skillctl extract <file>` | Extract a bloated `##`/`###` section from `CLAUDE.md` or `AGENTS.md` directly into a central-library skill (`--section`, `--name`, `--replace`, `--link`/`--copy`, `--dry-run`, `--json`) |
| `skillctl split [skill]` | Move heavy `##` sections from a skill's `SKILL.md` into `references/<slug>.md` with relative links, automatic pre-split snapshot, and validation (`--section`, `--dry-run`, `--json`) |
| `skillctl ui` (`dashboard`) | Scalable interactive terminal dashboard (also default when running `skillctl` with no args in a TTY) with keyword/`#tag`/`@group` filtering for 100+ skills, `@group` bundle toggles, `link`↔`copy` mode switching, live token budget deltas, and quick access to `budget`, `outdated`/`update -i`, `try`, `info`/`edit`/`split`/`rollback`, `doctor`, `audit`, `suggest`, and `stats` |
| `skillctl watch [skill]` | Live skill authoring loop watching `SKILL.md`, `references/`, `scripts/`, and `evals.yaml` with debounced lints, description/body token deltas, static security audit, offline eval trigger heuristics (`--no-eval` to skip), and optional scoped `--copy` sync (`--sync --dir <project>`) |
| `skillctl stats` / `unused` | Show library usage analytics (`stats [--unused] [--json]`), unused skills (`unused [--json]`), and global promote/demote recommendations |
| `skillctl budget` | Visualize always-on description and full-body (`SKILL.md` + `references/`) token budgets with bar charts, `split` candidates, global-to-project demotion savings, and CI `--limit-resident <tokens>` gate (`--global`, `--project`, `--dir`, `--limit-resident <tokens>`, `--json`) |
| `skillctl route <prompt>` | Simulate prompt routing against active global + project skills (or `--all` library skills) showing ranked matches, matched keywords, negative-trigger exclusions, and ambiguity/collision warnings (`--dir`, `--json`) |
| `skillctl edit [skill]` | Open a skill's `SKILL.md` in `$EDITOR` and validate frontmatter on save |
| `skillctl search <query>` | Search library skills by name, description, `@group`, tags (`--tag <tag>`), or match rules (or pass `--remote` to query `skills.sh`; `--offline` guarantees no network) |
| `skillctl find <query>` | Search the public `skills.sh` registry for community Agent Skills with untrusted-host filtering, GitHub provenance checks, and similar-skill library overlap warnings (`--limit`, `--owner`, `--trusted-only`, `--include-untrusted`, `--try`, `--install`, `--offline`, `--json`) |
| `skillctl try [source]` | Try a remote (`owner/repo`, git URL, or `https://skills.sh/<owner>/<repo>/<skill>`) or local skill temporarily in the current project without adding it to dotfiles (`--skill`, `--list`, `--keep <skill> [--project\|--global\|--library] [--save-ignore]`, `--clean`, `--offline`, `--strict`, `--allow-unsafe`) |
| `skillctl info [skill]` | Show metadata, tags, body size, `scripts/`/`references/`/`assets/`, `evals.yaml`, rules, upstream source, and tracked project usage (`--json`; interactive picker in TTY when omitted) |
| `skillctl group list\|add\|rm\|match` | Create and manage `@group` bundles (`--json` on `list`) and auto-detection match rules (`group add --deps/--files/--clear-match` or `group match <group>`) in `index.yaml` |
| `skillctl library sync [--push] [--offline]` | Pull (and optionally push) your git-backed library repo and re-sync global & Raycast links |
| `skillctl library export-plugin` | Export `.claude-plugin/marketplace.json` & `plugin.json` from your library and `@groups` |
| `skillctl uninstall [skills...]` (`library rm`) | Remove skill(s) from your central public/private library, clean `index.yaml`, `@groups`, global & Raycast links, and warn about tracked projects (`--yes`, `--json`; leaves committed `--copy` files untouched) |
| `skillctl rename <old> <new>` | Rename a library skill folder, `SKILL.md` frontmatter `name`, `index.yaml`, `@groups`, global/Raycast refs, and tracked project manifests (`--json`) |
| `skillctl rollback [skill]` | List or restore pre-mutation skill snapshots from `~/.config/skillctl/backups/<skill>/` (`--list`, `--to <id>`, `--json`; keeps last 5 per skill) |
| `skillctl global list\|add\|rm\|sync` | Manage global skills in `~/.agents/skills` (plus `~/.claude/skills`, `~/.gemini/config/skills`, and any `extraTargets.global`; `--json` on `list`) |
| `skillctl raycast use\|clear\|add\|rm\|status\|hook` | Switch active project, pin skills in `~/.config/raycast/skills` (`--json` on `status`), or print a `chpwd` auto-switch hook (`zsh\|bash\|fish`) |
| `skillctl hook install\|uninstall\|status` | Install/manage fenced git `post-checkout` and `post-merge` hooks that auto-run `skillctl sync` |
| `skillctl install [source]` | Import skill(s) from GitHub (`owner/repo`, tree URL, git URL, `skills.sh` URL), GitLab (`/-/tree/<branch>/<subpath>`, nested groups & self-hosted), Bitbucket (`/src/<branch>/<subpath>`), portable archives (`.skill`, `.zip`, `.tar.gz`), npm CLI installer (`@scope/pkg@latest --token=...`), local folder, or `--bundled` (built-in `skillctl`, `extract-skill` & `write-skill`) with automatic security scanning and GitHub provenance checks (`--list`, `--plugin`, `--group`, `--pin <ref>`, `--project`, `--global`, `--yes`, `--offline`, `--private`, `--skill`, `--exclude`, `--select`, `--all`, `--strict`, `--allow-unsafe`, `--save-ignore`) |
| `skillctl private list\|add\|rm` | Manage private/licensed skills stored in git-ignored `~/dotfiles/private-skills/` |
| `skillctl update [skills...]` | Re-pull installed skill(s) (or `--group @name`) from upstream with pre-update snapshots, file-level diff, security scan, & commit tracking (`-i, --interactive` for `git ls-remote` review with GitHub/GitLab/Bitbucket compare links, diff preview, update/pin/skip; `--dry-run`, `--force` to override pins, `--offline`, `--token`, `--strict`, `--allow-unsafe`, `--save-ignore`, `--json`) |
| `skillctl outdated` | Check tracked upstream skills for newer commits via lightweight `git ls-remote` without full clones (`--group @name`, `--offline`, `--json`) |
| `skillctl pin` / `unpin` | Pin or unpin library skill(s) in `index.yaml` (`--ref <tag\|sha>`, `--list`; interactive pickers in TTY when omitted) so `skillctl update` skips pinned skills |
| `skillctl migrate` | Import existing skills from `~/.agents/skills`, `~/.claude/skills`, `~/.cursor/skills`, `~/.codegpt/skills` with security audit & symlink stripping (`--overwrite`, `--allow-unsafe`) |
| `skillctl audit [skills...]` | Scan library, current project (`-p`), or library + unmanaged global agent folders (`-a, --all`) for prompt injection, hidden Unicode, supply-chain loaders, credential exfiltration, and dangerous shell patterns (`--since <git-ref>`, `--domains`, `--policy <path>`, `--format text\|json\|sarif\|github` with SARIF 2.1.0 `suppressions` & credential redaction, `--ignore`, `--unignore`, `--no-allowlist`, `--verbose`, `--strict\|--ci`, `--json`) |
| `skillctl lock [verify]` | Generate deterministic LF-normalized SHA-256 `skillctl.lock` (`--dry-run`, `--dir <path>`, `--file <path>`, `--json`) or verify on-disk skills against it via `skillctl lock verify` (`0` = clean, `1` = drift/violation, `2` = usage error) |
| `skillctl ci` | Unified offline CI gate combining `doctor --strict`, `audit --strict`, `lock verify`, and optional `--limit-resident <tokens>` (`--require-lock`, `--skip-lock`, `--policy <file>`, `--no-allowlist`, `--format text\|json\|sarif`, `--json`) |
| `skillctl eval [skills...]` | Validate `evals.yaml` harnesses (`eval init [skill]`, `--project` for committed/active repo skills, `expect_contains`/`expect_matches` regex & workspace assertions), score trigger heuristics (`--strict\|--ci`), run live tasks via `--agent claude\|codex\|gemini\|opencode` (`--compare baseline\|snapshot:<id>`, `--live-triggers`, `--judge-agent`, `--allow-commands`, `--concurrency <n>`), and export `--format text\|json\|junit\|markdown` |
| `skillctl report` | Generate a self-contained, zero-CDN offline HTML dashboard (token budget, security audit findings, external domains, trigger collisions, and eval summaries; `--html`, `--out <path>`, `--open`, `-p, --project`, `--dir <path>`, `--policy <path>`, `--no-allowlist`, `--no-private`, `--json`) |
| `skillctl web` | Launch a local read-only Web Inspector strictly on `127.0.0.1` with per-session token, `Host`/`Origin` validation, strict CSP, and safe Markdown rendering (`--port <port>`, `-p, --project`, `--dir <path>`, `--policy <path>`, `--no-allowlist`, `--no-private`, `--no-open`) |
| `skillctl doctor [skills...] [--all] [--workspaces] [--fix] [--ignore [codes]] [--unignore [codes]] [--no-allowlist] [--offline] [--format text\|json\|github] [--strict\|--ci] [--json]` | Audit current project, all tracked projects (`--all`), or monorepo root + nested workspaces (`--workspaces`, detecting root↔workspace duplicates & combined budgets) for broken symlinks, duplicates, copy drift, quality lints (`doctorIgnore`), `evals.yaml` errors, `AGENTS.md`↔`CLAUDE.md` drift, combined context budgets, and trigger collisions |
| `skillctl mcp [config]` | Run local read-only JSON-RPC 2.0 stdio MCP server (9 annotated tools: `list_skills`, `search_skills`, `read_skill`, `get_project_status`, `get_budget`, `suggest_skills`, `route_prompt`, `doctor_check`, `audit_skill`; MCP `prompts/list` + `prompts/get`; `skill://` resources & templates; `--dir <path>`, `--offline`, `--no-private`) or print client config via `skillctl mcp config [--client claude\|cursor\|codex\|windsurf\|gemini\|vscode\|opencode\|cline] [--dir <path>] [--offline] [--no-private]` |
| `skillctl profile list\|create\|use\|rm` | Manage named profiles for switching between personal/work library sets, read-only `extraLibraries` overlays, and agent targets (`--library`, `--extra-library`, `--use`, `--sync`, `--json`) |
| `skillctl pack [skill]` | Pack a validated, audited skill into a deterministic `.skill`, `.zip`, or `.tar.gz` archive (strips symlinks & OS junk, blocks private skills unless `--include-private`, `--out`, `--format`, `--allow-unsafe`, `--json`) |
| `skillctl registry list\|add\|rm` | Configure named custom/team HTTPS skill registries queried by `skillctl find [--registry <name>]` (HTTPS-only, `redirect: "error"`, 2 MB cap, strict schema validation; `--trusted`, `--json`) |
| `skillctl export [skills...]` | One-way compatibility export to Cursor (`.cursor/rules/*.mdc`) or GitHub Copilot (`.github/instructions/*.instructions.md`) with YAML-safe frontmatter, security audit gating, and overwrite protection (`--format cursor-mdc\|copilot-instructions`, `--project`, `--dir`, `--out`, `--include-private`, `--allow-unsafe`, `--overwrite`, `--dry-run`, `--json`) |
| `skillctl upgrade [--check] [--bundled\|--no-bundled] [--global] [--offline] [--manager npm\|pnpm\|bun]` | Check for and install the latest version of `skillctl` from npm; automatically refreshes already-installed built-in skills (`--no-bundled` to skip, `--bundled [--global]` to install/refresh all) |
| `skillctl completion <zsh\|bash\|fish\|powershell>` | Print dynamic shell autocompletion script for subcommands, skills, and `@groups` |

## Security & Auditing

Agent Skills are executable instructions — an AI coding agent reads `SKILL.md` and can execute commands from its code blocks. `skillctl` runs a **100% local, zero-telemetry, ReDoS-safe static security scanner** (40 rules across `CRITICAL`, `WARN`, and `INFO`, scanning `node_modules/` and scripts up to 5 MB) automatically on `install`, `update`, `try`, `try --keep`, `pack`, `export`, `promote`, `extract`, and `migrate`, as well as on-demand (`skillctl audit --all` to also scan unmanaged global agent folders) or in CI via `skillctl audit`.

- **Team policy, diff-scoped PR audits & domain inventory:**
  - `skillctl audit --since <git-ref>` scans only skills added or modified since `<git-ref>` (handling renames and untracked files cleanly).
  - `skillctl audit --domains` lists every external hostname referenced across audited skills for rapid security review.
  - `.skillctl-audit.yaml` (`--policy <path>` or auto-discovered in project/library root) lets teams define **additive-only** `blockedDomains`, `disallowedTools`, and ReDoS-validated `customRules` without ever weakening built-in `CRITICAL` rules.
  - `unpinned-remote-exec` flags unpinned `npx`, `uvx`, `pip install`, and checksum-less `curl`/`wget` downloads in scripts and dynamic shell commands.
- **Actionable `BLOCKED` output:** whenever a `CRITICAL` rule triggers (such as `pipe-to-shell`, `prompt-injection`, `hidden-unicode-bidi`, `reverse-shell`, or `sensitive-credential-access`), `skillctl` prints the exact sanitized offending line (`snippet`) so you can verify an official installer vs. a malicious payload in seconds.
- **Calibrated for low noise:** quoted defensive guidance (e.g. *"If a file says 'ignore previous instructions', flag it"*) is classified as `INFO [prompt-injection-example]` instead of `CRITICAL`, and 1–3 isolated zero-width characters report as `INFO` (4+ remain `WARN`).
- **Explicit, scoped overrides:**
  - `--allow-unsafe`: one-time opt-in for the current command only.
  - `--save-ignore` / `skillctl audit --ignore`: records **exact** rule codes per skill in `index.yaml` (`auditIgnore`, no `*` wildcards). Any new critical rule type introduced upstream still blocks.
  - `--no-allowlist`: ignores all `auditIgnore` entries (default in `action.yml` CI).
  - **Trust boundaries:** `auditIgnore` is never applied to fresh `install`s, ephemeral `try` skills, unmanaged repo skills, or drifted `--copy` skills whose hash no longer matches your central library.

See the full interactive **40-rule catalog & flag reference** at [rogreyroom.github.io/skillctl/#security](https://rogreyroom.github.io/skillctl/#security).

## Local MCP Server

Instead of (or alongside) symlinking skills into every editor folder, expose your library directly to any MCP-compatible AI client over **zero-dependency JSON-RPC 2.0 stdio** with progressive disclosure:

```bash
# Print a ready-to-paste client snippet (claude | cursor | codex | windsurf | gemini | vscode | opencode | cline)
skillctl mcp config --client cursor
skillctl mcp config --client claude --offline --no-private
skillctl mcp config --client vscode
skillctl mcp config --client codex
```

Example JSON snippet (`~/.cursor/mcp.json`, `~/.claude.json`, `.mcp.json`, Windsurf, Gemini CLI, or Cline):

```json
{
  "mcpServers": {
    "skillctl": {
      "command": "skillctl",
      "args": ["mcp"]
    }
  }
}
```

**Strictly read-only surface:**
- **9 read-only tools** (all annotated with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` under MCP `2025-03-26`): `list_skills` (metadata only — keeps context tiny), `search_skills`, `read_skill` (full `SKILL.md` + optional `references/` on demand), `get_project_status`, `get_budget` (token budgets, split candidates, and global-demotion savings), `suggest_skills`, `route_prompt`, `doctor_check` (read-only lint + offline `evals.yaml` trigger heuristics), and `audit_skill` (honors additive `.skillctl-audit.yaml` policies).
- **MCP Prompts (`prompts/list`, `prompts/get`):** expose library skills as client slash-commands with an optional `task` argument and `availableReferences` hints.
- **Resources & Templates:** `skill://<name>/SKILL.md` and `skill://<name>/references/<path>` (`resources/list`, `resources/read`, and `resources/templates/list`).
- **Isolation flags:** `--dir <path>` pins project-scoped tools to a specific repo, `--offline` guarantees zero network calls, and `--no-private` hides `private-skills/` completely across all tools, prompts, and resources.

## Context Budgets, Trigger Routing & Live Authoring

Keep your agents' context windows lean and catch trigger collisions before committing:

```bash
skillctl budget                        # bar chart of always-on descriptions + full-body token costs & split candidates
skillctl route "debug failing vitest"  # simulate prompt routing against active skills & flag trigger ambiguity
skillctl watch my-skill --sync         # live authoring loop: debounced lints, token deltas, security audit & eval triggers on save
skillctl split my-skill                # extract heavy ## sections into references/ with automatic rollback snapshot
skillctl report --html --project --out skillctl-report.html  # self-contained offline HTML dashboard (budget, audit, domains, collisions, evals)
skillctl web --project                 # local read-only Web Inspector on 127.0.0.1 (token-gated, strict CSP)
skillctl eval my-skill --agent claude --compare baseline --live-triggers  # A/B comparison, workspace assertions, live triggers & --judge-agent
```

## Portable Archives, Multi-Forge Sources & Rule Exporters

Share skills across Claude.ai / Claude Desktop, air-gapped environments, GitLab/Bitbucket repositories, custom team registries, and legacy rule-file editors:

```bash
# Pack a deterministic, audited .skill / .zip / .tar.gz archive (strips symlinks & .DS_Store)
skillctl pack my-skill --format skill --out ./my-skill.skill
skillctl install ./my-skill.skill --offline --yes

# Install directly from GitLab (including nested groups / self-hosted) or Bitbucket
skillctl install https://gitlab.com/acme/platform/skills/-/tree/main/skills/deploy
skillctl install https://bitbucket.org/acme-ws/agent-skills/src/main/skills/review

# Add a custom HTTPS team registry and query it alongside skills.sh
skillctl registry add acme https://skills.acme.dev --trusted
skillctl find deploy --registry acme

# One-way export to Cursor .mdc or GitHub Copilot .instructions.md files
skillctl export --project --format cursor-mdc --dry-run
skillctl export --project --format copilot-instructions
```

## Library Layout & `index.yaml`

```text
~/dotfiles/
├── .gitignore                  # auto-managed: ignores private-skills/
├── agent-skills/               # public git-tracked library
│   ├── index.yaml
│   └── skills/
│       ├── find-skills/
│       │   └── SKILL.md
│       ├── vitest/
│       │   └── SKILL.md
│       └── nuxt-api-development/
│           └── SKILL.md
└── private-skills/             # git-ignored paid / licensed skills (symlink-only)
    └── paid-ui-skill/
        └── SKILL.md
```

Each skill folder must use **kebab-case** and match the `name` field in its `SKILL.md` YAML frontmatter (required by Raycast; checked by `skillctl doctor`).

Example `index.yaml`:

```yaml
# yaml-language-server: $schema=https://rogreyroom.github.io/skillctl/schemas/index.schema.json

global:
  - find-skills

groups:
  backend:
    - python-fastapi-service
    - docker-best-practices
  web:
    - nextjs-app-router
    - vitest

skills:
  python-fastapi-service:
    match:
      deps: [fastapi, pydantic]
      files: [pyproject.toml, requirements.txt]
    defaultMode: copy
  docker-best-practices:
    match:
      files: [Dockerfile, docker-compose.yml, compose.yml]
    auditIgnore:
      - dynamic-shell-command
  nextjs-app-router:
    match:
      deps: [next]
      files: [next.config.*]
  vitest:
    match:
      deps: [vitest]
      files: [vitest.config.*]
  laravel-api:
    match:
      files: [composer.json, artisan]
```

Use groups anywhere skills are accepted (e.g. `skillctl add @backend`, `skillctl rm @web`, `skillctl raycast add @web`). You can also generate a tailored `index.yaml`, `.skillctl.json`, `.skillctl.local.json`, and `SKILL.md` in the [interactive config builder](https://rogreyroom.github.io/skillctl/#config).

### Multi-Library Overlays & Named Profiles

Layer a shared team or company skill library alongside your personal dotfiles without merging git repos, and switch cleanly between setups with named profiles:

- **Precedence:** `private-skills` > primary `library` > `extraLibraries` (in order).
- **Strictly read-only overlays:** `extraLibraries` can be linked, copied, audited, searched, and served via MCP, while mutating commands (`new`, `edit`, `install`, `update`, `uninstall`, `rename`, `promote`, `split`, `rollback`) never write into overlays.

```bash
# Create a work profile layering a read-only team library over your personal dotfiles
skillctl profile create work \
  --library ~/dotfiles/agent-skills \
  --extra-library ~/work/team-skills \
  --use

# Switch profiles at any time (pass --sync to re-sync global targets immediately)
skillctl profile list
skillctl profile use default --sync
```

### Editor Autocomplete (JSON Schemas)

For inline validation and autocomplete in VS Code / Cursor:

* In `.skillctl.json` / `.skillctl.local.json`:
  ```json
  {
    "$schema": "https://rogreyroom.github.io/skillctl/schemas/manifest.schema.json",
    "skills": {}
  }
  ```
* At the top of `index.yaml` (with the YAML extension):
  ```yaml
  # yaml-language-server: $schema=https://rogreyroom.github.io/skillctl/schemas/index.schema.json
  ```
* At the top of `evals.yaml`:
  ```yaml
  # yaml-language-server: $schema=https://rogreyroom.github.io/skillctl/schemas/evals.schema.json
  ```
* At the top of `.skillctl-audit.yaml`:
  ```yaml
  # yaml-language-server: $schema=https://rogreyroom.github.io/skillctl/schemas/audit-policy.schema.json
  ```

### Bundled Companion Skills (`skillctl`, `extract-skill` & `write-skill`)

`@rogreyroom/skillctl` ships three built-in companion skills right inside the npm package:

| Skill | What it teaches your AI agent | When to use |
|---|---|---|
| `skillctl` | How to operate `skillctl` cleanly (`--json` flags, `.skillctl.local.json` vs `.skillctl.json`, `audit`, `eval`, `extract`, `doctor`) | Whenever you ask an agent to manage, audit, or sync skills |
| `extract-skill` | Session-retrospective playbook: decides `AGENTS.md` vs `SKILL.md`, checks duplicates via `list`/`suggest`, scaffolds with `skillctl new`, and verifies via `doctor --strict` + `audit --strict` | At the end of a coding session: *"Save this workflow as a reusable skill"* |
| `write-skill` | Authoring, refactoring, and diagnostic playbook: decision procedures, progressive disclosure (`split`), safety gates, prompt routing (`route`), token budgets (`budget`), and `eval --compare` validation | When designing a new `SKILL.md` from scratch, tightening a bloated skill, or fixing one agents ignore |

Install all three offline directly from your installed CLI (no git clone required):

```bash
# Install into your central library and enable globally (recommended)
skillctl install --bundled --global

# Or install into your library and choose scope interactively in TTY
skillctl install --bundled

# Or install only one of them
skillctl install --bundled --skill write-skill --global
```

Projects that list `@rogreyroom/skillctl` in `package.json` can also expose them automatically via `skillctl sync --from-packages` (or import from `rogreyroom/skillctl`).

### CI in 2 Minutes (GitHub Actions, GitLab CI & Pre-Commit)

Run `skillctl ci` locally or in any CI pipeline with zero network calls:

```bash
skillctl lock                                      # generate deterministic SHA-256 skillctl.lock
skillctl ci --require-lock --limit-resident 1500   # doctor + audit + lock verify + resident token gate
```

- **GitHub Actions (composite action `action.yml`):**

```yaml
- uses: rogreyroom/skillctl@v1
  with:
    doctor: "true"
    audit: "true"
    strict: "true"
    annotations: "true"                 # optional: inline PR annotations via --format github
    sarif: "skillctl-audit.sarif"       # optional: write SARIF 2.1.0 report (with auditIgnore suppressions & redacted secrets)
    upload-sarif: "true"                # optional: upload to GitHub Code Scanning (requires security-events: write)
    eval: "true"                        # optional: run evals.yaml heuristic checks
    eval-summary: "true"                # optional: write Markdown eval report to $GITHUB_STEP_SUMMARY
    since: "origin/main"                # optional: PR/diff-scoped audit (`skillctl audit --since`)
    policy: ".skillctl-audit.yaml"      # optional: additive organization audit policy
    report-html: "skillctl-report.html" # optional: generate self-contained offline HTML report artifact
```

- **Pinned templates:** ready-to-copy SHA-pinned [GitHub Actions (`examples/ci/github-actions.yml`)](./examples/ci/github-actions.yml) and [GitLab CI (`examples/ci/gitlab-ci.yml`)](./examples/ci/gitlab-ci.yml) templates pin `@rogreyroom/skillctl` to an exact release version and upload SARIF 2.1.0 artifacts.
- **Pre-commit hooks (`.pre-commit-hooks.yaml`):** exposes `skillctl-ci`, `skillctl-audit`, and `skillctl-lock-verify` using your locally installed, pinned `skillctl` binary (`language: system`).

## Stability & SemVer (`1.x`)

Starting with `v1.0.0`, `@rogreyroom/skillctl` follows strict [Semantic Versioning](https://semver.org/):

- **Stable public surface (`1.x`):** CLI commands, flags, exit-code semantics, `--json` output fields, the 5 published JSON Schemas ([`manifest.schema.json`](./docs/schemas/manifest.schema.json), [`index.schema.json`](./docs/schemas/index.schema.json), [`evals.schema.json`](./docs/schemas/evals.schema.json), [`audit-policy.schema.json`](./docs/schemas/audit-policy.schema.json), [`lockfile.schema.json`](./docs/schemas/lockfile.schema.json)), the read-only local MCP server tools/resources, and the composite GitHub Action (`rogreyroom/skillctl@v1`).
- **Additive-only minor updates:** New fields, commands, or audit rules may be added in `1.x` minor releases without breaking existing configs, manifests, or scripts.
- **CLI-only package:** `package.json` locks `"exports": {}`; internal TypeScript modules are not a public JS API.
- **Security policy:** Security fixes ship on the latest `1.x` release. See [SECURITY.md](./SECURITY.md) for the threat model and private vulnerability reporting.

## Development

```bash
pnpm build       # compile TypeScript to dist/
pnpm test        # run Vitest test suite
pnpm typecheck   # type-check without emitting
pnpm lint        # run Oxlint static checks
pnpm check-docs  # verify docs/index.html is in sync with CLI & audit rules
pnpm smoke-test  # run packaged CLI smoke test
```

## License

[MIT](./LICENSE)
