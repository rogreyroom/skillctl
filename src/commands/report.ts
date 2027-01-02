import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pc from "picocolors";
import {
  applyAuditIgnore,
  auditSkillDir,
  sanitizeSarifText,
  type SkillAuditResult,
} from "../audit.js";
import { discoverAuditPolicy, loadAuditPolicy, type LoadedAuditPolicy } from "../audit-policy.js";
import { detectTriggerCollisions, type TriggerCollision } from "../collisions.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import { evaluateTriggersHeuristic, loadSkillEvals, type SkillEvalReport } from "../evals.js";
import { highlightInlineSnippet, SHIKI_INLINE_CSS } from "../highlight.js";
import {
  computeDirHash,
  discoverProjectUnmanagedSkills,
  estimateTokens,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
  RECOMMENDED_MAX_SKILL_BODY_LINES,
  RECOMMENDED_MAX_SKILL_BODY_TOKENS,
} from "../library.js";
import { findEnclosingGitRepo, pathExists } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectTempSkillsDir,
  isPathInside,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
  writeFileAtomic,
} from "../paths.js";
import type { SkillInfo } from "../types.js";
import { icons, sanitizeTerminalText } from "../ui.js";
import { PKG_VERSION } from "../version.js";
import { aggregateAuditDomains, type AggregatedDomainEntry } from "./audit.js";
import { measureReferencesDir } from "./budget.js";

export interface ReportCommandOptions {
  html?: boolean;
  out?: string;
  open?: boolean;
  project?: boolean;
  dir?: string;
  policy?: string;
  allowlist?: boolean;
  private?: boolean;
  json?: boolean;
}

export interface ReportEvalSummary {
  skill: string;
  schemaErrors: string[];
  triggerChecks: SkillEvalReport["triggerChecks"];
  definedCases: number;
  passed: boolean;
}

export interface ReportBudgetRow {
  name: string;
  scopes: string[];
  descriptionChars: number;
  descriptionTokens: number;
  bodyLines: number;
  skillMdTokens: number;
  referencesTokens: number;
  totalBodyTokens: number;
  splitCandidate: boolean;
}

export interface ReportData {
  generatedAt: string;
  version: string;
  scope: "project" | "library";
  scopeLabel: string;
  policyFile?: string;
  summary: {
    totalSkills: number;
    totalDescriptionTokens: number;
    totalBodyTokens: number;
    splitCandidates: number;
    collisionCount: number;
    auditCritical: number;
    auditWarn: number;
    auditInfo: number;
    externalDomains: number;
    blockedDomains: number;
    evalSkills: number;
    evalPassed: number;
  };
  budget: ReportBudgetRow[];
  collisions: TriggerCollision[];
  audit: {
    criticalCount: number;
    warnCount: number;
    infoCount: number;
    findings: SkillAuditResult["findings"];
    domains: AggregatedDomainEntry[];
  };
  evals: ReportEvalSummary[];
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHtmlText(raw: string, maxLen = 400): string {
  return escapeHtml(sanitizeSarifText(raw, maxLen));
}

export async function highlightReportSnippets(data: ReportData): Promise<Map<number, string>> {
  const highlighted = new Map<number, string>();
  const jobs: Array<Promise<void>> = [];
  for (let i = 0; i < data.audit.findings.length; i++) {
    const f = data.audit.findings[i]!;
    if (!f.snippet) continue;
    const sanitized = sanitizeSarifText(f.snippet, 160);
    jobs.push(
      highlightInlineSnippet(sanitized, f.file).then((html) => {
        highlighted.set(i, html);
      }),
    );
  }
  await Promise.all(jobs);
  return highlighted;
}

export function renderStaticHtmlReport(
  data: ReportData,
  highlightedSnippets?: Map<number, string>,
): string {
  const maxDescTokens = Math.max(1, ...data.budget.map((b) => b.descriptionTokens));
  const maxBodyTokens = Math.max(1, ...data.budget.map((b) => b.totalBodyTokens));

  const budgetRowsHtml =
    data.budget.length === 0
      ? `<tr><td colspan="6" class="muted">No skills found in scope.</td></tr>`
      : data.budget
          .map((row) => {
            const descPct = Math.min(
              100,
              Math.round((row.descriptionTokens / maxDescTokens) * 100),
            );
            const bodyPct = Math.min(100, Math.round((row.totalBodyTokens / maxBodyTokens) * 100));
            const scopeBadges = row.scopes
              .map((s) => `<span class="tag">${safeHtmlText(s, 40)}</span>`)
              .join(" ");
            const splitBadge = row.splitCandidate
              ? ` <span class="badge badge-warn">SPLIT</span>`
              : "";
            return `<tr>
              <td class="mono bold">${safeHtmlText(row.name, 100)}${splitBadge}</td>
              <td>${scopeBadges}</td>
              <td class="num">
                <div class="bar-wrap">
                  <span class="mono">${row.descriptionTokens.toLocaleString("en-US")}</span>
                  <div class="bar"><div class="bar-fill accent" style="width:${descPct}%"></div></div>
                </div>
              </td>
              <td class="num">
                <div class="bar-wrap">
                  <span class="mono">${row.totalBodyTokens.toLocaleString("en-US")}</span>
                  <div class="bar"><div class="bar-fill muted-fill" style="width:${bodyPct}%"></div></div>
                </div>
              </td>
              <td class="num mono">${row.bodyLines}</td>
              <td class="num mono">${row.referencesTokens.toLocaleString("en-US")}</td>
            </tr>`;
          })
          .join("\n");

  const collisionsHtml =
    data.collisions.length === 0
      ? `<p class="ok-line">No high-overlap trigger collisions detected.</p>`
      : `<table>
          <thead>
            <tr><th>Skill A</th><th>Skill B</th><th>Similarity</th><th>Shared Keywords</th></tr>
          </thead>
          <tbody>
            ${data.collisions
              .map(
                (c) => `<tr>
                  <td class="mono bold">${safeHtmlText(c.skillA, 100)}</td>
                  <td class="mono bold">${safeHtmlText(c.skillB, 100)}</td>
                  <td class="num"><span class="badge badge-warn">${Math.round(c.similarity * 100)}%</span></td>
                  <td class="mono muted">${safeHtmlText(c.sharedKeywords.join(", "), 240)}</td>
                </tr>`,
              )
              .join("\n")}
          </tbody>
        </table>`;

  const findingsHtml =
    data.audit.findings.length === 0
      ? `<p class="ok-line">No security findings across ${data.summary.totalSkills} skill(s).</p>`
      : `<table>
          <thead>
            <tr><th>Severity</th><th>Rule</th><th>Skill</th><th>Location</th><th>Message</th></tr>
          </thead>
          <tbody>
            ${data.audit.findings
              .map((f, idx) => {
                const sevClass =
                  f.severity === "critical"
                    ? "badge-crit"
                    : f.severity === "warn"
                      ? "badge-warn"
                      : "badge-info";
                const loc = f.line ? `${f.file}:${f.line}` : f.file;
                const snippetInner = f.snippet
                  ? (highlightedSnippets?.get(idx) ?? safeHtmlText(f.snippet, 160))
                  : "";
                const snippetBlock = snippetInner
                  ? `<div class="snippet mono">${snippetInner}</div>`
                  : "";
                return `<tr>
                  <td><span class="badge ${sevClass}">${safeHtmlText(f.severity.toUpperCase(), 16)}</span></td>
                  <td class="mono">${safeHtmlText(f.code, 80)}</td>
                  <td class="mono bold">${safeHtmlText(f.skill, 100)}</td>
                  <td class="mono muted">${safeHtmlText(loc, 160)}</td>
                  <td>${safeHtmlText(f.message, 320)}${snippetBlock}</td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  const domainsHtml =
    data.audit.domains.length === 0
      ? `<p class="muted">No external domains referenced across audited skills.</p>`
      : `<table>
          <thead>
            <tr><th>Domain</th><th>Status</th><th>Skills</th><th>Files</th></tr>
          </thead>
          <tbody>
            ${data.audit.domains
              .map((d) => {
                const statusBadge = d.blocked
                  ? `<span class="badge badge-crit">BLOCKED</span>`
                  : `<span class="badge badge-ok">OBSERVED</span>`;
                return `<tr>
                  <td class="mono bold">${safeHtmlText(d.domain, 160)}</td>
                  <td>${statusBadge}</td>
                  <td class="mono">${safeHtmlText(d.skills.join(", "), 200)}</td>
                  <td class="mono muted">${safeHtmlText(d.files.slice(0, 6).join(", "), 240)}${d.files.length > 6 ? ` (+${d.files.length - 6} more)` : ""}</td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  const evalsHtml =
    data.evals.length === 0
      ? `<p class="muted">No skills with <code>evals.yaml</code> found in scope.</p>`
      : `<table>
          <thead>
            <tr><th>Skill</th><th>Status</th><th>Schema</th><th>Trigger Heuristics</th><th>Cases Defined</th></tr>
          </thead>
          <tbody>
            ${data.evals
              .map((e) => {
                const trigPass = e.triggerChecks.filter((t) => t.passed).length;
                const trigStr =
                  e.triggerChecks.length > 0 ? `${trigPass}/${e.triggerChecks.length}` : "—";
                const statusBadge = e.passed
                  ? `<span class="badge badge-ok">PASS</span>`
                  : `<span class="badge badge-crit">FAIL</span>`;
                const schemaStr =
                  e.schemaErrors.length === 0
                    ? "valid"
                    : `${e.schemaErrors.length} error(s): ${e.schemaErrors[0] ?? ""}`;
                return `<tr>
                  <td class="mono bold">${safeHtmlText(e.skill, 100)}</td>
                  <td>${statusBadge}</td>
                  <td class="muted">${safeHtmlText(schemaStr, 180)}</td>
                  <td class="mono">${safeHtmlText(trigStr, 32)}</td>
                  <td class="mono">${e.definedCases}</td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  const policyMeta = data.policyFile
    ? ` &middot; Policy: <code>${safeHtmlText(path.basename(data.policyFile), 80)}</code>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none';" />
  <title>skillctl report — ${safeHtmlText(data.scopeLabel, 80)}</title>
  <style>
    :root {
      --bg: #111111;
      --surface: #181818;
      --surface-2: #1f1f1f;
      --border: #2a2a2a;
      --text: #f5f5f5;
      --muted: #a1a1aa;
      --accent: #ff5500;
      --ok: #22c55e;
      --warn: #f59e0b;
      --crit: #ef4444;
      --info: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .container { max-width: 1200px; margin: 0 auto; padding: 32px 24px 64px; }
    header {
      border-bottom: 1px solid var(--border);
      padding-bottom: 20px;
      margin-bottom: 28px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 12px;
    }
    .kicker {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--accent);
      margin-bottom: 6px;
    }
    h1 { margin: 0; font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
    h2 {
      margin: 0 0 14px;
      font-size: 16px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .meta { color: var(--muted); font-size: 12px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 12px;
      margin-bottom: 28px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
    .kpi-val {
      margin-top: 4px;
      font-size: 24px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .kpi-sub { margin-top: 2px; font-size: 12px; color: var(--muted); }
    .kpi-accent { color: var(--accent); }
    .kpi-crit { color: var(--crit); }
    .kpi-warn { color: var(--warn); }
    .kpi-ok { color: var(--ok); }
    section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 20px;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--muted);
      background: var(--surface-2);
    }
    tr:last-child td { border-bottom: none; }
    .num { text-align: right; white-space: nowrap; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .bold { font-weight: 600; }
    .muted { color: var(--muted); }
    .ok-line { color: var(--ok); margin: 4px 0 0; font-weight: 500; }
    .badge {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      letter-spacing: 0.04em;
    }
    .badge-crit { background: rgba(239, 68, 68, 0.16); color: var(--crit); border: 1px solid rgba(239, 68, 68, 0.4); }
    .badge-warn { background: rgba(245, 158, 11, 0.16); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.4); }
    .badge-info { background: rgba(56, 189, 248, 0.14); color: var(--info); border: 1px solid rgba(56, 189, 248, 0.35); }
    .badge-ok { background: rgba(34, 197, 94, 0.14); color: var(--ok); border: 1px solid rgba(34, 197, 94, 0.35); }
    .tag {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 11px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .bar-wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; min-width: 110px; }
    .bar { width: 110px; height: 6px; background: var(--surface-2); border-radius: 3px; overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 3px; }
    .bar-fill.accent { background: var(--accent); }
    .bar-fill.muted-fill { background: #71717a; }
    .snippet {
      margin-top: 4px;
      padding: 4px 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 11px;
      color: var(--muted);
      word-break: break-all;
    }
    footer { margin-top: 32px; color: var(--muted); font-size: 12px; text-align: center; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: var(--surface-2);
      padding: 1px 5px;
      border-radius: 4px;
    }
    .snippet code.shiki-inline {
      background: transparent;
      padding: 0;
      border-radius: 0;
    }
${SHIKI_INLINE_CSS}
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <div class="kicker">skillctl // static offline report</div>
        <h1>${safeHtmlText(data.scopeLabel, 120)}</h1>
      </div>
      <div class="meta">
        Scope: <code>${safeHtmlText(data.scope, 20)}</code> &middot;
        Generated: <code>${safeHtmlText(data.generatedAt, 40)}</code> &middot;
        v${safeHtmlText(data.version, 24)}${policyMeta}
      </div>
    </header>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Skills in Scope</div>
        <div class="kpi-val kpi-accent">${data.summary.totalSkills}</div>
        <div class="kpi-sub">${data.summary.splitCandidates} split candidate(s)</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Always-On Tokens</div>
        <div class="kpi-val">${data.summary.totalDescriptionTokens.toLocaleString("en-US")}</div>
        <div class="kpi-sub">${data.summary.totalBodyTokens.toLocaleString("en-US")} total body tokens</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Security Audit</div>
        <div class="kpi-val ${data.summary.auditCritical > 0 ? "kpi-crit" : data.summary.auditWarn > 0 ? "kpi-warn" : "kpi-ok"}">${data.summary.auditCritical} / ${data.summary.auditWarn}</div>
        <div class="kpi-sub">critical / warn (${data.summary.auditInfo} info)</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">External Domains</div>
        <div class="kpi-val">${data.summary.externalDomains}</div>
        <div class="kpi-sub">${data.summary.blockedDomains} policy-blocked</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Trigger Collisions</div>
        <div class="kpi-val ${data.summary.collisionCount > 0 ? "kpi-warn" : "kpi-ok"}">${data.summary.collisionCount}</div>
        <div class="kpi-sub">high-overlap pairs</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Evals</div>
        <div class="kpi-val ${data.summary.evalSkills > 0 && data.summary.evalPassed < data.summary.evalSkills ? "kpi-warn" : "kpi-ok"}">${data.summary.evalPassed}/${data.summary.evalSkills}</div>
        <div class="kpi-sub">skills passing static evals</div>
      </div>
    </div>

    <section>
      <h2>01 // Token Budget Breakdown</h2>
      <table>
        <thead>
          <tr>
            <th>Skill</th>
            <th>Scope</th>
            <th class="num">Always-On Desc Tokens</th>
            <th class="num">Total Body Tokens</th>
            <th class="num">Body Lines</th>
            <th class="num">References Tokens</th>
          </tr>
        </thead>
        <tbody>
          ${budgetRowsHtml}
        </tbody>
      </table>
    </section>

    <section>
      <h2>02 // Security Audit Findings</h2>
      ${findingsHtml}
    </section>

    <section>
      <h2>03 // External Domain Inventory</h2>
      ${domainsHtml}
    </section>

    <section>
      <h2>04 // Trigger Collision Matrix</h2>
      ${collisionsHtml}
    </section>

    <section>
      <h2>05 // Evaluation Summaries</h2>
      ${evalsHtml}
    </section>

    <footer>
      Generated offline by <code>@rogreyroom/skillctl</code> v${safeHtmlText(data.version, 24)} &mdash; zero CDN dependencies, strict Content-Security-Policy (<code>script-src 'none'</code>).
    </footer>
  </div>
</body>
</html>
`;
}

function openFileInBrowser(absFilePath: string): Promise<void> {
  return new Promise((resolve) => {
    let cmd: string;
    let args: string[];
    if (process.platform === "darwin") {
      cmd = "open";
      args = [absFilePath];
    } else if (process.platform === "win32") {
      cmd = "rundll32.exe";
      args = ["url.dll,FileProtocolHandler", pathToFileURL(absFilePath).href];
    } else {
      cmd = "xdg-open";
      args = [absFilePath];
    }
    execFile(cmd, args, { timeout: 5000 }, () => {
      resolve();
    });
  });
}

export interface CollectedReportSkill {
  info: SkillInfo;
  scopes: string[];
  allowIgnore: boolean;
  isLibrary: boolean;
  isPrivate: boolean;
}

export async function collectReportData(
  options: Pick<ReportCommandOptions, "project" | "dir" | "allowlist" | "private" | "policy"> = {},
): Promise<{
  reportData: ReportData;
  resolvedProjectDir?: string;
  collectedSkills: Map<string, CollectedReportSkill>;
  policy: LoadedAuditPolicy | null;
}> {
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const useAllowlist = options.allowlist !== false;
  const includePrivate = options.private !== false;

  const scope: "project" | "library" = options.project ? "project" : "library";
  const collected = new Map<
    string,
    { info: SkillInfo; scopes: Set<string>; allowIgnore: boolean; isLibrary: boolean }
  >();

  let resolvedProjectDir: string | undefined;
  let scopeLabel = "Skill Library";

  if (scope === "project") {
    const projectDir = await resolveProjectDir(options.dir);
    resolvedProjectDir = projectDir;
    scopeLabel = path.basename(projectDir);
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);
    const projectTempDir = getProjectTempSkillsDir(projectDir);

    const add = (
      name: string,
      info: SkillInfo,
      scopeTag: string,
      allowIgnore: boolean,
      prefer = false,
      isLibrary = false,
    ) => {
      const prev = collected.get(name);
      if (prev) {
        if (prefer) {
          prev.info = info;
          prev.allowIgnore = allowIgnore;
          prev.isLibrary = isLibrary;
        }
        prev.scopes.add(scopeTag);
      } else {
        collected.set(name, { info, scopes: new Set([scopeTag]), allowIgnore, isLibrary });
      }
    };

    const manifestPrivateNames = new Set<string>();
    for (const [k, v] of Object.entries(existing.shared?.skills ?? {})) {
      if (v?.private) manifestPrivateNames.add(k);
    }
    for (const [k, v] of Object.entries(existing.local?.skills ?? {})) {
      if (v?.private) manifestPrivateNames.add(k);
    }
    const isEffectivelyPrivate = (name: string, lib?: SkillInfo): boolean =>
      Boolean(
        lib?.isPrivate ||
        (!lib?.isReadOnly && Object.hasOwn(index.skills, name) && index.skills[name]?.private) ||
        manifestPrivateNames.has(name),
      );

    for (const name of index.global) {
      const lib = skillByName.get(name);
      if (lib && (includePrivate || !isEffectivelyPrivate(name, lib))) {
        add(name, lib, "global", !lib.isReadOnly, false, !lib.isReadOnly);
      }
    }
    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      const lib = skillByName.get(name);
      if (!includePrivate && isEffectivelyPrivate(name, lib)) continue;
      if (entry.mode === "copy" && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          let matchesLibrary = false;
          if (lib && !lib.isReadOnly) {
            try {
              const [diskHash, libHash] = await Promise.all([
                computeDirHash(diskDir),
                computeDirHash(lib.dirPath),
              ]);
              const recordedHash = Object.hasOwn(index.skills, name)
                ? index.skills[name]?.hash
                : undefined;
              matchesLibrary = diskHash === libHash && (!recordedHash || diskHash === recordedHash);
            } catch {
              matchesLibrary = false;
            }
          }
          add(
            name,
            await inspectSkillDir(diskDir),
            `repo:${entry.mode}`,
            matchesLibrary,
            true,
            !lib?.isReadOnly,
          );
          continue;
        }
      }
      if (lib) add(name, lib, `repo:${entry.mode}`, !lib.isReadOnly, false, !lib.isReadOnly);
    }
    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      const lib = skillByName.get(name);
      if (!includePrivate && isEffectivelyPrivate(name, lib)) continue;
      const tag = entry.temp ? "temp" : `local:${entry.mode}`;
      if (entry.temp && isSafeSkillSegment(name)) {
        const tempDir = resolveSafeChildPath(projectTempDir, name);
        if (await pathExists(tempDir)) {
          add(name, await inspectSkillDir(tempDir), tag, false, true, false);
          continue;
        }
      }
      if (entry.mode === "copy" && !entry.temp && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          let matchesLibrary = false;
          if (lib && !lib.isReadOnly) {
            try {
              const [diskHash, libHash] = await Promise.all([
                computeDirHash(diskDir),
                computeDirHash(lib.dirPath),
              ]);
              const recordedHash = Object.hasOwn(index.skills, name)
                ? index.skills[name]?.hash
                : undefined;
              matchesLibrary = diskHash === libHash && (!recordedHash || diskHash === recordedHash);
            } catch {
              matchesLibrary = false;
            }
          }
          add(name, await inspectSkillDir(diskDir), tag, matchesLibrary, true, !lib?.isReadOnly);
          continue;
        }
      }
      if (lib) add(name, lib, tag, !lib.isReadOnly, false, !lib.isReadOnly);
    }
    for (const u of unmanaged) {
      add(u.name, u.info, "unmanaged", false, false, false);
    }
  } else {
    scopeLabel = path.basename(config.libraryPath) || "Skill Library";
    const globalSet = new Set(index.global);
    for (const s of librarySkills) {
      const isEffectivelyPrivate = Boolean(
        s.isPrivate ||
        (!s.isReadOnly && Object.hasOwn(index.skills, s.name) && index.skills[s.name]?.private),
      );
      if (!includePrivate && isEffectivelyPrivate) continue;
      const scopes = new Set<string>([
        isEffectivelyPrivate ? "private" : s.isReadOnly ? "overlay" : "library",
      ]);
      if (globalSet.has(s.name)) scopes.add("global");
      collected.set(s.name, {
        info: s,
        scopes,
        allowIgnore: !s.isReadOnly,
        isLibrary: !s.isReadOnly,
      });
    }
  }

  // Load org audit policy if present
  let policy: LoadedAuditPolicy | null = null;
  if (options.policy) {
    policy = await loadAuditPolicy(options.policy);
  } else {
    const searchDirs: string[] = [];
    if (scope === "project" && resolvedProjectDir) {
      searchDirs.push(resolvedProjectDir);
      const enclosing = await findEnclosingGitRepo(resolvedProjectDir);
      if (enclosing) searchDirs.push(enclosing.repoRoot);
    } else {
      searchDirs.push(config.libraryPath);
    }
    policy = await discoverAuditPolicy(searchDirs);
  }

  const budget: ReportBudgetRow[] = [];
  const auditResults: SkillAuditResult[] = [];
  const evalReports: ReportEvalSummary[] = [];
  const skillInfos: SkillInfo[] = [];

  const sortedEntries = [...collected.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [
    name,
    { info, scopes, allowIgnore: initialAllowIgnore, isLibrary },
  ] of sortedEntries) {
    skillInfos.push(info);
    const refs = await measureReferencesDir(info.dirPath);
    const descriptionChars = info.descriptionChars ?? 0;
    const descriptionTokens = estimateTokens(descriptionChars);
    const bodyLines = info.bodyLines ?? 0;
    const skillMdTokens =
      info.estimatedTokens ?? estimateTokens(descriptionChars + (info.bodyChars ?? 0));
    const referencesTokens = estimateTokens(refs.chars);
    const totalBodyTokens = skillMdTokens + referencesTokens;
    const splitCandidate =
      bodyLines > RECOMMENDED_MAX_SKILL_BODY_LINES ||
      skillMdTokens > RECOMMENDED_MAX_SKILL_BODY_TOKENS;

    budget.push({
      name,
      scopes: [...scopes].sort(),
      descriptionChars,
      descriptionTokens,
      bodyLines,
      skillMdTokens,
      referencesTokens,
      totalBodyTokens,
      splitCandidate,
    });

    let allowIgnore = initialAllowIgnore;
    let tamperInfo: { expectedHash: string; actualHash: string } | null = null;
    if (isLibrary && Object.hasOwn(index.skills, name)) {
      const recordedHash = index.skills[name]?.hash;
      if (recordedHash) {
        try {
          const actualHash = await computeDirHash(info.dirPath);
          if (actualHash !== recordedHash) {
            tamperInfo = { expectedHash: recordedHash, actualHash };
            allowIgnore = false;
          }
        } catch {
          // ignore unreadable dir
        }
      }
    }

    const rawAudit = await auditSkillDir(info.dirPath, name, { policy });
    if (tamperInfo) {
      rawAudit.findings.push({
        severity: "warn",
        code: "library-skill-tampered",
        skill: name,
        file: ".",
        message: `On-disk hash (${tamperInfo.actualHash}) differs from recorded install hash (${tamperInfo.expectedHash}). Inspect for post-install tampering.`,
      });
      rawAudit.warnCount++;
    }
    const finalAudit =
      useAllowlist && allowIgnore && Object.hasOwn(index.skills, name)
        ? applyAuditIgnore(rawAudit, index.skills[name]?.auditIgnore)
        : rawAudit;
    auditResults.push(finalAudit);

    if (info.hasEvals) {
      const loaded = await loadSkillEvals(info.dirPath);
      const triggerChecks = loaded.evals ? evaluateTriggersHeuristic(info, loaded.evals) : [];
      const passed = loaded.errors.length === 0;
      evalReports.push({
        skill: name,
        schemaErrors: loaded.errors,
        triggerChecks,
        definedCases: loaded.evals ? loaded.evals.cases.length : 0,
        passed,
      });
    }
  }

  budget.sort((a, b) => b.descriptionTokens - a.descriptionTokens || a.name.localeCompare(b.name));
  const collisions = detectTriggerCollisions(skillInfos);
  const domains = aggregateAuditDomains(auditResults, policy);
  const auditCritical = auditResults.reduce((s, r) => s + r.criticalCount, 0);
  const auditWarn = auditResults.reduce((s, r) => s + r.warnCount, 0);
  const auditInfo = auditResults.reduce((s, r) => s + r.infoCount, 0);

  const reportData: ReportData = {
    generatedAt: new Date().toISOString(),
    version: PKG_VERSION,
    scope,
    scopeLabel,
    ...(policy ? { policyFile: path.basename(policy.filePath) } : {}),
    summary: {
      totalSkills: budget.length,
      totalDescriptionTokens: budget.reduce((s, r) => s + r.descriptionTokens, 0),
      totalBodyTokens: budget.reduce((s, r) => s + r.totalBodyTokens, 0),
      splitCandidates: budget.filter((r) => r.splitCandidate).length,
      collisionCount: collisions.length,
      auditCritical,
      auditWarn,
      auditInfo,
      externalDomains: domains.length,
      blockedDomains: domains.filter((d) => d.blocked).length,
      evalSkills: evalReports.length,
      evalPassed: evalReports.filter((e) => e.passed).length,
    },
    budget,
    collisions,
    audit: {
      criticalCount: auditCritical,
      warnCount: auditWarn,
      infoCount: auditInfo,
      findings: auditResults.flatMap((r) => r.findings),
      domains,
    },
    evals: evalReports,
  };

  const collectedSkills = new Map<string, CollectedReportSkill>();
  for (const [name, item] of collected) {
    const isPriv = Boolean(
      item.info.isPrivate ||
      (!item.info.isReadOnly && Object.hasOwn(index.skills, name) && index.skills[name]?.private) ||
      item.scopes.has("private"),
    );
    collectedSkills.set(name, {
      info: item.info,
      scopes: [...item.scopes].sort(),
      allowIgnore: item.allowIgnore,
      isLibrary: item.isLibrary,
      isPrivate: isPriv,
    });
  }

  return { reportData, resolvedProjectDir, collectedSkills, policy };
}

export async function runReportCommand(options: ReportCommandOptions = {}): Promise<void> {
  let reportData: ReportData;
  let resolvedProjectDir: string | undefined;
  try {
    const collected = await collectReportData(options);
    reportData = collected.reportData;
    resolvedProjectDir = collected.resolvedProjectDir;
  } catch (err) {
    console.error(pc.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(reportData, null, 2));
    return;
  }

  const baseDir = resolvedProjectDir ?? process.cwd();
  const rawOut = options.out?.trim() || "skillctl-report.html";
  if (rawOut.includes("\0")) {
    console.error(pc.red("Invalid --out path: NUL bytes are not allowed."));
    process.exitCode = 1;
    return;
  }
  const outPath = path.resolve(baseDir, rawOut);

  // Reject any symlinked parent segment within baseDir, or symlinked nearest existing ancestor when outside baseDir
  if (isPathInside(outPath, baseDir)) {
    const relToBase = path.relative(baseDir, outPath);
    const segs = relToBase.split(path.sep).filter(Boolean);
    let cur = baseDir;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        const st = await fs.lstat(cur);
        if (st.isSymbolicLink()) {
          console.error(
            pc.red(`Refusing to write report through symlinked path: ${sanitizeTerminalText(cur)}`),
          );
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
        console.error(
          pc.red(
            `Cannot verify report output path "${sanitizeTerminalText(cur)}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        process.exitCode = 1;
        return;
      }
    }
  } else {
    const isDarwinSystemRootSymlink = (p: string): boolean =>
      process.platform === "darwin" && (p === "/tmp" || p === "/var");
    let cur = path.dirname(outPath);
    while (true) {
      try {
        const st = await fs.lstat(cur);
        if (st.isSymbolicLink() && !isDarwinSystemRootSymlink(cur)) {
          console.error(
            pc.red(
              `Refusing to write report through symlinked parent directory: ${sanitizeTerminalText(cur)}`,
            ),
          );
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          console.error(
            pc.red(
              `Cannot verify report output directory "${sanitizeTerminalText(cur)}": ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
          process.exitCode = 1;
          return;
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  try {
    const existingStat = await fs.lstat(outPath);
    if (existingStat.isSymbolicLink()) {
      console.error(
        pc.red(`Refusing to overwrite symlinked report target: ${sanitizeTerminalText(outPath)}`),
      );
      process.exitCode = 1;
      return;
    }
    if (existingStat.isDirectory()) {
      console.error(
        pc.red(`Report output path is a directory, not a file: ${sanitizeTerminalText(outPath)}`),
      );
      process.exitCode = 1;
      return;
    }
  } catch {
    // does not exist yet
  }

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const highlightedSnippets = await highlightReportSnippets(reportData);
  const html = renderStaticHtmlReport(reportData, highlightedSnippets);
  await writeFileAtomic(outPath, html);

  console.log(
    `${icons.ok} ${pc.green(`Wrote static offline HTML report to ${sanitizeTerminalText(outPath)}`)}`,
  );
  console.log(
    pc.dim(
      `  ${reportData.summary.totalSkills} skill(s) · ${reportData.summary.totalDescriptionTokens.toLocaleString("en-US")} always-on tokens · ${reportData.summary.auditCritical} critical / ${reportData.summary.auditWarn} warn · ${reportData.summary.externalDomains} domain(s) · ${reportData.summary.collisionCount} collision(s)`,
    ),
  );

  if (options.open) {
    const ext = path.extname(outPath).toLowerCase();
    if (ext !== ".html" && ext !== ".htm") {
      console.error(
        pc.yellow(
          `Skipped --open: refusing to open non-HTML file extension "${sanitizeTerminalText(ext || "(none)")}".`,
        ),
      );
    } else {
      await openFileInBrowser(outPath);
    }
  }
}
