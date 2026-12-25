import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { inspectSkillDir } from "../library.js";
import { isPathInside, isSafeSkillSegment, pathsEqual } from "../paths.js";

const SANDBOX_SKIP_DIRS = new Set(["node_modules", ".npm", ".cache", ".pnpm-store", ".git"]);

/**
 * Scan an isolated installer sandbox (including agent dot-directories like
 * `.agents/`, `.claude/`, `.cursor/`, `.gemini/`, etc.) and deduplicate
 * discovered SKILL.md folders by skill name (preferring real dirs over symlinks).
 */
export async function findInstalledSkillsInSandbox(
  sandboxRoot: string,
  maxDepth = 6,
): Promise<string[]> {
  const realRoot = await fs.realpath(sandboxRoot);
  const byName = new Map<string, { dir: string; isSymlink: boolean }>();
  const visitedRealDirs = new Set<string>();

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (!pathsEqual(realDir, realRoot) && !isPathInside(realDir, realRoot)) {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    try {
      const skillMdPath = path.join(realDir, "SKILL.md");
      const skillMdLstat = await fs.lstat(skillMdPath);
      if (skillMdLstat.isSymbolicLink() || !skillMdLstat.isFile()) {
        throw new Error("SKILL.md is not a regular file");
      }
      const lstat = await fs.lstat(dir);
      const isSymlink = lstat.isSymbolicLink();
      const info = await inspectSkillDir(realDir);
      const name = info.frontmatterName || info.name;
      if (isSafeSkillSegment(name)) {
        const existing = byName.get(name);
        if (!existing || (existing.isSymlink && !isSymlink)) {
          byName.set(name, { dir: realDir, isSymlink });
        }
      }
      return;
    } catch {
      // keep walking
    }

    let entries;
    try {
      entries = await fs.readdir(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (SANDBOX_SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const fullPath = path.join(realDir, entry.name);
      try {
        const targetReal = await fs.realpath(fullPath);
        if (!pathsEqual(targetReal, realRoot) && !isPathInside(targetReal, realRoot)) {
          continue;
        }
        const stat = await fs.stat(targetReal);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      await walk(fullPath, depth + 1);
    }
  }

  await walk(sandboxRoot, 0);
  return [...byName.values()].map((v) => v.dir).sort();
}

export type NpmInstallerRunner = (params: {
  pkgSpec: string;
  token?: string;
  sandboxRoot: string;
  workDir: string;
  silent?: boolean;
}) => Promise<void>;

function buildMinimalNpmSandboxEnv(sandboxRoot: string): NodeJS.ProcessEnv {
  const allowKeys = [
    "PATH",
    "Path",
    "USER",
    "LOGNAME",
    "SystemDrive",
    "USERDOMAIN",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "TMP",
    "TEMP",
    "TMPDIR",
    "TERM",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "npm_config_proxy",
    "npm_config_https_proxy",
    "npm_config_noproxy",
    "npm_config_cafile",
    "npm_config_strict_ssl",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "npm_config_registry",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.HOME = sandboxRoot;
  env.USERPROFILE = sandboxRoot;
  env.XDG_CONFIG_HOME = path.join(sandboxRoot, ".config");
  env.APPDATA = path.join(sandboxRoot, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(sandboxRoot, "AppData", "Local");
  env.npm_config_cache = path.join(sandboxRoot, ".npm-cache");
  env.npm_config_globalconfig = path.join(sandboxRoot, ".npmrc-empty");
  env.npm_config_userconfig = path.join(sandboxRoot, ".npmrc-empty");
  return env;
}

const SAFE_INSTALL_TOKEN_RE = /^[A-Za-z0-9._~+/=:-]+$/;
const SAFE_SHELL_PKG_SPEC_RE = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.~-]+)?$/;
const DEFAULT_NPM_INSTALLER_TIMEOUT_MS = 180_000;

export async function defaultRunNpmSkillInstaller(params: {
  pkgSpec: string;
  token?: string;
  sandboxRoot: string;
  workDir: string;
  silent?: boolean;
}): Promise<void> {
  if (!params.pkgSpec || params.pkgSpec.startsWith("-")) {
    throw new Error(`Invalid npm package specifier "${params.pkgSpec}".`);
  }
  if (params.token && /[\x00-\x1f\x7f]/.test(params.token)) {
    throw new Error("Install token contains unsupported control characters.");
  }
  const args = ["--yes", params.pkgSpec];
  if (params.token) {
    args.push(`--token=${params.token}`);
  }
  const env = buildMinimalNpmSandboxEnv(params.sandboxRoot);

  // Pre-seed standard agent directories and empty npmrc inside the isolated HOME sandbox
  await fs.mkdir(path.join(params.sandboxRoot, ".agents", "skills"), {
    recursive: true,
  });
  await fs.mkdir(path.join(params.sandboxRoot, ".claude", "skills"), {
    recursive: true,
  });
  await fs.writeFile(path.join(params.sandboxRoot, ".npmrc-empty"), "", "utf8");

  // On Windows, invoke npm's npx-cli.js via Node directly so we never pass arguments through cmd.exe (`shell: true`)
  let command = "npx";
  let spawnArgs = args;
  let useShell = false;
  if (process.platform === "win32") {
    const npxCliJs = path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    );
    if (fsSync.existsSync(npxCliJs)) {
      command = process.execPath;
      spawnArgs = [npxCliJs, ...args];
    } else {
      useShell = true;
    }
  }

  if (useShell && !SAFE_SHELL_PKG_SPEC_RE.test(params.pkgSpec)) {
    throw new Error(
      `Package specifier "${params.pkgSpec}" contains unsupported shell metacharacters for shell fallback.`,
    );
  }
  if (useShell && params.token && !SAFE_INSTALL_TOKEN_RE.test(params.token)) {
    throw new Error(
      "Install token contains unsupported control or shell metacharacters for shell fallback.",
    );
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, spawnArgs, {
      cwd: params.workDir,
      env,
      stdio: params.silent ? "ignore" : "inherit",
      shell: useShell,
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Installer "${params.pkgSpec}" timed out after ${Math.round(DEFAULT_NPM_INSTALLER_TIMEOUT_MS / 1000)}s.`,
        ),
      );
    }, DEFAULT_NPM_INSTALLER_TIMEOUT_MS);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Installer "${params.pkgSpec}" exited with code ${code ?? "unknown"}.`));
      }
    });
  });
}
