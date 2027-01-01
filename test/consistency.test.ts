import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUDIT_RULE_CODES, AUDIT_RULE_SEVERITIES, auditSkillDir } from "../src/audit.js";
import { createProgram } from "../src/cli.js";
import { detectTriggerCollisions } from "../src/collisions.js";
import { generateCompletionScript, TOP_LEVEL_COMMANDS } from "../src/commands/completion.js";
import { evaluateTriggersHeuristic, loadSkillEvals } from "../src/evals.js";
import { DOCTOR_IGNORE_CODES, inspectSkillDir } from "../src/library.js";
import { MCP_TOOLS } from "../src/mcp/server.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), "utf8");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function introspectCliCommands(): {
  primary: string[];
  aliases: string[];
  subcommands: Record<string, string[]>;
} {
  const program = createProgram();
  const primary: string[] = [];
  const aliases: string[] = [];
  const subcommands: Record<string, string[]> = {};

  for (const cmd of program.commands) {
    const isHidden = Boolean((cmd as unknown as { _hidden?: boolean })._hidden);
    if (isHidden) continue;
    const name = cmd.name();
    primary.push(name);
    aliases.push(...cmd.aliases());

    const visibleSubs = cmd.commands.filter(
      (sub) => !(sub as unknown as { _hidden?: boolean })._hidden,
    );
    if (visibleSubs.length > 0) {
      subcommands[name] = visibleSubs.flatMap((sub) => [sub.name(), ...sub.aliases()]);
    }
  }

  return { primary, aliases, subcommands };
}

function parseDocsAuditRules(html: string): Array<{ code: string; sev: string }> {
  const blockMatch = html.match(/const AUDIT_RULES = \[([\s\S]*?)\r?\n[ \t]*\];/);
  if (!blockMatch?.[1]) {
    throw new Error("Could not locate `const AUDIT_RULES = [...]` in docs/index.html");
  }
  const rules: Array<{ code: string; sev: string }> = [];
  const objRe = /\{([^{}]*)\}/g;
  for (const m of blockMatch[1].matchAll(objRe)) {
    const body = m[1]!;
    const code = body.match(/\bcode:\s*["']([^"']+)["']/)?.[1];
    const sev = body.match(/\bsev:\s*["']([^"']+)["']/)?.[1];
    if (code && sev) {
      rules.push({ code, sev });
    }
  }
  return rules;
}

function parseDocsCommands(html: string): Array<{ base: string; args: string[] }> {
  const blockMatch = html.match(/const COMMANDS = \[([\s\S]*?)\r?\n[ \t]*\];/);
  if (!blockMatch?.[1]) {
    throw new Error("Could not locate `const COMMANDS = [...]` in docs/index.html");
  }
  const entries: Array<{ base: string; args: string[] }> = [];
  const entryRe = /base:\s*["']([^"']+)["'][\s\S]*?args:\s*\[([^\]]*)\]/g;
  for (const m of blockMatch[1].matchAll(entryRe)) {
    const base = m[1]!;
    const args = [...m[2]!.matchAll(/["']([^"']+)["']/g)].map((a) => a[1]!);
    entries.push({ base, args });
  }
  return entries;
}

function extractZshTopLevel(zsh: string): string[] {
  const block = zsh.match(/commands=\(([\s\S]*?)\r?\n\s*\)/)?.[1] ?? "";
  return [...block.matchAll(/'([a-z0-9_-]+):/g)].map((m) => m[1]!);
}

function extractBashTopLevel(bash: string): string[] {
  const m = bash.match(
    /COMP_CWORD\}\s*-eq\s*1\s*\]\];\s*then\r?\n\s*_skillctl_set_compreply\s+"([^"]+)"/,
  );
  return (m?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
}

function extractFishTopLevel(fish: string): string[] {
  const m = fish.match(/__fish_use_subcommand"\s+-a\s+"([^"]+)"/);
  return (m?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
}

function extractPwshTopLevel(pwsh: string): string[] {
  const m = pwsh.match(/\$topLevel\s*=\s*@\(([^)]+)\)/);
  return [...(m?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

function extractZshSubcommands(zsh: string, parent: string): string[] {
  const caseBlock =
    zsh.match(new RegExp(`(?:^|\\r?\\n)\\s*${escapeRegExp(parent)}\\)([\\s\\S]*?);;`))?.[1] ?? "";
  const valuesMatch = caseBlock.match(/_values\s+'subcommand'\s+([^\r\n]+)/);
  if (valuesMatch?.[1]) {
    return valuesMatch[1].trim().split(/\s+/).filter(Boolean);
  }
  // `eval` uses `eval_args=(init ${(f)...})`
  const evalMatch = caseBlock.match(/eval_args=\(([^$)]+)/);
  if (evalMatch?.[1]) {
    return evalMatch[1].trim().split(/\s+/).filter(Boolean);
  }
  return [];
}

function extractBashSubcommands(bash: string, parent: string): string[] {
  const caseBlock =
    bash.match(new RegExp(`(?:^|\\r?\\n)\\s*${escapeRegExp(parent)}\\)([\\s\\S]*?);;`))?.[1] ?? "";
  const m = caseBlock.match(
    /COMP_CWORD\}\s*-eq\s*2\s*\]\];\s*then\r?\n\s*_skillctl_set_compreply\s+"([^"]+)"/,
  );
  return (m?.[1] ?? "")
    .trim()
    .split(/\s+/)
    .filter((tok) => tok && !tok.startsWith("$"));
}

function extractFishSubcommands(fish: string, parent: string): string[] {
  const line = fish
    .split(/\r?\n/)
    .find((l) =>
      l.includes(`-n "__fish_seen_subcommand_from ${parent}; and not __fish_seen_subcommand_from `),
    );
  const m = line?.match(/-a\s+"([^"]+)"/);
  return (m?.[1] ?? "")
    .replace(/\([^)]*\)/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function extractPwshSubcommands(pwsh: string, parent: string): string[] {
  const line = pwsh.split(/\r?\n/).find((l) => l.trimStart().startsWith(`'${parent}'`)) ?? "";
  const m = line.match(/\{\s*@\(([^)]+)\)/);
  return [...(m?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

describe("Contract consistency across CLI, audit rules, schemas, completions, and docs", () => {
  it("keeps AUDIT_RULE_CODES and severities in sync across src/audit.ts, index.schema.json, docs/index.html, README.md, and SKILL.md", () => {
    const codeRules = [...AUDIT_RULE_CODES];
    expect(new Set(codeRules).size).toBe(codeRules.length);
    expect(Object.keys(AUDIT_RULE_SEVERITIES).sort()).toEqual([...codeRules].sort());

    // 1. docs/schemas/index.schema.json
    const indexSchema = JSON.parse(readRepoFile("docs/schemas/index.schema.json")) as {
      properties?: {
        skills?: {
          patternProperties?: Record<
            string,
            {
              properties?: {
                auditIgnore?: { items?: { enum?: string[] } };
                doctorIgnore?: { items?: { enum?: string[] } };
              };
            }
          >;
        };
      };
    };
    const skillPatternSchema = Object.values(
      indexSchema.properties?.skills?.patternProperties ?? {},
    )[0];
    const schemaRules = skillPatternSchema?.properties?.auditIgnore?.items?.enum ?? [];
    expect(new Set(schemaRules).size).toBe(schemaRules.length);
    expect([...schemaRules].sort()).toEqual([...codeRules].sort());

    const schemaDoctorRules = skillPatternSchema?.properties?.doctorIgnore?.items?.enum ?? [];
    expect(new Set(schemaDoctorRules).size).toBe(schemaDoctorRules.length);
    expect([...schemaDoctorRules].sort()).toEqual([...DOCTOR_IGNORE_CODES].sort());

    // 2. docs/index.html AUDIT_RULES array + severities + UI counters
    const html = readRepoFile("docs/index.html");
    const docsRules = parseDocsAuditRules(html);
    const docsRuleCodes = docsRules.map((r) => r.code);
    expect(new Set(docsRuleCodes).size).toBe(docsRuleCodes.length);
    expect([...docsRuleCodes].sort()).toEqual([...codeRules].sort());

    for (const rule of docsRules) {
      expect(rule.sev, `docs/index.html severity mismatch for rule "${rule.code}"`).toBe(
        AUDIT_RULE_SEVERITIES[rule.code as keyof typeof AUDIT_RULE_SEVERITIES],
      );
    }

    const total = codeRules.length;
    const critCount = codeRules.filter((c) => AUDIT_RULE_SEVERITIES[c] === "critical").length;
    const warnCount = codeRules.filter((c) => AUDIT_RULE_SEVERITIES[c] === "warn").length;
    const infoCount = codeRules.filter((c) => AUDIT_RULE_SEVERITIES[c] === "info").length;
    expect(critCount + warnCount + infoCount).toBe(total);

    expect(html).toContain(`05 // ${total} static rules`);
    expect(html).toContain(`id="sec-total-rules">${total}<`);
    expect(html).toContain(`${critCount} CRITICAL · ${warnCount} WARN · ${infoCount} INFO`);
    expect(html).toContain(`id="sec-rule-count">${total} RULES<`);
    expect(html).toContain(`All rules (${total})`);
    expect(html).toContain(`Critical (${critCount})`);
    expect(html).toContain(`Warn (${warnCount})`);
    expect(html).toContain(`Info (${infoCount})`);

    // 3. README.md & bundled skills/skillctl/SKILL.md rule counts
    const readme = readRepoFile("README.md");
    expect(readme).toContain(`(${total} rules across`);
    expect(readme).toContain(`${total}-rule catalog`);

    const bundledSkill = readRepoFile("skills/skillctl/SKILL.md");
    expect(bundledSkill).toContain(`(${total} rules,`);
  });

  it("keeps CLI commands, aliases, and subcommands in exact bidirectional sync across src/cli.ts, all 4 completions, docs/index.html, README.md, and SKILL.md", () => {
    const { primary, aliases, subcommands } = introspectCliCommands();

    expect(primary.length).toBeGreaterThan(25);
    expect(new Set(primary).size).toBe(primary.length);

    // 1. TOP_LEVEL_COMMANDS parity with live Commander AST (+ Commander built-in `help`)
    const topLevel = [...TOP_LEVEL_COMMANDS];
    expect(new Set(topLevel).size).toBe(topLevel.length);
    const expectedTopLevel = [...new Set([...primary, ...aliases, "help"])].sort();
    expect([...topLevel].sort()).toEqual(expectedTopLevel);

    // 2. Exact top-level parity in ALL 4 shell completion scripts (catches missing AND stale entries)
    const zsh = generateCompletionScript("zsh") ?? "";
    const bash = generateCompletionScript("bash") ?? "";
    const fish = generateCompletionScript("fish") ?? "";
    const pwsh = generateCompletionScript("powershell") ?? "";

    for (const [shell, extracted] of [
      ["zsh", extractZshTopLevel(zsh)],
      ["bash", extractBashTopLevel(bash)],
      ["fish", extractFishTopLevel(fish)],
      ["powershell", extractPwshTopLevel(pwsh)],
    ] as const) {
      expect(new Set(extracted).size, `${shell} has duplicate top-level commands`).toBe(
        extracted.length,
      );
      expect([...extracted].sort(), `${shell} top-level command drift`).toEqual(expectedTopLevel);
    }

    // 3. Exact nested subcommand parity in ALL 4 shell completion scripts
    for (const [parent, subs] of Object.entries(subcommands)) {
      const expectedSubs = [...new Set(subs)].sort();
      expect(expectedSubs.length).toBeGreaterThan(0);

      for (const [shell, extracted] of [
        ["zsh", extractZshSubcommands(zsh, parent)],
        ["bash", extractBashSubcommands(bash, parent)],
        ["fish", extractFishSubcommands(fish, parent)],
        ["powershell", extractPwshSubcommands(pwsh, parent)],
      ] as const) {
        expect([...new Set(extracted)].sort(), `${shell} subcommand drift for "${parent}"`).toEqual(
          expectedSubs,
        );
      }
    }

    // 4. docs/index.html COMMANDS catalog parity (no duplicates, exact primary command coverage)
    const html = readRepoFile("docs/index.html");
    const docsCommands = parseDocsCommands(html);
    expect(html).toContain(`id="cmd-count">${docsCommands.length} COMMANDS<`);

    const documentedCommandsList: string[] = [];
    for (const entry of docsCommands) {
      const stripped = entry.base.replace(/^skillctl\s+/, "");
      for (const part of stripped.split("/")) {
        const token = part.trim().split(/\s+/)[0];
        if (token) documentedCommandsList.push(token);
      }
    }
    expect(
      new Set(documentedCommandsList).size,
      "Duplicate command cards in docs/index.html COMMANDS",
    ).toBe(documentedCommandsList.length);
    expect([...documentedCommandsList].sort()).toEqual([...primary].sort());

    // 5. README.md and bundled skills/skillctl/SKILL.md mention every primary CLI command
    const readme = readRepoFile("README.md");
    const bundledSkill = readRepoFile("skills/skillctl/SKILL.md");
    for (const cmd of primary) {
      const re = new RegExp(`(?:skillctl\\s+|/\\s*\`?)${escapeRegExp(cmd)}\\b`);
      expect(readme, `README.md missing command "${cmd}"`).toMatch(re);
      expect(bundledSkill, `skills/skillctl/SKILL.md missing command "${cmd}"`).toMatch(re);
    }
  });

  it("keeps package.json version in sync with docs/index.html badges and CHANGELOG.md", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { version: string };
    const version = pkg.version;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    const html = readRepoFile("docs/index.html");
    expect(html).toContain(`CLI <b>v${version}</b>`);
    expect(html).toContain(`v${version} · MIT · NODE 20+`);
    expect(html).toContain(`SKILLCTL · v${version} · MIT LICENSE`);

    // Match release heading anywhere so `pnpm release` (which prepends nextVersion before bumping package.json)
    // and optional `## [Unreleased]` sections never cause false failures.
    const changelog = readRepoFile("CHANGELOG.md");
    expect(changelog).toMatch(new RegExp(`^## \\[${escapeRegExp(version)}\\]`, "m"));
  });

  it("ships valid JSON schemas matching manifest keys and clean, audit-passing bundled skills", async () => {
    const indexSchema = JSON.parse(readRepoFile("docs/schemas/index.schema.json")) as Record<
      string,
      unknown
    >;
    expect(indexSchema.$schema).toBeTypeOf("string");
    expect(indexSchema.type).toBe("object");
    expect(indexSchema.properties).toBeTypeOf("object");

    const manifestSchema = JSON.parse(readRepoFile("docs/schemas/manifest.schema.json")) as {
      $schema?: string;
      type?: string;
      properties?: Record<string, unknown>;
    };
    expect(manifestSchema.$schema).toBeTypeOf("string");
    expect(manifestSchema.type).toBe("object");
    const topProps = Object.keys(manifestSchema.properties ?? {}).sort();
    expect(topProps).toEqual([
      "$schema",
      "claude",
      "gitExclude",
      "gitIgnore",
      "includePackageSkills",
      "skills",
    ]);
    const skillsProp = manifestSchema.properties?.skills as {
      patternProperties?: Record<string, { properties?: Record<string, unknown> }>;
    };
    const entryProps = Object.keys(
      Object.values(skillsProp.patternProperties ?? {})[0]?.properties ?? {},
    ).sort();
    expect(entryProps).toEqual([
      "commit",
      "createdAt",
      "hash",
      "mode",
      "private",
      "source",
      "temp",
    ]);

    const evalsSchema = JSON.parse(readRepoFile("docs/schemas/evals.schema.json")) as {
      $schema?: string;
      type?: string;
      properties?: Record<string, unknown>;
    };
    expect(evalsSchema.$schema).toBeTypeOf("string");
    expect(evalsSchema.type).toBe("object");
    expect(Object.keys(evalsSchema.properties ?? {}).sort()).toEqual([
      "cases",
      "should_not_trigger",
      "should_trigger",
      "version",
    ]);

    const auditPolicySchema = JSON.parse(readRepoFile("docs/schemas/audit-policy.schema.json")) as {
      $schema?: string;
      type?: string;
      properties?: Record<string, unknown>;
    };
    expect(auditPolicySchema.$schema).toBeTypeOf("string");
    expect(auditPolicySchema.type).toBe("object");
    expect(Object.keys(auditPolicySchema.properties ?? {}).sort()).toEqual([
      "blockedDomains",
      "customRules",
      "disallowedTools",
      "version",
    ]);

    // Verify MCP tool definitions are unique, well-formed, annotated read-only, and documented in README.md & SKILL.md
    const mcpToolNames = MCP_TOOLS.map((t) => t.name);
    expect(new Set(mcpToolNames).size).toBe(mcpToolNames.length);
    expect([...mcpToolNames].sort()).toEqual([
      "audit_skill",
      "doctor_check",
      "get_budget",
      "get_project_status",
      "list_skills",
      "read_skill",
      "route_prompt",
      "search_skills",
      "suggest_skills",
    ]);
    const readme = readRepoFile("README.md");
    const bundledSkill = readRepoFile("skills/skillctl/SKILL.md");
    for (const tool of MCP_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(readme, `README.md missing MCP tool "${tool.name}"`).toContain(tool.name);
      expect(bundledSkill, `skills/skillctl/SKILL.md missing MCP tool "${tool.name}"`).toContain(
        tool.name,
      );
    }

    // Dynamically inspect & audit every bundled skill under skills/
    const skillsRoot = path.join(ROOT_DIR, "skills");
    const bundledDirs = fs
      .readdirSync(skillsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
    expect(bundledDirs).toEqual(["extract-skill", "skillctl", "write-skill"]);

    const bundledInfos = [];
    for (const bundled of bundledDirs) {
      const dir = path.join(skillsRoot, bundled);
      const info = await inspectSkillDir(dir);
      expect(info.issues, `${bundled} inspectSkillDir issues`).toEqual([]);
      bundledInfos.push(info);

      if (info.hasEvals) {
        const loaded = await loadSkillEvals(dir);
        expect(loaded.errors, `${bundled} evals.yaml schema errors`).toEqual([]);
        expect(loaded.evals, `${bundled} loaded evals`).not.toBeNull();
        const checks = evaluateTriggersHeuristic(info, loaded.evals!);
        expect(
          checks.filter((c) => !c.passed),
          `${bundled} failed evals.yaml trigger checks`,
        ).toEqual([]);
      }

      const audit = await auditSkillDir(dir, bundled);
      expect(audit.criticalCount, `${bundled} critical audit findings`).toBe(0);
      expect(audit.warnCount, `${bundled} warn audit findings`).toBe(0);
    }

    expect(
      detectTriggerCollisions(bundledInfos),
      "bundled skills should have zero cross-skill trigger collisions",
    ).toEqual([]);
  });
});
