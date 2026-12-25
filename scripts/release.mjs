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

function compareSemverCore(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function bumpVersion(current, bump) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) {
    if (compareSemverCore(bump, current) <= 0) {
      throw new Error(
        `Target version "${bump}" must be strictly greater than current version "${current}".`,
      );
    }
    return bump;
  }
  const parts = current.split(".").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid current version: ${current}`);
  }
  const [major, minor, patch] = parts;
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Invalid bump "${bump}". Use: patch | minor | major | X.Y.Z`);
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const localNpm = args.includes("--local-npm");
  const bumpArg = args.find((a) => !a.startsWith("-"));

  if (!bumpArg) {
    console.error("Usage: pnpm release <patch|minor|major|X.Y.Z> [--dry-run] [--local-npm]");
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

  const changelogPath = path.join(rootDir, "CHANGELOG.md");
  if (fs.existsSync(changelogPath)) {
    const changelog = fs.readFileSync(changelogPath, "utf8");
    const escapedNext = nextVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasSection = new RegExp(`(?:^|\\n)## \\[${escapedNext}\\]`).test(changelog);
    if (!hasSection) {
      console.error(
        `Error: CHANGELOG.md is missing a "## [${nextVersion}]" section. Add release notes before tagging.`,
      );
      process.exit(1);
    }
  }

  // 1b. Pre-flight check: ensure tag v<nextVersion> does not already exist locally or on origin
  const releaseTag = `v${nextVersion}`;
  try {
    run("git", ["rev-parse", "-q", "--verify", `refs/tags/${releaseTag}`], { capture: true });
    console.error(`Error: local git tag "${releaseTag}" already exists.`);
    process.exit(1);
  } catch {
    // Expected: tag does not exist locally
  }
  if (!dryRun) {
    try {
      const remoteTag = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${releaseTag}`], {
        capture: true,
      }).trim();
      if (remoteTag) {
        console.error(`Error: remote git tag "${releaseTag}" already exists on origin.`);
        process.exit(1);
      }
    } catch {
      console.warn(`Warning: could not check remote tags on origin (offline or unreachable).`);
    }
  }

  // 2. Verify local npm auth only when --local-npm is explicitly requested
  if (localNpm) {
    try {
      const user = run("npm", ["whoami"], { capture: true }).trim();
      console.log(`✓ npm authenticated as ${user}`);
    } catch {
      console.error(
        "Error: not logged into npm. Run `npm login` first (or omit --local-npm to publish via GitHub Actions).",
      );
      process.exit(1);
    }
  }

  // 3. Run checks
  console.log(
    "→ Running lint, format:check, typecheck, build, check-docs, tests, smoke-test, and audit...",
  );
  run("pnpm", ["lint"]);
  run("pnpm", ["format:check"]);
  run("pnpm", ["typecheck"]);
  run("pnpm", ["build"]);
  run("pnpm", ["check-docs"]);
  run("pnpm", ["test"]);
  run("pnpm", ["smoke-test"]);
  run("pnpm", ["audit"]);

  if (dryRun) {
    console.log(
      `\n✓ Dry run passed! Would bump ${currentVersion} → ${nextVersion}, tag v${nextVersion}, and push to origin/main${localNpm ? " + run local npm publish" : " (triggering GitHub Actions release + npm provenance)"}.\n`,
    );
    return;
  }

  // 4. Bump version in package.json (single source of truth for CLI) and docs/index.html
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  const filesToStage = ["package.json"];
  const docsPath = path.join(rootDir, "docs", "index.html");
  if (fs.existsSync(docsPath)) {
    const docsSrc = fs.readFileSync(docsPath, "utf8");
    const escapedCur = currentVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const versionBadgeRe = new RegExp(`\\bv${escapedCur}\\b`, "g");
    const matches = docsSrc.match(versionBadgeRe) ?? [];
    if (matches.length === 0) {
      console.warn(`Warning: did not find "v${currentVersion}" in docs/index.html to update.`);
    } else {
      const updatedDocs = docsSrc.replace(versionBadgeRe, `v${nextVersion}`);
      fs.writeFileSync(docsPath, updatedDocs, "utf8");
      filesToStage.push("docs/index.html");
    }
  }

  // 5. Rebuild dist/
  run("pnpm", ["build"]);

  // 6. Commit, tag, push only main + the new release tag (triggers .github/workflows/release.yml)
  run("git", ["add", ...filesToStage]);
  run("git", ["commit", "-m", `chore: release ${releaseTag}`]);
  run("git", ["tag", "-a", releaseTag, "-m", releaseTag]);
  run("git", ["push", "origin", "main", releaseTag]);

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
    console.log(`  https://github.com/rogreyroom/skillctl/actions/workflows/release.yml\n`);
  }
}

main();
