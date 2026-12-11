#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: rootDir,
    stdio: opts.capture ? "pipe" : "inherit",
    encoding: "utf8",
  });
}

function bumpVersion(current, bump) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) return bump;
  const parts = current.split(".").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid current version: ${current}`);
  }
  const [major, minor, patch] = parts;
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(
    `Invalid bump "${bump}". Use: patch | minor | major | X.Y.Z`,
  );
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const localNpm = args.includes("--local-npm");
  const bumpArg = args.find((a) => !a.startsWith("-"));

  if (!bumpArg) {
    console.error(
      "Usage: pnpm release <patch|minor|major|X.Y.Z> [--dry-run] [--local-npm]",
    );
    process.exit(1);
  }

  const pkgPath = path.join(rootDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const currentVersion = pkg.version;
  const nextVersion = bumpVersion(currentVersion, bumpArg);

  console.log(
    `\n◆ skillctl release: ${currentVersion} → ${nextVersion}${dryRun ? " (DRY RUN)" : ""}\n`,
  );

  // 1. Check git branch & clean working tree
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    capture: true,
  }).trim();
  if (branch !== "main") {
    console.error(`Error: must release from "main" (currently on "${branch}").`);
    process.exit(1);
  }

  const dirty = run("git", ["status", "--porcelain"], { capture: true }).trim();
  if (dirty && !dryRun) {
    console.error("Error: working tree is not clean. Commit or stash changes first.");
    process.exit(1);
  }

  // 2. Verify local npm auth only when --local-npm is explicitly requested
  if (localNpm) {
    try {
      const user = run("npm", ["whoami"], { capture: true }).trim();
      console.log(`✓ npm authenticated as ${user}`);
    } catch {
      console.error("Error: not logged into npm. Run `npm login` first (or omit --local-npm to publish via GitHub Actions).");
      process.exit(1);
    }
  }

  // 3. Run checks
  console.log("→ Running typecheck, build, tests, and audit...");
  run("pnpm", ["typecheck"]);
  run("pnpm", ["build"]);
  run("pnpm", ["test"]);
  run("pnpm", ["audit"]);

  if (dryRun) {
    console.log(
      `\n✓ Dry run passed! Would bump ${currentVersion} → ${nextVersion}, tag v${nextVersion}, and push to origin/main${localNpm ? " + run local npm publish" : " (triggering GitHub Actions release + npm provenance)"}.\n`,
    );
    return;
  }

  // 4. Bump version in package.json, src/cli.ts, and docs/index.html
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  const cliPath = path.join(rootDir, "src", "cli.ts");
  let cliSrc = fs.readFileSync(cliPath, "utf8");
  cliSrc = cliSrc
    .replace(`.version("${currentVersion}")`, `.version("${nextVersion}")`)
    .replace(`v${currentVersion}`, `v${nextVersion}`);
  fs.writeFileSync(cliPath, cliSrc, "utf8");

  const docsPath = path.join(rootDir, "docs", "index.html");
  if (fs.existsSync(docsPath)) {
    let docsSrc = fs.readFileSync(docsPath, "utf8");
    docsSrc = docsSrc.replaceAll(`v${currentVersion}`, `v${nextVersion}`);
    fs.writeFileSync(docsPath, docsSrc, "utf8");
  }

  // 5. Rebuild dist/ with new version
  run("pnpm", ["build"]);

  // 6. Commit, tag, push (tag push triggers .github/workflows/release.yml)
  run("git", ["add", "package.json", "src/cli.ts", "docs/index.html"]);
  run("git", ["commit", "-m", `chore: release v${nextVersion}`]);
  run("git", ["tag", "-a", `v${nextVersion}`, "-m", `v${nextVersion}`]);
  run("git", ["push", "origin", "main", "--tags"]);

  // 7. Optional local npm publish (default is GitHub Actions with provenance)
  if (localNpm) {
    run("npm", ["publish"]);
  }

  console.log(`\n✓ Tagged and pushed @rogreyroom/skillctl@${nextVersion}!`);
  if (localNpm) {
    console.log(
      `  Published locally. GitHub Release: https://github.com/rogreyroom/skillctl/releases/tag/v${nextVersion}\n`,
    );
  } else {
    console.log(
      `  GitHub Actions will now publish with npm provenance and create the GitHub Release:`,
    );
    console.log(
      `  https://github.com/rogreyroom/skillctl/actions/workflows/release.yml\n`,
    );
  }
}

main();
