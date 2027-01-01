import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import { configExists, loadConfig } from "../config.js";
import { listBundledSkillNames } from "../install/sources.js";
import { isOfflineMode, loadLibraryIndex } from "../library.js";
import { pathExists } from "../linker.js";
import {
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  isSafeSkillSegment,
  resolveSafeChildPath,
} from "../paths.js";
import { sanitizeTerminalText } from "../ui.js";
import { compareSemver, fetchLatestVersion, writeUpdateCache } from "../update-check.js";
import { PKG_NAME, PKG_VERSION } from "../version.js";
import { runInstallCommand } from "./install.js";

export type PackageManager = "npm" | "pnpm" | "bun" | "brew";

export const HOMEBREW_FORMULA = "rogreyroom/tap/skillctl";

export interface UpgradeInstallDetection {
  manager: PackageManager;
  isLocalCheckout: boolean;
}

const HOMEBREW_PATH_RE =
  /(?:^|\/)(?:cellar\/skillctl|homebrew\/cellar\/skillctl|\.linuxbrew\/cellar\/skillctl|opt\/skillctl)(?:\/|$)/;
const PNPM_PATH_RE = /(?:^|[/.])pnpm(?:\/|$)/;
const BUN_PATH_RE = /(?:^|[/.])bun(?:\/|$)/;
const NPM_SKILLCTL_PATH_RE = /(?:^|\/)node_modules\/@rogreyroom\/skillctl(?:\/|$)/;

export interface UpgradeBinConflict {
  binPath: string;
  resolvedTarget: string | null;
  existingManager: PackageManager | "unknown";
  targetManager: PackageManager;
}

function classifyManagerFromNormalizedPath(normalized: string): PackageManager | null {
  if (HOMEBREW_PATH_RE.test(normalized)) {
    return "brew";
  }
  if (PNPM_PATH_RE.test(normalized)) {
    return "pnpm";
  }
  if (BUN_PATH_RE.test(normalized)) {
    return "bun";
  }
  if (NPM_SKILLCTL_PATH_RE.test(normalized)) {
    return "npm";
  }
  return null;
}

export function detectInstallMethod(
  pkgRoot: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  argv1: string = process.argv[1] ?? "",
): UpgradeInstallDetection {
  const isLocalCheckout = fs.existsSync(path.join(pkgRoot, ".git"));
  const normalized = `${pkgRoot}\0${argv1}`.replace(/\\/g, "/").toLowerCase();

  if (HOMEBREW_PATH_RE.test(normalized)) {
    return { manager: "brew", isLocalCheckout };
  }
  if (PNPM_PATH_RE.test(normalized)) {
    return { manager: "pnpm", isLocalCheckout };
  }
  if (BUN_PATH_RE.test(normalized)) {
    return { manager: "bun", isLocalCheckout };
  }
  return { manager: "npm", isLocalCheckout };
}

function getUninstallCommand(manager: PackageManager, pkgName: string = PKG_NAME): string {
  if (manager === "brew") return "brew uninstall skillctl";
  if (manager === "pnpm") return `pnpm remove -g ${pkgName}`;
  if (manager === "bun") return `bun remove -g ${pkgName}`;
  return `npm uninstall -g ${pkgName}`;
}

function getManagerDisplayName(manager: PackageManager | "unknown"): string {
  if (manager === "brew") return "Homebrew";
  return manager;
}

export function inspectBinConflictAtPath(
  binPath: string,
  targetManager: PackageManager,
): UpgradeBinConflict | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(binPath);
  } catch {
    return null;
  }

  let linkTarget: string | null = null;
  let realPath: string | null = null;
  if (stat.isSymbolicLink()) {
    try {
      linkTarget = fs.readlinkSync(binPath);
    } catch {
      linkTarget = null;
    }
    try {
      realPath = fs.realpathSync(binPath);
    } catch {
      realPath = linkTarget ? path.resolve(path.dirname(binPath), linkTarget) : null;
    }
  } else {
    try {
      realPath = fs.realpathSync(binPath);
    } catch {
      realPath = binPath;
    }
  }

  const probe = [linkTarget, realPath].filter(Boolean).join("\0").replace(/\\/g, "/").toLowerCase();
  let existingManager: PackageManager | "unknown" =
    classifyManagerFromNormalizedPath(probe) ?? "unknown";

  if (existingManager === "unknown" && stat.isFile() && /\.(?:cmd|bat|ps1)$/i.test(binPath)) {
    try {
      const content = fs
        .readFileSync(binPath, "utf8")
        .slice(0, 2048)
        .replace(/\\/g, "/")
        .toLowerCase();
      existingManager = classifyManagerFromNormalizedPath(content) ?? "unknown";
    } catch {
      // ignore unreadable shim
    }
  }

  if (existingManager === targetManager) {
    return null;
  }

  return {
    binPath,
    resolvedTarget: realPath ?? linkTarget,
    existingManager,
    targetManager,
  };
}

function runPrefixQuery(cmd: string, args: string[]): string | null {
  try {
    if (process.platform === "win32" && cmd === "npm") {
      const npmCliJs = path.join(
        path.dirname(process.execPath),
        "node_modules",
        "npm",
        "bin",
        "npm-cli.js",
      );
      if (fs.existsSync(npmCliJs)) {
        const out = execFileSync(process.execPath, [npmCliJs, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        return out || null;
      }
    }
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32",
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function defaultDetectUpgradeBinConflict(targetManager: PackageManager): UpgradeBinConflict | null {
  if (targetManager === "npm") {
    const prefix = runPrefixQuery("npm", ["prefix", "-g"]);
    if (!prefix) return null;
    const candidates =
      process.platform === "win32"
        ? [path.join(prefix, "skillctl.cmd"), path.join(prefix, "skillctl")]
        : [path.join(prefix, "bin", "skillctl")];
    for (const binPath of candidates) {
      const conflict = inspectBinConflictAtPath(binPath, targetManager);
      if (conflict) return conflict;
    }
    return null;
  }

  if (targetManager === "brew") {
    const prefix = runPrefixQuery("brew", ["--prefix"]);
    if (!prefix) return null;
    return inspectBinConflictAtPath(path.join(prefix, "bin", "skillctl"), targetManager);
  }

  return null;
}

function printUpgradeBinConflict(
  conflict: UpgradeBinConflict,
  pkgName: string,
  upgradeDisplay: string,
): void {
  const safeBinPath = sanitizeTerminalText(conflict.binPath);
  const safeTarget = conflict.resolvedTarget ? sanitizeTerminalText(conflict.resolvedTarget) : null;
  const targetName = getManagerDisplayName(conflict.targetManager);

  if (conflict.existingManager !== "unknown") {
    const ownerName = getManagerDisplayName(conflict.existingManager);
    const ownerUpgrade = getUpgradeCommand(conflict.existingManager, pkgName).display;
    const ownerUninstall = getUninstallCommand(conflict.existingManager, pkgName);
    const targetSuffix = safeTarget && safeTarget !== safeBinPath ? ` (→ ${safeTarget})` : "";

    console.error(
      pc.yellow(
        `\n! Cannot upgrade via ${targetName}: ${safeBinPath} is already managed by ${ownerName}${targetSuffix}.`,
      ),
    );
    console.error(pc.dim(`  Upgrade with ${ownerName}: ${ownerUpgrade}`));
    console.error(pc.dim(`  Or switch managers: ${ownerUninstall} && ${upgradeDisplay}`));
  } else {
    const targetSuffix = safeTarget && safeTarget !== safeBinPath ? ` (→ ${safeTarget})` : "";
    console.error(
      pc.yellow(
        `\n! Cannot upgrade via ${targetName}: ${safeBinPath} already exists${targetSuffix} and is not managed by ${targetName}.`,
      ),
    );
    console.error(pc.dim(`  Remove or move ${safeBinPath} first, then re-run: ${upgradeDisplay}`));
  }
}

export function getUpgradeCommand(
  manager: PackageManager,
  pkgName: string = PKG_NAME,
): { cmd: string; args: string[]; display: string } {
  if (manager === "brew") {
    return {
      cmd: "brew",
      args: ["upgrade", HOMEBREW_FORMULA],
      display: `brew update && brew upgrade ${HOMEBREW_FORMULA}`,
    };
  }
  const spec = `${pkgName}@latest`;
  if (manager === "pnpm") {
    return {
      cmd: "pnpm",
      args: ["add", "-g", spec],
      display: `pnpm add -g ${spec}`,
    };
  }
  if (manager === "bun") {
    return {
      cmd: "bun",
      args: ["add", "-g", spec],
      display: `bun add -g ${spec}`,
    };
  }
  return {
    cmd: "npm",
    args: ["install", "-g", spec],
    display: `npm install -g ${spec}`,
  };
}

function isBundledOriginSource(source?: string): boolean {
  if (!source) return false;
  const trimmed = source.trim().toLowerCase();
  return (
    trimmed === "rogreyroom/skillctl" ||
    /^https?:\/\/github\.com\/rogreyroom\/skillctl(?:\/|\.git|$)/.test(trimmed) ||
    /^git@github\.com:rogreyroom\/skillctl(?:\.git)?$/.test(trimmed)
  );
}

interface InstalledBundledState {
  allBundled: string[];
  installedRefreshable: string[];
  pinnedSkipped: string[];
  privateSkipped: string[];
  thirdPartySkipped: string[];
}

async function discoverInstalledBundledState(
  force: boolean,
  extraBundledNames: readonly string[] = [],
): Promise<InstalledBundledState | null> {
  const hasConfig = await configExists();
  const config = await loadConfig();
  const librarySkillsDir = getLibrarySkillsDir(config.libraryPath);
  if (!hasConfig && !(await pathExists(librarySkillsDir))) return null;

  const localBundled = await listBundledSkillNames();
  const allBundled = [
    ...new Set([...localBundled, ...extraBundledNames.filter((n) => isSafeSkillSegment(n))]),
  ].sort();
  if (allBundled.length === 0) return null;

  const index = await loadLibraryIndex(config.libraryPath);
  const privateLibraryDir = getPrivateLibraryPath(config);

  const installedRefreshable: string[] = [];
  const pinnedSkipped: string[] = [];
  const privateSkipped: string[] = [];
  const thirdPartySkipped: string[] = [];

  for (const name of allBundled) {
    const privPath = resolveSafeChildPath(privateLibraryDir, name);
    const pubPath = resolveSafeChildPath(librarySkillsDir, name);
    const entry = index.skills[name];

    if ((await pathExists(privPath)) || entry?.private) {
      privateSkipped.push(name);
      continue;
    }

    if (!(await pathExists(pubPath))) {
      continue;
    }

    if (!isBundledOriginSource(entry?.source)) {
      thirdPartySkipped.push(name);
      continue;
    }

    if (entry?.pinned && !force) {
      pinnedSkipped.push(name);
      continue;
    }

    installedRefreshable.push(name);
  }

  return {
    allBundled,
    installedRefreshable,
    pinnedSkipped,
    privateSkipped,
    thirdPartySkipped,
  };
}

function resolveInstalledSkillctlBinary(): {
  command: string;
  prefixArgs: string[];
} {
  if (process.platform !== "win32") {
    return { command: "skillctl", prefixArgs: [] };
  }
  const pathEnv = process.env.PATH || process.env.Path || "";
  const isRegularFile = (p: string): boolean => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of [".exe", ".EXE", ".cmd", ".CMD"]) {
      const candidate = path.join(dir, `skillctl${ext}`);
      if (!isRegularFile(candidate)) continue;
      if (ext.toLowerCase() === ".exe") {
        return { command: candidate, prefixArgs: [] };
      }
      // Parse npm/pnpm .cmd shim to spawn node.exe directly without shell:true
      try {
        const shim = fs.readFileSync(candidate, "utf8");
        const m = shim.match(/"%(?:~?dp0)%[\\/]([^"\r\n]+\.(?:m?js|cjs))"/i);
        if (m?.[1]) {
          const scriptPath = path.resolve(path.dirname(candidate), m[1]);
          if (isRegularFile(scriptPath)) {
            return { command: process.execPath, prefixArgs: [scriptPath] };
          }
        }
      } catch {
        // continue scanning PATH
      }
    }
  }
  return { command: "skillctl", prefixArgs: [] };
}

function defaultRunInstalledSkillctl(args: string[]): void {
  const resolved = resolveInstalledSkillctlBinary();
  execFileSync(resolved.command, [...resolved.prefixArgs, ...args], {
    stdio: "inherit",
  });
}

function defaultReadInstalledSkillctlVersion(): string | null {
  try {
    const resolved = resolveInstalledSkillctlBinary();
    const out = execFileSync(resolved.command, [...resolved.prefixArgs, "--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = out.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function defaultReadInstalledSkillctlBundledNames(): string[] | null {
  try {
    const resolved = resolveInstalledSkillctlBinary();
    const out = execFileSync(
      resolved.command,
      [...resolved.prefixArgs, "install", "--bundled", "--list", "--json"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const parsed = JSON.parse(out) as { skills?: Array<{ name?: unknown }> };
    if (!Array.isArray(parsed.skills)) return null;
    const names = parsed.skills
      .map((s) => (typeof s?.name === "string" ? s.name : ""))
      .filter((name) => Boolean(name) && isSafeSkillSegment(name));
    return names.length > 0 ? [...new Set(names)].sort() : null;
  } catch {
    return null;
  }
}

async function refreshBundledSkillsAfterUpgrade(options: {
  explicitBundled: boolean;
  global?: boolean;
  force?: boolean;
  useSubprocess: boolean;
  runSkillctlFn?: (args: string[]) => void;
  readInstalledBundledNamesFn?: () => string[] | null;
}): Promise<void> {
  // When invoking the newly upgraded binary in a subprocess (e.g. Homebrew/pnpm versioned dirs),
  // probe its bundled skill catalog first so newly added bundled skills are also checked against
  // existing private, pinned, or third-party skills before building `--exclude`.
  const subprocessBundledNames =
    options.useSubprocess && options.explicitBundled
      ? options.readInstalledBundledNamesFn
        ? options.readInstalledBundledNamesFn()
        : options.runSkillctlFn
          ? null
          : defaultReadInstalledSkillctlBundledNames()
      : null;

  const state = await discoverInstalledBundledState(
    Boolean(options.force),
    subprocessBundledNames ?? [],
  );

  // If library isn't configured yet and --bundled wasn't explicitly requested, do nothing
  if (!state && !options.explicitBundled) {
    return;
  }

  const pinnedSkipped = state?.pinnedSkipped ?? [];
  const privateSkipped = state?.privateSkipped ?? [];
  const thirdPartySkipped = state?.thirdPartySkipped ?? [];
  const excludedList = [
    ...new Set([...pinnedSkipped, ...privateSkipped, ...thirdPartySkipped]),
  ].sort();

  const logSkippedNotes = (indent = "  ") => {
    if (pinnedSkipped.length > 0) {
      console.log(
        pc.dim(
          `${indent}Skipping pinned bundled skill(s): ${pinnedSkipped.join(", ")} (pass --force to override).`,
        ),
      );
    }
    if (privateSkipped.length > 0) {
      console.log(pc.dim(`${indent}Skipping private skill(s): ${privateSkipped.join(", ")}.`));
    }
    if (thirdPartySkipped.length > 0) {
      console.log(
        pc.dim(
          `${indent}Skipping local/third-party skill(s) with non-bundled source: ${thirdPartySkipped.join(", ")}.`,
        ),
      );
    }
  };

  let targetSkills: string[] | null = null;
  let excludeSkills: string[] | null = null;
  if (options.explicitBundled) {
    if (excludedList.length > 0) {
      const subprocessAllExcluded =
        Array.isArray(subprocessBundledNames) &&
        subprocessBundledNames.length > 0 &&
        subprocessBundledNames.every((n) => excludedList.includes(n));
      if (
        state &&
        ((state.allBundled.every((n) => excludedList.includes(n)) && !options.useSubprocess) ||
          subprocessAllExcluded)
      ) {
        logSkippedNotes("");
        return;
      }
      // Use --exclude so any newly added bundled skill in the upgraded package is still installed
      excludeSkills = excludedList;
    }
  } else {
    if (!state || state.installedRefreshable.length === 0) {
      if (pinnedSkipped.length > 0) {
        logSkippedNotes("");
      }
      return;
    }
    targetSkills = state.installedRefreshable;
  }

  const cliArgs = ["install", "--bundled", "--overwrite", "--yes"];
  if (targetSkills && targetSkills.length > 0) {
    cliArgs.push("--skill", targetSkills.join(","));
  }
  if (excludeSkills && excludeSkills.length > 0) {
    cliArgs.push("--exclude", excludeSkills.join(","));
  }
  if (options.global) {
    cliArgs.push("--global");
  }

  const label = targetSkills ? targetSkills.join(", ") : "all built-in companion skills";
  console.log(`\n${pc.cyan("◆")} Refreshing bundled skill(s) (${pc.bold(label)})...`);
  logSkippedNotes("  ");

  try {
    if (options.useSubprocess || options.runSkillctlFn) {
      const runner = options.runSkillctlFn ?? defaultRunInstalledSkillctl;
      runner(cliArgs);
    } else {
      await runInstallCommand(undefined, {
        bundled: true,
        overwrite: true,
        yes: true,
        ...(targetSkills ? { skill: targetSkills } : {}),
        ...(excludeSkills ? { exclude: excludeSkills } : {}),
        ...(options.global ? { global: true } : {}),
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      pc.yellow(`! Could not refresh bundled skill(s) automatically: ${sanitizeTerminalText(msg)}`),
    );
    console.error(pc.dim(`  Run manually: skillctl ${cliArgs.join(" ")}`));
    process.exitCode = 1;
  }
}

export interface UpgradeCommandOptions {
  check?: boolean;
  force?: boolean;
  bundled?: boolean;
  global?: boolean;
  manager?: string;
  offline?: boolean;
  json?: boolean;
  // Injectable hooks for tests
  currentVersion?: string;
  pkgName?: string;
  pkgRoot?: string;
  argv1?: string;
  fetchFn?: typeof fetch;
  execFn?: (cmd: string, args: string[]) => void;
  runSkillctlFn?: (args: string[]) => void;
  readInstalledVersionFn?: () => string | null;
  readInstalledBundledNamesFn?: () => string[] | null;
  detectBinConflictFn?: (manager: PackageManager) => UpgradeBinConflict | null;
}

export async function runUpgradeCommand(options: UpgradeCommandOptions = {}): Promise<void> {
  const currentVersion = options.currentVersion ?? PKG_VERSION;
  const pkgName = options.pkgName ?? PKG_NAME;
  if (isOfflineMode(options.offline)) {
    const msg =
      "Cannot check or upgrade skillctl from registry.npmjs.org in --offline mode. Re-run without --offline when online (or run `skillctl install --bundled --overwrite` to refresh built-in skills offline).";
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            package: pkgName,
            current: currentVersion,
            latest: null,
            updateAvailable: false,
            offline: true,
            error: msg,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }
  const detected = detectInstallMethod(options.pkgRoot, options.argv1);

  let manager: PackageManager = detected.manager;
  if (options.manager) {
    const normalized = options.manager.toLowerCase();
    if (
      normalized !== "npm" &&
      normalized !== "pnpm" &&
      normalized !== "bun" &&
      normalized !== "brew"
    ) {
      console.error(
        pc.red(
          `Unsupported package manager "${sanitizeTerminalText(options.manager)}". Use: npm, pnpm, bun, or brew.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    manager = normalized;
  }

  const latest = await fetchLatestVersion(pkgName, options.fetchFn);
  if (!latest) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            current: currentVersion,
            latest: null,
            updateAvailable: false,
            error: "Could not reach registry.npmjs.org",
          },
          null,
          2,
        ),
      );
    } else {
      console.error(
        pc.red(`Could not check latest version of ${pkgName} from registry.npmjs.org.`),
      );
    }
    process.exitCode = 1;
    return;
  }

  if (!options.check && !options.json) {
    writeUpdateCache(latest);
  }

  const safeLatest = sanitizeTerminalText(latest);
  const updateAvailable = compareSemver(latest, currentVersion) > 0;
  const upgradeCmd = getUpgradeCommand(manager, pkgName);

  if (options.check || options.json) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            package: pkgName,
            current: currentVersion,
            latest,
            updateAvailable,
            manager,
            isLocalCheckout: detected.isLocalCheckout,
            command: upgradeCmd.display,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (updateAvailable) {
      console.log(
        `${pc.cyan("◆")} Update available: ${pc.dim(`v${currentVersion}`)} → ${pc.green(`v${safeLatest}`)}`,
      );
      console.log(`  Run ${pc.bold("skillctl upgrade")} (${pc.dim(upgradeCmd.display)})`);
    } else {
      console.log(
        `${pc.green("✓")} ${pkgName} is already up to date (${pc.bold(`v${currentVersion}`)}).`,
      );
    }
    return;
  }

  if (!updateAvailable && !options.force) {
    console.log(
      `${pc.green("✓")} ${pkgName} is already up to date (${pc.bold(`v${currentVersion}`)}).`,
    );
    if (options.bundled === true) {
      await refreshBundledSkillsAfterUpgrade({
        explicitBundled: true,
        global: options.global,
        force: options.force,
        useSubprocess: false,
        runSkillctlFn: options.runSkillctlFn,
      });
    }
    return;
  }

  if (detected.isLocalCheckout && !options.manager) {
    console.log(`${pc.yellow("!")} skillctl appears to be running from a local git checkout.`);
    console.log(
      `  Update via ${pc.bold("git pull && pnpm build")}, or pass ${pc.bold("--manager npm|pnpm|bun|brew")} to install globally.`,
    );
    if (options.bundled === true) {
      await refreshBundledSkillsAfterUpgrade({
        explicitBundled: true,
        global: options.global,
        force: options.force,
        useSubprocess: false,
        runSkillctlFn: options.runSkillctlFn,
      });
    }
    return;
  }

  const detectBinConflict =
    options.detectBinConflictFn ?? (options.execFn ? () => null : defaultDetectUpgradeBinConflict);
  const binConflict = detectBinConflict(manager);
  if (binConflict) {
    printUpgradeBinConflict(binConflict, pkgName, upgradeCmd.display);
    process.exitCode = 1;
    return;
  }

  console.log(
    `${pc.cyan("◆")} Upgrading ${pc.bold(pkgName)}: ${pc.dim(`v${currentVersion}`)} → ${pc.green(`v${safeLatest}`)}`,
  );
  console.log(pc.dim(`  $ ${upgradeCmd.display}`));

  const runExec =
    options.execFn ??
    ((cmd: string, args: string[]) => {
      if (process.platform === "win32" && cmd === "npm") {
        const npmCliJs = path.join(
          path.dirname(process.execPath),
          "node_modules",
          "npm",
          "bin",
          "npm-cli.js",
        );
        if (fs.existsSync(npmCliJs)) {
          execFileSync(process.execPath, [npmCliJs, ...args], {
            stdio: "inherit",
          });
          return;
        }
      }
      execFileSync(cmd, args, {
        stdio: "inherit",
        shell: process.platform === "win32",
      });
    });

  const readInstalledVersion =
    options.readInstalledVersionFn ??
    (options.execFn ? () => null : defaultReadInstalledSkillctlVersion);

  try {
    if (manager === "brew") {
      try {
        runExec("brew", ["update"]);
      } catch (updateErr) {
        const updateMsg = updateErr instanceof Error ? updateErr.message : String(updateErr);
        console.error(
          pc.yellow(
            `! brew update failed (${sanitizeTerminalText(updateMsg)}); continuing with brew upgrade...`,
          ),
        );
      }
    }
    runExec(upgradeCmd.cmd, upgradeCmd.args);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(pc.red(`\nUpgrade failed: ${sanitizeTerminalText(msg)}`));
    if (/\bEEXIST\b|file already exists/i.test(msg)) {
      console.error(
        pc.dim(
          "  An existing skillctl binary from another package manager is blocking this install. Uninstall the other installation first (e.g. `brew uninstall skillctl`) or upgrade with the package manager that owns it.",
        ),
      );
    } else {
      console.error(pc.dim(`  Try running manually: ${upgradeCmd.display}`));
    }
    process.exitCode = 1;
    return;
  }

  if (manager === "brew" && updateAvailable) {
    const installedVersion = readInstalledVersion();
    if (installedVersion) {
      const safeInstalled = sanitizeTerminalText(installedVersion);
      if (compareSemver(installedVersion, currentVersion) <= 0) {
        console.error(
          pc.yellow(
            `\n! Homebrew did not upgrade ${pkgName} (still at v${safeInstalled}; npm latest is v${safeLatest}).`,
          ),
        );
        console.error(
          pc.dim(
            `  The Homebrew tap (${HOMEBREW_FORMULA}) may not have published v${safeLatest} yet.`,
          ),
        );
        console.error(pc.dim(`  Try again shortly: ${upgradeCmd.display}`));
        process.exitCode = 1;
        return;
      }
      if (compareSemver(installedVersion, latest) < 0) {
        console.log(
          `\n${pc.yellow("!")} Upgraded ${pkgName} to ${pc.bold(`v${safeInstalled}`)}, but ${pc.bold(`v${safeLatest}`)} is not yet available in Homebrew tap (${HOMEBREW_FORMULA}).`,
        );
        console.log(pc.dim(`  Try again shortly: ${upgradeCmd.display}`));
      } else {
        console.log(`\n${pc.green("✓")} Upgraded ${pkgName} to ${pc.bold(`v${safeInstalled}`)}!`);
      }
    } else {
      console.log(`\n${pc.green("✓")} Upgraded ${pkgName} to ${pc.bold(`v${safeLatest}`)}!`);
    }
  } else {
    console.log(`\n${pc.green("✓")} Upgraded ${pkgName} to ${pc.bold(`v${safeLatest}`)}!`);
  }

  if (options.bundled !== false) {
    await refreshBundledSkillsAfterUpgrade({
      explicitBundled: options.bundled === true,
      global: options.global,
      force: options.force,
      useSubprocess: true,
      runSkillctlFn: options.runSkillctlFn,
      readInstalledBundledNamesFn: options.readInstalledBundledNamesFn,
    });
  }
}
