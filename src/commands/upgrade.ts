import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import { sanitizeTerminalText } from "../ui.js";
import {
  compareSemver,
  fetchLatestVersion,
  writeUpdateCache,
} from "../update-check.js";
import { PKG_NAME, PKG_VERSION } from "../version.js";

export type PackageManager = "npm" | "pnpm" | "bun";

export interface UpgradeInstallDetection {
  manager: PackageManager;
  isLocalCheckout: boolean;
}

export function detectInstallMethod(
  pkgRoot: string = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  ),
  argv1: string = process.argv[1] ?? "",
): UpgradeInstallDetection {
  const isLocalCheckout = fs.existsSync(path.join(pkgRoot, ".git"));
  const normalized = `${pkgRoot}\0${argv1}`.replace(/\\/g, "/").toLowerCase();

  if (/(?:^|[/.])pnpm(?:\/|$)/.test(normalized)) {
    return { manager: "pnpm", isLocalCheckout };
  }
  if (/(?:^|[/.])bun(?:\/|$)/.test(normalized)) {
    return { manager: "bun", isLocalCheckout };
  }
  return { manager: "npm", isLocalCheckout };
}

export function getUpgradeCommand(
  manager: PackageManager,
  pkgName: string = PKG_NAME,
): { cmd: string; args: string[]; display: string } {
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

export interface UpgradeCommandOptions {
  check?: boolean;
  force?: boolean;
  manager?: string;
  json?: boolean;
  // Injectable hooks for tests
  currentVersion?: string;
  pkgName?: string;
  pkgRoot?: string;
  argv1?: string;
  fetchFn?: typeof fetch;
  execFn?: (cmd: string, args: string[]) => void;
}

export async function runUpgradeCommand(
  options: UpgradeCommandOptions = {},
): Promise<void> {
  const currentVersion = options.currentVersion ?? PKG_VERSION;
  const pkgName = options.pkgName ?? PKG_NAME;
  const detected = detectInstallMethod(options.pkgRoot, options.argv1);

  let manager: PackageManager = detected.manager;
  if (options.manager) {
    const normalized = options.manager.toLowerCase();
    if (normalized !== "npm" && normalized !== "pnpm" && normalized !== "bun") {
      console.error(
        pc.red(
          `Unsupported package manager "${sanitizeTerminalText(options.manager)}". Use: npm, pnpm, or bun.`,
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
        pc.red(
          `Could not check latest version of ${pkgName} from registry.npmjs.org.`,
        ),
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
    return;
  }

  if (detected.isLocalCheckout && !options.manager) {
    console.log(
      `${pc.yellow("!")} skillctl appears to be running from a local git checkout.`,
    );
    console.log(
      `  Update via ${pc.bold("git pull && pnpm build")}, or pass ${pc.bold("--manager npm|pnpm|bun")} to install globally.`,
    );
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

  try {
    runExec(upgradeCmd.cmd, upgradeCmd.args);
    console.log(
      `\n${pc.green("✓")} Upgraded ${pkgName} to ${pc.bold(`v${safeLatest}`)}!`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(pc.red(`\nUpgrade failed: ${sanitizeTerminalText(msg)}`));
    console.error(pc.dim(`  Try running manually: ${upgradeCmd.display}`));
    process.exitCode = 1;
  }
}
