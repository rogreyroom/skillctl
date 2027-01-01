#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skillctl-smoke-"));
const packDir = path.join(tmpRoot, "pack");
const prefixDir = path.join(tmpRoot, "prefix");
const fakeHome = path.join(tmpRoot, "home");
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(prefixDir, { recursive: true });
fs.mkdirSync(fakeHome, { recursive: true });

function runNpm(args, opts) {
  if (process.platform === "win32") {
    const npmCliJs = path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    );
    if (fs.existsSync(npmCliJs)) {
      return execFileSync(process.execPath, [npmCliJs, ...args], opts);
    }
    const quoteWinArg = (arg) => (/[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg);
    return execFileSync("npm.cmd", args.map(quoteWinArg), {
      ...opts,
      shell: true,
    });
  }
  return execFileSync("npm", args, opts);
}

try {
  // 1. Pack the npm tarball just like `npm publish` does
  const tgzName = runNpm(["pack", "--silent", "--pack-destination", packDir], {
    cwd: rootDir,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/)
    .pop();

  if (!tgzName) {
    throw new Error("npm pack did not output a tarball filename");
  }
  const tgzPath = path.join(packDir, tgzName);

  // 2. Install the tarball into an isolated global prefix
  runNpm(["install", "--global", "--prefix", prefixDir, "--no-audit", "--no-fund", tgzPath], {
    cwd: tmpRoot,
    stdio: "pipe",
    encoding: "utf8",
  });

  const binPath =
    process.platform === "win32"
      ? path.join(prefixDir, "skillctl.cmd")
      : path.join(prefixDir, "bin", "skillctl");

  if (!fs.existsSync(binPath)) {
    throw new Error(`Expected installed CLI binary at ${binPath}`);
  }

  // Verify installed package includes bundled companion skills & CLI entrypoint
  const installedPkgRoot =
    process.platform === "win32"
      ? path.join(prefixDir, "node_modules", ...pkg.name.split("/"))
      : path.join(prefixDir, "lib", "node_modules", ...pkg.name.split("/"));
  const installedEntry = path.join(installedPkgRoot, "dist", "cli.js");
  if (!fs.existsSync(installedEntry)) {
    throw new Error(`Expected installed CLI entrypoint at ${installedEntry}`);
  }
  for (const bundled of ["skillctl", "extract-skill", "write-skill"]) {
    const bundledSkillMd = path.join(installedPkgRoot, "skills", bundled, "SKILL.md");
    if (!fs.existsSync(bundledSkillMd)) {
      throw new Error(`Expected bundled skill in tarball: ${bundledSkillMd}`);
    }
  }

  const runEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
    SKILLCTL_HOME: fakeHome,
    SKILLCTL_CONFIG_DIR: path.join(fakeHome, ".config", "skillctl"),
    SKILLCTL_NO_UPDATE_CHECK: "1",
    CI: "true",
  };

  const runCli = (args, opts = {}) =>
    process.platform === "win32"
      ? execFileSync(process.execPath, [installedEntry, ...args], {
          cwd: opts.cwd ?? fakeHome,
          env: runEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
      : execFileSync(binPath, args, {
          cwd: opts.cwd ?? fakeHome,
          env: runEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

  const runCliAllowFail = (args, opts = {}) => {
    try {
      return { code: 0, stdout: runCli(args, opts), stderr: "" };
    } catch (err) {
      return {
        code: typeof err?.status === "number" ? err.status : 1,
        stdout: String(err?.stdout ?? ""),
        stderr: String(err?.stderr ?? ""),
      };
    }
  };

  // 3. Verify --version matches package.json
  const versionOut = runCli(["--version"]).trim();
  if (versionOut !== pkg.version) {
    throw new Error(`Version mismatch: expected "${pkg.version}", got "${versionOut}"`);
  }

  // 4. Verify --help renders expected subcommands (including v0.13–v0.15 additions)
  const helpOut = runCli(["--help"]);
  for (const cmd of [
    "setup",
    "init",
    "sync",
    "doctor",
    "raycast",
    "uninstall",
    "rename",
    "rollback",
    "outdated",
    "split",
    "audit",
    "eval",
    "ui",
    "watch",
    "mcp",
    "profile",
    "web",
  ]) {
    if (!helpOut.includes(cmd)) {
      throw new Error(`Expected "${cmd}" in --help output`);
    }
  }

  // 5. Verify `status --json` returns clean machine-readable JSON with expected fields
  const statusOut = runCli(["status", "--json"]);
  const statusJson = JSON.parse(statusOut);
  if (
    typeof statusJson !== "object" ||
    statusJson === null ||
    typeof statusJson.libraryPath !== "string" ||
    typeof statusJson.targets !== "object" ||
    statusJson.targets === null ||
    typeof statusJson.project !== "object" ||
    statusJson.project === null
  ) {
    throw new Error(
      "Expected JSON object with libraryPath, targets, and project from `skillctl status --json`",
    );
  }

  // 6. Bootstrap isolated library and exercise v0.13–v0.15 commands & CI formats end-to-end
  const smokeLibrary = path.join(fakeHome, "dotfiles", "agent-skills");
  runCli(["setup", "--yes", "--library", smokeLibrary]);
  runCli(["new", "smoke-alpha", "--yes"]);

  // 6a. `rename` + automatic pre-rename snapshot (`rollback --list --json`)
  const renameJson = JSON.parse(runCli(["rename", "smoke-alpha", "smoke-beta", "--json"]));
  if (
    renameJson.renamed !== true ||
    renameJson.oldName !== "smoke-alpha" ||
    renameJson.newName !== "smoke-beta"
  ) {
    throw new Error(`Unexpected rename --json output: ${JSON.stringify(renameJson)}`);
  }
  const rollbackListJson = JSON.parse(runCli(["rollback", "smoke-alpha", "--list", "--json"]));
  if (
    !Array.isArray(rollbackListJson.backups) ||
    rollbackListJson.backups.length < 1 ||
    rollbackListJson.backups[0]?.reason !== "rename"
  ) {
    throw new Error(
      `Expected pre-rename snapshot in rollback --list --json: ${JSON.stringify(rollbackListJson)}`,
    );
  }

  // 6b. `split --dry-run --json`
  const smokeBetaMd = path.join(smokeLibrary, "skills", "smoke-beta", "SKILL.md");
  fs.appendFileSync(
    smokeBetaMd,
    "\n## Reference Notes\n\nDetailed reference notes for smoke testing split.\n",
    "utf8",
  );
  const splitJson = JSON.parse(
    runCli(["split", "smoke-beta", "--section", "Reference Notes", "--dry-run", "--json"]),
  );
  if (
    splitJson.dryRun !== true ||
    splitJson.sections?.[0]?.relPath !== "references/reference-notes.md"
  ) {
    throw new Error(`Unexpected split --dry-run --json output: ${JSON.stringify(splitJson)}`);
  }

  // 6c. `outdated --json` (offline-safe with no remote sources)
  const outdatedJson = JSON.parse(runCli(["outdated", "--json"]));
  if (
    typeof outdatedJson.checked !== "number" ||
    !Array.isArray(outdatedJson.outdated) ||
    !Array.isArray(outdatedJson.skills)
  ) {
    throw new Error(`Unexpected outdated --json output: ${JSON.stringify(outdatedJson)}`);
  }

  // 6d. `audit --format sarif` (SARIF 2.1.0 schema & driver rules)
  const sarifJson = JSON.parse(runCli(["audit", "--format", "sarif"]));
  if (
    sarifJson.version !== "2.1.0" ||
    !String(sarifJson.$schema ?? "").includes("sarif-2.1.0") ||
    sarifJson.runs?.[0]?.tool?.driver?.name !== "skillctl" ||
    !Array.isArray(sarifJson.runs?.[0]?.tool?.driver?.rules) ||
    sarifJson.runs[0].tool.driver.rules.length < 25
  ) {
    throw new Error(
      `Unexpected audit --format sarif output: ${JSON.stringify(sarifJson).slice(0, 300)}`,
    );
  }

  // 6e. `eval init` + `eval --format junit` + `eval --format markdown`
  const evalInitJson = JSON.parse(runCli(["eval", "init", "smoke-beta", "--json"]));
  if (!evalInitJson.created || !fs.existsSync(evalInitJson.created)) {
    throw new Error(`Expected evals.yaml created by eval init: ${JSON.stringify(evalInitJson)}`);
  }
  const junitOut = runCli(["eval", "smoke-beta", "--format", "junit"]);
  if (
    !junitOut.includes('<?xml version="1.0" encoding="UTF-8"?>') ||
    !junitOut.includes('<testsuite name="smoke-beta"')
  ) {
    throw new Error(`Unexpected eval --format junit output:\n${junitOut}`);
  }
  const mdOut = runCli(["eval", "smoke-beta", "--format", "markdown"]);
  if (!mdOut.includes("## skillctl eval ✅ PASS") || !mdOut.includes("| `smoke-beta` | PASS |")) {
    throw new Error(`Unexpected eval --format markdown output:\n${mdOut}`);
  }

  // 6f. `--offline` mode (`doctor --offline --json` succeeds; `find --offline --json` exits 1)
  const offlineDoctorJson = JSON.parse(runCli(["doctor", "--offline", "--json"]));
  if (offlineDoctorJson.offline !== true) {
    throw new Error(
      `Expected offline: true from doctor --offline --json: ${JSON.stringify(offlineDoctorJson)}`,
    );
  }
  const offlineFindRes = runCliAllowFail(["find", "vitest", "--offline", "--json"]);
  const offlineFindJson = JSON.parse(offlineFindRes.stdout);
  if (offlineFindRes.code !== 1 || offlineFindJson.offline !== true) {
    throw new Error(
      `Expected exit code 1 and offline: true from find --offline --json (code=${offlineFindRes.code})`,
    );
  }

  // 6f2. v0.19.0 diagnostics, JSON contracts, and GitHub annotations
  const infoJson = JSON.parse(runCli(["info", "smoke-beta", "--json"]));
  if (infoJson.name !== "smoke-beta" || !Array.isArray(infoJson.tags)) {
    throw new Error(`Unexpected info --json output: ${JSON.stringify(infoJson)}`);
  }
  const budgetJson = JSON.parse(runCli(["budget", "--json"]));
  if (!budgetJson.summary || typeof budgetJson.summary.estimatedDescriptionTokens !== "number") {
    throw new Error(`Unexpected budget --json output: ${JSON.stringify(budgetJson)}`);
  }
  const routeJson = JSON.parse(runCli(["route", "smoke", "testing", "--all", "--json"]));
  if (routeJson.scope !== "library" || !Array.isArray(routeJson.matches)) {
    throw new Error(`Unexpected route --all --json output: ${JSON.stringify(routeJson)}`);
  }
  const groupListJson = JSON.parse(runCli(["group", "list", "--json"]));
  if (typeof groupListJson.count !== "number" || !Array.isArray(groupListJson.groups)) {
    throw new Error(`Unexpected group list --json output: ${JSON.stringify(groupListJson)}`);
  }
  const globalListJson = JSON.parse(runCli(["global", "list", "--json"]));
  if (typeof globalListJson.count !== "number" || !Array.isArray(globalListJson.skills)) {
    throw new Error(`Unexpected global list --json output: ${JSON.stringify(globalListJson)}`);
  }

  // 6f3. v0.20.0 non-TTY / flag guardrails (`watch` requires TTY, `update -i --json` rejected)
  const watchHelp = runCli(["watch", "--help"]);
  if (!watchHelp.includes("--sync") || !watchHelp.includes("--no-eval")) {
    throw new Error(`Unexpected watch --help output:\n${watchHelp}`);
  }
  const watchNonTty = runCliAllowFail(["watch", "smoke-beta"]);
  if (watchNonTty.code !== 1 || !watchNonTty.stderr.includes("TTY")) {
    throw new Error(
      `Expected watch to refuse non-TTY shell with code 1 (got code=${watchNonTty.code}, stderr=${watchNonTty.stderr})`,
    );
  }
  const updateInteractiveJson = runCliAllowFail(["update", "-i", "--json"]);
  if (updateInteractiveJson.code !== 1 || !updateInteractiveJson.stderr.includes("--interactive")) {
    throw new Error(
      `Expected update -i --json to exit 1 with error (got code=${updateInteractiveJson.code}, stderr=${updateInteractiveJson.stderr})`,
    );
  }

  // 6f4. MCP config (claude + vscode), live stdio handshake (tools, prompts, resource templates) & named profiles
  const mcpConfigJson = JSON.parse(runCli(["mcp", "config", "--client", "claude", "--offline"]));
  if (
    mcpConfigJson.mcpServers?.skillctl?.command !== "skillctl" ||
    !mcpConfigJson.mcpServers?.skillctl?.args?.includes("--offline")
  ) {
    throw new Error(`Unexpected mcp config output: ${JSON.stringify(mcpConfigJson)}`);
  }
  const vscodeMcpJson = JSON.parse(runCli(["mcp", "config", "--client", "vscode", "--no-private"]));
  if (
    vscodeMcpJson.servers?.skillctl?.type !== "stdio" ||
    !vscodeMcpJson.servers?.skillctl?.args?.includes("--no-private")
  ) {
    throw new Error(`Unexpected vscode mcp config output: ${JSON.stringify(vscodeMcpJson)}`);
  }
  const mcpPayload =
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "smoke", version: "1.0.0" },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/templates/list", params: {} }),
    ].join("\n") + "\n";
  const mcpStdout =
    process.platform === "win32"
      ? execFileSync(process.execPath, [installedEntry, "mcp", "--offline"], {
          cwd: fakeHome,
          env: runEnv,
          input: mcpPayload,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        })
      : execFileSync(binPath, ["mcp", "--offline"], {
          cwd: fakeHome,
          env: runEnv,
          input: mcpPayload,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
  const mcpResponses = mcpStdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const initResp = mcpResponses.find((r) => r.id === 1);
  const toolsResp = mcpResponses.find((r) => r.id === 2);
  const promptsResp = mcpResponses.find((r) => r.id === 3);
  const templatesResp = mcpResponses.find((r) => r.id === 4);
  if (
    initResp?.result?.serverInfo?.name !== "skillctl" ||
    !initResp?.result?.capabilities?.prompts ||
    !Array.isArray(toolsResp?.result?.tools) ||
    toolsResp.result.tools.length < 9 ||
    !toolsResp.result.tools.every((t) => t.annotations?.readOnlyHint === true) ||
    !Array.isArray(promptsResp?.result?.prompts) ||
    !Array.isArray(templatesResp?.result?.resourceTemplates) ||
    templatesResp.result.resourceTemplates.length < 2
  ) {
    throw new Error(`Unexpected live MCP handshake output: ${mcpStdout}`);
  }
  const profileListJson = JSON.parse(runCli(["profile", "list", "--json"]));
  if (typeof profileListJson.count !== "number" || !Array.isArray(profileListJson.profiles)) {
    throw new Error(`Unexpected profile list --json output: ${JSON.stringify(profileListJson)}`);
  }
  const raycastStatusJson = JSON.parse(runCli(["raycast", "status", "--json"]));
  if (!Array.isArray(raycastStatusJson.pinned)) {
    throw new Error(
      `Unexpected raycast status --json output: ${JSON.stringify(raycastStatusJson)}`,
    );
  }
  const offlineUpgradeRes = runCliAllowFail(["upgrade", "--offline", "--json"]);
  const offlineUpgradeJson = JSON.parse(offlineUpgradeRes.stdout);
  if (offlineUpgradeRes.code !== 1 || offlineUpgradeJson.offline !== true) {
    throw new Error(
      `Expected exit code 1 and offline: true from upgrade --offline --json (code=${offlineUpgradeRes.code})`,
    );
  }
  runCli(["doctor", "--format", "github"]);
  runCli(["audit", "--format", "github"]);

  // 6f5. v0.22.0 audit --domains, audit --since, eval --compare & static offline HTML report
  const auditDomainsJson = JSON.parse(runCli(["audit", "--domains", "--json"]));
  if (!Array.isArray(auditDomainsJson.domains)) {
    throw new Error(
      `Expected domains array from audit --domains --json: ${JSON.stringify(auditDomainsJson)}`,
    );
  }
  const gitProjectDir = path.join(tmpRoot, "git-since-proj");
  fs.mkdirSync(path.join(gitProjectDir, ".agents", "skills", "since-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(gitProjectDir, ".agents", "skills", "since-skill", "SKILL.md"),
    "---\nname: since-skill\ndescription: Initial committed skill for audit --since smoke test.\n---\n\n# Since Skill\n",
    "utf8",
  );
  const gitOpts = { cwd: gitProjectDir, env: runEnv, stdio: "pipe", encoding: "utf8" };
  execFileSync("git", ["init", "-q"], gitOpts);
  execFileSync("git", ["config", "user.email", "smoke@example.com"], gitOpts);
  execFileSync("git", ["config", "user.name", "Smoke Test"], gitOpts);
  execFileSync("git", ["add", "."], gitOpts);
  execFileSync("git", ["commit", "-q", "-m", "initial"], gitOpts);
  fs.appendFileSync(
    path.join(gitProjectDir, ".agents", "skills", "since-skill", "SKILL.md"),
    "\nUpdated line for diff-scoped audit.\n",
    "utf8",
  );
  const auditSinceJson = JSON.parse(
    runCli(["audit", "--project", "--since", "HEAD", "--json"], { cwd: gitProjectDir }),
  );
  if (
    auditSinceJson.passed !== true ||
    auditSinceJson.since !== "HEAD" ||
    typeof auditSinceJson.sinceCommit !== "string" ||
    auditSinceJson.skillsScanned !== 1
  ) {
    throw new Error(
      `Unexpected audit --since HEAD --json output: ${JSON.stringify(auditSinceJson)}`,
    );
  }
  const evalCompareRes = runCliAllowFail(["eval", "smoke-beta", "--compare", "baseline"]);
  if (evalCompareRes.code !== 1 || !evalCompareRes.stderr.includes("--agent")) {
    throw new Error(
      `Expected eval --compare without --agent to exit 1 with guidance (code=${evalCompareRes.code}, stderr=${evalCompareRes.stderr})`,
    );
  }
  const reportHtmlPath = path.join(tmpRoot, "smoke-report.html");
  runCli(["report", "--html", "--out", reportHtmlPath]);
  const reportHtml = fs.readFileSync(reportHtmlPath, "utf8");
  if (
    !reportHtml.includes("Content-Security-Policy") ||
    !reportHtml.includes("script-src 'none'") ||
    !reportHtml.includes("smoke-beta")
  ) {
    throw new Error(`Unexpected report --html output in ${reportHtmlPath}`);
  }
  const reportJson = JSON.parse(runCli(["report", "--json"]));
  if (!reportJson.summary || typeof reportJson.summary.totalSkills !== "number") {
    throw new Error(`Unexpected report --json output: ${JSON.stringify(reportJson)}`);
  }
  const webHelp = runCli(["web", "--help"]);
  if (!webHelp.includes("--port") || !webHelp.includes("--no-private")) {
    throw new Error(`Unexpected web --help output:\n${webHelp}`);
  }

  // 6f6. v0.23.0 pack, registry, export, and archive install
  const packedArchivePath = path.join(tmpRoot, "smoke-beta.skill");
  const packJson = JSON.parse(runCli(["pack", "smoke-beta", "--out", packedArchivePath, "--json"]));
  if (!packJson.packed || packJson.format !== "skill" || !fs.existsSync(packedArchivePath)) {
    throw new Error(`Unexpected pack --json output: ${JSON.stringify(packJson)}`);
  }
  const registryListJson = JSON.parse(runCli(["registry", "list", "--json"]));
  if (
    !Array.isArray(registryListJson.registries) ||
    !registryListJson.registries.some((r) => r.name === "skills.sh")
  ) {
    throw new Error(`Unexpected registry list --json output: ${JSON.stringify(registryListJson)}`);
  }
  const exportDryJson = JSON.parse(
    runCli(["export", "smoke-beta", "--format", "cursor-mdc", "--dry-run", "--json"]),
  );
  if (!exportDryJson.dryRun || exportDryJson.exported?.length !== 1) {
    throw new Error(`Unexpected export --dry-run --json output: ${JSON.stringify(exportDryJson)}`);
  }

  // 6f7. v1.3.0 lock, lock verify, budget --limit-resident, and ci
  const lockProjectDir = path.join(tmpRoot, "smoke-lock-project");
  const lockSkillDir = path.join(lockProjectDir, ".agents", "skills", "smoke-lock-skill");
  fs.mkdirSync(lockSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(lockSkillDir, "SKILL.md"),
    "---\nname: smoke-lock-skill\ndescription: Clean skill for lockfile and CI smoke testing.\n---\n\n# Smoke Lock Skill\n",
    "utf8",
  );
  const lockGenJson = JSON.parse(runCli(["lock", "--dir", lockProjectDir, "--json"]));
  if (!lockGenJson.ok || lockGenJson.skillCount !== 1) {
    throw new Error(`Unexpected lock --json output: ${JSON.stringify(lockGenJson)}`);
  }
  const lockVerifyJson = JSON.parse(runCli(["lock", "verify", "--dir", lockProjectDir, "--json"]));
  if (!lockVerifyJson.ok || lockVerifyJson.skillCount !== 1) {
    throw new Error(`Unexpected lock verify --json output: ${JSON.stringify(lockVerifyJson)}`);
  }
  const ciJson = JSON.parse(
    runCli(["ci", "--dir", lockProjectDir, "--require-lock", "--limit-resident", "500", "--json"]),
  );
  if (!ciJson.passed || ciJson.exitCode !== 0) {
    throw new Error(`Unexpected ci --json output: ${JSON.stringify(ciJson)}`);
  }

  // 6g. `uninstall --yes --json` removes the skill cleanly from library
  const uninstallJson = JSON.parse(runCli(["uninstall", "smoke-beta", "--yes", "--json"]));
  if (
    !Array.isArray(uninstallJson.removed) ||
    !uninstallJson.removed.includes("smoke-beta") ||
    fs.existsSync(path.join(smokeLibrary, "skills", "smoke-beta"))
  ) {
    throw new Error(`Unexpected uninstall --yes --json result: ${JSON.stringify(uninstallJson)}`);
  }

  // 6h. Re-install from packed .skill archive offline
  runCli(["install", packedArchivePath, "--offline", "--yes", "--json"]);
  if (!fs.existsSync(path.join(smokeLibrary, "skills", "smoke-beta", "SKILL.md"))) {
    throw new Error("Expected archive install to restore smoke-beta/SKILL.md");
  }
  runCli(["uninstall", "smoke-beta", "--yes", "--json"]);

  // 6i. Install built-in bundled companion skills offline & validate bundled evals.yaml
  runCli(["install", "--bundled", "--yes"]);
  for (const bundled of ["skillctl", "extract-skill", "write-skill"]) {
    if (!fs.existsSync(path.join(smokeLibrary, "skills", bundled, "SKILL.md"))) {
      throw new Error(`Expected bundled install to populate ${bundled}/SKILL.md`);
    }
  }
  const bundledEvalJson = JSON.parse(runCli(["eval", "write-skill", "--strict", "--json"]));
  if (!bundledEvalJson.passed || bundledEvalJson.evaluated !== 1) {
    throw new Error(
      `Expected bundled write-skill eval --strict to pass: ${JSON.stringify(bundledEvalJson)}`,
    );
  }

  console.log(`✓ Packaged CLI smoke test passed (${pkg.name}@${pkg.version}, ${tgzName})`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
