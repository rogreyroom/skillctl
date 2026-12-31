import pc from "picocolors";
import { loadConfig } from "../config.js";
import { isValidSkillName, listLibrarySkills, loadLibraryIndex } from "../library.js";
import { getPrivateLibraryPath, isSafeSkillSegment } from "../paths.js";
import { sanitizeTerminalText } from "../ui.js";

const SAFE_COMPLETION_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const TOP_LEVEL_COMMANDS = [
  "setup",
  "status",
  "init",
  "add",
  "rm",
  "sync",
  "prune",
  "diff",
  "promote",
  "list",
  "ls",
  "new",
  "edit",
  "search",
  "find",
  "try",
  "info",
  "budget",
  "route",
  "suggest",
  "extract",
  "split",
  "ui",
  "dashboard",
  "watch",
  "stats",
  "unused",
  "group",
  "global",
  "raycast",
  "hook",
  "install",
  "uninstall",
  "rename",
  "rollback",
  "private",
  "library",
  "update",
  "outdated",
  "pin",
  "unpin",
  "migrate",
  "audit",
  "eval",
  "report",
  "web",
  "doctor",
  "mcp",
  "profile",
  "pack",
  "registry",
  "export",
  "lock",
  "ci",
  "upgrade",
  "completion",
  "help",
] as const;

function isSafeCompletionItem(value: string): boolean {
  return isSafeSkillSegment(value) && SAFE_COMPLETION_TOKEN_RE.test(value);
}

export async function runInternalCompleteCommand(kind: string): Promise<void> {
  try {
    const config = await loadConfig();
    const index = await loadLibraryIndex(config.libraryPath);
    const skills = await listLibrarySkills(
      config.libraryPath,
      getPrivateLibraryPath(config),
      config.extraLibraries,
    );
    const skillNames = skills.map((s) => s.name).filter((name) => isSafeCompletionItem(name));
    const safeGroupKeys = Object.keys(index.groups ?? {}).filter(
      (g) => isValidSkillName(g) && isSafeCompletionItem(g),
    );
    const groupNames = safeGroupKeys.map((g) => `@${g}`);

    if (kind === "skills") {
      for (const name of skillNames) console.log(name);
      return;
    }
    if (kind === "groups") {
      for (const g of safeGroupKeys) console.log(g);
      return;
    }
    if (kind === "targets") {
      for (const g of groupNames) console.log(g);
      for (const name of skillNames) console.log(name);
      return;
    }
  } catch {
    // Never break shell completion on errors
  }
}

export function generateCompletionScript(shell: string): string | null {
  const normalized = shell.toLowerCase();

  if (normalized === "zsh") {
    return `#compdef skillctl
# Add to ~/.zshrc:  eval "$(skillctl completion zsh)"

_skillctl() {
  local -a commands
  commands=(
    'setup:Configure central library path and agent targets'
    'status:Show library, targets, project counts, and Raycast state'
    'init:Detect project stack and sync matching skills'
    'add:Add skill(s) or @group to the current project'
    'rm:Remove skill(s) or @group from the current project'
    'sync:Rebuild project skill symlinks/copies'
    'prune:Remove deleted project directories from trackedProjects'
    'diff:Compare copied (--copy) project skills against your library'
    'promote:Push improvements from copied project skills back to library'
    'list:List library skills or project skills (-p)'
    'ls:Alias for list'
    'new:Scaffold a new kebab-case skill in the library'
    'edit:Open a skill SKILL.md in $EDITOR and validate'
    'search:Search library skills by keyword or @group (or --remote)'
    'find:Search public skills.sh registry for community Agent Skills'
    'try:Try a remote or local skill temporarily in this project'
    'info:Show details and usage for a skill'
    'budget:Visualize always-on description and full-body token budgets'
    'route:Simulate prompt routing against active global and project skills'
    'suggest:Analyze project for stack gaps, bloated docs, MCP recipes, and match rules'
    'extract:Extract a bloated section from CLAUDE.md or AGENTS.md into a skill'
    'split:Move heavy ## sections from SKILL.md into references/'
    'ui:Open interactive terminal dashboard for skills and token budgets'
    'dashboard:Alias for ui (interactive terminal dashboard)'
    'watch:Watch a library skill live on save (lint, tokens, audit, evals, --sync)'
    'stats:Show library usage analytics, unused skills, and global recommendations'
    'unused:List unused skills in your library'
    'group:Manage @group skill bundles in index.yaml'
    'global:Manage global skills'
    'raycast:Manage Raycast bridge (~/.config/raycast/skills)'
    'hook:Manage git post-checkout / post-merge sync hooks'
    'install:Install skill(s) from GitHub, npm installer, or local folder'
    'uninstall:Remove skill(s) from your central library and clean metadata'
    'rename:Rename a library skill and update index, groups, globals, and tracked projects'
    'rollback:List or restore pre-mutation skill snapshots'
    'private:Manage private/licensed skills in private-skills/'
    'library:Manage git-backed library (sync, export-plugin, rm)'
    'update:Update installed skill(s) from upstream source'
    'outdated:Check tracked upstream skills for newer commits via git ls-remote'
    'pin:Pin library skill(s) so update skips them'
    'unpin:Unpin library skill(s) so update tracks upstream again'
    'migrate:Import existing skills from agent folders'
    'audit:Scan skills for prompt injection, hidden Unicode, and unsafe shell patterns'
    'eval:Validate evals.yaml harnesses and run trigger/agent evaluations'
    'report:Generate a self-contained offline HTML report (budget, audit, domains, collisions, evals)'
    'web:Launch local read-only Web Inspector on 127.0.0.1'
    'doctor:Check and fix broken links, duplicates, collisions, and drift'
    'mcp:Run local read-only stdio MCP server or print client config'
    'profile:Manage named profiles (library sets, overlays, and agent targets)'
    'pack:Pack a validated skill into a deterministic .skill, .zip, or .tar.gz archive'
    'registry:Manage named custom/team skill registries for find'
    'export:One-way export of skills to Cursor .mdc or GitHub Copilot instructions'
    'lock:Generate or verify deterministic SHA-256 skillctl.lock integrity hashes'
    'ci:Run unified offline CI checks (doctor, audit, lock verify, budget)'
    'upgrade:Check for and install the latest version of skillctl'
    'completion:Output shell completion script (zsh, bash, fish, powershell)'
    'help:Display help for command'
  )

  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi

  local cmd="\${words[2]}"
  case "$cmd" in
    add|rm)
      local -a targets
      targets=(\${(f)"$(skillctl __complete targets 2>/dev/null)"})
      targets=(\${targets//:/\\\\:})
      _describe 'skill or @group' targets
      ;;
    edit|info|update|diff|promote|audit|doctor|pin|unpin|uninstall|rollback|split|watch|pack|export)
      local -a skills
      skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
      skills=(\${skills//:/\\\\:})
      _describe 'skill' skills
      ;;
    rename)
      if (( CURRENT == 3 )); then
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        skills=(\${skills//:/\\\\:})
        _describe 'skill' skills
      fi
      ;;
    eval)
      if (( CURRENT == 3 )); then
        local -a eval_args
        eval_args=(init \${(f)"$(skillctl __complete skills 2>/dev/null)"})
        eval_args=(\${eval_args//:/\\\\:})
        _describe 'subcommand or skill' eval_args
      else
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        skills=(\${skills//:/\\\\:})
        _describe 'skill' skills
      fi
      ;;
    global)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list ls add rm sync
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        local -a targets
        targets=(\${(f)"$(skillctl __complete targets 2>/dev/null)"})
        targets=(\${targets//:/\\\\:})
        _describe 'skill or @group' targets
      fi
      ;;
    raycast)
      if (( CURRENT == 3 )); then
        _values 'subcommand' use clear add rm status hook
      elif [[ "\${words[3]}" == "hook" ]]; then
        _values 'shell' zsh bash fish
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        local -a targets
        targets=(\${(f)"$(skillctl __complete targets 2>/dev/null)"})
        targets=(\${targets//:/\\\\:})
        _describe 'skill or @group' targets
      fi
      ;;
    hook)
      if (( CURRENT == 3 )); then
        _values 'subcommand' install uninstall status
      fi
      ;;
    private)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list ls add rm
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        skills=(\${skills//:/\\\\:})
        _describe 'skill' skills
      fi
      ;;
    library)
      if (( CURRENT == 3 )); then
        _values 'subcommand' sync export-plugin rm
      elif [[ "\${words[3]}" == "rm" ]]; then
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        skills=(\${skills//:/\\\\:})
        _describe 'skill' skills
      fi
      ;;
    group)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list ls add rm match
      elif [[ "\${words[3]}" == "match" ]]; then
        if (( CURRENT == 4 )); then
          local -a groups
          groups=(\${(f)"$(skillctl __complete groups 2>/dev/null)"})
          groups=(\${groups//:/\\\\:})
          _describe 'group' groups
        fi
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        if (( CURRENT == 4 )); then
          local -a groups
          groups=(\${(f)"$(skillctl __complete groups 2>/dev/null)"})
          groups=(\${groups//:/\\\\:})
          _describe 'group' groups
        else
          local -a skills
          skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
          skills=(\${skills//:/\\\\:})
          _describe 'skill' skills
        fi
      fi
      ;;
    completion)
      _values 'shell' zsh bash fish powershell
      ;;
    mcp)
      if (( CURRENT == 3 )); then
        _values 'subcommand' config
      elif [[ "\${words[CURRENT-1]}" == "--client" ]]; then
        _values 'client' claude cursor codex windsurf gemini vscode opencode cline
      fi
      ;;
    profile)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list ls create use rm
      fi
      ;;
    registry)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list ls add rm
      fi
      ;;
    lock)
      if (( CURRENT == 3 )); then
        _values 'subcommand' verify
      fi
      ;;
  esac
}

compdef _skillctl skillctl
`;
  }

  if (normalized === "bash") {
    return `# Add to ~/.bashrc:  eval "$(skillctl completion bash)"

_skillctl_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local cmd="\${COMP_WORDS[1]}"
  local sub="\${COMP_WORDS[2]}"
  local _line

  _skillctl_set_compreply() {
    COMPREPLY=()
    while IFS= read -r _line; do
      COMPREPLY+=("$_line")
    done < <(compgen -W "$1" -- "$cur")
  }

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    _skillctl_set_compreply "${TOP_LEVEL_COMMANDS.join(" ")}"
    return 0
  fi

  case "$cmd" in
    add|rm)
      local targets
      targets="$(skillctl __complete targets 2>/dev/null)"
      _skillctl_set_compreply "$targets"
      ;;
    edit|info|update|diff|promote|audit|doctor|pin|unpin|uninstall|rollback|split|watch|pack|export)
      local skills
      skills="$(skillctl __complete skills 2>/dev/null)"
      _skillctl_set_compreply "$skills"
      ;;
    rename)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        local skills
        skills="$(skillctl __complete skills 2>/dev/null)"
        _skillctl_set_compreply "$skills"
      fi
      ;;
    eval)
      local skills
      skills="$(skillctl __complete skills 2>/dev/null)"
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "init $skills"
      else
        _skillctl_set_compreply "$skills"
      fi
      ;;
    global)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "list ls add rm sync"
      elif [[ "$sub" == "add" || "$sub" == "rm" ]]; then
        local targets
        targets="$(skillctl __complete targets 2>/dev/null)"
        _skillctl_set_compreply "$targets"
      fi
      ;;
    raycast)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "use clear add rm status hook"
      elif [[ "$sub" == "hook" ]]; then
        _skillctl_set_compreply "zsh bash fish"
      elif [[ "$sub" == "add" || "$sub" == "rm" ]]; then
        local targets
        targets="$(skillctl __complete targets 2>/dev/null)"
        _skillctl_set_compreply "$targets"
      fi
      ;;
    hook)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "install uninstall status"
      fi
      ;;
    private)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "list ls add rm"
      elif [[ "$sub" == "add" || "$sub" == "rm" ]]; then
        local skills
        skills="$(skillctl __complete skills 2>/dev/null)"
        _skillctl_set_compreply "$skills"
      fi
      ;;
    library)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "sync export-plugin rm"
      elif [[ "$sub" == "rm" ]]; then
        local skills
        skills="$(skillctl __complete skills 2>/dev/null)"
        _skillctl_set_compreply "$skills"
      fi
      ;;
    group)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "list ls add rm match"
      elif [[ "$sub" == "match" ]]; then
        if [[ \${COMP_CWORD} -eq 3 ]]; then
          local groups
          groups="$(skillctl __complete groups 2>/dev/null)"
          _skillctl_set_compreply "$groups"
        fi
      elif [[ "$sub" == "add" || "$sub" == "rm" ]]; then
        if [[ \${COMP_CWORD} -eq 3 ]]; then
          local groups
          groups="$(skillctl __complete groups 2>/dev/null)"
          _skillctl_set_compreply "$groups"
        else
          local skills
          skills="$(skillctl __complete skills 2>/dev/null)"
          _skillctl_set_compreply "$skills"
        fi
      fi
      ;;
    completion)
      _skillctl_set_compreply "zsh bash fish powershell"
      ;;
    mcp)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "config"
      elif [[ "\${COMP_WORDS[COMP_CWORD-1]}" == "--client" ]]; then
        _skillctl_set_compreply "claude cursor codex windsurf gemini vscode opencode cline"
      fi
      ;;
    profile)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "list ls create use rm"
      fi
      ;;
    registry)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "list ls add rm"
      fi
      ;;
    lock)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        _skillctl_set_compreply "verify"
      fi
      ;;
  esac
}

complete -F _skillctl_completions skillctl
`;
  }

  if (normalized === "fish") {
    return `# Add to ~/.config/fish/config.fish:  skillctl completion fish | source

complete -c skillctl -f
complete -c skillctl -n "__fish_use_subcommand" -a "${TOP_LEVEL_COMMANDS.join(" ")}"
complete -c skillctl -n "__fish_seen_subcommand_from add rm; and not __fish_seen_subcommand_from global raycast private group library" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from edit info update diff promote audit doctor pin unpin rollback split watch pack export" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from rename; and test (count (commandline -opc)) -eq 2" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from uninstall; and not __fish_seen_subcommand_from hook" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from eval; and not __fish_seen_subcommand_from init" -a "init (skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from init" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from global; and not __fish_seen_subcommand_from list ls add rm sync" -a "list ls add rm sync"
complete -c skillctl -n "__fish_seen_subcommand_from global; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and not __fish_seen_subcommand_from use clear add rm status hook" -a "use clear add rm status hook"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and __fish_seen_subcommand_from hook" -a "zsh bash fish"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from hook; and not __fish_seen_subcommand_from install uninstall status" -a "install uninstall status"
complete -c skillctl -n "__fish_seen_subcommand_from private; and not __fish_seen_subcommand_from list ls add rm" -a "list ls add rm"
complete -c skillctl -n "__fish_seen_subcommand_from private; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from library; and not __fish_seen_subcommand_from sync export-plugin rm" -a "sync export-plugin rm"
complete -c skillctl -n "__fish_seen_subcommand_from library; and __fish_seen_subcommand_from rm" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from group; and not __fish_seen_subcommand_from list ls add rm match" -a "list ls add rm match"
complete -c skillctl -n "__fish_seen_subcommand_from group; and __fish_seen_subcommand_from match" -a "(skillctl __complete groups 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from group; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete groups 2>/dev/null) (skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from mcp; and not __fish_seen_subcommand_from config" -a "config"
complete -c skillctl -n "__fish_seen_subcommand_from mcp; and __fish_seen_subcommand_from config" -l client -r -a "claude cursor codex windsurf gemini vscode opencode cline"
complete -c skillctl -n "__fish_seen_subcommand_from profile; and not __fish_seen_subcommand_from list ls create use rm" -a "list ls create use rm"
complete -c skillctl -n "__fish_seen_subcommand_from registry; and not __fish_seen_subcommand_from list ls add rm" -a "list ls add rm"
complete -c skillctl -n "__fish_seen_subcommand_from lock; and not __fish_seen_subcommand_from verify" -a "verify"
complete -c skillctl -n "__fish_seen_subcommand_from completion" -a "zsh bash fish powershell"
`;
  }

  if (normalized === "powershell" || normalized === "pwsh") {
    return `# Add to your PowerShell $PROFILE:
#   skillctl completion powershell | Out-String | Invoke-Expression

Register-ArgumentCompleter -Native -CommandName skillctl -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tokens = $commandAst.CommandElements | ForEach-Object { $_.Extent.Text }
  $topLevel = @(${TOP_LEVEL_COMMANDS.map((c) => `'${c}'`).join(", ")})

  if ($tokens.Count -le 2 -and $wordToComplete -ne '') {
    $candidates = $topLevel
  } elseif ($tokens.Count -eq 1) {
    $candidates = $topLevel
  } else {
    $sub = $tokens[1]
    $sub2 = if ($tokens.Count -ge 3) { $tokens[2] } else { '' }
    switch ($sub) {
      'add'        { $candidates = @(skillctl __complete targets 2>$null) }
      'rm'         { $candidates = @(skillctl __complete targets 2>$null) }
      'edit'       { $candidates = @(skillctl __complete skills 2>$null) }
      'info'       { $candidates = @(skillctl __complete skills 2>$null) }
      'update'     { $candidates = @(skillctl __complete skills 2>$null) }
      'diff'       { $candidates = @(skillctl __complete skills 2>$null) }
      'promote'    { $candidates = @(skillctl __complete skills 2>$null) }
      'audit'      { $candidates = @(skillctl __complete skills 2>$null) }
      'doctor'     { $candidates = @(skillctl __complete skills 2>$null) }
      'pin'        { $candidates = @(skillctl __complete skills 2>$null) }
      'unpin'      { $candidates = @(skillctl __complete skills 2>$null) }
      'uninstall'  { $candidates = @(skillctl __complete skills 2>$null) }
      'rollback'   { $candidates = @(skillctl __complete skills 2>$null) }
      'split'      { $candidates = @(skillctl __complete skills 2>$null) }
      'watch'      { $candidates = @(skillctl __complete skills 2>$null) }
      'pack'       { $candidates = @(skillctl __complete skills 2>$null) }
      'export'     { $candidates = @(skillctl __complete skills 2>$null) }
      'rename'     { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @(skillctl __complete skills 2>$null) } else { @() } }
      'eval'       { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('init') + @(skillctl __complete skills 2>$null) } else { @(skillctl __complete skills 2>$null) } }
      'global'     { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('list','ls','add','rm','sync') } elseif ($sub2 -in @('add','rm')) { @(skillctl __complete targets 2>$null) } else { @() } }
      'raycast'    { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('use','clear','add','rm','status','hook') } elseif ($sub2 -eq 'hook') { @('zsh','bash','fish') } elseif ($sub2 -in @('add','rm')) { @(skillctl __complete targets 2>$null) } else { @() } }
      'hook'       { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('install','uninstall','status') } else { @() } }
      'group'      { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('list','ls','add','rm','match') } elseif ($sub2 -eq 'match') { @(skillctl __complete groups 2>$null) } elseif ($sub2 -in @('add','rm')) { @(skillctl __complete groups 2>$null) + @(skillctl __complete skills 2>$null) } else { @() } }
      'private'    { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('list','ls','add','rm') } elseif ($sub2 -in @('add','rm')) { @(skillctl __complete skills 2>$null) } else { @() } }
      'library'    { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('sync','export-plugin','rm') } elseif ($sub2 -eq 'rm') { @(skillctl __complete skills 2>$null) } else { @() } }
      'mcp'        { $prev = if ($tokens.Count -ge 2) { $tokens[$tokens.Count - 1] } else { '' }; $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('config') } elseif ($prev -eq '--client' -or ($wordToComplete -ne '' -and $tokens.Count -ge 3 -and $tokens[$tokens.Count - 2] -eq '--client')) { @('claude','cursor','codex','windsurf','gemini','vscode','opencode','cline') } else { @() } }
      'profile'    { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('list','ls','create','use','rm') } else { @() } }
      'registry'   { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('list','ls','add','rm') } else { @() } }
      'lock'       { $candidates = if ($tokens.Count -le 3 -and $wordToComplete -ne '' -or $tokens.Count -eq 2) { @('verify') } else { @() } }
      'completion' { $candidates = @('zsh','bash','fish','powershell') }
      default      { $candidates = @() }
    }
  }

  $candidates | Where-Object { $_.StartsWith($wordToComplete, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
  }

  return null;
}

export async function runCompletionCommand(shell: string): Promise<void> {
  const script = generateCompletionScript(shell);
  if (!script) {
    console.error(
      pc.red(
        `Unsupported shell "${sanitizeTerminalText(shell)}". Supported shells: zsh, bash, fish, powershell.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(script);
}
