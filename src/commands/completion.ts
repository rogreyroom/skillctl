import pc from "picocolors";
import { loadConfig } from "../config.js";
import { listLibrarySkills, loadLibraryIndex } from "../library.js";
import { getPrivateLibraryPath } from "../paths.js";

const TOP_LEVEL_COMMANDS = [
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
  "suggest",
  "extract",
  "ui",
  "dashboard",
  "stats",
  "unused",
  "group",
  "global",
  "raycast",
  "hook",
  "install",
  "private",
  "library",
  "update",
  "pin",
  "unpin",
  "migrate",
  "audit",
  "eval",
  "doctor",
  "upgrade",
  "completion",
  "help",
];

export async function runInternalCompleteCommand(
  kind: string,
): Promise<void> {
  try {
    const config = await loadConfig();
    const index = await loadLibraryIndex(config.libraryPath);
    const skills = await listLibrarySkills(
      config.libraryPath,
      getPrivateLibraryPath(config),
    );
    const skillNames = skills.map((s) => s.name);
    const groupNames = Object.keys(index.groups ?? {}).map((g) => `@${g}`);

    if (kind === "skills") {
      for (const name of skillNames) console.log(name);
      return;
    }
    if (kind === "groups") {
      for (const g of Object.keys(index.groups ?? {})) console.log(g);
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
    'new:Scaffold a new kebab-case skill in the library'
    'edit:Open a skill SKILL.md in $EDITOR and validate'
    'search:Search library skills by keyword or @group (or --remote)'
    'find:Search public skills.sh registry for community Agent Skills'
    'try:Try a remote or local skill temporarily in this project'
    'info:Show details and usage for a skill'
    'suggest:Analyze project for stack gaps, bloated docs, MCP recipes, and match rules'
    'extract:Extract a bloated section from CLAUDE.md or AGENTS.md into a skill'
    'ui:Open interactive terminal dashboard for skills and token budgets'
    'dashboard:Alias for ui (interactive terminal dashboard)'
    'stats:Show library usage analytics, unused skills, and global recommendations'
    'unused:List unused skills in your library'
    'group:Manage @group skill bundles in index.yaml'
    'global:Manage global skills'
    'raycast:Manage Raycast bridge (~/.config/raycast/skills)'
    'hook:Manage git post-checkout / post-merge sync hooks'
    'install:Install skill(s) from GitHub, npm installer, or local folder'
    'private:Manage private/licensed skills in private-skills/'
    'library:Manage git-backed library (sync, export-plugin)'
    'update:Update installed skill(s) from upstream source'
    'pin:Pin library skill(s) so update skips them'
    'unpin:Unpin library skill(s) so update tracks upstream again'
    'migrate:Import existing skills from agent folders'
    'audit:Scan skills for prompt injection, hidden Unicode, and unsafe shell patterns'
    'eval:Validate evals.yaml harnesses and run trigger/agent evaluations'
    'doctor:Check and fix broken links, duplicates, collisions, and drift'
    'upgrade:Check for and install the latest version of skillctl'
    'completion:Output shell completion script (zsh, bash, fish, powershell)'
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
      _describe 'skill or @group' targets
      ;;
    edit|info|update|diff|promote|audit|pin|unpin)
      local -a skills
      skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
      _describe 'skill' skills
      ;;
    eval)
      if (( CURRENT == 3 )); then
        local -a eval_args
        eval_args=(init \${(f)"$(skillctl __complete skills 2>/dev/null)"})
        _describe 'subcommand or skill' eval_args
      else
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        _describe 'skill' skills
      fi
      ;;
    global)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list add rm sync
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        local -a targets
        targets=(\${(f)"$(skillctl __complete targets 2>/dev/null)"})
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
        _values 'subcommand' list add rm
      elif [[ "\${words[3]}" == "add" || "\${words[3]}" == "rm" ]]; then
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        _describe 'skill' skills
      fi
      ;;
    library)
      if (( CURRENT == 3 )); then
        _values 'subcommand' sync export-plugin
      fi
      ;;
    group)
      if (( CURRENT == 3 )); then
        _values 'subcommand' list add rm
      elif (( CURRENT == 4 )); then
        local -a groups
        groups=(\${(f)"$(skillctl __complete groups 2>/dev/null)"})
        _describe 'group' groups
      else
        local -a skills
        skills=(\${(f)"$(skillctl __complete skills 2>/dev/null)"})
        _describe 'skill' skills
      fi
      ;;
    completion)
      _values 'shell' zsh bash fish powershell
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

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${TOP_LEVEL_COMMANDS.join(" ")}" -- "$cur") )
    return 0
  fi

  case "$cmd" in
    add|rm)
      local targets
      targets="$(skillctl __complete targets 2>/dev/null)"
      COMPREPLY=( $(compgen -W "$targets" -- "$cur") )
      ;;
    edit|info|update|diff|promote|audit|pin|unpin)
      local skills
      skills="$(skillctl __complete skills 2>/dev/null)"
      COMPREPLY=( $(compgen -W "$skills" -- "$cur") )
      ;;
    eval)
      local skills
      skills="$(skillctl __complete skills 2>/dev/null)"
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "init $skills" -- "$cur") )
      else
        COMPREPLY=( $(compgen -W "$skills" -- "$cur") )
      fi
      ;;
    global)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "list add rm sync" -- "$cur") )
      else
        local targets
        targets="$(skillctl __complete targets 2>/dev/null)"
        COMPREPLY=( $(compgen -W "$targets" -- "$cur") )
      fi
      ;;
    raycast)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "use clear add rm status hook" -- "$cur") )
      elif [[ "\${COMP_WORDS[2]}" == "hook" ]]; then
        COMPREPLY=( $(compgen -W "zsh bash fish" -- "$cur") )
      else
        local targets
        targets="$(skillctl __complete targets 2>/dev/null)"
        COMPREPLY=( $(compgen -W "$targets" -- "$cur") )
      fi
      ;;
    hook)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "install uninstall status" -- "$cur") )
      fi
      ;;
    private)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "list add rm" -- "$cur") )
      else
        local skills
        skills="$(skillctl __complete skills 2>/dev/null)"
        COMPREPLY=( $(compgen -W "$skills" -- "$cur") )
      fi
      ;;
    library)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "sync export-plugin" -- "$cur") )
      fi
      ;;
    group)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "list add rm" -- "$cur") )
      elif [[ \${COMP_CWORD} -eq 3 ]]; then
        local groups
        groups="$(skillctl __complete groups 2>/dev/null)"
        COMPREPLY=( $(compgen -W "$groups" -- "$cur") )
      else
        local skills
        skills="$(skillctl __complete skills 2>/dev/null)"
        COMPREPLY=( $(compgen -W "$skills" -- "$cur") )
      fi
      ;;
    completion)
      COMPREPLY=( $(compgen -W "zsh bash fish powershell" -- "$cur") )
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
complete -c skillctl -n "__fish_seen_subcommand_from add rm" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from edit info update diff promote audit pin unpin" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from eval; and not __fish_seen_subcommand_from init" -a "init (skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from init" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from global; and not __fish_seen_subcommand_from list add rm sync" -a "list add rm sync"
complete -c skillctl -n "__fish_seen_subcommand_from global; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and not __fish_seen_subcommand_from use clear add rm status hook" -a "use clear add rm status hook"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and __fish_seen_subcommand_from hook" -a "zsh bash fish"
complete -c skillctl -n "__fish_seen_subcommand_from raycast; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete targets 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from hook; and not __fish_seen_subcommand_from install uninstall status" -a "install uninstall status"
complete -c skillctl -n "__fish_seen_subcommand_from private; and not __fish_seen_subcommand_from list add rm" -a "list add rm"
complete -c skillctl -n "__fish_seen_subcommand_from private; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete skills 2>/dev/null)"
complete -c skillctl -n "__fish_seen_subcommand_from library; and not __fish_seen_subcommand_from sync export-plugin" -a "sync export-plugin"
complete -c skillctl -n "__fish_seen_subcommand_from group; and not __fish_seen_subcommand_from list add rm" -a "list add rm"
complete -c skillctl -n "__fish_seen_subcommand_from group; and __fish_seen_subcommand_from add rm" -a "(skillctl __complete groups 2>/dev/null) (skillctl __complete skills 2>/dev/null)"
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
    switch ($sub) {
      'add'        { $candidates = @(skillctl __complete targets 2>$null) }
      'rm'         { $candidates = @(skillctl __complete targets 2>$null) }
      'edit'       { $candidates = @(skillctl __complete skills 2>$null) }
      'info'       { $candidates = @(skillctl __complete skills 2>$null) }
      'update'     { $candidates = @(skillctl __complete skills 2>$null) }
      'diff'       { $candidates = @(skillctl __complete skills 2>$null) }
      'promote'    { $candidates = @(skillctl __complete skills 2>$null) }
      'audit'      { $candidates = @(skillctl __complete skills 2>$null) }
      'pin'        { $candidates = @(skillctl __complete skills 2>$null) }
      'unpin'      { $candidates = @(skillctl __complete skills 2>$null) }
      'eval'       { $candidates = if ($tokens.Count -le 3) { @('init') + @(skillctl __complete skills 2>$null) } else { @(skillctl __complete skills 2>$null) } }
      'global'     { $candidates = if ($tokens.Count -le 3) { @('list','add','rm','sync') } else { @(skillctl __complete targets 2>$null) } }
      'raycast'    { $candidates = if ($tokens.Count -le 3) { @('use','clear','add','rm','status','hook') } elseif ($tokens[2] -eq 'hook') { @('zsh','bash','fish') } else { @(skillctl __complete targets 2>$null) } }
      'hook'       { $candidates = @('install','uninstall','status') }
      'group'      { $candidates = if ($tokens.Count -le 3) { @('list','add','rm') } else { @(skillctl __complete groups 2>$null) + @(skillctl __complete skills 2>$null) } }
      'private'    { $candidates = if ($tokens.Count -le 3) { @('list','add','rm') } else { @(skillctl __complete skills 2>$null) } }
      'library'    { $candidates = @('sync','export-plugin') }
      'completion' { $candidates = @('zsh','bash','fish','powershell') }
      default      { $candidates = @() }
    }
  }

  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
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
        `Unsupported shell "${shell}". Supported shells: zsh, bash, fish, powershell.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(script);
}
