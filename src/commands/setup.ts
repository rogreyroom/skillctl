import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { auditSkillDir } from "../audit.js";
import { configExists, loadConfig, normalizeProjectTargetPath, saveConfig } from "../config.js";
import { ensureLibraryScaffold, importSkillDirToLibrary, loadLibraryIndex } from "../library.js";
import { pathExists, syncGlobal } from "../linker.js";
import { listBundledSkillNames } from "../install/sources.js";
import { runInstallCommand } from "./install.js";
import {
  expandHome,
  getDefaultLibraryPath,
  getGlobalAgentsSkillsDir,
  getGlobalClaudeSkillsDir,
  getHomeDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isSafeSkillSegment,
} from "../paths.js";
import { isInteractiveTty, sanitizeTerminalText } from "../ui.js";
import type { AppConfig, ExtraTargetsConfig } from "../types.js";

export interface SetupOptions {
  library?: string;
  privateLibrary?: string;
  claude?: boolean;
  antigravity?: boolean;
  extraGlobal?: string[];
  extraProject?: string[];
  yes?: boolean;
}

export interface DetectedAgents {
  claude: boolean;
  antigravity: boolean;
  windsurf: boolean;
  opencode: boolean;
  geminiCli: boolean;
  codex: boolean;
  copilot: boolean;
  cline: boolean;
  rooCode: boolean;
  kiro: boolean;
}

export interface ExtraAgentPreset {
  id: "windsurf" | "opencode" | "geminiCli" | "codex" | "copilot" | "cline" | "rooCode" | "kiro";
  label: string;
  globalDir: string;
  projectDir: string;
}

export const EXTRA_AGENT_PRESETS: ExtraAgentPreset[] = [
  {
    id: "windsurf",
    label: "Windsurf (~/.codeium/windsurf/skills & .windsurf/skills)",
    globalDir: "~/.codeium/windsurf/skills",
    projectDir: ".windsurf/skills",
  },
  {
    id: "opencode",
    label: "OpenCode (~/.config/opencode/skills & .opencode/skills)",
    globalDir: "~/.config/opencode/skills",
    projectDir: ".opencode/skills",
  },
  {
    id: "geminiCli",
    label: "Gemini CLI (~/.gemini/skills & .gemini/skills)",
    globalDir: "~/.gemini/skills",
    projectDir: ".gemini/skills",
  },
  {
    id: "codex",
    label: "Codex (~/.codex/skills & .codex/skills)",
    globalDir: "~/.codex/skills",
    projectDir: ".codex/skills",
  },
  {
    id: "copilot",
    label: "GitHub Copilot (~/.copilot/skills & .github/skills)",
    globalDir: "~/.copilot/skills",
    projectDir: ".github/skills",
  },
  {
    id: "cline",
    label: "Cline (~/.cline/skills & .cline/skills)",
    globalDir: "~/.cline/skills",
    projectDir: ".cline/skills",
  },
  {
    id: "rooCode",
    label: "Roo Code (~/.roo/skills & .roo/skills)",
    globalDir: "~/.roo/skills",
    projectDir: ".roo/skills",
  },
  {
    id: "kiro",
    label: "Kiro (~/.kiro/skills & .kiro/skills)",
    globalDir: "~/.kiro/skills",
    projectDir: ".kiro/skills",
  },
];

export async function detectInstalledAgents(): Promise<DetectedAgents> {
  const home = getHomeDir();
  const [
    claude,
    antigravity,
    windsurf,
    opencode,
    geminiSkills,
    geminiSettings,
    codex,
    copilotDir,
    copilotConfig,
    cline,
    rooCode,
    kiro,
  ] = await Promise.all([
    pathExists(path.join(home, ".claude")),
    pathExists(path.join(home, ".gemini", "config")),
    pathExists(path.join(home, ".codeium", "windsurf")),
    pathExists(path.join(home, ".config", "opencode")),
    pathExists(path.join(home, ".gemini", "skills")),
    pathExists(path.join(home, ".gemini", "settings.json")),
    pathExists(path.join(home, ".codex")),
    pathExists(path.join(home, ".copilot")),
    pathExists(path.join(home, ".config", "github-copilot")),
    pathExists(path.join(home, ".cline")),
    pathExists(path.join(home, ".roo")),
    pathExists(path.join(home, ".kiro")),
  ]);

  return {
    claude,
    antigravity,
    windsurf,
    opencode,
    geminiCli: geminiSkills || geminiSettings,
    codex,
    copilot: copilotDir || copilotConfig,
    cline,
    rooCode,
    kiro,
  };
}

function mergeExtraTargets(
  existing: ExtraTargetsConfig | undefined,
  extraGlobal?: string[],
  extraProject?: string[],
): ExtraTargetsConfig | undefined {
  const globalSet = new Set<string>(existing?.global ?? []);
  const projectSet = new Set<string>(existing?.project ?? []);

  for (const g of extraGlobal ?? []) {
    if (g.trim()) globalSet.add(expandHome(g.trim()));
  }
  for (const pr of extraProject ?? []) {
    const norm = normalizeProjectTargetPath(pr);
    if (norm) projectSet.add(norm);
  }

  if (globalSet.size === 0 && projectSet.size === 0) return undefined;
  return {
    ...(globalSet.size > 0 ? { global: [...globalSet].sort() } : {}),
    ...(projectSet.size > 0 ? { project: [...projectSet].sort() } : {}),
  };
}

async function findMigratableSkills(
  sourceDir: string,
  librarySkillsDir: string,
  privateLibraryDir: string,
  privateIndexNames: Set<string>,
): Promise<Array<{ name: string; path: string }>> {
  const found: Array<{ name: string; path: string }> = [];
  let entries;
  try {
    const stat = await fs.lstat(sourceDir);
    if (stat.isSymbolicLink()) return found;
    entries = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (privateIndexNames.has(entry.name)) continue;
    const fullPath = path.join(sourceDir, entry.name);
    const destPath = path.join(librarySkillsDir, entry.name);
    const privPath = path.join(privateLibraryDir, entry.name);
    try {
      const lstat = await fs.lstat(fullPath);
      if (lstat.isSymbolicLink()) continue;
      if (!lstat.isDirectory()) continue;
      await fs.access(path.join(fullPath, "SKILL.md"));
      if ((await pathExists(destPath)) || (await pathExists(privPath))) {
        continue;
      }
      found.push({ name: entry.name, path: fullPath });
    } catch {
      continue;
    }
  }
  return found;
}

export async function runSetupCommand(options: SetupOptions): Promise<void> {
  const hasExisting = await configExists();
  const existing = await loadConfig();
  const detected = await detectInstalledAgents();

  if (options.yes) {
    const libraryPath = expandHome(
      options.library ?? existing.libraryPath ?? getDefaultLibraryPath(),
    );
    const defaultClaude = hasExisting ? existing.agents.claude : detected.claude;
    const defaultAntigravity = hasExisting ? existing.agents.antigravity : detected.antigravity;

    const extraTargets = mergeExtraTargets(
      existing.extraTargets,
      options.extraGlobal,
      options.extraProject,
    );

    const config: AppConfig = {
      ...existing,
      libraryPath,
      ...(options.privateLibrary
        ? { privateLibraryPath: expandHome(options.privateLibrary) }
        : existing.privateLibraryPath
          ? { privateLibraryPath: existing.privateLibraryPath }
          : {}),
      agents: {
        claude: options.claude ?? defaultClaude,
        antigravity: options.antigravity ?? defaultAntigravity,
      },
      ...(extraTargets ? { extraTargets } : {}),
    };
    await ensureLibraryScaffold(libraryPath);
    await saveConfig(config);
    const index = await loadLibraryIndex(libraryPath);
    if (index.global.length > 0) {
      await syncGlobal(config, index);
    }
    console.log(pc.green(`Configured skillctl library at ${libraryPath}`));
    return;
  }

  if (!options.yes && !isInteractiveTty()) {
    console.error(
      pc.red(
        "Interactive `skillctl setup` requires a TTY. Pass `--yes` in non-interactive environments.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  p.intro(pc.cyan("skillctl setup"));

  const detectedNames: string[] = [];
  if (detected.claude) detectedNames.push("Claude Code");
  if (detected.antigravity) detectedNames.push("Antigravity");
  if (detected.windsurf) detectedNames.push("Windsurf");
  if (detected.opencode) detectedNames.push("OpenCode");
  if (detected.geminiCli) detectedNames.push("Gemini CLI");
  if (detected.codex) detectedNames.push("Codex");
  if (detected.copilot) detectedNames.push("GitHub Copilot");
  if (detected.cline) detectedNames.push("Cline");
  if (detected.rooCode) detectedNames.push("Roo Code");
  if (detected.kiro) detectedNames.push("Kiro");
  if (detectedNames.length > 0) {
    p.log.info(`Detected installed agents on this machine: ${pc.cyan(detectedNames.join(", "))}`);
  }

  const libAnswer = await p.text({
    message: "Where should your central skill library live?",
    placeholder: "~/dotfiles/agent-skills",
    initialValue: options.library ?? existing.libraryPath,
    validate: (val) => {
      if (!val || !val.trim()) return "Please enter a directory path.";
    },
  });
  if (p.isCancel(libAnswer)) {
    p.cancel("Setup cancelled.");
    return;
  }

  const libraryPath = expandHome(libAnswer.trim());

  const claudeAnswer =
    options.claude !== undefined
      ? options.claude
      : await p.confirm({
          message: "Also sync skills to Claude Code folders (~/.claude/skills & .claude/skills)?",
          initialValue: hasExisting ? existing.agents.claude : detected.claude,
        });
  if (p.isCancel(claudeAnswer)) {
    p.cancel("Setup cancelled.");
    return;
  }

  const antigravityAnswer =
    options.antigravity !== undefined
      ? options.antigravity
      : await p.confirm({
          message: "Also sync global skills to Antigravity (~/.gemini/config/skills)?",
          initialValue: hasExisting ? existing.agents.antigravity : detected.antigravity,
        });
  if (p.isCancel(antigravityAnswer)) {
    p.cancel("Setup cancelled.");
    return;
  }

  const existingGlobals = new Set(existing.extraTargets?.global ?? []);
  const existingProjects = new Set(existing.extraTargets?.project ?? []);
  const presetGlobalPaths = new Set(EXTRA_AGENT_PRESETS.map((pr) => expandHome(pr.globalDir)));
  const presetProjectPaths = new Set(EXTRA_AGENT_PRESETS.map((pr) => pr.projectDir));

  const preselectedPresets = EXTRA_AGENT_PRESETS.filter(
    (pr) =>
      existingGlobals.has(expandHome(pr.globalDir)) ||
      existingProjects.has(pr.projectDir) ||
      (!hasExisting && detected[pr.id]),
  ).map((pr) => pr.id);

  const extraChoice = await p.multiselect({
    message: "Sync to any additional AI agent directories? (optional, press Enter to skip)",
    options: EXTRA_AGENT_PRESETS.map((pr) => ({
      value: pr.id,
      label: pr.label,
      hint: detected[pr.id] ? "detected" : undefined,
    })),
    initialValues: preselectedPresets,
    required: false,
  });
  if (p.isCancel(extraChoice)) {
    p.cancel("Setup cancelled.");
    return;
  }

  const chosenPresetIds = new Set(extraChoice as string[]);
  // Preserve any custom (non-preset) extraTargets already configured
  const customGlobals = [...existingGlobals].filter((g) => !presetGlobalPaths.has(g));
  const customProjects = [...existingProjects].filter((pr) => !presetProjectPaths.has(pr));

  for (const preset of EXTRA_AGENT_PRESETS) {
    if (chosenPresetIds.has(preset.id)) {
      customGlobals.push(expandHome(preset.globalDir));
      customProjects.push(preset.projectDir);
    }
  }

  const extraTargets = mergeExtraTargets(
    { global: customGlobals, project: customProjects },
    options.extraGlobal,
    options.extraProject,
  );

  await ensureLibraryScaffold(libraryPath);

  const config: AppConfig = {
    ...existing,
    libraryPath,
    ...(options.privateLibrary
      ? { privateLibraryPath: expandHome(options.privateLibrary) }
      : existing.privateLibraryPath
        ? { privateLibraryPath: existing.privateLibraryPath }
        : {}),
    agents: {
      claude: Boolean(claudeAnswer),
      antigravity: Boolean(antigravityAnswer),
    },
    ...(extraTargets ? { extraTargets } : { extraTargets: undefined }),
  };
  await saveConfig(config);

  const librarySkillsDir = getLibrarySkillsDir(libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);
  const libIndex = await loadLibraryIndex(libraryPath);
  const privateIndexNames = new Set(
    Object.entries(libIndex.skills)
      .filter(([, meta]) => meta.private)
      .map(([name]) => name),
  );
  const agentsCandidates = await findMigratableSkills(
    getGlobalAgentsSkillsDir(),
    librarySkillsDir,
    privateLibraryDir,
    privateIndexNames,
  );
  const claudeCandidates = await findMigratableSkills(
    getGlobalClaudeSkillsDir(),
    librarySkillsDir,
    privateLibraryDir,
    privateIndexNames,
  );
  const allCandidates = [...agentsCandidates];
  for (const c of claudeCandidates) {
    if (!allCandidates.some((x) => x.name === c.name)) {
      allCandidates.push(c);
    }
  }

  if (allCandidates.length > 0) {
    const shouldMigrate = await p.confirm({
      message: `Found ${allCandidates.length} existing skill(s) in ~/.agents/skills or ~/.claude/skills. Import them into your library?`,
      initialValue: true,
    });
    if (!p.isCancel(shouldMigrate) && shouldMigrate) {
      let importedCount = 0;
      for (const item of allCandidates) {
        if (!isSafeSkillSegment(item.name)) continue;
        const audit = await auditSkillDir(item.path, item.name);
        if (audit.criticalCount > 0) {
          p.log.warn(
            `Skipped importing "${sanitizeTerminalText(item.name)}" — security audit found ${audit.criticalCount} critical issue(s). Run \`skillctl migrate --allow-unsafe\` if you trust it.`,
          );
          continue;
        }
        await importSkillDirToLibrary(item.path, libraryPath, item.name);
        importedCount++;
      }
      if (importedCount > 0) {
        p.log.success(`Imported ${importedCount} skill(s) into ${librarySkillsDir}`);
      }
    }
  }

  // Offer to install skillctl's built-in companion skills if not already present (public or private)
  const bundledNames = await listBundledSkillNames();
  if (bundledNames.length > 0) {
    const missingBundled: string[] = [];
    for (const bundledName of bundledNames) {
      const existsInPublic = await pathExists(path.join(librarySkillsDir, bundledName));
      const existsInPrivate =
        privateIndexNames.has(bundledName) ||
        (await pathExists(path.join(privateLibraryDir, bundledName)));
      if (!existsInPublic && !existsInPrivate) {
        missingBundled.push(bundledName);
      }
    }
    if (missingBundled.length > 0) {
      const shouldInstallBundled = await p.confirm({
        message: `Install skillctl's built-in companion skill(s) (${missingBundled.join(", ")}) into your library?`,
        initialValue: true,
      });
      if (!p.isCancel(shouldInstallBundled) && shouldInstallBundled) {
        await runInstallCommand(undefined, {
          bundled: true,
          skill: missingBundled,
          yes: true,
        });
      }
    }
  }

  const index = await loadLibraryIndex(libraryPath);
  if (index.global.length > 0) {
    await syncGlobal(config, index);
  }

  p.outro(
    `${pc.green("Setup complete!")} Library: ${pc.dim(libraryPath)}\n` +
      `  Next: run ${pc.cyan("skillctl global add")} to pick global skills (e.g. ${pc.cyan("skillctl")}, ${pc.cyan("extract-skill")}, ${pc.cyan("write-skill")}), or ${pc.cyan("skillctl init")} inside a project.`,
  );
}
