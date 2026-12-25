import fs from "node:fs/promises";
import path from "node:path";
import {
  expandHome,
  getConfigDir,
  getConfigPath,
  getDefaultLibraryPath,
  getPrivateLibraryPath,
  getProjectLocalManifestPath,
  getProjectManifestPath,
  isHomeDirectory,
  isPathInside,
  normalizePathForCompare,
  pathsEqual,
  resolvePathThroughExistingAncestorSync,
  writeFileAtomic,
} from "./paths.js";
import type {
  AppConfig,
  ExtraTargetsConfig,
  ProfileConfig,
  ProjectManifest,
  RegistryEntry,
} from "./types.js";

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function normalizeProjectTargetPath(input: string): string | null {
  const cleaned = input.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned) return null;
  if (path.isAbsolute(cleaned) || cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) {
    return null;
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg === ".git" || seg.includes("\0")) {
      return null;
    }
  }
  return segments.join("/");
}

export function normalizeGlobalTargetPath(
  input: string,
  disallowedDirs: string[] = [],
): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const isHomePrefixed = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
  if (!isHomePrefixed && !path.isAbsolute(trimmed)) {
    return null;
  }
  const resolved = expandHome(trimmed);
  if (path.dirname(resolved) === resolved) return null; // Reject filesystem roots ("/", "C:\")
  if (isHomeDirectory(resolved)) return null;
  const realResolved = resolvePathThroughExistingAncestorSync(resolved);
  if (path.dirname(realResolved) === realResolved || isHomeDirectory(realResolved)) {
    return null;
  }
  for (const disallowed of disallowedDirs) {
    if (!disallowed) continue;
    const realDisallowed = resolvePathThroughExistingAncestorSync(disallowed);
    if (
      pathsEqual(resolved, disallowed) ||
      isPathInside(resolved, disallowed) ||
      pathsEqual(realResolved, realDisallowed) ||
      isPathInside(realResolved, realDisallowed)
    ) {
      return null;
    }
  }
  return resolved;
}

function normalizeExtraTargets(
  raw?: ExtraTargetsConfig,
  disallowedGlobalDirs: string[] = [],
): ExtraTargetsConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const globalTargets = Array.isArray(raw.global)
    ? [
        ...new Set(
          raw.global
            .filter((p): p is string => typeof p === "string")
            .map((p) => normalizeGlobalTargetPath(p, disallowedGlobalDirs))
            .filter((p): p is string => p !== null),
        ),
      ].sort()
    : [];
  const projectTargets = Array.isArray(raw.project)
    ? [
        ...new Set(
          raw.project
            .filter((p): p is string => typeof p === "string")
            .map((p) => normalizeProjectTargetPath(p))
            .filter((p): p is string => p !== null),
        ),
      ].sort()
    : [];

  if (globalTargets.length === 0 && projectTargets.length === 0) {
    return undefined;
  }
  return {
    ...(globalTargets.length > 0 ? { global: globalTargets } : {}),
    ...(projectTargets.length > 0 ? { project: projectTargets } : {}),
  };
}

const VALID_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FORBIDDEN_PROFILE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_REGISTRY_NAMES = new Set(["default", "skills.sh", "skillssh"]);

export function isValidProfileName(name: string): boolean {
  return VALID_PROFILE_NAME_RE.test(name) && !FORBIDDEN_PROFILE_KEYS.has(name);
}

export function isValidRegistryName(name: string): boolean {
  return (
    VALID_PROFILE_NAME_RE.test(name) &&
    !FORBIDDEN_PROFILE_KEYS.has(name) &&
    !RESERVED_REGISTRY_NAMES.has(name)
  );
}

export function normalizeRegistryUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.search || parsed.hash) {
    return null;
  }
  const isLocalHost =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalHost)) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function normalizeRegistries(raw: unknown): Record<string, RegistryEntry> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, RegistryEntry> = {};
  for (const [name, val] of Object.entries(raw)) {
    if (!isValidRegistryName(name) || !isPlainObject(val)) continue;
    if (typeof val.url !== "string") continue;
    const normalizedUrl = normalizeRegistryUrl(val.url);
    if (!normalizedUrl) continue;
    out[name] = {
      url: normalizedUrl,
      ...(val.trusted === true ? { trusted: true } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeExtraLibraries(
  raw: unknown,
  primaryLibraryPath: string,
  privateLibraryPath?: string,
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const canonicalKey = (p: string): string =>
    normalizePathForCompare(resolvePathThroughExistingAncestorSync(p));
  const primaryNorm = canonicalKey(expandHome(primaryLibraryPath));
  const privateNorm = canonicalKey(
    getPrivateLibraryPath({
      libraryPath: primaryLibraryPath,
      privateLibraryPath,
    }),
  );
  const seen = new Set<string>([primaryNorm, privateNorm]);
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) continue;
    const expanded = expandHome(item.trim());
    const norm = canonicalKey(expanded);
    if (seen.has(norm)) continue;
    seen.add(norm);
    result.push(expanded);
  }
  return result.length > 0 ? result : undefined;
}

function normalizeProfiles(raw: unknown): Record<string, ProfileConfig> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, ProfileConfig> = {};
  const defaults = createDefaultConfig();
  for (const [name, val] of Object.entries(raw)) {
    if (!isValidProfileName(name) || !isPlainObject(val)) continue;
    const libPath =
      typeof val.libraryPath === "string" && val.libraryPath.trim()
        ? expandHome(val.libraryPath.trim())
        : defaults.libraryPath;
    const privPath =
      typeof val.privateLibraryPath === "string" && val.privateLibraryPath.trim()
        ? expandHome(val.privateLibraryPath.trim())
        : undefined;
    const extraLibs = normalizeExtraLibraries(val.extraLibraries, libPath, privPath);
    const extraTargets = normalizeExtraTargets(val.extraTargets as ExtraTargetsConfig | undefined, [
      libPath,
      getPrivateLibraryPath({ libraryPath: libPath, privateLibraryPath: privPath }),
    ]);
    const agentsObj = isPlainObject(val.agents) ? val.agents : {};
    out[name] = {
      libraryPath: libPath,
      ...(privPath ? { privateLibraryPath: privPath } : {}),
      ...(extraLibs ? { extraLibraries: extraLibs } : {}),
      agents: {
        claude: Boolean(agentsObj.claude),
        antigravity: Boolean(agentsObj.antigravity),
      },
      ...(extraTargets ? { extraTargets } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createDefaultConfig(): AppConfig {
  return {
    libraryPath: getDefaultLibraryPath(),
    agents: {
      claude: false,
      antigravity: false,
    },
    raycast: {
      pinned: [],
    },
    trackedProjects: [],
  };
}

export async function configExists(): Promise<boolean> {
  try {
    await fs.access(getConfigPath());
    return true;
  } catch {
    return false;
  }
}

export async function loadConfig(): Promise<AppConfig> {
  const configPath = getConfigPath();
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) {
      return createDefaultConfig();
    }
    throw new Error(
      `Failed to read config file "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in config file "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsedUnknown)) {
    throw new Error(`Invalid config file "${configPath}": expected a JSON object.`);
  }
  const parsed = parsedUnknown as Partial<AppConfig>;
  const defaults = createDefaultConfig();
  const trustedOwners = Array.isArray(parsed.trustedOwners)
    ? [
        ...new Set(
          parsed.trustedOwners
            .filter((x): x is string => typeof x === "string" && Boolean(x.trim()))
            .map((x) => x.trim().toLowerCase()),
        ),
      ].sort()
    : undefined;
  const auditPolicy =
    parsed.audit &&
    typeof parsed.audit === "object" &&
    !Array.isArray(parsed.audit) &&
    typeof parsed.audit.blockOnWarn === "boolean"
      ? { blockOnWarn: parsed.audit.blockOnWarn }
      : undefined;
  const evalConfig =
    parsed.eval &&
    typeof parsed.eval === "object" &&
    !Array.isArray(parsed.eval) &&
    typeof parsed.eval.allowCommands === "boolean"
      ? { allowCommands: parsed.eval.allowCommands }
      : undefined;
  const libraryPath =
    typeof parsed.libraryPath === "string" && parsed.libraryPath.trim()
      ? expandHome(parsed.libraryPath.trim())
      : defaults.libraryPath;
  const privateLibraryPath =
    typeof parsed.privateLibraryPath === "string" && parsed.privateLibraryPath.trim()
      ? expandHome(parsed.privateLibraryPath.trim())
      : undefined;
  const disallowedGlobalDirs = [
    libraryPath,
    getPrivateLibraryPath({ libraryPath, privateLibraryPath }),
  ];
  const validatedExtraTargets = normalizeExtraTargets(parsed.extraTargets, disallowedGlobalDirs);
  const extraLibraries = normalizeExtraLibraries(
    parsed.extraLibraries,
    libraryPath,
    privateLibraryPath,
  );
  const profiles = normalizeProfiles(parsed.profiles);
  const registries = normalizeRegistries(parsed.registries);
  const activeProfile =
    typeof parsed.activeProfile === "string" &&
    isValidProfileName(parsed.activeProfile) &&
    profiles &&
    Object.hasOwn(profiles, parsed.activeProfile)
      ? parsed.activeProfile
      : undefined;
  return {
    libraryPath,
    ...(privateLibraryPath ? { privateLibraryPath } : {}),
    ...(extraLibraries ? { extraLibraries } : {}),
    ...(activeProfile ? { activeProfile } : {}),
    ...(profiles ? { profiles } : {}),
    agents: {
      claude: parsed.agents?.claude ?? defaults.agents.claude,
      antigravity: parsed.agents?.antigravity ?? defaults.agents.antigravity,
    },
    ...(validatedExtraTargets ? { extraTargets: validatedExtraTargets } : {}),
    ...(trustedOwners && trustedOwners.length > 0 ? { trustedOwners } : {}),
    ...(registries ? { registries } : {}),
    ...(auditPolicy ? { audit: auditPolicy } : {}),
    ...(evalConfig ? { eval: evalConfig } : {}),
    raycast: {
      activeProject:
        typeof parsed.raycast?.activeProject === "string"
          ? parsed.raycast.activeProject
          : undefined,
      pinned: Array.isArray(parsed.raycast?.pinned)
        ? [...new Set(parsed.raycast.pinned.filter((x): x is string => typeof x === "string"))]
        : [],
    },
    trackedProjects: Array.isArray(parsed.trackedProjects)
      ? [...new Set(parsed.trackedProjects.filter((x): x is string => typeof x === "string"))]
      : [],
  };
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await fs.mkdir(getConfigDir(), {
    recursive: true,
    ...(process.platform !== "win32" ? { mode: 0o700 } : {}),
  });
  const libraryPath = expandHome(config.libraryPath.trim());
  const privateLibraryPath = config.privateLibraryPath?.trim()
    ? expandHome(config.privateLibraryPath.trim())
    : undefined;
  const extraTargets = normalizeExtraTargets(config.extraTargets, [
    libraryPath,
    getPrivateLibraryPath({ libraryPath, privateLibraryPath }),
  ]);
  const trustedOwners = Array.isArray(config.trustedOwners)
    ? [
        ...new Set(
          config.trustedOwners
            .filter((x): x is string => typeof x === "string" && Boolean(x.trim()))
            .map((x) => x.trim().toLowerCase()),
        ),
      ].sort()
    : undefined;
  const auditPolicy =
    config.audit && typeof config.audit.blockOnWarn === "boolean"
      ? { blockOnWarn: config.audit.blockOnWarn }
      : undefined;
  const evalConfig =
    config.eval && typeof config.eval.allowCommands === "boolean"
      ? { allowCommands: config.eval.allowCommands }
      : undefined;
  const extraLibraries = normalizeExtraLibraries(
    config.extraLibraries,
    libraryPath,
    privateLibraryPath,
  );
  const profiles = normalizeProfiles(config.profiles);
  const registries = normalizeRegistries(config.registries);
  const activeProfile =
    typeof config.activeProfile === "string" &&
    isValidProfileName(config.activeProfile) &&
    profiles &&
    Object.hasOwn(profiles, config.activeProfile)
      ? config.activeProfile
      : undefined;
  const normalized: AppConfig = {
    libraryPath,
    ...(privateLibraryPath ? { privateLibraryPath } : {}),
    ...(extraLibraries ? { extraLibraries } : {}),
    ...(activeProfile ? { activeProfile } : {}),
    ...(profiles ? { profiles } : {}),
    agents: {
      claude: Boolean(config.agents.claude),
      antigravity: Boolean(config.agents.antigravity),
    },
    ...(extraTargets ? { extraTargets } : {}),
    ...(trustedOwners && trustedOwners.length > 0 ? { trustedOwners } : {}),
    ...(registries ? { registries } : {}),
    ...(auditPolicy ? { audit: auditPolicy } : {}),
    ...(evalConfig ? { eval: evalConfig } : {}),
    raycast: {
      ...(config.raycast.activeProject
        ? { activeProject: path.resolve(config.raycast.activeProject) }
        : {}),
      pinned: [...new Set(config.raycast.pinned)].sort(),
    },
    trackedProjects: [...new Set(config.trackedProjects.map((p) => path.resolve(p)))].sort(),
  };
  await writeFileAtomic(getConfigPath(), JSON.stringify(normalized, null, 2) + "\n", {
    followSymlinks: true,
    ...(process.platform !== "win32" ? { mode: 0o600 } : {}),
  });
}

export async function trackProject(config: AppConfig, projectDir: string): Promise<AppConfig> {
  const abs = path.resolve(projectDir);
  if (!config.trackedProjects.includes(abs)) {
    config.trackedProjects.push(abs);
    await saveConfig(config);
  }
  return config;
}

async function readManifestFile(filePath: string): Promise<ProjectManifest | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) {
      return null;
    }
    throw new Error(
      `Failed to read manifest "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in manifest "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsedUnknown)) {
    throw new Error(`Invalid manifest "${filePath}": expected a JSON object.`);
  }
  const parsed = parsedUnknown as Partial<ProjectManifest>;
  if (parsed.skills !== undefined && !isPlainObject(parsed.skills)) {
    throw new Error(`Invalid manifest "${filePath}": "skills" must be a JSON object.`);
  }
  const sanitizedSkills: ProjectManifest["skills"] = {};
  if (parsed.skills) {
    for (const [key, val] of Object.entries(parsed.skills)) {
      if (FORBIDDEN_PROFILE_KEYS.has(key)) continue;
      if (!isPlainObject(val)) continue;
      sanitizedSkills[key] = val as ProjectManifest["skills"][string];
    }
  }
  return {
    ...(typeof parsed.$schema === "string" && parsed.$schema.trim()
      ? { $schema: parsed.$schema }
      : {}),
    skills: sanitizedSkills,
    claude: parsed.claude,
    gitExclude: parsed.gitExclude,
    gitIgnore: parsed.gitIgnore,
    includePackageSkills: parsed.includePackageSkills,
  };
}

async function writeManifestFile(filePath: string, manifest: ProjectManifest): Promise<void> {
  const sortedSkills: ProjectManifest["skills"] = {};
  for (const key of Object.keys(manifest.skills).sort()) {
    if (FORBIDDEN_PROFILE_KEYS.has(key)) continue;
    const entry = manifest.skills[key];
    if (!isPlainObject(entry)) continue;
    sortedSkills[key] = entry;
  }
  const output: ProjectManifest = {
    ...(manifest.$schema ? { $schema: manifest.$schema } : {}),
    skills: sortedSkills,
    ...(manifest.claude !== undefined ? { claude: manifest.claude } : {}),
    ...(manifest.gitExclude !== undefined ? { gitExclude: manifest.gitExclude } : {}),
    ...(manifest.gitIgnore !== undefined ? { gitIgnore: manifest.gitIgnore } : {}),
    ...(manifest.includePackageSkills !== undefined
      ? { includePackageSkills: manifest.includePackageSkills }
      : {}),
  };
  await writeFileAtomic(filePath, JSON.stringify(output, null, 2) + "\n");
}

export async function loadProjectManifest(projectDir: string): Promise<ProjectManifest | null> {
  return readManifestFile(getProjectManifestPath(projectDir));
}

export async function saveProjectManifest(
  projectDir: string,
  manifest: ProjectManifest,
): Promise<void> {
  await writeManifestFile(getProjectManifestPath(projectDir), manifest);
}

export async function loadProjectLocalManifest(
  projectDir: string,
): Promise<ProjectManifest | null> {
  return readManifestFile(getProjectLocalManifestPath(projectDir));
}

export async function saveProjectLocalManifest(
  projectDir: string,
  manifest: ProjectManifest,
): Promise<void> {
  await writeManifestFile(getProjectLocalManifestPath(projectDir), manifest);
}

export async function removeManifestIfEmpty(
  filePath: string,
  defaults?: { claude?: boolean },
): Promise<void> {
  const manifest = await readManifestFile(filePath);
  if (!manifest || Object.keys(manifest.skills).length > 0) {
    return;
  }
  const hasExplicitClaudeOverride =
    manifest.claude !== undefined &&
    (defaults?.claude !== undefined
      ? manifest.claude !== defaults.claude
      : manifest.claude === false);
  // Preserve manifest files that still hold explicit non-default project settings
  if (
    manifest.includePackageSkills !== undefined ||
    manifest.gitIgnore === "gitignore" ||
    manifest.gitIgnore === "none" ||
    manifest.gitExclude === false ||
    hasExplicitClaudeOverride
  ) {
    return;
  }
  await fs.rm(filePath, { force: true });
}

export interface MergedProjectManifest {
  shared: ProjectManifest | null;
  local: ProjectManifest | null;
  merged: ProjectManifest | null;
}

export async function loadMergedProjectManifest(
  projectDir: string,
): Promise<MergedProjectManifest> {
  const [shared, local] = await Promise.all([
    loadProjectManifest(projectDir),
    loadProjectLocalManifest(projectDir),
  ]);

  if (!shared && !local) {
    return { shared: null, local: null, merged: null };
  }

  const merged: ProjectManifest = {
    skills: {
      ...(shared?.skills ?? {}),
      ...(local?.skills ?? {}),
    },
    claude: local?.claude ?? shared?.claude,
    gitExclude: local?.gitExclude ?? shared?.gitExclude,
    // Shared repo policy (.skillctl.json) takes precedence for tracked .gitignore strategy
    gitIgnore: shared?.gitIgnore ?? local?.gitIgnore,
    includePackageSkills: local?.includePackageSkills ?? shared?.includePackageSkills,
  };

  return { shared, local, merged };
}
