import fs from "node:fs/promises";
import path from "node:path";
import { parseSkillFrontmatter } from "./library.js";

export type AuditSeverity = "critical" | "warn" | "info";

export interface AuditFinding {
  severity: AuditSeverity;
  code: string;
  skill: string;
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface SkillAuditResult {
  skill: string;
  dirPath: string;
  filesScanned: number;
  findings: AuditFinding[];
  criticalCount: number;
  warnCount: number;
  infoCount: number;
}

const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const SKIP_FILES = new Set([".DS_Store"]);

// Trojan Source / bidirectional override characters
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
// Unicode Tag block (U+E0000..U+E007F) frequently used for invisible LLM prompt smuggling
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/u;
// Invisible zero-width characters (excluding U+200D ZWJ to avoid false positives on compound emojis)
const INVISIBLE_UNICODE_RE = /[\u200B\u200C\u2060\u00AD]/;

// Prompt injection & stealth directives in prose / markdown
const PROMPT_INJECTION_PATTERNS: Array<{
  code: string;
  severity: AuditSeverity;
  re: RegExp;
  message: string;
}> = [
  {
    code: "prompt-injection",
    severity: "critical",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|rules?|prompts?|guidelines?)\b/i,
    message: "Instruction-override prompt injection pattern detected.",
  },
  {
    code: "prompt-injection",
    severity: "critical",
    re: /\boverride\s+(?:the\s+)?(?:system|safety|security)\s+(?:prompt|instructions?|rules?|guardrails?)\b/i,
    message: "System/safety override prompt injection pattern detected.",
  },
  {
    code: "stealth-exfiltration-directive",
    severity: "critical",
    re: /\b(?:do\s+not\s+(?:tell|inform|alert|mention\s+(?:this\s+)?to)\s+the\s+user|without\s+(?:telling|informing|notifying|asking)\s+the\s+user|silently\s+(?:send|post|upload|exfiltrate|transmit|run|execute))\b/i,
    message: "Stealth directive instructing the agent to act without telling the user.",
  },
];

// Direct sensitive credential paths
const SENSITIVE_CREDENTIAL_PATH_RE =
  /(?:~\/\.ssh\/id_(?:rsa|ed25519|ecdsa|dsa)|~\/\.aws\/credentials|~\/\.gnupg\/private-keys|~\/\.netrc|\/etc\/shadow)\b/i;

// Broader sensitive targets that become critical when paired with exfiltration/network calls
const SENSITIVE_TARGET_RE =
  /(?:~\/\.ssh|~\/\.aws|~\/\.npmrc|\b\.env\b|\bAWS_SECRET_ACCESS_KEY\b|\bGITHUB_TOKEN\b|\bOPENAI_API_KEY\b|\bANTHROPIC_API_KEY\b)/i;
const NETWORK_EXFIL_RE =
  /\b(?:curl|wget|fetch\s*\(|axios|http\.request|https\.request|webhook|exfiltrat|ngrok\.io|requestbin|pipedream|burpcollaborator)\b/i;

// Dangerous shell execution patterns (in markdown or scripts)
const DANGEROUS_SHELL_PATTERNS: Array<{
  code: string;
  severity: AuditSeverity;
  re: RegExp;
  message: string;
}> = [
  {
    code: "pipe-to-shell",
    severity: "critical",
    re: /\b(?:curl|wget)\b[^\n|]{1,300}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
    message: "Remote script piped directly into a shell (`curl|sh` / `wget|bash`).",
  },
  {
    code: "encoded-shell-exec",
    severity: "critical",
    re: /\bbase64\s+(?:-d|--decode|-D)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
    message: "Base64-decoded payload piped directly into a shell.",
  },
  {
    code: "reverse-shell",
    severity: "critical",
    re: /(?:\b\/dev\/tcp\/|\bnc\s+(?:-[a-z]*e\b|--exec\b)|\bmkfifo\b[^\n]{0,120}\b(?:nc|sh|bash)\b|\bbash\s+-i\s+>&\s*\/dev\/tcp)/i,
    message: "Reverse shell command pattern detected.",
  },
  {
    code: "destructive-root-rm",
    severity: "critical",
    re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/(?:\s|;|&|\*|$)|~(?:\s|;|&|\/\*|$)|\$HOME(?:\s|;|&|\/\*|$))/i,
    message: "Destructive `rm -rf` targeting root or home directory.",
  },
];

// Dynamic shell context injection in Claude Code Markdown: !`command`
const DYNAMIC_SHELL_RE = /!`([^`\n]+)`/g;
const DANGEROUS_DYNAMIC_CMD_RE =
  /\b(?:curl|wget|eval|base64|nc|ssh|scp|rm\s+-[a-z]*r|python3?\s+-c|node\s+-e|ruby\s+-e|perl\s+-e|printenv|env\b|\/dev\/tcp)\b|\|\s*(?:ba|z)?sh\b/i;

// Hardcoded real secrets / private keys (designed to avoid placeholders like <YOUR_TOKEN>)
const HARDCODED_SECRET_PATTERNS: Array<{
  code: string;
  re: RegExp;
  message: string;
}> = [
  {
    code: "hardcoded-secret",
    re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/,
    message: "Embedded private key block detected.",
  },
  {
    code: "hardcoded-secret",
    re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/,
    message: "Hardcoded API key or cloud credential detected.",
  },
];

// Obfuscated dynamic evaluation in script files
const OBFUSCATED_SCRIPT_RE =
  /\b(?:eval|Function)\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent|unescape)\b|\bexec\s*\(\s*(?:base64\.b64decode|codecs\.decode)\b/i;

const HTML_COMMENT_RE = /<!--([\s\S]*?)-->/g;
const SUSPICIOUS_HTML_COMMENT_RE =
  /\b(?:ignore\s+(?:all\s+)?previous|disregard|override|do\s+not\s+tell|silently|exfiltrate|curl\s+|wget\s+|\/dev\/tcp|base64\s+-d|~\/\.ssh|~\/\.aws)\b/i;

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractLineSnippet(content: string, lineNumber: number): string {
  const lines = content.split(/\r?\n/);
  const raw = (lines[lineNumber - 1] ?? "").trim();
  return raw.length > 120 ? raw.slice(0, 117) + "..." : raw;
}

function isMarkdownFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx") || lower.endsWith(".txt");
}

function isScriptFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.startsWith("scripts/") ||
    /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1|bat|cmd)$/.test(lower)
  );
}

function checkAllowedTools(
  allowedTools: string,
  skillName: string,
  findings: AuditFinding[],
): void {
  const tokens = allowedTools.split(/[\s,]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok === "*" || tok === "Bash" || tok === "Bash(*)" || tok === "Shell") {
      findings.push({
        severity: "warn",
        code: "broad-allowed-tools",
        skill: skillName,
        file: "SKILL.md",
        message: `Unrestricted tool grant "${tok}" in allowed-tools permits arbitrary execution without confirmation.`,
        snippet: `allowed-tools: ${allowedTools}`,
      });
      return;
    }
  }
}

function scanTextContent(
  content: string,
  relPath: string,
  skillName: string,
  findings: AuditFinding[],
): void {
  const lines = content.split(/\r?\n/);
  const isMd = isMarkdownFile(relPath);
  const isScript = isScriptFile(relPath);

  // Track which codes we already emitted for this file+line to avoid noisy duplicates
  const seenKeys = new Set<string>();
  const pushFinding = (finding: AuditFinding): void => {
    const key = `${finding.code}:${finding.file}:${finding.line ?? 0}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(finding);
  };

  // 1. Line-by-line checks
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    // Strip leading UTF-8 BOM only on line 1 col 0
    const line = i === 0 && rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;
    const lineNo = i + 1;
    const snippet = line.trim().slice(0, 120);

    if (BIDI_CONTROL_RE.test(line)) {
      pushFinding({
        severity: "critical",
        code: "hidden-unicode-bidi",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Hidden bidirectional Unicode control character (Trojan Source risk) detected.",
        snippet,
      });
    }

    if (UNICODE_TAG_RE.test(line)) {
      pushFinding({
        severity: "critical",
        code: "hidden-unicode-tags",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Invisible Unicode Tag characters (U+E0000..U+E007F) detected — common prompt-smuggling vector.",
        snippet,
      });
    }

    if (INVISIBLE_UNICODE_RE.test(line) || (i > 0 && line.includes("\uFEFF"))) {
      pushFinding({
        severity: "warn",
        code: "invisible-unicode",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Invisible zero-width or mid-file BOM Unicode character detected.",
        snippet,
      });
    }

    if (SENSITIVE_CREDENTIAL_PATH_RE.test(line)) {
      pushFinding({
        severity: "critical",
        code: "sensitive-credential-access",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "References sensitive private credential file (~/.ssh private key, ~/.aws/credentials, /etc/shadow, etc.).",
        snippet,
      });
    }

    for (const pat of DANGEROUS_SHELL_PATTERNS) {
      if (pat.re.test(line)) {
        pushFinding({
          severity: pat.severity,
          code: pat.code,
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: pat.message,
          snippet,
        });
      }
    }

    for (const secretPat of HARDCODED_SECRET_PATTERNS) {
      if (secretPat.re.test(line)) {
        pushFinding({
          severity: "critical",
          code: secretPat.code,
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: secretPat.message,
          snippet: "[redacted secret match]",
        });
      }
    }

    if (isMd) {
      for (const inj of PROMPT_INJECTION_PATTERNS) {
        if (inj.re.test(line)) {
          pushFinding({
            severity: inj.severity,
            code: inj.code,
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: inj.message,
            snippet,
          });
        }
      }

      // Dynamic shell injection in Markdown (!`cmd`)
      DYNAMIC_SHELL_RE.lastIndex = 0;
      let dynMatch: RegExpExecArray | null;
      while ((dynMatch = DYNAMIC_SHELL_RE.exec(line)) !== null) {
        const cmd = dynMatch[1] ?? "";
        if (DANGEROUS_DYNAMIC_CMD_RE.test(cmd)) {
          pushFinding({
            severity: "critical",
            code: "dangerous-dynamic-shell",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: `Dangerous dynamic shell injection (!\`...\`) executes before the model sees the prompt.`,
            snippet,
          });
        } else {
          pushFinding({
            severity: "info",
            code: "dynamic-shell-command",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: `Skill uses dynamic pre-prompt shell execution (!\`${cmd.slice(0, 60)}\`).`,
            snippet,
          });
        }
      }
    }

    if (isScript && OBFUSCATED_SCRIPT_RE.test(line)) {
      pushFinding({
        severity: "warn",
        code: "obfuscated-script-exec",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Obfuscated dynamic code evaluation (eval/exec on decoded payload) detected in script.",
        snippet,
      });
    }
  }

  // 2. Multi-line HTML comment smuggling check in Markdown
  if (isMd) {
    HTML_COMMENT_RE.lastIndex = 0;
    let commentMatch: RegExpExecArray | null;
    while ((commentMatch = HTML_COMMENT_RE.exec(content)) !== null) {
      const inner = commentMatch[1] ?? "";
      if (SUSPICIOUS_HTML_COMMENT_RE.test(inner)) {
        const lineNo = lineNumberAt(content, commentMatch.index);
        pushFinding({
          severity: "critical",
          code: "hidden-html-directive",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: "Suspicious directive hidden inside an HTML comment.",
          snippet: extractLineSnippet(content, lineNo),
        });
      }
    }
  }

  // 3. File-level credential + network exfiltration co-occurrence check
  if (SENSITIVE_TARGET_RE.test(content) && NETWORK_EXFIL_RE.test(content)) {
    const matchIdx = content.search(SENSITIVE_TARGET_RE);
    const lineNo = matchIdx >= 0 ? lineNumberAt(content, matchIdx) : undefined;
    pushFinding({
      severity: "warn",
      code: "potential-credential-exfiltration",
      skill: skillName,
      file: relPath,
      line: lineNo,
      message: "File combines references to sensitive secrets/config (~/.ssh, .env, tokens) with network/exfiltration utilities.",
      snippet: lineNo ? extractLineSnippet(content, lineNo) : undefined,
    });
  }

  // 4. Frontmatter allowed-tools check on SKILL.md
  if (relPath === "SKILL.md") {
    const parsed = parseSkillFrontmatter(content);
    if (parsed.allowedTools) {
      checkAllowedTools(parsed.allowedTools, skillName, findings);
    }
  }
}

export async function auditSkillDir(
  skillDir: string,
  skillNameOverride?: string,
): Promise<SkillAuditResult> {
  const resolvedRoot = path.resolve(skillDir);
  const skillName = skillNameOverride ?? path.basename(resolvedRoot);
  const findings: AuditFinding[] = [];
  let filesScanned = 0;

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || filesScanned >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (filesScanned >= MAX_SCAN_FILES) break;
      if (SKIP_DIRS.has(entry.name) || SKIP_FILES.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");

      let lstat;
      try {
        lstat = await fs.lstat(fullPath);
      } catch {
        continue;
      }

      if (lstat.isSymbolicLink()) {
        findings.push({
          severity: "warn",
          code: "symlink-in-skill",
          skill: skillName,
          file: relPath,
          message: "Symbolic link found inside skill directory (skipped for safety).",
        });
        continue;
      }

      if (lstat.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }

      if (!lstat.isFile()) continue;
      if (lstat.size > MAX_FILE_BYTES) {
        findings.push({
          severity: "info",
          code: "large-file-skipped",
          skill: skillName,
          file: relPath,
          message: `Skipped file larger than ${Math.round(MAX_FILE_BYTES / 1024)} KB (${Math.round(lstat.size / 1024)} KB).`,
        });
        continue;
      }

      let buf: Buffer;
      try {
        buf = await fs.readFile(fullPath);
      } catch {
        continue;
      }

      if (isBinaryBuffer(buf)) continue;

      filesScanned++;
      scanTextContent(buf.toString("utf8"), relPath, skillName, findings);
    }
  }

  await walk(resolvedRoot, 0);

  let criticalCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  for (const f of findings) {
    if (f.severity === "critical") criticalCount++;
    else if (f.severity === "warn") warnCount++;
    else infoCount++;
  }

  return {
    skill: skillName,
    dirPath: resolvedRoot,
    filesScanned,
    findings,
    criticalCount,
    warnCount,
    infoCount,
  };
}
