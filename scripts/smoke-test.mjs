#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(rootDir, "package.json"), "utf8"),
);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skillctl-smoke-"));
const packDir = path.join(tmpRoot, "pack");
const prefixDir = path.join(tmpRoot, "prefix");
const fakeHome = path.join(tmpRoot, "home");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(prefixDir, { recursive: true });
fs.mkdirSync(fakeHome, { recursive: true });

try {
  const useShell = process.platform === "win32";

  // 1. Pack the npm tarball just like `npm publish` does
  const tgzName = execFileSync(
    "npm",
    ["pack", "--silent", "--pack-destination", packDir],
    { cwd: rootDir, encoding: "utf8", shell: useShell },
  )
    .trim()
    .split(/\r?\n/)
    .pop();

  if (!tgzName) {
    throw new Error("npm pack did not output a tarball filename");
  }
  const tgzPath = path.join(packDir, tgzName);

  // 2. Install the tarball into an isolated global prefix
  execFileSync(
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      prefixDir,
      "--no-audit",
      "--no-fund",
      tgzPath,
    ],
    { cwd: tmpRoot, stdio: "pipe", encoding: "utf8", shell: useShell },
  );

  const binPath =
    process.platform === "win32"
      ? path.join(prefixDir, "skillctl.cmd")
      : path.join(prefixDir, "bin", "skillctl");

  if (!fs.existsSync(binPath)) {
    throw new Error(`Expected installed CLI binary at ${binPath}`);
  }

  const runEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
    SKILLCTL_NO_UPDATE_CHECK: "1",
  };

  // 3. Verify --version matches package.json
  const versionOut = execFileSync(binPath, ["--version"], {
    cwd: fakeHome,
    env: runEnv,
    encoding: "utf8",
    shell: useShell,
  }).trim();
  if (versionOut !== pkg.version) {
    throw new Error(
      `Version mismatch: expected "${pkg.version}", got "${versionOut}"`,
    );
  }

  // 4. Verify --help renders expected subcommands
  const helpOut = execFileSync(binPath, ["--help"], {
    cwd: fakeHome,
    env: runEnv,
    encoding: "utf8",
    shell: useShell,
  });
  for (const cmd of ["setup", "init", "sync", "doctor", "raycast"]) {
    if (!helpOut.includes(cmd)) {
      throw new Error(`Expected "${cmd}" in --help output`);
    }
  }

  // 5. Verify `status --json` returns clean machine-readable JSON
  const statusOut = execFileSync(binPath, ["status", "--json"], {
    cwd: fakeHome,
    env: runEnv,
    encoding: "utf8",
    shell: useShell,
  });
  const statusJson = JSON.parse(statusOut);
  if (typeof statusJson !== "object" || statusJson === null) {
    throw new Error("Expected JSON object from `skillctl status --json`");
  }

  console.log(
    `✓ Packaged CLI smoke test passed (${pkg.name}@${pkg.version}, ${tgzName})`,
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
