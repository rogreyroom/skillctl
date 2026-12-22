import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { AUDIT_RULE_CODES, AUDIT_RULE_SEVERITIES } from "../src/audit.js";
import { createProgram } from "../src/cli.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_PATH = path.join(ROOT_DIR, "docs", "index.html");
const SYNC_SCRIPT = path.join(ROOT_DIR, "scripts", "sync-docs.mjs");

async function loadSyncDocsModule(): Promise<{
  syncDocsHtml: (
    html: string,
    meta: {
      auditRuleCodes: readonly string[];
      auditRuleSeverities: Record<string, string>;
      cliCommands: Array<{
        name: string;
        aliases: string[];
        description: string;
        flags: string[];
      }>;
    },
  ) => {
    html: string;
    changed: boolean;
    changes: string[];
    errors: string[];
    counts: {
      commands: number;
      rules: { total: number; critical: number; warn: number; info: number };
    };
  };
}> {
  return (await import(pathToFileURL(SYNC_SCRIPT).href)) as ReturnType<
    typeof loadSyncDocsModule
  > extends Promise<infer T>
    ? T
    : never;
}

function getCliCommandsMeta() {
  const program = createProgram();
  return program.commands
    .filter((cmd) => !Boolean((cmd as unknown as { _hidden?: boolean })._hidden))
    .map((cmd) => ({
      name: cmd.name(),
      aliases: cmd.aliases(),
      description: cmd.description(),
      flags: cmd.options.map((o) => o.flags),
    }));
}

describe("Phase 7 (v0.16.0): Docs Sync Script & Drift Detection", () => {
  it("verifies docs/index.html is currently in sync via syncDocsHtml and CLI --check", async () => {
    const { syncDocsHtml } = await loadSyncDocsModule();
    const html = await fs.readFile(DOCS_PATH, "utf8");
    const res = syncDocsHtml(html, {
      auditRuleCodes: AUDIT_RULE_CODES,
      auditRuleSeverities: AUDIT_RULE_SEVERITIES,
      cliCommands: getCliCommandsMeta(),
    });

    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(false);
    expect(res.counts.rules.total).toBe(AUDIT_RULE_CODES.length);

    // Also verify CRLF line endings (as checked out on Windows CI) remain in sync with zero drift
    const crlfHtml = html.replace(/\r?\n/g, "\r\n");
    const crlfRes = syncDocsHtml(crlfHtml, {
      auditRuleCodes: AUDIT_RULE_CODES,
      auditRuleSeverities: AUDIT_RULE_SEVERITIES,
      cliCommands: getCliCommandsMeta(),
    });
    expect(crlfRes.errors).toEqual([]);
    expect(crlfRes.changed).toBe(false);

    // Run the actual CLI script in --check mode
    const out = execFileSync(process.execPath, [SYNC_SCRIPT, "--check"], {
      cwd: ROOT_DIR,
      encoding: "utf8",
    });
    expect(out).toContain("docs/index.html is in sync");
  });

  it("detects drifted counts/rules, auto-syncs missing commands and rules (preserving descriptions with braces), and rejects stale commands", async () => {
    const { syncDocsHtml } = await loadSyncDocsModule();
    const originalHtml = await fs.readFile(DOCS_PATH, "utf8");
    const cliCommands = getCliCommandsMeta();

    // 1. Drift in rule count kicker & stat card is detected and repaired
    const driftedCountHtml = originalHtml
      .replace("05 // 25 static rules · 100% local", "05 // 99 static rules · 100% local")
      .replace("12 CRITICAL · 11 WARN · 2 INFO", "1 CRITICAL · 1 WARN · 1 INFO");
    const repaired = syncDocsHtml(driftedCountHtml, {
      auditRuleCodes: AUDIT_RULE_CODES,
      auditRuleSeverities: AUDIT_RULE_SEVERITIES,
      cliCommands,
    });
    expect(repaired.errors).toEqual([]);
    expect(repaired.changed).toBe(true);
    expect(repaired.html).toBe(originalHtml);

    // 2. Adding a new audit rule & CLI command scaffolds them cleanly while preserving `{}` in descriptions
    const withBracesHtml = originalHtml.replace(
      /(code: "dynamic-shell-command",\r?\n        sev: "info",\r?\n        desc: ")/,
      "$1Supports <code>${VAR}</code> and ",
    );
    const expanded = syncDocsHtml(withBracesHtml, {
      auditRuleCodes: [...AUDIT_RULE_CODES, "new-test-rule"],
      auditRuleSeverities: {
        ...AUDIT_RULE_SEVERITIES,
        "new-test-rule": "warn",
      },
      cliCommands: [
        ...cliCommands,
        {
          name: "demo-cmd",
          aliases: [],
          description: "Demo command for sync-docs test",
          flags: ["--json", "--dry-run"],
        },
      ],
    });
    expect(expanded.errors).toEqual([]);
    expect(expanded.changed).toBe(true);
    expect(expanded.html).toContain('code: "new-test-rule"');
    expect(expanded.html).toContain('base: "skillctl demo-cmd"');
    expect(expanded.html).toContain("Supports <code>${VAR}</code>");
    expect(expanded.html).toContain(`${expanded.counts.commands} COMMANDS`);
    expect(expanded.html).toContain(`05 // ${AUDIT_RULE_CODES.length + 1} static rules`);

    // 3. Running CLI `--check --file <tmp>` fails with exit code 1 on drifted copy, then succeeds after sync
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-syncdocs-"));
    try {
      const tmpDocs = path.join(tmpDir, "index.html");
      await fs.writeFile(tmpDocs, driftedCountHtml, "utf8");

      let checkExit = 0;
      try {
        execFileSync(process.execPath, [SYNC_SCRIPT, "--check", "--file", tmpDocs], {
          cwd: ROOT_DIR,
          stdio: "pipe",
          encoding: "utf8",
        });
      } catch (err) {
        checkExit = (err as { status?: number }).status ?? 1;
      }
      expect(checkExit).toBe(1);

      execFileSync(process.execPath, [SYNC_SCRIPT, "--file", tmpDocs], {
        cwd: ROOT_DIR,
        stdio: "pipe",
        encoding: "utf8",
      });
      const afterCheck = execFileSync(
        process.execPath,
        [SYNC_SCRIPT, "--check", "--file", tmpDocs],
        { cwd: ROOT_DIR, encoding: "utf8" },
      );
      expect(afterCheck).toContain("is in sync");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // 4. Stale command removed from CLI is flagged as an error
    const staleRes = syncDocsHtml(originalHtml, {
      auditRuleCodes: AUDIT_RULE_CODES,
      auditRuleSeverities: AUDIT_RULE_SEVERITIES,
      cliCommands: cliCommands.filter((c) => c.name !== "outdated"),
    });
    expect(staleRes.errors.length).toBeGreaterThan(0);
    expect(staleRes.errors[0]).toContain("outdated");
  });
});
