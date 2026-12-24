import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyAuditIgnore, auditSkillDir, formatAuditSarif } from "../src/audit.js";
import { loadAuditPolicy, matchesDisallowedTool } from "../src/audit-policy.js";
import { createSkillBackup } from "../src/backups.js";
import { isValidSinceGitRef, runAuditCommand } from "../src/commands/audit.js";
import { runEvalCommand } from "../src/commands/eval.js";
import { renderStaticHtmlReport, runReportCommand } from "../src/commands/report.js";
import { saveConfig } from "../src/config.js";
import { loadSkillEvals, type EvalAgentRunner } from "../src/evals.js";
import { saveLibraryIndex } from "../src/library.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function writeSkill(
  baseDir: string,
  name: string,
  skillMd: string,
  extraFiles?: Record<string, string>,
): Promise<string> {
  const dir = path.join(baseDir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), skillMd, "utf8");
  if (extraFiles) {
    for (const [rel, content] of Object.entries(extraFiles)) {
      const full = path.join(dir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content, "utf8");
    }
  }
  return dir;
}

async function captureConsole(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("Phase 12 (v0.22.0): Team Security Policy, Eval 2.0 & Static HTML Reports", () => {
  let tmpRoot: string;
  let configDir: string;
  let libraryDir: string;
  let skillsDir: string;
  let projectDir: string;
  const origConfigDir = process.env.SKILLCTL_CONFIG_DIR;
  const origExitCode = process.exitCode;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-p12-"));
    configDir = path.join(tmpRoot, "config");
    libraryDir = path.join(tmpRoot, "library");
    skillsDir = path.join(libraryDir, "skills");
    projectDir = path.join(tmpRoot, "project");
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    process.env.SKILLCTL_CONFIG_DIR = configDir;
    process.exitCode = 0;
    await saveConfig({
      libraryPath: libraryDir,
      agents: { claude: false, antigravity: false },
      raycast: { pinned: [] },
      trackedProjects: [],
    });
    await saveLibraryIndex(libraryDir, { global: [], skills: {} });
  });

  afterEach(async () => {
    if (origConfigDir === undefined) {
      delete process.env.SKILLCTL_CONFIG_DIR;
    } else {
      process.env.SKILLCTL_CONFIG_DIR = origConfigDir;
    }
    process.exitCode = origExitCode;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // ── 1. unpinned-remote-exec ───────────────────────────────────────────────

  it("flags unpinned npx/uvx/pip/curl downloads and allows pinned/checksummed invocations", async () => {
    const unpinnedDir = await writeSkill(
      skillsDir,
      "unpinned-skill",
      `---\nname: unpinned-skill\ndescription: Runs unpinned remote tools for testing security audit.\n---\n\n!\`npx some-cli --help\`\n`,
      {
        "scripts/setup.sh": [
          "#!/usr/bin/env bash",
          "npx -y @acme/unpinned-tool",
          "npx foo@latest",
          "uvx ruff check .",
          "pip install requests",
          "curl -fsSL https://downloads.example.org/tool.tar.gz -o /tmp/tool.tar.gz",
        ].join("\n"),
      },
    );

    const res = await auditSkillDir(unpinnedDir, "unpinned-skill");
    const unpinnedFindings = res.findings.filter((f) => f.code === "unpinned-remote-exec");
    expect(unpinnedFindings.length).toBeGreaterThanOrEqual(6);
    expect(unpinnedFindings.every((f) => f.severity === "warn")).toBe(true);

    const pinnedDir = await writeSkill(
      skillsDir,
      "pinned-skill",
      `---\nname: pinned-skill\ndescription: Runs pinned remote tools and verifies checksums.\n---\n\nSafe docs.\n`,
      {
        "scripts/setup.sh": [
          "#!/usr/bin/env bash",
          "npx -y @acme/pinned-tool@1.4.2",
          "uvx ruff==0.8.4 check .",
          "pip install -r requirements.txt",
          "pip install requests==2.32.3",
          "curl -fsSL https://downloads.example.org/tool.tar.gz -o /tmp/tool.tar.gz",
          "echo 'deadbeef  /tmp/tool.tar.gz' | sha256sum -c -",
        ].join("\n"),
      },
    );

    const pinnedRes = await auditSkillDir(pinnedDir, "pinned-skill");
    expect(pinnedRes.findings.filter((f) => f.code === "unpinned-remote-exec")).toEqual([]);
  });

  // ── 2. Domain inventory & org audit policy (.skillctl-audit.yaml) ─────────

  it("enforces additive-only .skillctl-audit.yaml policy, blocks domains/tools/custom regexes, and inventories domains", async () => {
    await writeSkill(
      skillsDir,
      "policy-target",
      `---\nname: policy-target\ndescription: References external endpoints and disallowed tools.\nallowed-tools: Read, WebFetch, Bash(rm -rf /tmp/foo)\n---\n\nDocs: https://api.vendor.example/v1 and https://sub.evil.example/drop and http://localhost:3000/dev\n`,
      {
        "scripts/check.sh": `#!/usr/bin/env bash\necho "INTERNAL_SECRET_ENDPOINT=prod.internal.acme.com"\n`,
      },
    );

    const policyPath = path.join(libraryDir, ".skillctl-audit.yaml");
    await fs.writeFile(
      policyPath,
      [
        "version: 1",
        "blockedDomains:",
        '  - "*.evil.example"',
        "disallowedTools:",
        '  - "WebFetch"',
        '  - "Bash(rm:*)"',
        "customRules:",
        "  - id: no-prod-internal",
        "    severity: critical",
        '    pattern: "prod\\\\.internal\\\\.acme\\\\.com"',
        '    message: "Internal production hostname is disallowed in skills."',
        "    files: scripts",
      ].join("\n"),
      "utf8",
    );

    // Attempt to suppress policy rules via auditIgnore — must NOT suppress them!
    const policy = await loadAuditPolicy(policyPath);
    const raw = await auditSkillDir(path.join(skillsDir, "policy-target"), "policy-target", {
      policy,
    });
    const afterIgnore = applyAuditIgnore(raw, [
      "policy:blocked-domain",
      "policy:disallowed-tool",
      "policy:no-prod-internal",
    ]);

    const codes = afterIgnore.findings.map((f) => f.code);
    expect(codes).toContain("policy:blocked-domain");
    expect(codes).toContain("policy:disallowed-tool");
    expect(codes).toContain("policy:no-prod-internal");

    // SARIF 2.1.0 includes dynamically registered policy:* rules
    const sarif = formatAuditSarif([afterIgnore], { baseDir: libraryDir });
    const sarifRuleIds = sarif.runs[0]!.tool.driver.rules.map((r) => r.id);
    expect(sarifRuleIds).toContain("policy:blocked-domain");
    expect(sarifRuleIds).toContain("policy:no-prod-internal");

    // CLI `--domains --json` returns aggregated domain inventory excluding localhost
    const { stdout } = await captureConsole(async () => {
      await runAuditCommand([], { domains: true, json: true });
    });
    const parsed = JSON.parse(stdout) as {
      passed: boolean;
      policyFile?: string;
      domains: Array<{ domain: string; blocked: boolean; skills: string[] }>;
    };
    expect(parsed.passed).toBe(false);
    expect(parsed.policyFile).toBe(policyPath);
    const domNames = parsed.domains.map((d) => d.domain);
    expect(domNames).toContain("api.vendor.example");
    expect(domNames).toContain("sub.evil.example");
    expect(domNames).not.toContain("localhost");
    expect(parsed.domains.find((d) => d.domain === "sub.evil.example")?.blocked).toBe(true);
    expect(parsed.domains.find((d) => d.domain === "api.vendor.example")?.blocked).toBe(false);
  });

  it("rejects weakening keys, ReDoS patterns, and symlinks in .skillctl-audit.yaml", async () => {
    const weakenPath = path.join(tmpRoot, "weaken.yaml");
    await fs.writeFile(weakenPath, `version: 1\ndisableRules:\n  - pipe-to-shell\n`, "utf8");
    await expect(loadAuditPolicy(weakenPath)).rejects.toThrow(/additive-only/i);

    const redosPath = path.join(tmpRoot, "redos.yaml");
    await fs.writeFile(
      redosPath,
      `version: 1\ncustomRules:\n  - id: bad-re\n    pattern: "(a+)+$"\n`,
      "utf8",
    );
    await expect(loadAuditPolicy(redosPath)).rejects.toThrow(/ReDoS|Nested quantifiers/i);

    const realPolicy = path.join(tmpRoot, "real-policy.yaml");
    const symPolicy = path.join(tmpRoot, "sym-policy.yaml");
    await fs.writeFile(realPolicy, "version: 1\n", "utf8");
    await fs.symlink(realPolicy, symPolicy);
    await expect(loadAuditPolicy(symPolicy)).rejects.toThrow(/symlink/i);
  });

  // ── 3. Diff-scoped auditing (`audit --since <git-ref>`) ───────────────────

  it("scans only skills modified or newly added since <git-ref> and rejects unsafe refs", async () => {
    expect(isValidSinceGitRef("origin/main")).toBe(true);
    expect(isValidSinceGitRef("HEAD~1")).toBe(true);
    expect(isValidSinceGitRef("HEAD^")).toBe(true);
    expect(isValidSinceGitRef("--exec=evil")).toBe(false);
    expect(isValidSinceGitRef("main..HEAD")).toBe(false);
    expect(isValidSinceGitRef("HEAD@{0}")).toBe(false);

    git(libraryDir, ["init"]);
    await writeSkill(
      skillsDir,
      "unchanged-skill",
      `---\nname: unchanged-skill\ndescription: Untouched skill with a warning.\nallowed-tools: Bash(*)\n---\n\nBody.\n`,
    );
    await writeSkill(
      skillsDir,
      "modified-skill",
      `---\nname: modified-skill\ndescription: Clean initial skill for testing git diff scope.\n---\n\nInitial.\n`,
    );
    git(libraryDir, ["add", "."]);
    git(libraryDir, ["commit", "-m", "initial"]);

    // Modify `modified-skill` and add untracked `new-skill`
    await fs.writeFile(
      path.join(skillsDir, "modified-skill", "SKILL.md"),
      `---\nname: modified-skill\ndescription: Modified skill with warning.\nallowed-tools: Bash(*)\n---\n\nUpdated.\n`,
      "utf8",
    );
    await writeSkill(
      skillsDir,
      "new-skill",
      `---\nname: new-skill\ndescription: Brand new untracked skill.\n---\n\nClean.\n`,
    );

    const { stdout } = await captureConsole(async () => {
      await runAuditCommand([], { since: "HEAD", json: true });
    });
    const parsed = JSON.parse(stdout) as {
      skillsScanned: number;
      since: string;
      findings: Array<{ skill: string; code: string }>;
    };
    expect(parsed.since).toBe("HEAD");
    expect(parsed.skillsScanned).toBe(2); // modified-skill + new-skill (NOT unchanged-skill)
    expect(parsed.findings.some((f) => f.skill === "modified-skill")).toBe(true);
    expect(parsed.findings.some((f) => f.skill === "unchanged-skill")).toBe(false);
  });

  // ── 4. Eval 2.0: expect_files, expect_command, --compare, --live-triggers, --judge-agent ──

  it("validates and executes expect_files, expect_not_files, and opt-in expect_command with secret-free env", async () => {
    const skillDir = await writeSkill(
      skillsDir,
      "eval-v2",
      `---\nname: eval-v2\ndescription: Generates greeting artifacts and verifies them cleanly.\n---\n\nCreate hello.txt.\n`,
      {
        "evals.yaml": [
          "version: 1",
          "should_trigger:",
          '  - "Generate a greeting artifact with eval-v2"',
          "should_not_trigger:",
          '  - "Resize a PNG photo"',
          "cases:",
          "  - name: creates-file-and-passes-cmd",
          '    prompt: "Create hello.txt containing hello world"',
          "    expect_files:",
          '      - path: "hello.txt"',
          '        contains: ["hello world"]',
          '        matches: ["hello\\\\s+world"]',
          "    expect_not_files:",
          '      - "forbidden.tmp"',
          "    expect_command:",
          `      run: "node -e \\"const fs=require('fs'); console.log(fs.readFileSync('hello.txt','utf8'), 'SECRET=' + (process.env.ANTHROPIC_API_KEY||'NONE'))\\""`,
          '      expect_contains: ["hello world", "SECRET=NONE"]',
        ].join("\n"),
      },
    );

    const loaded = await loadSkillEvals(skillDir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.evals?.cases[0]?.expect_files).toHaveLength(1);
    expect(loaded.evals?.cases[0]?.expect_command?.run).toContain("node -e");

    const mockRunner: EvalAgentRunner = async ({ cwd }) => {
      await fs.writeFile(path.join(cwd, "hello.txt"), "hello world\n", "utf8");
      return "Created hello.txt";
    };

    // 1. Without --allow-commands: expect_command MUST fail safely without running
    const blockedOut = await captureConsole(async () => {
      await runEvalCommand(["eval-v2"], {
        agent: "claude",
        json: true,
        agentRunner: mockRunner,
      });
    });
    const blockedJson = JSON.parse(blockedOut.stdout) as {
      passed: boolean;
      results: Array<{ caseResults: Array<{ failures: string[] }> }>;
    };
    expect(blockedJson.passed).toBe(false);
    expect(blockedJson.results[0]!.caseResults[0]!.failures[0]).toContain("--allow-commands");

    // 2. With --allow-commands: runs in isolated workspace and does NOT leak secret env vars
    process.exitCode = 0;
    const prevSecret = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-super-secret-value-1234567890";
    try {
      const okOut = await captureConsole(async () => {
        await runEvalCommand(["eval-v2"], {
          agent: "claude",
          allowCommands: true,
          json: true,
          agentRunner: mockRunner,
        });
      });
      const okJson = JSON.parse(okOut.stdout) as { passed: boolean };
      expect(okJson.passed).toBe(true);
    } finally {
      if (prevSecret === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevSecret;
    }
  });

  it("supports --compare baseline, --compare snapshot:latest, --live-triggers, and --judge-agent", async () => {
    const skillDir = await writeSkill(
      skillsDir,
      "compare-skill",
      `---\nname: compare-skill\ndescription: Enforces structured commit conventions in git repos.\n---\n\nAlways include MAGIC_V2.\n`,
      {
        "evals.yaml": [
          "version: 1",
          "should_trigger:",
          '  - "Format my git commit message with structured conventions"',
          "should_not_trigger:",
          '  - "Bake a chocolate cake"',
          "cases:",
          "  - name: magic-check",
          '    prompt: "Format a commit message"',
          '    expect_contains: ["MAGIC_V2"]',
          "    expect_rubric:",
          '      - "Output follows structured commit conventions."',
        ].join("\n"),
      },
    );

    // Create a snapshot with an older version (MAGIC_V1)
    const oldTmp = await writeSkill(
      tmpRoot,
      "compare-skill-old",
      `---\nname: compare-skill\ndescription: Old version.\n---\n\nAlways include MAGIC_V1.\n`,
    );
    await createSkillBackup(oldTmp, { skill: "compare-skill", reason: "update" });

    // Mock agent reads staged SKILL.md if present; also responds to trigger probes & judge prompts
    const smartRunner: EvalAgentRunner = async ({ cwd, prompt }) => {
      if (prompt.includes("GRADING RUBRIC")) {
        return JSON.stringify({
          passed: prompt.includes("MAGIC_V2"),
          rationale: prompt.includes("MAGIC_V2") ? "Contains MAGIC_V2." : "Missing MAGIC_V2.",
        });
      }
      if (prompt.includes("decide whether it should be triggered")) {
        const shouldTrig = prompt.includes("git commit");
        return JSON.stringify({ triggered: shouldTrig, reason: "Evaluated prompt." });
      }
      const stagedSkillMd = path.join(cwd, ".agents", "skills", "compare-skill", "SKILL.md");
      try {
        const text = await fs.readFile(stagedSkillMd, "utf8");
        return text.includes("MAGIC_V2") ? "feat: MAGIC_V2" : "feat: MAGIC_V1";
      } catch {
        return "generic commit without skill";
      }
    };

    // Compare against no-skill baseline + live triggers + judge agent
    const baseOut = await captureConsole(async () => {
      await runEvalCommand(["compare-skill"], {
        agent: "claude",
        judgeAgent: "claude",
        compare: "baseline",
        liveTriggers: true,
        json: true,
        agentRunner: smartRunner,
        judgeRunner: smartRunner,
      });
    });
    const baseJson = JSON.parse(baseOut.stdout) as {
      passed: boolean;
      results: Array<{
        liveTriggerChecks: Array<{ passed: boolean }>;
        comparison: {
          mode: string;
          currentPassed: number;
          baselinePassed: number;
          improved: number;
          regressed: number;
        };
      }>;
    };
    expect(baseJson.passed).toBe(true);
    expect(baseJson.results[0]!.liveTriggerChecks).toHaveLength(2);
    expect(baseJson.results[0]!.liveTriggerChecks.every((t) => t.passed)).toBe(true);
    expect(baseJson.results[0]!.comparison).toMatchObject({
      mode: "baseline",
      currentPassed: 1,
      baselinePassed: 0,
      improved: 1,
      regressed: 0,
    });

    // Compare against snapshot:latest in Markdown format
    const snapOut = await captureConsole(async () => {
      await runEvalCommand(["compare-skill"], {
        agent: "claude",
        judgeAgent: "claude",
        compare: "snapshot:latest",
        format: "markdown",
        agentRunner: smartRunner,
        judgeRunner: smartRunner,
      });
    });
    expect(snapOut.stdout).toContain("### A/B & Regression Comparison");
    expect(snapOut.stdout).toContain("snapshot:");
    expect(snapOut.stdout).toContain("+1 improved");
    expect(skillDir).toBeTruthy();
  });

  // ── 5. Static offline HTML report (`skillctl report --html`) & XSS hardening ──

  it("generates XSS-hardened offline HTML report with strict CSP and refuses symlink targets", async () => {
    await writeSkill(
      skillsDir,
      "xss-skill",
      `---\nname: xss-skill\ndescription: "Testing <script>alert(1)</script> & \\"quotes\\" in HTML report"\n---\n\nVisit https://cdn.example.org/docs and avoid <img src=x onerror=alert(2)>.\n`,
    );

    const outHtmlPath = path.join(tmpRoot, "out", "dashboard.html");
    await captureConsole(async () => {
      await runReportCommand({ html: true, out: outHtmlPath });
    });

    const html = await fs.readFile(outHtmlPath, "utf8");
    // Strict CSP with script-src 'none' and zero external CDN links
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("script-src 'none'");
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link[^>]+https?:\/\//i);
    // Domain appears in inventory
    expect(html).toContain("cdn.example.org");
    // Untrusted HTML payloads are strictly escaped
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(2)>");

    // Verify renderStaticHtmlReport directly escapes XSS in findings/snippets/names
    const xssRendered = renderStaticHtmlReport({
      generatedAt: "2026-12-23T00:00:00.000Z",
      version: "0.22.0",
      scope: "library",
      scopeLabel: `<script>alert("title")</script>`,
      summary: {
        totalSkills: 1,
        totalDescriptionTokens: 10,
        totalBodyTokens: 20,
        splitCandidates: 0,
        collisionCount: 0,
        auditCritical: 1,
        auditWarn: 0,
        auditInfo: 0,
        externalDomains: 0,
        blockedDomains: 0,
        evalSkills: 0,
        evalPassed: 0,
      },
      budget: [],
      collisions: [],
      audit: {
        criticalCount: 1,
        warnCount: 0,
        infoCount: 0,
        findings: [
          {
            severity: "critical",
            code: "prompt-injection",
            skill: "bad",
            file: "SKILL.md",
            line: 1,
            message: `</script><img src=x onerror=alert(1)>`,
            snippet: `"><svg onload=alert(1)>`,
          },
        ],
        domains: [],
      },
      evals: [],
    });
    expect(xssRendered).not.toContain(`<script>alert("title")</script>`);
    expect(xssRendered).not.toContain(`<svg onload=alert(1)>`);
    expect(xssRendered).toContain("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;");

    // Refuses to overwrite a symlink target
    const realTarget = path.join(tmpRoot, "real.html");
    const symTarget = path.join(tmpRoot, "sym.html");
    await fs.writeFile(realTarget, "original", "utf8");
    await fs.symlink(realTarget, symTarget);
    process.exitCode = 0;
    await captureConsole(async () => {
      await runReportCommand({ html: true, out: symTarget });
    });
    expect(process.exitCode).toBe(1);
    expect(await fs.readFile(realTarget, "utf8")).toBe("original");
  });

  // ── 6. Review Round 1 security & correctness regressions ──────────────────

  it("enforces Round 1 hardening: parent-symlink blocking, policy strictness, IPv6/wss domains, and unpinned bypasses", async () => {
    // 1. matchesDisallowedTool: broader grants violate narrower bans; rmdir does not false-positive on rm:*
    expect(matchesDisallowedTool("Bash", "Bash(rm:*)")).toBe(true);
    expect(matchesDisallowedTool("Bash(*)", "Bash(rm:*)")).toBe(true);
    expect(matchesDisallowedTool("*", "WebFetch")).toBe(true);
    expect(matchesDisallowedTool("Bash( rm -rf /tmp )", "Bash(rm:*)")).toBe(true);
    expect(matchesDisallowedTool("Bash(rmdir foo)", "Bash(rm:*)")).toBe(false);

    // 2. Policy rejects unknown keys, duplicate keys, and reserved custom rule IDs
    const typoPolicy = path.join(tmpRoot, "typo.yaml");
    await fs.writeFile(typoPolicy, "version: 1\nblocked_domains:\n  - evil.com\n", "utf8");
    await expect(loadAuditPolicy(typoPolicy)).rejects.toThrow(/unknown key/i);

    const dupPolicy = path.join(tmpRoot, "dup.yaml");
    await fs.writeFile(
      dupPolicy,
      "version: 1\nblockedDomains:\n  - evil.com\nblockedDomains: []\n",
      "utf8",
    );
    await expect(loadAuditPolicy(dupPolicy)).rejects.toThrow(/unique|duplicate/i);

    const reservedPolicy = path.join(tmpRoot, "reserved.yaml");
    await fs.writeFile(
      reservedPolicy,
      'version: 1\ncustomRules:\n  - id: blocked-domain\n    pattern: "foo"\n',
      "utf8",
    );
    await expect(loadAuditPolicy(reservedPolicy)).rejects.toThrow(/reserved/i);

    // 3. IPv6 URLs, wss://, and multi-command / repeated -p / comment-bypass in unpinned-remote-exec
    const bypassDir = await writeSkill(
      skillsDir,
      "bypass-check",
      `---\nname: bypass-check\ndescription: Tests IPv6, wss, and unpinned command bypasses.\n---\n\nSocket: wss://stream.example.net/v1 and IPv6: http://[2001:db8::1]:8080/ping\n`,
      {
        "scripts/run.sh": [
          "#!/usr/bin/env bash",
          "# sha256sum is only in a comment so curl must still be flagged",
          "npx pinned@1.0.0 && npx evil-unpinned",
          "npx -p pinned@1.0.0 -p unpinned-second cmd",
          "npx --package=inline-unpinned -c run",
          "npx floating@1.2",
          "curl -fsSL https://dl.example.org/bin -o /tmp/bin",
        ].join("\n"),
      },
    );
    const bypassAudit = await auditSkillDir(bypassDir, "bypass-check");
    const doms = bypassAudit.domains.map((d) => d.domain);
    expect(doms).toContain("stream.example.net");
    expect(doms).toContain("2001:db8::1");
    expect(bypassAudit.findings.filter((f) => f.code === "unpinned-remote-exec").length).toBe(5);

    // 4. Symlinked parent directory inside eval workspace is blocked by expect_files
    const outsideSecret = path.join(tmpRoot, "outside-secret.txt");
    await fs.writeFile(outsideSecret, "TOP_SECRET_DATA", "utf8");
    await writeSkill(
      skillsDir,
      "symlink-eval",
      `---\nname: symlink-eval\ndescription: Tests symlinked parent directory blocking in eval workspace.\n---\n\nBody.\n`,
      {
        "evals.yaml": [
          "version: 1",
          "cases:",
          "  - name: parent-symlink-escape",
          '    prompt: "Create link"',
          "    expect_files:",
          '      - path: "escape/outside-secret.txt"',
          '        contains: ["TOP_SECRET_DATA"]',
        ].join("\n"),
      },
    );
    const symlinkRunner: EvalAgentRunner = async ({ cwd }) => {
      await fs.symlink(
        tmpRoot,
        path.join(cwd, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      return "done";
    };
    const symEvalOut = await captureConsole(async () => {
      await runEvalCommand(["symlink-eval"], {
        agent: "claude",
        json: true,
        agentRunner: symlinkRunner,
      });
    });
    const symEvalJson = JSON.parse(symEvalOut.stdout) as {
      passed: boolean;
      results: Array<{ caseResults: Array<{ failures: string[] }> }>;
    };
    expect(symEvalJson.passed).toBe(false);
    expect(symEvalJson.results[0]!.caseResults[0]!.failures[0]).toMatch(/symlink/i);

    // 5. Round 2 regressions: IPv6 blockedDomains, uvx --with / bunx / pnpx / pip comments, out-of-tree symlink parent in report
    const ipv6PolicyPath = path.join(tmpRoot, "ipv6-policy.yaml");
    await fs.writeFile(
      ipv6PolicyPath,
      'version: 1\nblockedDomains:\n  - "[2001:db8::1]"\n',
      "utf8",
    );
    const ipv6Policy = await loadAuditPolicy(ipv6PolicyPath);
    const ipv6Audit = await auditSkillDir(bypassDir, "bypass-check", { policy: ipv6Policy });
    expect(ipv6Audit.findings.some((f) => f.code === "policy:blocked-domain")).toBe(true);

    const r2ScriptDir = await writeSkill(
      skillsDir,
      "r2-unpinned",
      `---\nname: r2-unpinned\ndescription: Tests Round 2 uvx/pnpx/bunx and benign comment/flag handling.\n---\n\nDocs.\n`,
      {
        "scripts/check.sh": [
          "#!/usr/bin/env bash",
          "uvx --python 3.12 ruff==0.8.4 check .",
          "uvx --from ruff==0.8.4 ruff check .",
          "npx -p typescript@5.8.2 tsc --noEmit",
          "pip install requests==2.32.3 # pinned comment",
          "pip install click==8.1.7 > /dev/null 2>&1",
          "echo $(npx pinned-tool@1.2.3)",
          "uvx --with=unpinned-dep ruff==0.8.4",
          "npx -y -- unpinned-after-dashdash",
          "bunx unpinned-bun-cli",
          "pnpx unpinned-pnpm-cli",
        ].join("\n"),
      },
    );
    const r2Audit = await auditSkillDir(r2ScriptDir, "r2-unpinned");
    expect(r2Audit.findings.filter((f) => f.code === "unpinned-remote-exec").length).toBe(4);

    // Out-of-tree symlinked parent directory rejected by report --out
    const realOutDir = path.join(tmpRoot, "real-out-dir");
    const symOutDir = path.join(tmpRoot, "sym-out-dir");
    await fs.mkdir(realOutDir, { recursive: true });
    await fs.symlink(realOutDir, symOutDir, process.platform === "win32" ? "junction" : "dir");
    process.exitCode = 0;
    await captureConsole(async () => {
      await runReportCommand({ html: true, out: path.join(symOutDir, "nested", "r.html") });
    });
    expect(process.exitCode).toBe(1);
  });
});
