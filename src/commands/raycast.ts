import path from "node:path";
import pc from "picocolors";
import {
  loadConfig,
  loadMergedProjectManifest,
  saveConfig,
} from "../config.js";
import {
  expandSkillTargets,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import { syncRaycast } from "../linker.js";
import {
  getPrivateLibraryPath,
  getRaycastSkillsDir,
  resolveProjectDir,
} from "../paths.js";
import { renderCard, sanitizeTerminalText } from "../ui.js";

export async function runRaycastUseCommand(
  projectArg?: string,
): Promise<void> {
  const projectDir = await resolveProjectDir(projectArg);
  const { merged: manifest } = await loadMergedProjectManifest(projectDir);
  if (!manifest) {
    console.error(
      pc.red(
        `No .skillctl.json or .skillctl.local.json found in ${projectDir}. Run \`skillctl init\` there first.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  config.raycast.activeProject = projectDir;
  if (!config.trackedProjects.includes(projectDir)) {
    config.trackedProjects.push(projectDir);
  }
  await saveConfig(config);

  const result = await syncRaycast(config, index);
  console.log(
    pc.green(
      `Raycast active project set to ${path.basename(projectDir)} (${projectDir})`,
    ),
  );
  console.log(
    `  Linked in ${pc.dim(getRaycastSkillsDir())}: ${result.linked.length > 0 ? result.linked.join(", ") : pc.dim("(none)")}`,
  );
  if (result.skippedGlobal && result.skippedGlobal.length > 0) {
    console.log(
      pc.dim(
        `  Skipped (already global): ${result.skippedGlobal.join(", ")}`,
      ),
    );
  }
}

export async function runRaycastClearCommand(): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  delete config.raycast.activeProject;
  await saveConfig(config);

  const result = await syncRaycast(config, index);
  console.log(
    pc.green(
      `Cleared active Raycast project (${result.removed.length} unlinked, ${result.linked.length} pinned still active).`,
    ),
  );
}

export async function runRaycastAddCommand(
  skillNames: string[],
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const available = new Set(librarySkills.map((s) => s.name));
  const globalSet = new Set(index.global);

  const expanded = expandSkillTargets(skillNames, index);
  if (expanded.unknownGroups.length > 0) {
    console.error(
      pc.red(
        `Unknown skill group(s) in index.yaml: ${expanded.unknownGroups.join(", ")}`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const targets = expanded.resolved;

  const missing = targets.filter((n) => !available.has(n));
  if (missing.length > 0) {
    console.error(
      pc.red(`Unknown skill(s) not in library: ${missing.join(", ")}`),
    );
    process.exitCode = 1;
    return;
  }

  for (const name of targets) {
    if (globalSet.has(name)) {
      console.log(
        pc.yellow(
          `Skipping "${name}" — already global (Raycast already sees it via ~/.agents/skills).`,
        ),
      );
      continue;
    }
    if (!config.raycast.pinned.includes(name)) {
      config.raycast.pinned.push(name);
    }
  }

  await saveConfig(config);
  const result = await syncRaycast(config, index);
  console.log(
    pc.green(
      `Raycast skills synced (${result.linked.length} linked in ${getRaycastSkillsDir()}).`,
    ),
  );
}

export async function runRaycastRmCommand(skillNames: string[]): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const expanded = expandSkillTargets(skillNames, index);
  if (expanded.unknownGroups.length > 0) {
    console.error(
      pc.red(
        `Unknown skill group(s) in index.yaml: ${expanded.unknownGroups.map(sanitizeTerminalText).join(", ")}`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const removeSet = new Set(expanded.resolved);

  config.raycast.pinned = config.raycast.pinned.filter(
    (name) => !removeSet.has(name),
  );
  await saveConfig(config);

  const result = await syncRaycast(config, index);
  console.log(
    pc.green(
      `Updated Raycast pins (${result.removed.length} unlinked, ${result.linked.length} remaining).`,
    ),
  );
}

export async function runRaycastStatusCommand(
  options: { json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          folder: getRaycastSkillsDir(),
          activeProject: config.raycast.activeProject ?? null,
          pinned: config.raycast.pinned,
          global: index.global,
        },
        null,
        2,
      ),
    );
    return;
  }

  const rows: Array<[string, string]> = [
    ["Folder", pc.dim(getRaycastSkillsDir())],
    [
      "Active project",
      config.raycast.activeProject
        ? pc.cyan(config.raycast.activeProject)
        : pc.dim("(none)"),
    ],
    [
      "Pinned skills",
      config.raycast.pinned.length > 0
        ? pc.magenta(config.raycast.pinned.join(", "))
        : pc.dim("(none)"),
    ],
    [
      "Global skills",
      index.global.length > 0
        ? `${pc.cyan(index.global.join(", "))} ${pc.dim("(via ~/.agents/skills)")}`
        : pc.dim("(none)"),
    ],
  ];

  console.log("");
  console.log(renderCard("Raycast bridge", rows));
  console.log("");
}

export function generateRaycastHookScript(shell: string): string | null {
  const normalized = shell.toLowerCase();

  if (normalized === "zsh") {
    return `# Add to ~/.zshrc:  eval "$(skillctl raycast hook zsh)"
# Automatically switches Raycast active project when cd-ing into a skillctl project.

autoload -Uz add-zsh-hook
_SKILLCTL_LAST_RAYCAST_DIR=""

_skillctl_raycast_chpwd() {
  local dir="$PWD"
  if [[ "$dir" == "$_SKILLCTL_LAST_RAYCAST_DIR" ]]; then
    return
  fi
  if [[ -f "$dir/.skillctl.json" || -f "$dir/.skillctl.local.json" ]]; then
    _SKILLCTL_LAST_RAYCAST_DIR="$dir"
    if command -v skillctl >/dev/null 2>&1; then
      skillctl raycast use "$dir" >/dev/null 2>&1 &!
    fi
  fi
}

add-zsh-hook chpwd _skillctl_raycast_chpwd
_skillctl_raycast_chpwd
`;
  }

  if (normalized === "bash") {
    return `# Add to ~/.bashrc:  eval "$(skillctl raycast hook bash)"
# Automatically switches Raycast active project when cd-ing into a skillctl project.

_SKILLCTL_LAST_RAYCAST_DIR=""

_skillctl_raycast_prompt() {
  local dir="$PWD"
  if [[ "$dir" == "$_SKILLCTL_LAST_RAYCAST_DIR" ]]; then
    return
  fi
  if [[ -f "$dir/.skillctl.json" || -f "$dir/.skillctl.local.json" ]]; then
    _SKILLCTL_LAST_RAYCAST_DIR="$dir"
    if command -v skillctl >/dev/null 2>&1; then
      (skillctl raycast use "$dir" >/dev/null 2>&1 &)
    fi
  fi
}

if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
  if [[ \${#PROMPT_COMMAND[@]} -eq 0 ]]; then
    PROMPT_COMMAND=("_skillctl_raycast_prompt")
  else
    case " \${PROMPT_COMMAND[*]} " in
      *" _skillctl_raycast_prompt "*) ;;
      *) PROMPT_COMMAND=("_skillctl_raycast_prompt" "\${PROMPT_COMMAND[@]}") ;;
    esac
  fi
else
  case ";\${PROMPT_COMMAND%;};" in
    *";_skillctl_raycast_prompt;"*) ;;
    *) PROMPT_COMMAND="_skillctl_raycast_prompt\${PROMPT_COMMAND:+;\${PROMPT_COMMAND#;}}" ;;
  esac
fi
`;
  }

  if (normalized === "fish") {
    return `# Add to ~/.config/fish/config.fish:  skillctl raycast hook fish | source
# Automatically switches Raycast active project when cd-ing into a skillctl project.

set -g _SKILLCTL_LAST_RAYCAST_DIR ""

function _skillctl_raycast_on_pwd --on-variable PWD
  if test "$PWD" = "$_SKILLCTL_LAST_RAYCAST_DIR"
    return
  end
  if test -f "$PWD/.skillctl.json"; or test -f "$PWD/.skillctl.local.json"
    set -g _SKILLCTL_LAST_RAYCAST_DIR "$PWD"
    if type -q skillctl
      skillctl raycast use "$PWD" >/dev/null 2>&1 &
    end
  end
end

_skillctl_raycast_on_pwd
`;
  }

  return null;
}

export async function runRaycastHookCommand(shell: string): Promise<void> {
  const script = generateRaycastHookScript(shell);
  if (!script) {
    console.error(
      pc.red(
        `Unsupported shell "${sanitizeTerminalText(shell)}". Supported shells: zsh, bash, fish.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(script);
}
