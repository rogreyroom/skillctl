#!/usr/bin/env node
/**
 * Single-source-of-truth synchronizer and drift checker for `docs/index.html`.
 *
 * Reads:
 *   - `AUDIT_RULE_CODES` and `AUDIT_RULE_SEVERITIES` from `dist/audit.js`
 *   - Live Commander AST from `createProgram()` in `dist/cli.js`
 *
 * Updates or verifies marked catalog blocks in `docs/index.html`:
 *   - `<!-- sync-docs:start cmd-count -->` ... `<!-- sync-docs:end cmd-count -->`
 *   - `<!-- sync-docs:start sec-kicker -->` ... `<!-- sync-docs:end sec-kicker -->`
 *   - `<!-- sync-docs:start sec-stats-rules -->` ... `<!-- sync-docs:end sec-stats-rules -->`
 *   - `// sync-docs:start commands` ... `// sync-docs:end commands`
 *   - `// sync-docs:start audit-rules` ... `// sync-docs:end audit-rules`
 *
 * Usage:
 *   node scripts/sync-docs.mjs            # update marked blocks in docs/index.html
 *   node scripts/sync-docs.mjs --check    # verify docs/index.html is in sync (exit 1 on drift)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultDocsPath = path.join(rootDir, "docs", "index.html");

function escapeHtmlText(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeJsString(str) {
  return JSON.stringify(String(str));
}

function replaceMarkedBlock(html, kind, name, replacement) {
  const startMarker =
    kind === "html"
      ? `<!-- sync-docs:start ${name} -->`
      : `// sync-docs:start ${name}`;
  const endMarker =
    kind === "html"
      ? `<!-- sync-docs:end ${name} -->`
      : `// sync-docs:end ${name}`;

  const startIdx = html.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error(`Missing start marker: ${startMarker}`);
  }
  const endIdx = html.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx === -1) {
    throw new Error(`Missing end marker: ${endMarker}`);
  }

  const lineStartIdx = html.lastIndexOf("\n", startIdx) + 1;
  const indent = html.slice(lineStartIdx, startIdx);
  const eol = html.includes("\r\n") ? "\r\n" : "\n";

  const before = html.slice(0, startIdx + startMarker.length);
  const after = html.slice(endIdx);
  const inner = `${eol}${replacement}${eol}${indent}`;

  const currentInner = html.slice(startIdx + startMarker.length, endIdx);
  const changed = currentInner !== inner;
  return {
    html: `${before}${inner}${after}`,
    changed,
  };
}

function parseExistingAuditRuleDescs(html) {
  const blockMatch = html.match(/const AUDIT_RULES = \[([\s\S]*?)\r?\n[ \t]*\];/);
  const descByCode = new Map();
  if (!blockMatch?.[1]) return descByCode;

  // Match each rule entry directly so `{` or `}` inside HTML descriptions never breaks parsing
  const entryRe =
    /\bcode:\s*["']([^"']+)["'][\s\S]*?\bdesc:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
  for (const m of blockMatch[1].matchAll(entryRe)) {
    const code = m[1];
    let rawDesc = m[2];
    if (rawDesc.startsWith("'")) {
      rawDesc = rawDesc.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    } else {
      rawDesc = JSON.parse(rawDesc);
    }
    descByCode.set(code, rawDesc);
  }
  return descByCode;
}

function parseDocumentedCommands(html) {
  const blockMatch = html.match(/const COMMANDS = \[([\s\S]*?)\r?\n[ \t]*\];/);
  if (!blockMatch?.[1]) {
    throw new Error("Could not locate `const COMMANDS = [...]` in docs/index.html");
  }
  const entries = [];
  const entryRe = /\bbase:\s*["']([^"']+)["']/g;
  for (const m of blockMatch[1].matchAll(entryRe)) {
    entries.push({ base: m[1] });
  }
  return entries;
}

function extractDocumentedPrimaryCommands(entries) {
  const list = [];
  for (const entry of entries) {
    const cleaned = entry.base.replace(/^skillctl\s+/, "");
    for (const part of cleaned.split(/\s*\/\s*/)) {
      const firstToken = part.trim().split(/\s+/)[0];
      if (firstToken) list.push(firstToken);
    }
  }
  return list;
}

function buildAuditRulesBlock(auditRuleCodes, auditRuleSeverities, existingDescs, eol) {
  const groups = {
    critical: [],
    warn: [],
    info: [],
  };
  for (const code of auditRuleCodes) {
    const sev = auditRuleSeverities[code];
    if (!sev || !Object.hasOwn(groups, sev)) {
      throw new Error(`Unknown severity "${sev}" for audit rule "${code}"`);
    }
    groups[sev].push(code);
  }

  const lines = ["    const AUDIT_RULES = ["];
  const ordered = [
    ["CRITICAL", "critical"],
    ["WARN", "warn"],
    ["INFO", "info"],
  ];

  const allEntries = [];
  for (const [label, sev] of ordered) {
    const codes = groups[sev];
    if (codes.length === 0) continue;
    allEntries.push({ type: "comment", text: `      // ${label} (${codes.length})` });
    for (const code of codes) {
      const desc =
        existingDescs.get(code) ??
        `Static security rule <code>${escapeHtmlText(code)}</code>.`;
      allEntries.push({ type: "rule", code, sev, desc });
    }
  }

  let ruleIdx = 0;
  const totalRules = auditRuleCodes.length;
  for (const item of allEntries) {
    if (item.type === "comment") {
      lines.push(item.text);
      continue;
    }
    ruleIdx++;
    const comma = ruleIdx < totalRules ? "," : "";
    lines.push("      {");
    lines.push(`        code: ${escapeJsString(item.code)},`);
    lines.push(`        sev: ${escapeJsString(item.sev)},`);
    lines.push(`        desc: ${escapeJsString(item.desc)}`);
    lines.push(`      }${comma}`);
  }
  lines.push("    ];");

  return {
    block: lines.join(eol),
    counts: {
      total: totalRules,
      critical: groups.critical.length,
      warn: groups.warn.length,
      info: groups.info.length,
    },
  };
}

function scaffoldCommandCard(cmdMeta, eol) {
  const args = cmdMeta.flags.slice(0, 6);
  const copy = `skillctl ${cmdMeta.name}`;
  const desc = escapeHtmlText(cmdMeta.description || `Run skillctl ${cmdMeta.name}.`);
  return [
    "      {",
    `        base: ${escapeJsString(`skillctl ${cmdMeta.name}`)},`,
    `        args: [${args.map((a) => escapeJsString(a)).join(", ")}],`,
    `        copy: ${escapeJsString(copy)},`,
    `        cat: "library",`,
    `        desc: ${escapeJsString(desc)},`,
    "        examples: [",
    `          { cmd: ${escapeJsString(copy)}, note: ${escapeJsString(cmdMeta.description || `Run ${cmdMeta.name}`)} }`,
    "        ]",
    "      }",
  ].join(eol);
}

export function syncDocsHtml(html, { auditRuleCodes, auditRuleSeverities, cliCommands }) {
  const eol = html.includes("\r\n") ? "\r\n" : "\n";
  const changes = [];
  const errors = [];

  // 1. Validate & optionally scaffold missing CLI commands in COMMANDS block
  let nextHtml = html;
  let docEntries = parseDocumentedCommands(nextHtml);
  let docPrimary = extractDocumentedPrimaryCommands(docEntries);
  const cliPrimaryNames = cliCommands.map((c) => c.name);
  const cliPrimarySet = new Set(cliPrimaryNames);
  const docPrimarySet = new Set(docPrimary);

  const duplicateInDocs = docPrimary.filter((cmd, idx) => docPrimary.indexOf(cmd) !== idx);
  const missingInDocs = cliPrimaryNames.filter((cmd) => !docPrimarySet.has(cmd));
  const extraInDocs = docPrimary.filter((cmd) => !cliPrimarySet.has(cmd));

  if (duplicateInDocs.length > 0) {
    errors.push(`Duplicate CLI command card(s) in docs/index.html: ${[...new Set(duplicateInDocs)].join(", ")}`);
  }
  if (extraInDocs.length > 0) {
    errors.push(`Stale CLI command card(s) in docs/index.html not in src/cli.ts: ${[...new Set(extraInDocs)].join(", ")}`);
  }

  if (missingInDocs.length > 0) {
    const cmdStartMarker = "// sync-docs:start commands";
    const cmdEndMarker = "// sync-docs:end commands";
    const sIdx = nextHtml.indexOf(cmdStartMarker);
    const eIdx = sIdx === -1 ? -1 : nextHtml.indexOf(cmdEndMarker, sIdx);
    if (sIdx === -1 || eIdx === -1) {
      errors.push(`Missing CLI command(s) in docs/index.html (${missingInDocs.join(", ")}) and missing commands sync markers.`);
    } else {
      const cmdBlock = nextHtml.slice(sIdx, eIdx);
      const closeBracketIdx = cmdBlock.lastIndexOf("];");
      if (closeBracketIdx === -1) {
        errors.push("Could not find closing `];` inside commands sync block.");
      } else {
        const beforeClose = cmdBlock.slice(0, closeBracketIdx).trimEnd();
        const sep = beforeClose.endsWith(",") || beforeClose.endsWith("[") ? "" : ",";
        const scaffolds = missingInDocs.map((name) => {
          const meta = cliCommands.find((c) => c.name === name);
          return scaffoldCommandCard(meta, eol);
        });
        const updatedBlock = `${beforeClose}${sep}${eol}${scaffolds.join(`,${eol}`)}${eol}    ];${eol}    `;
        nextHtml = nextHtml.slice(0, sIdx) + updatedBlock + nextHtml.slice(eIdx);
        changes.push(`commands (added: ${missingInDocs.join(", ")})`);
        docEntries = parseDocumentedCommands(nextHtml);
      }
    }
  }

  // 2. Sync command count badge (`cmd-count`)
  const cmdCountReplacement = `          <span class="section-kicker tnum" id="cmd-count">${docEntries.length} COMMANDS</span>`;
  const cmdCountRes = replaceMarkedBlock(nextHtml, "html", "cmd-count", cmdCountReplacement);
  nextHtml = cmdCountRes.html;
  if (cmdCountRes.changed) changes.push(`cmd-count (${docEntries.length} COMMANDS)`);

  // 3. Sync `AUDIT_RULES` catalog from `AUDIT_RULE_CODES` & `AUDIT_RULE_SEVERITIES`
  const existingDescs = parseExistingAuditRuleDescs(nextHtml);
  const { block: auditRulesBlock, counts } = buildAuditRulesBlock(
    auditRuleCodes,
    auditRuleSeverities,
    existingDescs,
    eol,
  );
  const auditRulesRes = replaceMarkedBlock(nextHtml, "js", "audit-rules", auditRulesBlock);
  nextHtml = auditRulesRes.html;
  if (auditRulesRes.changed) {
    changes.push(`audit-rules (${counts.total} rules: ${counts.critical}C/${counts.warn}W/${counts.info}I)`);
  }

  // 4. Sync security section kicker & stat counts
  const secKickerReplacement = `          <span class="section-kicker">05 // ${counts.total} static rules · 100% local</span>`;
  const secKickerRes = replaceMarkedBlock(nextHtml, "html", "sec-kicker", secKickerReplacement);
  nextHtml = secKickerRes.html;
  if (secKickerRes.changed) changes.push(`sec-kicker (${counts.total} static rules)`);

  const secStatsReplacement = [
    `            <div class="dl-stat-val" id="sec-total-rules">${counts.total}</div>`,
    `            <div class="dl-stat-sub">${counts.critical} CRITICAL · ${counts.warn} WARN · ${counts.info} INFO</div>`,
  ].join(eol);
  const secStatsRes = replaceMarkedBlock(nextHtml, "html", "sec-stats-rules", secStatsReplacement);
  nextHtml = secStatsRes.html;
  if (secStatsRes.changed) {
    changes.push(`sec-stats-rules (${counts.total}: ${counts.critical}/${counts.warn}/${counts.info})`);
  }

  return {
    html: nextHtml,
    changed: nextHtml !== html,
    changes,
    errors,
    counts: {
      commands: docEntries.length,
      rules: counts,
    },
  };
}

export async function loadSourceMetadata() {
  const distAuditPath = path.join(rootDir, "dist", "audit.js");
  const distCliPath = path.join(rootDir, "dist", "cli.js");
  if (!fs.existsSync(distAuditPath) || !fs.existsSync(distCliPath)) {
    throw new Error(
      "Compiled dist/ artifacts not found. Run `pnpm build` before running `pnpm sync-docs` or `pnpm check-docs`.",
    );
  }
  const [{ AUDIT_RULE_CODES, AUDIT_RULE_SEVERITIES }, { createProgram }] =
    await Promise.all([
      import(pathToFileURL(distAuditPath).href),
      import(pathToFileURL(distCliPath).href),
    ]);

  const program = createProgram();
  const cliCommands = [];
  for (const cmd of program.commands) {
    if (cmd._hidden) continue;
    cliCommands.push({
      name: cmd.name(),
      aliases: cmd.aliases(),
      description: cmd.description(),
      flags: cmd.options.map((o) => o.flags),
    });
  }

  return {
    auditRuleCodes: AUDIT_RULE_CODES,
    auditRuleSeverities: AUDIT_RULE_SEVERITIES,
    cliCommands,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const fileFlagIdx = args.indexOf("--file");
  if (fileFlagIdx !== -1 && (!args[fileFlagIdx + 1] || args[fileFlagIdx + 1].startsWith("-"))) {
    throw new Error("Missing path argument for --file.");
  }
  const docsPath =
    fileFlagIdx !== -1 ? path.resolve(args[fileFlagIdx + 1]) : defaultDocsPath;

  const meta = await loadSourceMetadata();
  const originalHtml = fs.readFileSync(docsPath, "utf8");
  const result = syncDocsHtml(originalHtml, meta);

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.error(`✗ ${err}`);
    }
    process.exit(1);
  }

  const displayDocsPath = path.relative(rootDir, docsPath).split(path.sep).join("/");

  if (checkOnly) {
    if (result.changed) {
      console.error(
        `✗ ${displayDocsPath} is out of sync (${result.changes.join(", ")}). Run \`pnpm sync-docs\` to update it.`,
      );
      process.exit(1);
    }
    console.log(
      `✓ ${displayDocsPath} is in sync (${result.counts.commands} commands, ${result.counts.rules.total} audit rules: ${result.counts.rules.critical} critical, ${result.counts.rules.warn} warn, ${result.counts.rules.info} info).`,
    );
    return;
  }

  if (result.changed) {
    fs.writeFileSync(docsPath, result.html, "utf8");
    console.log(
      `✓ Updated ${displayDocsPath}: ${result.changes.join(", ")}`,
    );
  } else {
    console.log(
      `✓ ${displayDocsPath} already up to date (${result.counts.commands} commands, ${result.counts.rules.total} audit rules).`,
    );
  }
}

function realpathSyncCanonical(targetPath) {
  if (fs.realpathSync.native) {
    try {
      return fs.realpathSync.native(targetPath);
    } catch {
      // Fall back to JS realpathSync on virtual/mapped drives
    }
  }
  return fs.realpathSync(targetPath);
}

function pathsEqual(a, b) {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function isSyncDocsEntrypoint() {
  const argvEntry = process.argv[1];
  if (!argvEntry) return false;
  try {
    return pathsEqual(
      realpathSyncCanonical(fileURLToPath(import.meta.url)),
      realpathSyncCanonical(argvEntry),
    );
  } catch {
    return pathsEqual(fileURLToPath(import.meta.url), argvEntry);
  }
}

if (isSyncDocsEntrypoint()) {
  main().catch((err) => {
    console.error(`✗ sync-docs failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
