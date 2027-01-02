import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import pc from "picocolors";
import { applyAuditIgnore, auditSkillDir } from "../audit.js";
import { loadConfig } from "../config.js";
import { computeDirHash, listLibrarySkills, loadLibraryIndex } from "../library.js";
import { renderSafeMarkdownWithShiki, SHIKI_THEME_CSS } from "../highlight.js";
import { MAX_MCP_READ_BYTES } from "../mcp/server.js";
import { getPrivateLibraryPath, isPathInside, isSafeSkillSegment } from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText } from "../ui.js";
import { PKG_VERSION } from "../version.js";
import { collectReportData } from "./report.js";
import { simulatePromptRouting } from "./route.js";

export const WEB_BIND_HOST = "127.0.0.1";
export const MAX_WEB_BODY_BYTES = 4096;
export const MAX_WEB_URL_LENGTH = 2048;

export interface WebCommandOptions {
  port?: number;
  project?: boolean;
  dir?: string;
  policy?: string;
  private?: boolean;
  allowlist?: boolean;
  open?: boolean;
}

export interface WebServerHandle {
  url: string;
  authUrl: string;
  port: number;
  token: string;
  scopeLabel: string;
  close: () => Promise<void>;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
      out[key] = val;
    }
  }
  return out;
}

function isAllowedHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const lower = hostHeader.trim().toLowerCase();
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`;
}

function isAllowedOriginHeader(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true;
  const lower = originHeader.trim().toLowerCase();
  return lower === `http://127.0.0.1:${port}` || lower === `http://localhost:${port}`;
}

function isAuthenticated(req: IncomingMessage, expectedToken: string, cookieName: string): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const candidate = authHeader.slice(7).trim();
    if (candidate && timingSafeEqualStr(candidate, expectedToken)) {
      return true;
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[cookieName];
  if (typeof cookieToken === "string" && timingSafeEqualStr(cookieToken, expectedToken)) {
    return true;
  }
  return false;
}

function applyCommonSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  applyCommonSecurityHeaders(res);
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

function sendHtml(res: ServerResponse, statusCode: number, html: string, nonce: string): void {
  applyCommonSecurityHeaders(res);
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  );
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.statusCode = statusCode;
  res.end(html);
}

async function readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const rawCt = String(req.headers["content-type"] ?? "");
  const mediaType = rawCt.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw Object.assign(new Error("Content-Type must be application/json."), { statusCode: 415 });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_WEB_BODY_BYTES) {
      throw Object.assign(new Error(`Request body exceeds ${MAX_WEB_BODY_BYTES} byte limit.`), {
        statusCode: 413,
        closeConnection: true,
      });
    }
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Expected JSON object body."), { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

function validateAllowedSkillRelFile(rawFile: string): string {
  const normalized = rawFile.trim().replace(/\\/g, "/");
  if (!normalized || normalized === "SKILL.md") return "SKILL.md";
  if (normalized.includes("\0") || normalized.startsWith("/") || normalized.includes("..")) {
    throw new Error("Invalid relative file path.");
  }
  if (!normalized.startsWith("references/")) {
    throw new Error("Only SKILL.md and files under references/ are readable.");
  }
  const segments = normalized.split("/");
  if (segments.length < 2 || segments.length > 6) {
    throw new Error("Invalid relative file path depth.");
  }
  for (const seg of segments.slice(1)) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || !isSafeSkillSegment(seg)) {
      throw new Error("Invalid relative file path segment.");
    }
  }
  return normalized;
}

async function listDirReferencesSafe(skillDir: string): Promise<string[]> {
  const refsDir = path.join(skillDir, "references");
  let st;
  try {
    st = await fs.lstat(refsDir);
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return [];
  const realSkill = await fs.realpath(skillDir).catch(() => path.resolve(skillDir));
  const realRefs = await fs.realpath(refsDir).catch(() => null);
  if (!realRefs || !isPathInside(realRefs, realSkill)) return [];

  const found: string[] = [];
  const walk = async (cur: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 4 || found.length >= 64) return;
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= 64) break;
      if (entry.name.startsWith(".") || !isSafeSkillSegment(entry.name)) continue;
      const full = path.join(cur, entry.name);
      let est;
      try {
        est = await fs.lstat(full);
      } catch {
        continue;
      }
      if (est.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : `references/${entry.name}`;
      if (est.isDirectory()) {
        await walk(full, rel, depth + 1);
      } else if (est.isFile()) {
        found.push(rel);
      }
    }
  };
  await walk(refsDir, "", 0);
  return found;
}

async function readBoundedFileInDirSafe(
  skillDir: string,
  relFile: string,
): Promise<{ content: string; truncated: boolean }> {
  const segments = relFile.split("/");
  const realBase = await fs.realpath(skillDir);
  let cur = realBase;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!);
    const lstat = await fs.lstat(cur);
    if (lstat.isSymbolicLink()) {
      throw new Error("Refusing to read through symlink.");
    }
    if (i < segments.length - 1 && !lstat.isDirectory()) {
      throw new Error("Invalid directory component.");
    }
    if (i === segments.length - 1 && !lstat.isFile()) {
      throw new Error("Target is not a regular file.");
    }
  }
  const realTarget = await fs.realpath(cur);
  if (!isPathInside(realTarget, realBase)) {
    throw new Error("File resolves outside skill directory.");
  }
  const lstatBefore = await fs.lstat(realTarget);
  const openFlags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  const fh = await fs.open(realTarget, openFlags);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.dev !== lstatBefore.dev || st.ino !== lstatBefore.ino) {
      throw new Error("File changed during read.");
    }
    const maxBytes = MAX_MCP_READ_BYTES;
    const toRead = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const truncated = st.size > maxBytes;
    let slice = buf.subarray(0, offset);
    if (truncated && slice.length > 0) {
      // Trim partial UTF-8 multibyte sequence at truncation boundary
      let end = slice.length;
      while (end > 0 && (slice[end - 1]! & 0xc0) === 0x80) end--;
      if (end > 0 && (slice[end - 1]! & 0x80) !== 0) {
        const lead = slice[end - 1]!;
        const expected =
          (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
        if (slice.length - (end - 1) < expected) {
          slice = slice.subarray(0, end - 1);
        }
      }
    }
    return { content: slice.toString("utf8"), truncated };
  } finally {
    await fh.close().catch(() => {});
  }
}

function openUrlInBrowser(url: string): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/.test(url)) return;
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32.exe"
        : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    const child = execFile(cmd, args, { windowsHide: true }, () => {
      // ignore non-fatal browser launch errors
    });
    child.unref();
  } catch {
    // ignore browser open errors
  }
}

function renderInspectorHtml(
  nonce: string,
  initialMeta: { version: string; scope: string; noPrivate: boolean },
): string {
  const safeVersion = initialMeta.version.replace(/[^0-9A-Za-z._-]/g, "");
  const safeScope = initialMeta.scope === "project" ? "project" : "library";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>skillctl Web Inspector (v${safeVersion})</title>
<style>
  :root {
    --bg: #111111;
    --panel: #181818;
    --panel-2: #202020;
    --border: #2c2c2c;
    --text: #f3f3f3;
    --muted: #a0a0a0;
    --accent: #ff5500;
    --ok: #22c55e;
    --warn: #f59e0b;
    --crit: #ef4444;
    --info: #38bdf8;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 22px;
    border-bottom: 1px solid var(--border);
    background: #141414;
    position: sticky;
    top: 0;
    z-index: 10;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    letter-spacing: 0.02em;
  }
  .brand-dot { color: var(--accent); font-size: 18px; }
  .pill {
    display: inline-block;
    font-family: var(--mono);
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--muted);
  }
  .pill.ro { border-color: #22c55e44; color: var(--ok); }
  .pill.crit { border-color: #ef444455; color: var(--crit); }
  .pill.warn { border-color: #f59e0b55; color: var(--warn); }
  .pill.info { border-color: #38bdf855; color: var(--info); }
  .pill.accent { border-color: #ff550066; color: var(--accent); }
  nav {
    display: flex;
    gap: 6px;
    padding: 10px 22px 0;
    border-bottom: 1px solid var(--border);
    background: #141414;
    flex-wrap: wrap;
  }
  nav button {
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--muted);
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  nav button.active {
    color: var(--text);
    border-bottom-color: var(--accent);
  }
  main {
    max-width: 1280px;
    margin: 0 auto;
    padding: 20px 22px 48px;
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px;
    margin-bottom: 20px;
  }
  .kpi {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 14px 16px;
  }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi-val { font-family: var(--mono); font-size: 24px; font-weight: 700; margin-top: 4px; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px;
    margin-bottom: 16px;
    min-width: 0;
  }
  .card h2 { margin: 0 0 12px; font-size: 15px; }
  .toolbar {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    align-items: center;
    margin-bottom: 14px;
  }
  input[type="text"], input[type="search"], select {
    background: var(--panel-2);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 13px;
  }
  input[type="search"], input[type="text"] { min-width: 260px; flex: 1; }
  button.btn {
    background: var(--panel-2);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 6px;
    padding: 7px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  button.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.btn:hover { opacity: 0.9; }
  .split {
    display: grid;
    grid-template-columns: 360px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 900px) { .split { grid-template-columns: minmax(0, 1fr); } }
  .skill-list {
    max-height: 70vh;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .skill-item {
    text-align: left;
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    color: var(--text);
    cursor: pointer;
  }
  .skill-item.selected { border-color: var(--accent); }
  .skill-item-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-family: var(--mono); font-size: 13px; font-weight: 600; }
  .skill-item-desc { font-size: 12px; color: var(--muted); margin-top: 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .bar-row { display: grid; grid-template-columns: 200px 1fr 90px; gap: 10px; align-items: center; margin-bottom: 8px; font-size: 12px; }
  .bar-track { height: 10px; background: var(--panel-2); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--accent); }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  code, pre { font-family: var(--mono); }
  pre {
    background: #121212;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px;
    overflow-x: auto;
    font-size: 12px;
  }
  .md {
    font-size: 13.5px;
    line-height: 1.65;
    color: #d6d6d6;
    font-weight: 400;
    min-width: 0;
    overflow-wrap: break-word;
  }
  .md h1, .md h2, .md h3, .md h4 {
    color: var(--text);
    font-weight: 600;
    line-height: 1.35;
    letter-spacing: -0.01em;
  }
  .md h1 { font-size: 1.35em; margin: 20px 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
  .md h2 { font-size: 1.15em; margin: 18px 0 8px; }
  .md h3 { font-size: 1.02em; margin: 14px 0 6px; }
  .md h4 { font-size: 0.95em; margin: 12px 0 6px; color: var(--muted); }
  .md > :first-child { margin-top: 4px; }
  .md p { margin: 8px 0; }
  .md ul, .md ol { padding-left: 22px; margin: 8px 0; }
  .md li { margin: 3px 0; }
  .md strong { font-weight: 600; color: var(--text); }
  .md em { font-style: italic; color: #e5e5e5; }
  .md code { background: #242424; color: #ece6d8; padding: 1px 5px; border-radius: 4px; font-size: 0.88em; }
  .md a { color: var(--accent); text-decoration: none; }
  .md a:hover { text-decoration: underline; }
  .md blockquote { margin: 10px 0; padding: 4px 12px; border-left: 3px solid var(--border); color: var(--muted); }
  .md hr { border: none; border-top: 1px solid var(--border); margin: 16px 0; }
  .md .md-table-wrap { margin: 12px 0; overflow-x: auto; max-width: 100%; border: 1px solid var(--border); border-radius: 6px; }
  .md table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .md th { background: var(--panel-2); color: var(--text); font-weight: 600; text-transform: none; letter-spacing: normal; font-size: 12px; }
  .md th, .md td { padding: 7px 10px; border-bottom: 1px solid var(--border); }
  .md tr:last-child td { border-bottom: none; }
  .muted { color: var(--muted); }
  .hidden { display: none !important; }
  .meta-row { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0 12px; }
${SHIKI_THEME_CSS}
</style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="brand-dot">◆</span>
      <span>skillctl Web Inspector</span>
      <span class="pill">v${safeVersion}</span>
      <span class="pill ro">READ-ONLY · 127.0.0.1</span>
      <span class="pill" id="scope-pill">${safeScope}</span>
      ${initialMeta.noPrivate ? '<span class="pill warn">--no-private</span>' : ""}
    </div>
    <div>
      <button class="btn" id="refresh-btn" type="button">↻ Refresh</button>
    </div>
  </header>

  <nav role="tablist">
    <button type="button" data-tab="overview" class="active">Overview &amp; Budget</button>
    <button type="button" data-tab="skills">Skills Explorer</button>
    <button type="button" data-tab="audit">Security Audit &amp; Domains</button>
    <button type="button" data-tab="router">Trigger Router &amp; Collisions</button>
    <button type="button" data-tab="evals">Evals</button>
  </nav>

  <main>
    <div id="status-banner" class="card hidden"></div>

    <section id="tab-overview">
      <div class="kpis" id="kpi-grid"></div>
      <div class="card">
        <h2>Always-On Description Token Budget</h2>
        <div id="budget-bars"></div>
      </div>
    </section>

    <section id="tab-skills" class="hidden">
      <div class="toolbar">
        <input type="search" id="skill-search" placeholder="Filter by name, description, #tag, or @group..." />
        <select id="skill-scope-filter">
          <option value="all">All scopes</option>
        </select>
      </div>
      <div class="split">
        <div class="skill-list" id="skill-list"></div>
        <div class="card" id="skill-detail">
          <p class="muted">Select a skill on the left to inspect its <code>SKILL.md</code>, <code>references/</code>, and security findings.</p>
        </div>
      </div>
    </section>

    <section id="tab-audit" class="hidden">
      <div class="toolbar">
        <select id="audit-sev-filter">
          <option value="all">All severities</option>
          <option value="critical">CRITICAL</option>
          <option value="warn">WARN</option>
          <option value="info">INFO</option>
        </select>
      </div>
      <div class="card">
        <h2>Static Security Findings</h2>
        <div id="audit-table"></div>
      </div>
      <div class="card">
        <h2>External Domain Inventory</h2>
        <div id="domains-table"></div>
      </div>
    </section>

    <section id="tab-router" class="hidden">
      <div class="card">
        <h2>Simulate Prompt Routing</h2>
        <form id="route-form" class="toolbar">
          <input type="text" id="route-prompt" placeholder="Enter a sample prompt (e.g. 'write vitest unit tests for my API')..." />
          ${safeScope === "project" ? "" : '<label class="muted" style="font-size:12px;"><input type="checkbox" id="route-all" checked /> All library skills</label>'}
          <button class="btn primary" type="submit">Simulate</button>
        </form>
        <div id="route-results"></div>
      </div>
      <div class="card">
        <h2>Trigger Collision Matrix</h2>
        <div id="collisions-table"></div>
      </div>
    </section>

    <section id="tab-evals" class="hidden">
      <div class="card">
        <h2>Evaluation Suites (<code>evals.yaml</code>)</h2>
        <div id="evals-table"></div>
      </div>
    </section>
  </main>

<script nonce="${nonce}">
(function () {
  const state = {
    overview: null,
    skills: [],
    selectedSkill: null,
  };

  function esc(raw) {
    return String(raw ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Strictly escape-first Markdown renderer: zero raw HTML execution, https?:// links only,
  // preserving inline code spans cleanly before link/bold/italic formatting.
  function renderSafeMarkdown(raw) {
    const lines = String(raw ?? "").replace(/\\r\\n/g, "\\n").replace(/\\x00/g, "\\uFFFD").split("\\n");
    const out = [];
    let inFence = false;
    let fenceBuf = [];
    let listTag = null;
    let inQuote = false;

    function flushList() {
      if (listTag) { out.push("</" + listTag + ">"); listTag = null; }
    }
    function flushQuote() {
      if (inQuote) { out.push("</blockquote>"); inQuote = false; }
    }
    function flushBlocks() { flushList(); flushQuote(); }

    function splitTableRow(line) {
      const cells = [];
      let cur = "";
      let inCode = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\\\" && !inCode && i + 1 < line.length && line[i + 1] === "|") {
          cur += "|";
          i++;
          continue;
        }
        if (ch === "\`") { inCode = !inCode; cur += ch; continue; }
        if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
        cur += ch;
      }
      cells.push(cur.trim());
      if (cells.length > 0 && line.startsWith("|") && cells[0] === "") cells.shift();
      if (cells.length > 0 && line.endsWith("|") && !line.endsWith("\\\\|") && cells[cells.length - 1] === "") cells.pop();
      return cells;
    }

    function parseTableSep(line) {
      if (!line.includes("|")) return null;
      const cells = splitTableRow(line);
      if (cells.length === 0) return null;
      const aligns = [];
      for (const cell of cells) {
        if (!/^:?-{1,}:?$/.test(cell)) return null;
        const l = cell.startsWith(":"), r = cell.endsWith(":");
        aligns.push(l && r ? "center" : r ? "right" : l ? "left" : null);
      }
      return aligns;
    }

    function formatInline(escaped) {
      if (escaped.length > 8192) return escaped;
      const placeholders = [];
      const stash = (html) => {
        const idx = placeholders.push(html) - 1;
        return "\\x00TOK" + idx + "\\x00";
      };
      const withCode = escaped.replace(/\`([^\`]+)\`/g, (_, code) => stash("<code>" + code + "</code>"));
      const withLinks = withCode.replace(
        /\\[([^\\[\\]]{1,500})\\]\\((https?:\\/\\/[^\\s)<>\\x00]{1,2048})\\)/g,
        (_, label, url) => stash('<a href="' + url + '" target="_blank" rel="noreferrer noopener">') + label + "</a>",
      );
      const withBold = withLinks.replace(/\\*\\*([^*]+)\\*\\*/g, (_, inner) => stash("<strong>") + inner + stash("</strong>"));
      const formatted = withBold.replace(/\\*([^\\s*](?:[^*]{0,500}[^\\s*])?)\\*/g, "<em>$1</em>");
      return formatted.replace(/\\x00TOK(\\d+)\\x00/g, (_, idx) => placeholders[Number(idx)] || "");
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^ {0,3}\`{3,}/.test(line)) {
        flushBlocks();
        if (!inFence) {
          inFence = true;
          fenceBuf = [];
        } else {
          out.push("<pre><code>" + esc(fenceBuf.join("\\n")) + "</code></pre>");
          inFence = false;
          fenceBuf = [];
        }
        continue;
      }
      if (inFence) {
        fenceBuf.push(line);
        continue;
      }
      const trimmed = line.trim();
      if (!trimmed) {
        flushBlocks();
        continue;
      }
      if (trimmed.includes("|") && i + 1 < lines.length) {
        const aligns = parseTableSep((lines[i + 1] || "").trim());
        if (aligns !== null) {
          const headerCells = splitTableRow(trimmed);
          if (headerCells.length > 0 && headerCells.length === aligns.length) {
            flushBlocks();
            const headHtml = headerCells.map((c, col) =>
              "<th" + (aligns[col] ? ' style="text-align:' + aligns[col] + '"' : "") + ">" + formatInline(esc(c)) + "</th>"
            ).join("");
            const bodyRows = [];
            let j = i + 2;
            while (j < lines.length) {
              const rowLine = lines[j] || "";
              const rowTrimmed = rowLine.trim();
              if (!rowTrimmed || !rowTrimmed.includes("|") || /^ {0,3}\`{3,}/.test(rowLine)) break;
              const cells = splitTableRow(rowTrimmed);
              bodyRows.push("<tr>" + aligns.map((a, col) =>
                "<td" + (a ? ' style="text-align:' + a + '"' : "") + ">" + formatInline(esc(cells[col] || "")) + "</td>"
              ).join("") + "</tr>");
              j++;
            }
            out.push('<div class="md-table-wrap"><table><thead><tr>' + headHtml + "</tr></thead>" +
              (bodyRows.length > 0 ? "<tbody>" + bodyRows.join("") + "</tbody>" : "") + "</table></div>");
            i = j - 1;
            continue;
          }
        }
      }
      if (/^(?:---+|\\*\\*\\*+|___+)$/.test(trimmed)) {
        flushBlocks();
        out.push("<hr>");
        continue;
      }
      const bqMatch = /^>\\s?(.*)$/s.exec(trimmed);
      if (bqMatch) {
        flushList();
        if (!inQuote) { out.push("<blockquote>"); inQuote = true; }
        out.push("<p>" + formatInline(esc(bqMatch[1])) + "</p>");
        continue;
      }
      flushQuote();
      const hMatch = /^(#{1,4})\\s+(.*)$/s.exec(trimmed);
      if (hMatch) {
        flushList();
        const lvl = hMatch[1].length;
        out.push("<h" + lvl + ">" + formatInline(esc(hMatch[2])) + "</h" + lvl + ">");
        continue;
      }
      const ulMatch = /^[-*]\\s+(.*)$/s.exec(trimmed);
      if (ulMatch) {
        if (listTag !== "ul") { flushList(); out.push("<ul>"); listTag = "ul"; }
        out.push("<li>" + formatInline(esc(ulMatch[1])) + "</li>");
        continue;
      }
      const olMatch = /^\\d+\\.\\s+(.*)$/s.exec(trimmed);
      if (olMatch) {
        if (listTag !== "ol") { flushList(); out.push("<ol>"); listTag = "ol"; }
        out.push("<li>" + formatInline(esc(olMatch[1])) + "</li>");
        continue;
      }
      flushList();
      out.push("<p>" + formatInline(esc(trimmed)) + "</p>");
    }
    if (inFence) {
      out.push("<pre><code>" + esc(fenceBuf.join("\\n")) + "</code></pre>");
    }
    flushBlocks();
    return out.join("\\n");
  }

  async function apiGet(path) {
    const res = await fetch(path, { credentials: "same-origin" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || ("HTTP " + res.status));
    }
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || ("HTTP " + res.status));
    }
    return res.json();
  }

  function showError(msg) {
    const el = document.getElementById("status-banner");
    el.classList.remove("hidden");
    el.innerHTML = '<span class="pill crit">ERROR</span> ' + esc(msg);
  }

  function clearError() {
    const el = document.getElementById("status-banner");
    el.classList.add("hidden");
    el.textContent = "";
  }

  function populateScopeFilter() {
    const select = document.getElementById("skill-scope-filter");
    const prev = select.value || "all";
    const scopes = new Set();
    for (const s of state.skills) {
      for (const sc of (s.scopes || [])) scopes.add(sc);
    }
    const sorted = [...scopes].sort();
    select.innerHTML = '<option value="all">All scopes</option>' +
      sorted.map((sc) => '<option value="' + esc(sc) + '">' + esc(sc) + "</option>").join("");
    if (sorted.includes(prev)) select.value = prev;
  }

  function renderOverview() {
    const d = state.overview;
    if (!d) return;
    const s = d.summary;
    document.getElementById("scope-pill").textContent = d.scope + ": " + d.scopeLabel;
    const kpis = [
      { label: "Skills", val: s.totalSkills },
      { label: "Desc Tokens", val: s.totalDescriptionTokens },
      { label: "Body Tokens", val: s.totalBodyTokens },
      { label: "Audit Critical", val: s.auditCritical, cls: s.auditCritical > 0 ? "crit" : "" },
      { label: "Audit Warnings", val: s.auditWarn, cls: s.auditWarn > 0 ? "warn" : "" },
      { label: "Collisions", val: s.collisionCount },
      { label: "External Domains", val: s.externalDomains },
      { label: "Evals Passed", val: s.evalPassed + "/" + s.evalSkills },
    ];
    document.getElementById("kpi-grid").innerHTML = kpis.map((k) =>
      '<div class="kpi"><div class="kpi-label">' + esc(k.label) + '</div><div class="kpi-val" style="' +
      (k.cls === "crit" ? "color:var(--crit)" : k.cls === "warn" ? "color:var(--warn)" : "") +
      '">' + esc(k.val) + "</div></div>"
    ).join("");

    const maxTok = Math.max(1, ...d.budget.map((b) => b.descriptionTokens));
    document.getElementById("budget-bars").innerHTML = d.budget.length === 0
      ? '<p class="muted">No skills in scope.</p>'
      : d.budget.slice(0, 50).map((b) => {
          const pct = Math.min(100, Math.round((b.descriptionTokens / maxTok) * 100));
          return '<div class="bar-row"><code>' + esc(b.name) + (b.splitCandidate ? ' <span class="pill warn">split</span>' : "") +
            '</code><div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
            '<span class="muted" style="text-align:right;font-family:var(--mono)">' + esc(b.descriptionTokens) + ' tok</span></div>';
        }).join("");
  }

  function renderSkillList() {
    const q = document.getElementById("skill-search").value.trim().toLowerCase();
    const scopeFilter = document.getElementById("skill-scope-filter").value;
    const filtered = state.skills.filter((s) => {
      if (scopeFilter !== "all" && !(s.scopes || []).includes(scopeFilter)) return false;
      if (!q) return true;
      const hay = [s.name, s.description || "", ...s.tags.map((t) => "#" + t), ...s.groups.map((g) => "@" + g)].join(" ").toLowerCase();
      return hay.includes(q);
    });
    const container = document.getElementById("skill-list");
    container.innerHTML = filtered.length === 0
      ? '<p class="muted">No matching skills.</p>'
      : filtered.map((s) => {
          const badges = [];
          if (s.auditCritical > 0) badges.push('<span class="pill crit">' + s.auditCritical + 'C</span>');
          if (s.auditWarn > 0) badges.push('<span class="pill warn">' + s.auditWarn + 'W</span>');
          if (s.isPrivate) badges.push('<span class="pill accent">private</span>');
          if (s.isReadOnly) badges.push('<span class="pill">overlay</span>');
          return '<button type="button" class="skill-item' + (state.selectedSkill === s.name ? " selected" : "") +
            '" data-skill="' + esc(s.name) + '"><div class="skill-item-head"><span>' + esc(s.name) + '</span><span>' +
            badges.join(" ") + '</span></div><div class="skill-item-desc">' + esc(s.description || "(no description)") + "</div></button>";
        }).join("");
  }

  async function loadSkillDetail(name, file) {
    state.selectedSkill = name;
    renderSkillList();
    const targetFile = file || "SKILL.md";
    const detail = document.getElementById("skill-detail");
    detail.innerHTML = '<p class="muted">Loading <code>' + esc(name) + "/" + esc(targetFile) + "</code>…</p>";
    try {
      const data = await apiGet("/api/skill?name=" + encodeURIComponent(name) + "&file=" + encodeURIComponent(targetFile));
      const refs = data.availableReferences || [];
      const refButtons = refs.length > 0
        ? '<div class="meta-row"><button type="button" class="btn' + (targetFile === "SKILL.md" ? " primary" : "") +
          '" data-open-file="SKILL.md">SKILL.md</button>' +
          refs.map((r) => '<button type="button" class="btn' + (targetFile === r ? " primary" : "") +
            '" data-open-file="' + esc(r) + '">' + esc(r) + "</button>").join("") + "</div>"
        : "";
      const findingsHtml = (data.findings && data.findings.length > 0)
        ? '<div class="card" style="background:var(--panel-2)"><strong>Audit Findings (' + data.findings.length + ")</strong><ul>" +
          data.findings.map((f) => '<li><span class="pill ' + esc(f.severity === "critical" ? "crit" : f.severity) + '">' +
            esc(f.severity.toUpperCase()) + "</span> <code>" + esc(f.code) + "</code> (" + esc(f.file) +
            (f.line ? ":" + esc(f.line) : "") + "): " + esc(f.message) + "</li>").join("") + "</ul></div>"
        : '<div class="meta-row"><span class="pill ro">AUDIT CLEAN</span></div>';
      detail.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><h2 style="margin:0"><code>' +
        esc(name) + '</code></h2><span class="pill">' + esc(targetFile) + (data.truncated ? " (truncated)" : "") +
        "</span></div>" + refButtons + findingsHtml + '<div class="md">' + (data.renderedHtml || renderSafeMarkdown(data.content)) + "</div>";
      detail.querySelectorAll("[data-open-file]").forEach((btn) => {
        btn.addEventListener("click", () => loadSkillDetail(name, btn.getAttribute("data-open-file")));
      });
    } catch (err) {
      detail.innerHTML = '<p style="color:var(--crit)">' + esc(err.message) + "</p>";
    }
  }

  function renderAudit() {
    const d = state.overview;
    if (!d) return;
    const sevFilter = document.getElementById("audit-sev-filter").value;
    const rows = d.audit.findings.filter((f) => sevFilter === "all" || f.severity === sevFilter);
    document.getElementById("audit-table").innerHTML = rows.length === 0
      ? '<p class="muted">No audit findings match the selected filter.</p>'
      : "<table><thead><tr><th>Severity</th><th>Rule</th><th>Skill</th><th>Location</th><th>Message</th></tr></thead><tbody>" +
        rows.map((f) => '<tr><td><span class="pill ' + esc(f.severity === "critical" ? "crit" : f.severity) + '">' +
          esc(f.severity.toUpperCase()) + "</span></td><td><code>" + esc(f.code) + "</code></td><td><code>" +
          esc(f.skill) + "</code></td><td><code>" + esc(f.file) + (f.line ? ":" + esc(f.line) : "") +
          "</code></td><td>" + esc(f.message) + "</td></tr>").join("") + "</tbody></table>";

    const domains = d.audit.domains || [];
    document.getElementById("domains-table").innerHTML = domains.length === 0
      ? '<p class="muted">No external domains referenced.</p>'
      : "<table><thead><tr><th>Domain</th><th>Status</th><th>Skills</th><th>Files</th></tr></thead><tbody>" +
        domains.map((dom) => "<tr><td><code>" + esc(dom.domain) + "</code></td><td>" +
          (dom.blocked ? '<span class="pill crit">BLOCKED</span>' : '<span class="pill ro">ALLOWED</span>') +
          "</td><td>" + (dom.skills || []).map((s) => "<code>" + esc(s) + "</code>").join(", ") +
          "</td><td>" + esc((dom.files || []).length) + "</td></tr>").join("") + "</tbody></table>";
  }

  function renderCollisions() {
    const d = state.overview;
    if (!d) return;
    const cols = d.collisions || [];
    document.getElementById("collisions-table").innerHTML = cols.length === 0
      ? '<p class="muted">No trigger collisions detected.</p>'
      : "<table><thead><tr><th>Skill A</th><th>Skill B</th><th>Similarity</th><th>Shared Keywords</th></tr></thead><tbody>" +
        cols.map((c) => "<tr><td><code>" + esc(c.skillA) + "</code></td><td><code>" + esc(c.skillB) +
          "</code></td><td>" + esc(Math.round((c.similarity || 0) * 100)) + "%</td><td>" +
          (c.sharedKeywords || []).map((k) => "<code>" + esc(k) + "</code>").join(" ") + "</td></tr>").join("") + "</tbody></table>";
  }

  function renderEvals() {
    const d = state.overview;
    if (!d) return;
    const evals = d.evals || [];
    document.getElementById("evals-table").innerHTML = evals.length === 0
      ? '<p class="muted">No skills with <code>evals.yaml</code> found.</p>'
      : "<table><thead><tr><th>Skill</th><th>Status</th><th>Cases</th><th>Trigger Checks</th></tr></thead><tbody>" +
        evals.map((e) => {
          const passedTriggers = (e.triggerChecks || []).filter((t) => t.passed).length;
          const totalTriggers = (e.triggerChecks || []).length;
          return "<tr><td><code>" + esc(e.skill) + "</code></td><td>" +
            (e.passed ? '<span class="pill ro">PASS</span>' : '<span class="pill crit">FAIL</span>') +
            "</td><td>" + esc(e.definedCases) + "</td><td>" + esc(passedTriggers) + "/" + esc(totalTriggers) + "</td></tr>";
        }).join("") + "</tbody></table>";
  }

  async function refreshAll() {
    clearError();
    try {
      const [overview, skillsResp] = await Promise.all([apiGet("/api/overview"), apiGet("/api/skills")]);
      state.overview = overview;
      state.skills = skillsResp.skills || [];
      populateScopeFilter();
      renderOverview();
      renderSkillList();
      renderAudit();
      renderCollisions();
      renderEvals();
    } catch (err) {
      showError(err.message || String(err));
    }
  }

  document.querySelectorAll("nav button[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-tab");
      document.querySelectorAll("nav button[data-tab]").forEach((b) => b.classList.toggle("active", b === btn));
      ["overview", "skills", "audit", "router", "evals"].forEach((id) => {
        document.getElementById("tab-" + id).classList.toggle("hidden", id !== tab);
      });
    });
  });

  document.getElementById("refresh-btn").addEventListener("click", refreshAll);
  document.getElementById("skill-search").addEventListener("input", renderSkillList);
  document.getElementById("skill-scope-filter").addEventListener("change", renderSkillList);
  document.getElementById("audit-sev-filter").addEventListener("change", renderAudit);
  document.getElementById("skill-list").addEventListener("click", (e) => {
    const item = e.target.closest("[data-skill]");
    if (item) loadSkillDetail(item.getAttribute("data-skill"), "SKILL.md");
  });

  document.getElementById("route-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const prompt = document.getElementById("route-prompt").value.trim();
    const allCheckbox = document.getElementById("route-all");
    const all = allCheckbox ? allCheckbox.checked : false;
    const out = document.getElementById("route-results");
    if (!prompt) return;
    out.innerHTML = '<p class="muted">Simulating…</p>';
    try {
      const res = await apiPost("/api/route", { prompt, all });
      if (!res.matches || res.matches.length === 0) {
        out.innerHTML = '<p class="muted">No skills matched this prompt.</p>';
        return;
      }
      out.innerHTML = (res.ambiguous ? '<div class="meta-row"><span class="pill warn">AMBIGUOUS ROUTING</span></div>' : "") +
        "<table><thead><tr><th>Rank</th><th>Skill</th><th>Score</th><th>Matched Keywords</th><th>Scopes</th></tr></thead><tbody>" +
        res.matches.slice(0, 25).map((m, idx) => "<tr><td>#" + (idx + 1) + "</td><td><code>" + esc(m.name) +
          "</code></td><td>" + esc(m.score) + "</td><td>" +
          m.matchedKeywords.map((k) => "<code>" + esc(k) + "</code>").join(" ") +
          "</td><td>" + esc((m.scopes || []).join(", ")) + "</td></tr>").join("") + "</tbody></table>";
    } catch (err) {
      out.innerHTML = '<p style="color:var(--crit)">' + esc(err.message) + "</p>";
    }
  });

  refreshAll();
})();
</script>
</body>
</html>`;
}

/**
 * Start the strictly read-only local Web Inspector HTTP server bound to `127.0.0.1`.
 * Enforces Host header validation (anti-DNS-rebinding), Origin/Sec-Fetch-Site checks (anti-CSRF),
 * per-session 256-bit token authentication, strict CSP, and zero filesystem writes.
 */
export async function startWebInspectorServer(
  options: WebCommandOptions = {},
): Promise<WebServerHandle> {
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port "${String(options.port)}": expected integer 0..65535.`);
  }

  const token = crypto.randomBytes(32).toString("hex");
  const noPrivate = options.private === false;
  const useAllowlist = options.allowlist !== false;

  // Pre-validate policy / report options up front so invalid --policy or --dir fails fast
  const initialReport = await collectReportData({
    project: options.project,
    dir: options.dir,
    policy: options.policy,
    private: options.private,
    allowlist: options.allowlist,
  });
  const scopeLabel = options.project
    ? `project (${initialReport.reportData.scopeLabel})`
    : "central library";

  let actualPort = requestedPort;
  const getCookieName = () => `skillctl_session_${actualPort}`;

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const rawUrl = req.url ?? "/";
        if (rawUrl.length > MAX_WEB_URL_LENGTH) {
          sendJson(res, 414, { error: "Request URI too long." });
          return;
        }
        if (!rawUrl.startsWith("/")) {
          sendJson(res, 400, { error: "Invalid request URI." });
          return;
        }

        // 1. Strict Host header check (anti-DNS-rebinding)
        if (!isAllowedHostHeader(req.headers.host, actualPort)) {
          sendJson(res, 403, { error: "Forbidden Host header." });
          return;
        }

        // 2. Strict Origin check (anti-CSRF)
        if (!isAllowedOriginHeader(req.headers.origin, actualPort)) {
          sendJson(res, 403, { error: "Forbidden Origin header." });
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl, `http://127.0.0.1:${actualPort}`);
        } catch {
          sendJson(res, 400, { error: "Malformed request URI." });
          return;
        }

        const method = (req.method ?? "GET").toUpperCase();
        const pathname = parsedUrl.pathname;
        const cookieName = getCookieName();

        // 3. Session bootstrap: GET /?token=<token> -> set HttpOnly SameSite=Strict cookie & redirect to /
        if (method === "GET" && pathname === "/" && parsedUrl.searchParams.has("token")) {
          const queryToken = parsedUrl.searchParams.get("token") ?? "";
          if (!timingSafeEqualStr(queryToken, token)) {
            sendJson(res, 401, { error: "Invalid session token." });
            return;
          }
          applyCommonSecurityHeaders(res);
          res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
          res.setHeader("Set-Cookie", `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`);
          res.statusCode = 303;
          res.setHeader("Location", "/");
          res.end();
          return;
        }

        // 4. Fetch Metadata check on API routes (anti-CSRF)
        const fetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
        if (
          pathname.startsWith("/api/") &&
          fetchSite &&
          fetchSite !== "same-origin" &&
          fetchSite !== "none"
        ) {
          sendJson(res, 403, { error: "Cross-site API request rejected." });
          return;
        }

        // 5. Constant-time session authentication
        if (!isAuthenticated(req, token, cookieName)) {
          if (pathname.startsWith("/api/")) {
            sendJson(res, 401, {
              error: "Unauthorized: valid session cookie or Bearer token required.",
            });
          } else {
            const nonce = crypto.randomBytes(16).toString("base64");
            sendHtml(
              res,
              401,
              `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Unauthorized</title></head><body style="background:#111;color:#eee;font-family:sans-serif;padding:32px"><h2>401 Unauthorized</h2><p>Open the tokenized URL printed by <code>skillctl web</code> in your terminal.</p></body></html>`,
              nonce,
            );
          }
          return;
        }

        // 6. Serve Inspector SPA
        if ((method === "GET" || method === "HEAD") && pathname === "/") {
          if (method === "HEAD") {
            applyCommonSecurityHeaders(res);
            res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.statusCode = 200;
            res.end();
            return;
          }
          const nonce = crypto.randomBytes(16).toString("base64");
          const html = renderInspectorHtml(nonce, {
            version: PKG_VERSION,
            scope: options.project ? "project" : "library",
            noPrivate,
          });
          sendHtml(res, 200, html, nonce);
          return;
        }

        // 7. Read-only API endpoints
        if (method === "GET" && pathname === "/api/overview") {
          const { reportData } = await collectReportData({
            project: options.project,
            dir: options.dir,
            policy: options.policy,
            private: options.private,
            allowlist: options.allowlist,
          });
          sendJson(res, 200, reportData);
          return;
        }

        if (method === "GET" && pathname === "/api/skills") {
          const config = await loadConfig();
          const index = await loadLibraryIndex(config.libraryPath);
          const { reportData, collectedSkills } = await collectReportData({
            project: options.project,
            dir: options.dir,
            policy: options.policy,
            private: options.private,
            allowlist: options.allowlist,
          });
          const findingsBySkill = new Map<string, { critical: number; warn: number }>();
          for (const f of reportData.audit.findings) {
            const cur = findingsBySkill.get(f.skill) ?? { critical: 0, warn: 0 };
            if (f.severity === "critical") cur.critical++;
            else if (f.severity === "warn") cur.warn++;
            findingsBySkill.set(f.skill, cur);
          }
          const groupsBySkill = new Map<string, string[]>();
          for (const [g, members] of Object.entries(index.groups ?? {})) {
            for (const m of members) {
              const list = groupsBySkill.get(m) ?? [];
              list.push(g);
              groupsBySkill.set(m, list);
            }
          }

          const skills = reportData.budget.map((b) => {
            const collected = collectedSkills.get(b.name);
            const info = collected?.info;
            const entry =
              !info?.isReadOnly && Object.hasOwn(index.skills, b.name)
                ? index.skills[b.name]
                : undefined;
            const counts = findingsBySkill.get(b.name) ?? { critical: 0, warn: 0 };
            return {
              name: b.name,
              description: info?.description ?? null,
              scopes: b.scopes,
              isPrivate: Boolean(collected?.isPrivate),
              isReadOnly: Boolean(info?.isReadOnly),
              tags: entry?.tags ?? [],
              groups: info?.isReadOnly ? [] : (groupsBySkill.get(b.name) ?? []),
              descriptionTokens: b.descriptionTokens,
              totalBodyTokens: b.totalBodyTokens,
              splitCandidate: b.splitCandidate,
              hasScripts: Boolean(info?.hasScripts),
              hasReferences: Boolean(info?.hasReferences),
              hasAssets: Boolean(info?.hasAssets),
              hasEvals: Boolean(info?.hasEvals),
              auditCritical: counts.critical,
              auditWarn: counts.warn,
              bodyLines: b.bodyLines,
            };
          });

          sendJson(res, 200, { count: skills.length, skills });
          return;
        }

        if (method === "GET" && pathname === "/api/skill") {
          const name = (parsedUrl.searchParams.get("name") ?? "").trim();
          const rawFile = parsedUrl.searchParams.get("file") ?? "SKILL.md";
          if (!isSafeSkillSegment(name)) {
            sendJson(res, 400, { error: "Invalid skill name." });
            return;
          }
          let normalizedFile: string;
          try {
            normalizedFile = validateAllowedSkillRelFile(rawFile);
          } catch {
            sendJson(res, 400, { error: "Invalid skill file path." });
            return;
          }

          // Enforce exact --project and --no-private scope using collectReportData's resolved map
          const { collectedSkills, policy } = await collectReportData({
            project: options.project,
            dir: options.dir,
            policy: options.policy,
            private: options.private,
            allowlist: options.allowlist,
          });
          const skillEntry = collectedSkills.get(name);
          if (!skillEntry || (noPrivate && skillEntry.isPrivate)) {
            sendJson(res, 404, { error: "Skill not found." });
            return;
          }

          try {
            const [fileData, availableReferences] = await Promise.all([
              readBoundedFileInDirSafe(skillEntry.info.dirPath, normalizedFile),
              listDirReferencesSafe(skillEntry.info.dirPath),
            ]);
            let renderedHtml: string | null = null;
            try {
              renderedHtml = await renderSafeMarkdownWithShiki(fileData.content, normalizedFile);
            } catch {
              renderedHtml = null;
            }

            // Audit only the requested skill directory (fast, no full-library rescan)
            const config = await loadConfig();
            const index = await loadLibraryIndex(config.libraryPath);
            let allowIgnore = skillEntry.allowIgnore;
            let tamperInfo: { expectedHash: string; actualHash: string } | null = null;
            if (skillEntry.isLibrary && Object.hasOwn(index.skills, name)) {
              const recordedHash = index.skills[name]?.hash;
              if (recordedHash) {
                try {
                  const actualHash = await computeDirHash(skillEntry.info.dirPath);
                  if (actualHash !== recordedHash) {
                    tamperInfo = { expectedHash: recordedHash, actualHash };
                    allowIgnore = false;
                  }
                } catch {
                  // ignore unreadable dir
                }
              }
            }
            const rawAudit = await auditSkillDir(skillEntry.info.dirPath, name, { policy });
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

            sendJson(res, 200, {
              name,
              file: normalizedFile,
              isPrivate: skillEntry.isPrivate,
              isReadOnly: Boolean(skillEntry.info.isReadOnly),
              content: fileData.content,
              renderedHtml,
              truncated: fileData.truncated,
              availableReferences,
              findings: finalAudit.findings,
            });
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT") {
              sendJson(res, 404, { error: "Requested skill file not found." });
            } else {
              sendJson(res, 400, { error: "Unable to read requested skill file." });
            }
          }
          return;
        }

        if (method === "POST" && pathname === "/api/route") {
          const body = await readBoundedJsonBody(req);
          const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
          if (!prompt || prompt.length > 1000) {
            sendJson(res, 400, {
              error: 'Field "prompt" must be a non-empty string (<= 1000 chars).',
            });
            return;
          }

          // When --project is active, strictly route against the in-scope project skills;
          // otherwise route against the library skills (honoring --no-private).
          const { collectedSkills } = await collectReportData({
            project: options.project,
            dir: options.dir,
            policy: options.policy,
            private: options.private,
            allowlist: options.allowlist,
          });
          const candidates: Array<{ name: string; description?: string; scopes: string[] }> = [];
          if (options.project || body.all !== false) {
            for (const [name, entry] of collectedSkills) {
              if (noPrivate && entry.isPrivate) continue;
              candidates.push({
                name,
                description: entry.info.description,
                scopes: entry.scopes,
              });
            }
          } else {
            const config = await loadConfig();
            const privateLibraryPath = getPrivateLibraryPath(config);
            const index = await loadLibraryIndex(config.libraryPath);
            const globalSet = new Set(index.global);
            const libSkills = await listLibrarySkills(
              config.libraryPath,
              privateLibraryPath,
              config.extraLibraries,
            );
            for (const s of libSkills) {
              if (!globalSet.has(s.name)) continue;
              const isPriv = Boolean(
                s.isPrivate ||
                (!s.isReadOnly &&
                  Object.hasOwn(index.skills, s.name) &&
                  index.skills[s.name]?.private),
              );
              if (noPrivate && isPriv) continue;
              candidates.push({
                name: s.name,
                description: s.description,
                scopes: ["global"],
              });
            }
          }

          const result = simulatePromptRouting(prompt, candidates);
          sendJson(res, 200, result);
          return;
        }

        if (method !== "GET" && method !== "HEAD" && method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed." });
          return;
        }

        sendJson(res, 404, { error: "Not found." });
      } catch (err) {
        const statusCode =
          typeof (err as { statusCode?: unknown })?.statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        const shouldClose = Boolean((err as { closeConnection?: unknown })?.closeConnection);
        if (shouldClose) {
          res.setHeader("Connection", "close");
        }
        const msg =
          statusCode < 500 && err instanceof Error ? err.message : "Internal server error.";
        sendJson(res, statusCode, { error: msg });
        if (shouldClose) {
          req.destroy();
        }
      }
    })();
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 64;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, WEB_BIND_HOST, () => {
      server.off("error", reject);
      server.on("error", () => {
        // Prevent post-startup socket/server errors from crashing the process
      });
      const addr = server.address() as AddressInfo | null;
      actualPort = addr?.port ?? requestedPort;
      resolve();
    });
  });

  const url = `http://${WEB_BIND_HOST}:${actualPort}/`;
  const authUrl = `${url}?token=${token}`;

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return { url, authUrl, port: actualPort, token, scopeLabel, close };
}

export async function runWebCommand(options: WebCommandOptions = {}): Promise<void> {
  let handle: WebServerHandle;
  try {
    handle = await startWebInspectorServer(options);
  } catch (err) {
    console.error(pc.red(sanitizeTerminalText(err instanceof Error ? err.message : String(err))));
    process.exitCode = 1;
    return;
  }

  console.log(
    `${icons.ok} ${pc.green("skillctl Web Inspector")} ${badge("READ-ONLY", "green")} ${pc.dim(`(${sanitizeTerminalText(handle.scopeLabel)})`)}`,
  );
  console.log(`  ${pc.bold("URL:")} ${pc.cyan(handle.authUrl)}`);
  console.log(pc.dim("  Bound strictly to 127.0.0.1 · per-session token · Press Ctrl+C to stop."));

  const shouldOpen = options.open !== false && isInteractiveTty() && !process.env.CI;
  if (shouldOpen) {
    openUrlInBrowser(handle.authUrl);
  }

  await new Promise<void>((resolve) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void handle.close().then(() => {
        console.log(pc.dim("\nStopped skillctl Web Inspector."));
        resolve();
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}
