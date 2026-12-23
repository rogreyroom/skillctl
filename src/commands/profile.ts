import pc from "picocolors";
import {
  isValidProfileName,
  loadConfig,
  normalizeExtraLibraries,
  saveConfig,
} from "../config.js";
import { loadLibraryIndex } from "../library.js";
import {
  cleanupDroppedGlobalTargets,
  syncGlobal,
  syncRaycast,
} from "../linker.js";
import {
  expandHome,
  getGlobalAntigravitySkillsDir,
  getGlobalClaudeSkillsDir,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  normalizePathForCompare,
} from "../paths.js";
import type { AppConfig, ProfileConfig } from "../types.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

function snapshotCurrentAsProfile(config: AppConfig): ProfileConfig {
  return {
    libraryPath: config.libraryPath,
    ...(config.privateLibraryPath
      ? { privateLibraryPath: config.privateLibraryPath }
      : {}),
    ...(config.extraLibraries && config.extraLibraries.length > 0
      ? { extraLibraries: [...config.extraLibraries] }
      : {}),
    agents: {
      claude: Boolean(config.agents.claude),
      antigravity: Boolean(config.agents.antigravity),
    },
    ...(config.extraTargets
      ? {
          extraTargets: {
            ...(config.extraTargets.global
              ? { global: [...config.extraTargets.global] }
              : {}),
            ...(config.extraTargets.project
              ? { project: [...config.extraTargets.project] }
              : {}),
          },
        }
      : {}),
  };
}

export async function runProfileListCommand(options: {
  json?: boolean;
} = {}): Promise<void> {
  const config = await loadConfig();
  const profiles = config.profiles ?? {};
  const names = Object.keys(profiles).sort();

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          activeProfile: config.activeProfile ?? null,
          count: names.length,
          profiles: names.map((name) => ({
            name,
            active: config.activeProfile === name,
            ...profiles[name]!,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(sectionHeader("Named Profiles", `${names.length} configured`));
  if (names.length === 0) {
    console.log(
      pc.dim(
        "  No profiles configured yet. Create one with `skillctl profile create <name> --library <path>`.",
      ),
    );
    return;
  }

  for (const name of names) {
    const prof = profiles[name]!;
    const isActive = config.activeProfile === name;
    const activeBadge = isActive ? ` ${badge("ACTIVE", "green")}` : "";
    const overlays = prof.extraLibraries?.length ?? 0;
    const overlayNote =
      overlays > 0 ? ` · +${overlays} overlay${overlays === 1 ? "" : "s"}` : "";
    const agentsList = [
      "agents",
      ...(prof.agents.claude ? ["claude"] : []),
      ...(prof.agents.antigravity ? ["antigravity"] : []),
    ].join(", ");
    console.log(
      `  ${isActive ? icons.ok : icons.bullet} ${pc.bold(sanitizeTerminalText(name))}${activeBadge}`,
    );
    console.log(
      `    ${pc.dim("Library:")} ${sanitizeTerminalText(prof.libraryPath)}${pc.dim(overlayNote)}`,
    );
    console.log(`    ${pc.dim("Agents:")}  ${agentsList}`);
  }
}

export interface ProfileCreateOptions {
  library?: string;
  privateLibrary?: string;
  extraLibrary?: string[];
  claude?: boolean;
  antigravity?: boolean;
  use?: boolean;
  overwrite?: boolean;
  json?: boolean;
}

export async function runProfileCreateCommand(
  rawName: string,
  options: ProfileCreateOptions = {},
): Promise<void> {
  const name = rawName.trim();
  if (!isValidProfileName(name)) {
    const msg = `Invalid profile name "${sanitizeTerminalText(name)}". Use kebab-case (a-z, 0-9, hyphens, max 64 chars).`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const profiles: Record<string, ProfileConfig> = { ...(config.profiles ?? {}) };

  if (Object.hasOwn(profiles, name) && !options.overwrite) {
    const msg = `Profile "${sanitizeTerminalText(name)}" already exists. Pass --overwrite to replace it.`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const libraryPath = options.library?.trim()
    ? expandHome(options.library.trim())
    : config.libraryPath;
  const privateLibraryPath = options.privateLibrary?.trim()
    ? expandHome(options.privateLibrary.trim())
    : options.library?.trim()
      ? undefined
      : config.privateLibraryPath;

  const rawExtraLibs =
    options.extraLibrary && options.extraLibrary.length > 0
      ? options.extraLibrary
      : options.library?.trim()
        ? undefined
        : config.extraLibraries;
  const extraLibraries = normalizeExtraLibraries(
    rawExtraLibs,
    libraryPath,
    privateLibraryPath,
  );

  const profile: ProfileConfig = {
    libraryPath,
    ...(privateLibraryPath ? { privateLibraryPath } : {}),
    ...(extraLibraries ? { extraLibraries } : {}),
    agents: {
      claude:
        options.claude !== undefined ? Boolean(options.claude) : config.agents.claude,
      antigravity:
        options.antigravity !== undefined
          ? Boolean(options.antigravity)
          : config.agents.antigravity,
    },
    ...(config.extraTargets ? { extraTargets: config.extraTargets } : {}),
  };

  // Preserve current active settings before switching immediately
  if (options.use) {
    if (
      config.activeProfile &&
      config.activeProfile !== name &&
      Object.hasOwn(profiles, config.activeProfile)
    ) {
      profiles[config.activeProfile] = snapshotCurrentAsProfile(config);
    } else if (
      !config.activeProfile &&
      name !== "default" &&
      !Object.hasOwn(profiles, "default")
    ) {
      profiles.default = snapshotCurrentAsProfile(config);
    }
  }

  profiles[name] = profile;
  config.profiles = profiles;

  const shouldApplyActive = Boolean(options.use || config.activeProfile === name);
  if (shouldApplyActive) {
    config.libraryPath = profile.libraryPath;
    config.privateLibraryPath = profile.privateLibraryPath;
    config.extraLibraries = profile.extraLibraries;
    config.agents = { ...profile.agents };
    config.extraTargets = profile.extraTargets;
    config.activeProfile = name;
  }

  await saveConfig(config);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          created: name,
          activated: shouldApplyActive,
          profile,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`Saved profile "${sanitizeTerminalText(name)}"`)}${options.use ? pc.cyan(" (now active)") : ""}.`,
  );
  console.log(`  ${pc.dim("Library:")} ${sanitizeTerminalText(profile.libraryPath)}`);
  if (profile.extraLibraries && profile.extraLibraries.length > 0) {
    console.log(
      `  ${pc.dim("Overlays:")} ${profile.extraLibraries.map(sanitizeTerminalText).join(", ")}`,
    );
  }
}

export async function runProfileUseCommand(
  rawName: string,
  options: { sync?: boolean; json?: boolean } = {},
): Promise<void> {
  const name = rawName.trim();
  if (!isValidProfileName(name)) {
    const msg = `Invalid profile name "${sanitizeTerminalText(name)}".`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const profiles: Record<string, ProfileConfig> = { ...(config.profiles ?? {}) };
  if (!Object.hasOwn(profiles, name)) {
    const msg = `Profile "${sanitizeTerminalText(name)}" not found. Run \`skillctl profile list\` to view configured profiles.`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  // Collect previous profile library roots & global targets so `--sync` cleans up stale symlinks cleanly
  const prevCleanupRoots = [
    getLibrarySkillsDir(config.libraryPath),
    getPrivateLibraryPath(config),
    ...(config.extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib)),
  ];
  const collectGlobalTargets = (cfg: Pick<AppConfig, "agents" | "extraTargets">): string[] => {
    const out: string[] = [];
    if (cfg.agents.claude) out.push(getGlobalClaudeSkillsDir());
    if (cfg.agents.antigravity) out.push(getGlobalAntigravitySkillsDir());
    for (const extra of cfg.extraTargets?.global ?? []) out.push(extra);
    return out;
  };
  const prevTargetDirs = collectGlobalTargets(config);

  // Snapshot current active profile (or save unprofiled config as "default") before switching
  if (config.activeProfile && Object.hasOwn(profiles, config.activeProfile)) {
    profiles[config.activeProfile] = snapshotCurrentAsProfile(config);
  } else if (!config.activeProfile && name !== "default" && !Object.hasOwn(profiles, "default")) {
    profiles.default = snapshotCurrentAsProfile(config);
  }

  const target = profiles[name]!;
  config.profiles = profiles;
  config.libraryPath = target.libraryPath;
  config.privateLibraryPath = target.privateLibraryPath;
  config.extraLibraries = target.extraLibraries;
  config.agents = { ...target.agents };
  config.extraTargets = target.extraTargets;
  config.activeProfile = name;

  await saveConfig(config);

  let syncedGlobal = 0;
  if (options.sync) {
    const index = await loadLibraryIndex(config.libraryPath);
    const res = await syncGlobal(config, index, prevCleanupRoots);
    await syncRaycast(config, index, prevCleanupRoots);

    // Clean any global target directories disabled by the new profile
    const nextTargetNorms = new Set(
      collectGlobalTargets(config).map((d) => normalizePathForCompare(d)),
    );
    const droppedTargets = prevTargetDirs.filter(
      (d) => !nextTargetNorms.has(normalizePathForCompare(d)),
    );
    if (droppedTargets.length > 0) {
      const allRoots = [
        ...prevCleanupRoots,
        getLibrarySkillsDir(config.libraryPath),
        getPrivateLibraryPath(config),
        ...(config.extraLibraries ?? []).map((lib) => getLibrarySkillsDir(lib)),
      ];
      await cleanupDroppedGlobalTargets(droppedTargets, allRoots);
    }
    syncedGlobal = res.linked.length;
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          activeProfile: name,
          profile: target,
          ...(options.sync ? { syncedGlobal } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`Switched active profile to "${sanitizeTerminalText(name)}"`)}.`,
  );
  console.log(`  ${pc.dim("Library:")} ${sanitizeTerminalText(target.libraryPath)}`);
  if (target.extraLibraries && target.extraLibraries.length > 0) {
    console.log(
      `  ${pc.dim("Overlays:")} ${target.extraLibraries.map(sanitizeTerminalText).join(", ")}`,
    );
  }
  if (options.sync) {
    console.log(pc.dim(`  Synced ${syncedGlobal} global skill(s) and Raycast.`));
  } else {
    console.log(
      pc.dim("  Tip: run `skillctl global sync` (or pass `--sync`) to update global symlinks."),
    );
  }
}

export async function runProfileRmCommand(
  rawName: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const name = rawName.trim();
  if (!isValidProfileName(name)) {
    const msg = `Invalid profile name "${sanitizeTerminalText(name)}".`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const profiles: Record<string, ProfileConfig> = { ...(config.profiles ?? {}) };
  if (!Object.hasOwn(profiles, name)) {
    const msg = `Profile "${sanitizeTerminalText(name)}" not found.`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  if (config.activeProfile === name) {
    const msg = `Cannot remove currently active profile "${sanitizeTerminalText(name)}". Switch to another profile first with \`skillctl profile use <other>\`.`;
    if (options.json) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  delete profiles[name];
  config.profiles = Object.keys(profiles).length > 0 ? profiles : undefined;
  await saveConfig(config);

  if (options.json) {
    console.log(JSON.stringify({ removed: name }, null, 2));
    return;
  }
  console.log(`${icons.ok} ${pc.green(`Removed profile "${sanitizeTerminalText(name)}"`)}.`);
}
