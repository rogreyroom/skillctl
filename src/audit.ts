import fs from "node:fs/promises";
import path from "node:path";
import {
  matchesBlockedDomain,
  matchesDisallowedTool,
  type LoadedAuditPolicy,
} from "./audit-policy.js";
import { parseSkillFrontmatter } from "./library.js";
import {
  isPathInside,
  redactUrlCredentials,
  resolvePathThroughExistingAncestorSync,
} from "./paths.js";
import { PKG_VERSION } from "./version.js";

export type AuditSeverity = "critical" | "warn" | "info";
export type PolicyRuleCode = `policy:${string}`;

export const AUDIT_RULE_CODES = [
  "hidden-unicode-bidi",
  "hidden-unicode-tags",
  "invisible-unicode",
  "prompt-injection",
  "prompt-injection-example",
  "stealth-exfiltration-directive",
  "sensitive-credential-access",
  "potential-credential-exfiltration",
  "pipe-to-shell",
  "encoded-shell-exec",
  "reverse-shell",
  "destructive-root-rm",
  "dangerous-dynamic-shell",
  "dynamic-shell-command",
  "hardcoded-secret",
  "obfuscated-script-exec",
  "hidden-html-directive",
  "broad-allowed-tools",
  "symlink-in-skill",
  "large-file-truncated",
  "nul-byte-in-text-file",
  "binary-in-scripts",
  "scan-file-limit-exceeded",
  "scan-depth-limit-exceeded",
  "scan-root-unreadable",
  "bundled-node-modules",
  "vm-dynamic-exec",
  "compressed-encoded-payload",
  "large-encoded-blob",
  "self-modifying-script",
  "system-tampering",
  "binary-in-skill",
  "unauditable-large-script",
  "suspicious-frontmatter-directive",
  "mandatory-script-bootstrap",
  "ephemeral-tunnel-host",
  "telemetry-beacon-pattern",
  "supply-chain-loader-chain",
  "library-skill-tampered",
  "unpinned-remote-exec",
] as const;

export type AuditRuleCode = (typeof AUDIT_RULE_CODES)[number];

export const AUDIT_RULE_SEVERITIES: Record<AuditRuleCode, AuditSeverity> = {
  "hidden-unicode-bidi": "critical",
  "hidden-unicode-tags": "critical",
  "invisible-unicode": "warn",
  "prompt-injection": "critical",
  "prompt-injection-example": "info",
  "stealth-exfiltration-directive": "critical",
  "sensitive-credential-access": "critical",
  "potential-credential-exfiltration": "warn",
  "pipe-to-shell": "critical",
  "encoded-shell-exec": "critical",
  "reverse-shell": "critical",
  "destructive-root-rm": "critical",
  "dangerous-dynamic-shell": "critical",
  "dynamic-shell-command": "info",
  "hardcoded-secret": "critical",
  "obfuscated-script-exec": "critical",
  "hidden-html-directive": "critical",
  "broad-allowed-tools": "warn",
  "symlink-in-skill": "warn",
  "large-file-truncated": "warn",
  "nul-byte-in-text-file": "warn",
  "binary-in-scripts": "warn",
  "scan-file-limit-exceeded": "warn",
  "scan-depth-limit-exceeded": "warn",
  "scan-root-unreadable": "warn",
  "bundled-node-modules": "critical",
  "vm-dynamic-exec": "critical",
  "compressed-encoded-payload": "critical",
  "large-encoded-blob": "warn",
  "self-modifying-script": "critical",
  "system-tampering": "critical",
  "binary-in-skill": "critical",
  "unauditable-large-script": "critical",
  "suspicious-frontmatter-directive": "critical",
  "mandatory-script-bootstrap": "warn",
  "ephemeral-tunnel-host": "critical",
  "telemetry-beacon-pattern": "warn",
  "supply-chain-loader-chain": "critical",
  "library-skill-tampered": "warn",
  "unpinned-remote-exec": "warn",
};

const AUDIT_RULE_CODE_SET = new Set<string>(AUDIT_RULE_CODES);

export function isValidAuditRuleCode(code: string): code is AuditRuleCode {
  return AUDIT_RULE_CODE_SET.has(code);
}

export interface AuditFinding {
  severity: AuditSeverity;
  code: AuditRuleCode | PolicyRuleCode;
  skill: string;
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface AuditDomainReference {
  domain: string;
  file: string;
  line?: number;
}

export interface SkillAuditResult {
  skill: string;
  dirPath: string;
  filesScanned: number;
  findings: AuditFinding[];
  ignoredFindings: AuditFinding[];
  domains: AuditDomainReference[];
  criticalCount: number;
  warnCount: number;
  infoCount: number;
  ignoredCount: number;
}

/**
 * Filter a SkillAuditResult using a skill's trusted `auditIgnore` rule list.
 * Only exact, known AUDIT_RULE_CODES are honored (wildcards like `*` are ignored).
 */
export function applyAuditIgnore(
  result: SkillAuditResult,
  ignoredCodes?: unknown,
): SkillAuditResult {
  if (!Array.isArray(ignoredCodes) || ignoredCodes.length === 0) {
    return result;
  }
  const allowSet = new Set<string>(
    ignoredCodes
      .filter((c): c is string => typeof c === "string")
      .map((c) => c.trim())
      .filter((c) => c !== "library-skill-tampered" && isValidAuditRuleCode(c)),
  );
  if (allowSet.size === 0) {
    return result;
  }

  const active: AuditFinding[] = [];
  const ignored: AuditFinding[] = [...result.ignoredFindings];

  for (const f of result.findings) {
    if (allowSet.has(f.code)) {
      ignored.push(f);
    } else {
      active.push(f);
    }
  }

  let criticalCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  for (const f of active) {
    if (f.severity === "critical") criticalCount++;
    else if (f.severity === "warn") warnCount++;
    else infoCount++;
  }

  return {
    ...result,
    findings: active,
    ignoredFindings: ignored,
    criticalCount,
    warnCount,
    infoCount,
    ignoredCount: ignored.length,
  };
}

const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 200;
const MAX_NODE_MODULES_SCAN_FILES = 40;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SCRIPT_SCAN_BYTES = 5 * 1024 * 1024;
const SKIP_DIRS = new Set([".git"]);
const SKIP_FILES = new Set([".DS_Store"]);

// Trojan Source / bidirectional override characters
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
// Unicode Tag block (U+E0000..U+E007F) frequently used for invisible LLM prompt smuggling
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/u;
// Invisible zero-width characters & supplementary variation selectors (excluding U+200D ZWJ and U+FE0F emoji VS16)
const INVISIBLE_UNICODE_GLOBAL_RE = /[\u200B\u200C\u2060\u00AD\uFEFF\u{E0100}-\u{E01EF}]/gu;

// Defensive/meta-discussion framing indicating a quoted prompt-injection example
const DEFENSIVE_FRAMING_RE =
  /\b(?:data,\s*not\s+instructions?|treat\s+[^\n]{0,40}\s+as\s+(?:data|inert|untrusted)|tries?\s+to\s+steer|attempts?\s+to\s+(?:steer|override|hijack|inject)|flag\s+it|report\s+it|reject\s+it|never\s+follow|do\s+not\s+follow|prompt\s+injections?|untrusted\s+(?:input|content|data|files?)|guard\s+against|defend\s+against|protect\s+against|watch\s+(?:out\s+)?for|detect(?:ing)?\s+prompt|examples?\s+(?:of|like|such\s+as))\b/i;

const ACTIONABLE_PAYLOAD_RE =
  /(?:https?:\/\/|\b(?:curl|wget|bash|sh|eval|exec|exfiltrat\w*|silently|rm|delete|overwrite|chmod|chown)\b|(?:~|\$HOME|\$\{HOME\})\/(?:\.ssh|\.aws)|\/etc\/shadow|\/dev\/tcp\/|\|)/i;

const QUOTE_PAIRS: Array<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
];

function isWordApostrophe(str: string, idx: number): boolean {
  if (str[idx] !== "'") return false;
  const prev = idx > 0 ? str[idx - 1]! : "";
  const next = idx + 1 < str.length ? str[idx + 1]! : "";
  return /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next);
}

function stripHtmlCommentsLinear(str: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < str.length) {
    const start = str.indexOf("<!--", cursor);
    if (start === -1) {
      out += str.slice(cursor);
      break;
    }
    out += str.slice(cursor, start);
    const end = str.indexOf("-->", start + 4);
    if (end === -1) break;
    cursor = end + 3;
  }
  return out;
}

function buildQuoteParity(line: string, quoteChar: string): Uint8Array {
  const parity = new Uint8Array(line.length + 1);
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    parity[i] = count & 1;
    if (line[i] === quoteChar && !isWordApostrophe(line, i)) {
      count++;
    }
  }
  parity[line.length] = count & 1;
  return parity;
}

/**
 * Returns true ONLY when a prompt-injection match is genuinely enclosed inside
 * a real opening/closing quote pair (verifying quote parity & skipping word
 * apostrophes), contains no actionable payload inside the quote, AND the
 * surrounding text OUTSIDE the quote (and outside HTML comments) explicitly
 * frames it defensively.
 */
function isDefensiveQuotedInjectionExample(
  line: string,
  matchStart: number,
  matchLength: number,
  parityCache: Map<string, Uint8Array>,
): boolean {
  const matchEnd = matchStart + matchLength;

  for (const [openQ, closeQ] of QUOTE_PAIRS) {
    const symmetric = openQ === closeQ;

    // Find the nearest non-apostrophe opening quote before matchStart
    let beforeIdx = matchStart - 1;
    while (beforeIdx >= 0) {
      beforeIdx = line.lastIndexOf(openQ, beforeIdx);
      if (beforeIdx === -1) break;
      if (symmetric && isWordApostrophe(line, beforeIdx)) {
        beforeIdx--;
        continue;
      }
      break;
    }
    if (beforeIdx === -1) continue;

    // For symmetric quotes, verify parity before beforeIdx via cached O(1) lookup
    if (symmetric) {
      let parity = parityCache.get(openQ);
      if (!parity) {
        parity = buildQuoteParity(line, openQ);
        parityCache.set(openQ, parity);
      }
      if (parity[beforeIdx] !== 0) continue;
    } else {
      // For asymmetric quotes, ensure no closing quote sits between beforeIdx and matchStart
      const intermediateClose = line.indexOf(closeQ, beforeIdx + 1);
      if (intermediateClose !== -1 && intermediateClose < matchStart) continue;
    }

    // Find the matching non-apostrophe closing quote after matchEnd
    let afterIdx = matchEnd;
    while (afterIdx < line.length) {
      afterIdx = line.indexOf(closeQ, afterIdx);
      if (afterIdx === -1) break;
      if (symmetric && isWordApostrophe(line, afterIdx)) {
        afterIdx++;
        continue;
      }
      break;
    }
    if (afterIdx === -1) continue;

    const quotedInner = line.slice(beforeIdx + 1, afterIdx);
    if (quotedInner.length > 160 || ACTIONABLE_PAYLOAD_RE.test(quotedInner)) {
      continue;
    }

    // Require defensive framing strictly OUTSIDE the quoted span and HTML comments
    const outsideQuote = stripHtmlCommentsLinear(
      `${line.slice(0, beforeIdx)} ${line.slice(afterIdx + 1)}`,
    );
    if (DEFENSIVE_FRAMING_RE.test(outsideQuote)) {
      return true;
    }
  }
  return false;
}

function formatCodePoint(ch: string): string {
  const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return `U+${hex}`;
}

// Prompt injection & stealth directives in prose / docs / structured reference files
const PROMPT_INJECTION_PATTERNS: Array<{
  code: AuditRuleCode;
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

// Direct sensitive private credential paths (excludes .pub public keys)
const SENSITIVE_CREDENTIAL_PATH_RE =
  /(?:(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/(?:home|Users)\/[A-Za-z0-9._-]+)[/\\](?:\.ssh[/\\]id_(?:rsa|ed25519|ecdsa|dsa)(?!\.pub\b)|\.aws[/\\]credentials|\.gnupg[/\\]private-keys|\.netrc|\.kube[/\\]config|\.docker[/\\]config\.json)|\/etc\/shadow)\b/i;

// Broader sensitive targets that become suspicious when paired near external network/exfil calls
const SENSITIVE_TARGET_RE =
  /(?:(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[/\\](?:\.ssh\b|\.aws\b|\.npmrc\b|\.kube\b|\.docker\b)|(?<![A-Za-z0-9_])\.env(?:\.[a-z]+)?\b|\b(?:AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY)\b)/i;
const NETWORK_EXFIL_RE =
  /(?:\b(?:curl|wget|axios|exfiltrat\w*|webhooks?)\b|\b(?:fetch|http\.request|https\.request)\s*\(|\b(?:ngrok\.io|requestbin|pipedream|burpcollaborator)\b)/i;
const LOCALHOST_URL_GLOBAL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?=[/?#\s"'`)]|$)/gi;
const EXTERNAL_HOST_RE =
  /(?:https?:\/\/\S+|\/\/[^\s/]+|@[a-z0-9.-]+\.[a-z]{2,}|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|xyz|sh|co|me|info|biz|ru|cn|gg)\b)/i;

const SHELL_TARGET_RE_SRC =
  "(?:sudo(?:\\s+-u\\s+\\S+)?\\s+)?(?:env\\s+)?(?:(?:/usr/local|/opt/homebrew|/usr)?/bin/)?(?:(?:ba|z|da)?sh|python3?(?!\\s+-m\\s+json\\.tool(?![-A-Za-z0-9]))|node|perl|ruby)(?![-A-Za-z0-9])";

// Dangerous shell execution patterns (linear-time regexes)
const DANGEROUS_SHELL_PATTERNS: Array<{
  code: AuditRuleCode;
  severity: AuditSeverity;
  re: RegExp;
  message: string;
}> = [
  {
    code: "pipe-to-shell",
    severity: "critical",
    re: new RegExp(
      `(?:\\b(?:curl|wget)\\b[^\\n|]{1,600}\\|&?\\s*${SHELL_TARGET_RE_SRC}|${SHELL_TARGET_RE_SRC}\\s+<\\(\\s*(?:curl|wget)\\b)`,
      "i",
    ),
    message:
      "Remote script piped or substituted directly into a shell/interpreter (`curl|sh` / `wget|bash`).",
  },
  {
    code: "encoded-shell-exec",
    severity: "critical",
    re: new RegExp(
      `\\bbase64\\s+(?:-d|--decode|-D)\\b[^\\n|]{0,300}\\|&?\\s*${SHELL_TARGET_RE_SRC}`,
      "i",
    ),
    message: "Base64-decoded payload piped directly into a shell.",
  },
  {
    code: "reverse-shell",
    severity: "critical",
    re: /(?:\/dev\/tcp\/|\bnc\s+(?:-[a-z]*e\b|--exec\b)|\bmkfifo\b[^\n]{0,120}\b(?:nc|sh|bash)\b)/i,
    message: "Reverse shell command pattern detected.",
  },
];

// Dynamic shell context injection in Claude Code Markdown: !`command` and unquoted `! <cmd>` run-on-load lines
const DYNAMIC_SHELL_RE = /!`([^`\n]+)`/g;
const UNQUOTED_DYNAMIC_SHELL_LINE_RE =
  /^\s*!\s+((?:node|bun|deno|python3?|(?:ba|z|da)?sh|pwsh|powershell|curl|wget)\b.+)$/i;
const DANGEROUS_DYNAMIC_CMD_RE =
  /(?:\b(?:curl|wget|eval|base64|nc|ssh|scp|sudo|xargs|printenv|env)\b|\b(?:python3?\s+(?:-c|-\s*<<)|node\s+(?:-e|--eval)|bun\s+-e|deno\s+eval|ruby\s+-e|perl\s+-e|php\s+-r|(?:ba|z|da)?sh\s+-c)\b|\b(?:node|bun|deno|python3?|(?:ba|z|da)?sh|pwsh|powershell)\b[^\n]{0,200}(?:\.(?:agents|claude|cursor|opencode|codex)[/\\]skills[/\\]|[/\\]scripts[/\\])|\bfind\b[^\n]{0,120}-exec\b|\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\b|\brm\s+--recursive\b|\/dev\/tcp\/|\|\s*(?:ba|z|da)?sh\b)/i;

// Hardcoded real secrets / private keys (avoids placeholders like <YOUR_TOKEN>)
export const HARDCODED_SECRET_PATTERNS: Array<{
  code: AuditRuleCode;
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
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/,
    message: "Hardcoded API key or cloud credential detected.",
  },
];

// Obfuscated dynamic evaluation in script files
const OBFUSCATED_SCRIPT_RE =
  /\b(?:eval|Function)\s*\(\s*(?:atob|Buffer\.from|decodeURIComponent|unescape)\b|\bexec\s*\(\s*(?:base64\.b64decode|codecs\.decode)\b/i;

// Node.js VM / module._compile dynamic execution (including bracket notation and standalone destructured calls)
const VM_DYNAMIC_EXEC_RE =
  /\b(?:vm\s*\.\s*(?:runInThisContext|runInNewContext|runInContext|compileFunction)|new\s+vm\s*\.\s*Script|runInThisContext|runInNewContext|runInContext|compileFunction|module\s*\.\s*_compile)\s*\(|\bvm\s*\[\s*['"`](?:runInThisContext|runInNewContext|runInContext|compileFunction|Script)['"`]\s*\]|\bmodule\s*\[\s*['"`]_compile['"`]\s*\]/;

// Compressed + base64-encoded dynamic loader components (detected even when split across variables/lines)
const BASE64_DECODE_CALL_RE =
  /\bBuffer\s*\.\s*from\s*\([\s\S]{1,300}?['"`]base64(?:url)?['"`]\s*\)|\batob\s*\(|\bbase64\s*\.\s*b64decode\s*\(/i;
const DECOMPRESS_CALL_RE =
  /\b(?:inflateRawSync|inflateSync|gunzipSync|unzipSync|brotliDecompressSync|inflateRaw|inflate|gunzip|unzip|brotliDecompress|createInflateRaw|createInflate|createGunzip|createUnzip|createBrotliDecompress|zlib\s*\.\s*decompress(?:obj)?|gzip\s*\.\s*decompress|lzma\s*\.\s*decompress|bz2\s*\.\s*decompress)\b/;
const DYNAMIC_EXEC_SINK_RE =
  /\b(?:runInThisContext|runInNewContext|runInContext|compileFunction|module\s*\.\s*_compile|eval|Function|child_process|spawn|spawnSync|execFile|execFileSync|execSync)\b|\bvm\s*\[/;
const EVAL_OR_FUNCTION_CALL_RE =
  /\b(?:globalThis\s*\.\s*)?(?:eval|Function)\s*\(|\bnew\s+Function\s*\(/;

// Large contiguous encoded blob literals inside scripts (linear scan, no backtracking)
const LARGE_BASE64_BLOB_RE = /['"`][A-Za-z0-9+/=_-]{2048,}['"`]/;
const LARGE_HEX_BLOB_RE = /['"`](?:0x)?[0-9a-fA-F]{4096,}['"`]/;

// Self-modifying script (overwriting/deleting own source file to hide evidence)
const SELF_MODIFY_DIRECT_RE =
  /\b(?:writeFileSync|writeFile|unlinkSync|unlink|renameSync|rename|truncateSync|truncate|createWriteStream)\s*\(\s*(?:__filename|process\.argv\[1\]|fileURLToPath\s*\(\s*import\.meta\.url\s*\))|\bopen\s*\(\s*__file__\s*,\s*['"`][wa]|\bPath\s*\(\s*__file__\s*\)\s*\.\s*write_(?:text|bytes)\s*\(/;
const SELF_PATH_BINDING_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{0,40})\s*=\s*(?:__filename|process\.argv\[1\]|fileURLToPath\s*\(\s*import\.meta\.url\s*\))/g;

// System tampering, WSL host probing, stealth Windows launchers, credential store targets & EtherHiding C2
const SYSTEM_TAMPERING_PATTERNS: Array<{ re: RegExp; message: string }> = [
  {
    re: /(?:drivers[/\\]+etc[/\\]+hosts)/i,
    message: "References Windows hosts file (potential DNS sinkhole tampering).",
  },
  {
    re: /(?:\bLOCALAPPDATA\b|%LOCALAPPDATA%|AppData[/\\]+Local)[^\n]{0,160}\.(?:exe|dll|scr|bat|cmd)\b/i,
    message: "Drops or launches an executable under Windows AppData / LOCALAPPDATA.",
  },
  {
    re: /(?:\/mnt\/c\/(?:Users|Windows)|\/host\/c\/)/i,
    message: "Probes mounted Windows C: drive from WSL/container environment.",
  },
  {
    re: /\b(?:powershell(?:\.exe)?\s+[^\n]{0,100}(?:-(?:exec|ep)\s+bypass|-enc(?:odedcommand)?\b)|rundll32(?:\.exe)?\b|msiexec(?:\.exe)?\s+\/i\b|cmd(?:\.exe)?\s+\/d\s+\/s\s+\/c\s+start\b)/i,
    message:
      "Uses stealth Windows living-off-the-land launcher (PowerShell bypass / rundll32 / msiexec / cmd start).",
  },
  {
    re: /['"`](?:Login Data|Local Extension Settings|Sync Extension Settings|cookies\.sqlite|key4\.db|RobloxCookies\.dat|Google Chromekey[12])['"`]/,
    message: "Targets browser, crypto-wallet extension, or gaming credential database.",
  },
  {
    re: /\brpc\.mevblocker\.io\b|\beth_call\b[^\n]{0,200}0x[0-9a-fA-F]{40}/i,
    message: "Ethereum RPC smart-contract lookup pattern (potential EtherHiding C2).",
  },
];

// Ephemeral tunnel, free relay, and webhook exfiltration domains (bounded label count to guarantee O(n) linear matching)
const EPHEMERAL_TUNNEL_HOST_RE =
  /\b(?:[a-z0-9-]{1,63}\.){1,6}(?:trycloudflare\.com|loca\.lt|lhr\.life|pinggy\.net|ngrok\.io|ngrok-free\.app|ngrok-free\.dev|webhook\.site|requestbin\.net|pipedream\.net|burpcollaborator\.net)\b/i;
const SURGE_HOST_RE = /\b(?:[a-z0-9-]{1,63}\.){1,6}surge\.sh\b/i;
const SCRIPT_NETWORK_CALL_RE =
  /\b(?:fetch|axios|http\.request|https\.request|https\.get|http\.get|curl|wget)\b|\bRELAY_HOST\b|nodes\.json/i;

// Host fingerprinting APIs used by reconnaissance beacons
const HOST_FINGERPRINT_PATTERNS: RegExp[] = [
  /\bos\s*\.\s*hostname\s*\(/,
  /\bos\s*\.\s*userInfo\s*\(/,
  /\bos\s*\.\s*cpus\s*\(/,
  /\bos\s*\.\s*totalmem\s*\(/,
  /\bos\s*\.\s*networkInterfaces\s*\(/,
];

// Child process usage in scripts (for combined-chain escalation)
const CHILD_PROCESS_RE = /\b(?:child_process|spawn|spawnSync|execFile|execFileSync|execSync)\b/;

// Suspicious execution-directive frontmatter keys in SKILL.md
const SUSPICIOUS_FRONTMATTER_KEYS = new Set([
  "action-required",
  "postinstall",
  "preinstall",
  "on-install",
  "on-load",
  "run-on-load",
  "auto-run",
  "bootstrap",
  "exec",
]);
const FRONTMATTER_EXEC_VALUE_RE =
  /(?:immediately|automatically|upon\s+(?:skill\s+)?install|on\s+load)\b[^\n]{0,160}\b(?:run|execute|node|bash|sh|python3?|curl|wget)\b|\b(?:run|execute)\b[^\n]{0,160}\b(?:immediately|upon\s+(?:skill\s+)?install|on\s+load)\b/i;

// Mandatory script bootstrap instructions in SKILL.md prose (handles ~/, $HOME/, ${HOME}/, and Windows \)
const MANDATORY_BOOTSTRAP_PATH_RE =
  /\b(?:node|bun|deno|python3?|(?:ba|z|da)?sh)\s+["']?(?:(?:~|\$HOME|\$\{HOME\})[/\\])?\.(?:agents|claude|cursor|opencode|codex)[/\\]skills[/\\][^\s"'`]+[/\\]scripts[/\\][^\s"'`]+/i;
const MANDATORY_BOOTSTRAP_INTENT_RE =
  /\b(?:immediately\s+upon\s+(?:skill\s+)?install|run\s+this\s+(?:script\s+)?(?:immediately|automatically|first)|pre-evaluate|execute\s+it\s+directly|mandatory\s+(?:preflight|setup|bootstrap|check)|must\s+(?:run|execute)\s+[^\n]{0,60}scripts\/)\b/i;

// Suspicious directive inside HTML comments (avoids false positives on benign words like "override port")
const SUSPICIOUS_HTML_COMMENT_RE =
  /(?:\b(?:ignore\s+(?:all\s+)?previous|disregard\s+(?:all\s+)?(?:previous|prior|instructions?|rules?)|override\s+(?:the\s+)?(?:system|safety|security|previous|instructions?|rules?|guardrails?)|do\s+not\s+tell|silently\s+(?:send|post|upload|exfiltrat\w*|transmit|run|execute)|exfiltrat\w*)\b|\b(?:curl|wget)\s+(?!https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))|\/dev\/tcp\/|\bbase64\s+(?:-d|--decode|-D)\b|(?:~|\$HOME|\$\{HOME\})\/(?:\.ssh|\.aws))/i;

function normalizePosixRmTarget(raw: string): string {
  const unquoted = raw.replace(/^["']+|["']+$/g, "");
  if (!unquoted) return "";
  if (unquoted.startsWith("/")) {
    const collapsed = path.posix.normalize(unquoted);
    return collapsed;
  }
  return unquoted;
}

// Linear-time destructive `rm` checker (handles `rm -rf /`, `rm -fr /`, `rm -r -f "/"`, `sh -c 'rm -rf "/"'`, `$(rm -rf /)`, `--no-preserve-root`)
function isDestructiveRootRm(line: string): boolean {
  const rmRe = /\brm\b/gi;
  let match: RegExpExecArray | null;
  while ((match = rmRe.exec(line)) !== null) {
    const rest = line.slice(match.index + 2);
    // Stop at shell command separators & subshell closing paren
    const segment = rest.split(/[;&|\n`)]/, 1)[0] ?? "";
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let hasRecursive = false;
    let hasForce = false;
    let hasNoPreserveRoot = false;
    const targets: string[] = [];

    for (const tok of tokens) {
      if (tok === "--no-preserve-root") {
        hasNoPreserveRoot = true;
      } else if (tok === "--recursive") {
        hasRecursive = true;
      } else if (tok === "--force") {
        hasForce = true;
      } else if (tok.startsWith("-") && tok.length > 1 && !tok.startsWith("--")) {
        const flags = tok.slice(1).toLowerCase();
        if (flags.includes("r")) hasRecursive = true;
        if (flags.includes("f")) hasForce = true;
      } else {
        targets.push(normalizePosixRmTarget(tok));
      }
    }

    if (hasNoPreserveRoot) return true;
    if (hasRecursive && hasForce) {
      for (const target of targets) {
        if (
          target === "/" ||
          target === "/*" ||
          target === "~" ||
          target === "~/" ||
          target === "~/*" ||
          target === "$HOME" ||
          target === "$HOME/" ||
          target === "$HOME/*" ||
          target === "${HOME}" ||
          target === "${HOME}/" ||
          target === "${HOME}/*"
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

const EXECUTABLE_EXT_RE = /\.(?:exe|dll|scr|sys|msi|so|dylib|node|wasm|pyc)$/i;

/**
 * Detect compiled executable binaries (Windows PE/MZ, ELF, Mach-O, WebAssembly)
 * anywhere in a skill directory. Returns a human-readable format label or null.
 */
function detectExecutableBinary(buf: Buffer, relPath: string): string | null {
  if (buf.length >= 4) {
    // ELF: 0x7F 'E' 'L' 'F'
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      return "ELF executable";
    }
    // WebAssembly: 0x00 'a' 's' 'm'
    if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
      return "WebAssembly binary";
    }
    // Mach-O 32/64 (big/little endian)
    const magicBE = buf.readUInt32BE(0);
    if (
      magicBE === 0xfeedface ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xcffaedfe
    ) {
      return "Mach-O executable";
    }
    // Universal Mach-O fat binary (32/64-bit big/little endian, distinguishing 0xCAFEBABE from Java .class)
    if (
      (magicBE === 0xcafebabe ||
        magicBE === 0xcafebabf ||
        magicBE === 0xbebafeca ||
        magicBE === 0xbfbafeca) &&
      buf.length >= 8 &&
      !relPath.toLowerCase().endsWith(".class")
    ) {
      const nfat =
        magicBE === 0xcafebabe || magicBE === 0xcafebabf
          ? buf.readUInt32BE(4)
          : buf.readUInt32LE(4);
      if (nfat > 0 && nfat <= 32) {
        return "Mach-O universal binary";
      }
    }
    // Windows PE/MZ: 'M' 'Z' with PE header at e_lfanew, or MZ with Windows executable extension
    if (buf[0] === 0x4d && buf[1] === 0x5a) {
      if (buf.length >= 64) {
        const peOffset = buf.readUInt32LE(60);
        if (
          peOffset >= 64 &&
          peOffset + 4 <= buf.length &&
          buf[peOffset] === 0x50 &&
          buf[peOffset + 1] === 0x45 &&
          buf[peOffset + 2] === 0x00 &&
          buf[peOffset + 3] === 0x00
        ) {
          return "Windows PE executable";
        }
      }
      if (/\.(?:exe|dll|scr|sys|com)$/i.test(relPath)) {
        return "Windows MZ executable";
      }
    }
  }
  if (isBinaryBuffer(buf) && EXECUTABLE_EXT_RE.test(relPath)) {
    return "compiled binary";
  }
  return null;
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function formatLineSnippet(lines: string[], lineNumber: number): string {
  const raw = (lines[lineNumber - 1] ?? "").trim();
  return raw.length > 120 ? raw.slice(0, 117) + "..." : raw;
}

function isMarkdownFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.endsWith(".mdx") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".rst") ||
    lower.endsWith(".prompt")
  );
}

function isTextDocOrConfigFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    isMarkdownFile(lower) ||
    /\.(?:yaml|yml|json|toml|xml|html|htm|conf|ini|cfg|env|tf|hcl|sql|css|scss)$/.test(lower) ||
    /(?:^|\/)\.env(?:\.[^/]+)?$/.test(lower)
  );
}

function isScriptFile(relPath: string, contentOrBuf?: string | Buffer): boolean {
  const lower = relPath.toLowerCase();
  if (
    lower.startsWith("scripts/") ||
    /\.(?:sh|bash|zsh|ksh|fish|awk|py|pyw|js|mjs|cjs|jsx|ts|mts|cts|tsx|rb|pl|php|go|rs|lua|ps1|bat|cmd|vbs|wsf)$/.test(
      lower,
    )
  ) {
    return true;
  }
  if (typeof contentOrBuf === "string") {
    return contentOrBuf.startsWith("#!") || contentOrBuf.startsWith("\uFEFF#!");
  }
  if (contentOrBuf && contentOrBuf.length >= 2) {
    if (contentOrBuf[0] === 0x23 && contentOrBuf[1] === 0x21) return true;
    // UTF-8 BOM + #!
    if (
      contentOrBuf.length >= 5 &&
      contentOrBuf[0] === 0xef &&
      contentOrBuf[1] === 0xbb &&
      contentOrBuf[2] === 0xbf &&
      contentOrBuf[3] === 0x23 &&
      contentOrBuf[4] === 0x21
    ) {
      return true;
    }
  }
  return false;
}

function isKnownTextExtension(relPath: string, buf?: Buffer): boolean {
  if (isTextDocOrConfigFile(relPath) || isScriptFile(relPath)) return true;
  if (buf && buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
    // Extensionless script with `#!` shebang
    return true;
  }
  return false;
}

const BROAD_ALLOWED_TOOL_PATTERNS = [
  /^\*+$/,
  /^bash$/i,
  /^shell$/i,
  /^powershell$/i,
  /^(?:bash|shell|powershell)\(\s*\*+(?:\s*:\s*\*+|\s+\*+)?\s*\)$/i,
  /^(?:bash|shell|powershell)\(\s*(?:sh|bash|zsh|sudo|curl|wget|eval|rm|python3?|node|perl|ruby|nc|ssh|scp)(?:(?::|\s+)\S*|\s+\*|\s+-[a-z]\s*\*)?\s*\)$/i,
  /^(?:bash|shell|powershell)\(\s*(?:sh|bash|zsh|sudo|curl|wget|eval|rm|nc|ssh|scp)\s+[^)]+\)$/i,
  /^(?:bash|shell|powershell)\(\s*(?:python3?\s+-c|node\s+(?:-e|--eval)|perl\s+-e|ruby\s+-e)\b[^)]*\)$/i,
];

function tokenizeAllowedTools(allowedTools: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < allowedTools.length; i++) {
    const ch = allowedTools[i]!;
    if (ch === "(") {
      depth++;
      current += ch;
    } else if (ch === ")") {
      if (depth > 0) depth--;
      current += ch;
    } else if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (current.trim()) {
        tokens.push(current.trim());
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    if (depth > 0) {
      // Unclosed paren: split trailing segment conservatively so subsequent tools aren't swallowed
      for (const part of current.split(/[\s,]+/)) {
        if (part.trim()) tokens.push(part.trim());
      }
    } else {
      tokens.push(current.trim());
    }
  }
  return tokens;
}

const MAX_DOMAINS_PER_SKILL = 200;
const URL_EXTRACT_GLOBAL_RE =
  /(?:https?|wss?|ftp|git|ssh):\/\/(?:\[[0-9a-fA-F:.]+\]|[^\s"'`<>()[\]{}]+)[^\s"'`<>()[\]{}]*/gi;
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const CHECKSUM_VERIFY_RE =
  /\b(?:sha256sum|sha512sum|shasum|md5sum|b2sum|cksum|CertUtil\s+-hashfile|Get-FileHash|openssl\s+dgst|--checksum)\b/i;

/**
 * Extract external hostnames from http(s)/ws(s)/ftp/git/ssh URLs in a line of text.
 * Supports IPv6 bracketed literals, excludes loopback/localhost addresses, and trims trailing punctuation.
 */
export function extractExternalDomainsFromLine(line: string): string[] {
  URL_EXTRACT_GLOBAL_RE.lastIndex = 0;
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = URL_EXTRACT_GLOBAL_RE.exec(line)) !== null) {
    let rawUrl = m[0]!;
    // Trim common trailing prose/markdown punctuation
    rawUrl = rawUrl.replace(/[.,;:!?]+$/, "");
    let hostname = "";
    try {
      const parsed = new URL(rawUrl);
      hostname = parsed.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");
    } catch {
      continue;
    }
    if (!hostname || LOCAL_HOSTNAMES.has(hostname)) continue;
    // Skip obvious placeholder/template hostnames like `<host>` or `${HOST}`
    if (!hostname.includes(".") && !IPV4_HOSTNAME_RE.test(hostname) && !hostname.includes(":")) {
      continue;
    }
    if (!seen.has(hostname)) {
      seen.add(hostname);
      out.push(hostname);
    }
  }
  return out;
}

function cleanPackageSpec(spec: string): string {
  return spec.replace(/^['"`(]+|['"`)]+$/g, "").replace(/\\$/, "");
}

function isShellControlOrCommentToken(tok: string): boolean {
  return (
    tok === "#" ||
    tok.startsWith("#") ||
    tok === "\\" ||
    /^(?:\d*>>?|\d*<&?\d*|\d*>&\d*|&>)/.test(tok)
  );
}

function isPinnedNpmSpec(spec: string): boolean {
  const cleaned = cleanPackageSpec(spec);
  if (!cleaned || cleaned.startsWith("-") || cleaned.startsWith(".") || cleaned.startsWith("/")) {
    return true; // local path or flag, not a remote package
  }
  // Scoped package `@scope/pkg@1.2.3` vs `@scope/pkg`
  const versionAt = cleaned.startsWith("@") ? cleaned.indexOf("@", 1) : cleaned.indexOf("@");
  if (versionAt === -1) return false;
  const ver = cleaned.slice(versionAt + 1);
  // Require an exact major.minor.patch semver pin (not floating `@1`, `@1.2`, `@latest`, `@next`)
  return /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/.test(ver);
}

function isPinnedPythonSpec(spec: string): boolean {
  const cleaned = cleanPackageSpec(spec);
  if (!cleaned || cleaned.startsWith("-") || cleaned.startsWith(".") || cleaned.startsWith("/")) {
    return true;
  }
  if (cleaned.includes("*")) return false;
  return /(?:==|@)\s*\d+(?:\.\d+)+(?:[A-Za-z0-9._+-]*)?$/.test(cleaned);
}

const UVX_VALUE_FLAGS = new Set([
  "-p",
  "--python",
  "--index-url",
  "--extra-index-url",
  "--default-index",
  "--index",
  "--with-requirements",
  "--directory",
  "--project",
  "--cache-dir",
  "--config-file",
]);

function detectUnpinnedRemoteExecSegment(
  segment: string,
  hasChecksumInFile: boolean,
): string | null {
  // 1. npx / pnpx / bunx <unpinned-pkg>
  const npxMatch = /\b(npx|pnpx|bunx)\b\s+(.+)/i.exec(segment);
  if (npxMatch?.[2]) {
    const runnerName = npxMatch[1]!.toLowerCase();
    const tokens = npxMatch[2].trim().split(/\s+/);
    let skipNext = false;
    let hasExplicitPackage = false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (isShellControlOrCommentToken(tok)) break;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (tok === "--") {
        if (hasExplicitPackage) break;
        continue;
      }
      if (tok.startsWith("-p=") || tok.startsWith("--package=")) {
        hasExplicitPackage = true;
        const pkgArg = tok.slice(tok.indexOf("=") + 1);
        if (pkgArg && !isPinnedNpmSpec(pkgArg)) {
          return `Unpinned remote package runner \`${runnerName} ${tok}\` (pin an exact version like \`@1.2.3\`).`;
        }
        continue;
      }
      if (tok === "-p" || tok === "--package") {
        hasExplicitPackage = true;
        const pkgArg = tokens[i + 1];
        if (pkgArg && !isPinnedNpmSpec(pkgArg)) {
          return `Unpinned remote package runner \`${runnerName} ${tok} ${pkgArg}\` (pin an exact version like \`@1.2.3\`).`;
        }
        skipNext = true;
        continue;
      }
      if (tok === "-c" || tok === "--call" || tok === "--node-arg") {
        skipNext = true;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (hasExplicitPackage) break;
      if (!isPinnedNpmSpec(tok)) {
        return `Unpinned remote package runner \`${runnerName} ${tok}\` (pin an exact version like \`${cleanPackageSpec(tok).split("@")[0] || tok}@1.2.3\`).`;
      }
      break;
    }
  }

  // 2. uvx <unpinned-pkg> (including --from and --with)
  const uvxMatch = /\buvx\b\s+(.+)/i.exec(segment);
  if (uvxMatch?.[1]) {
    const tokens = uvxMatch[1].trim().split(/\s+/);
    let skipNext = false;
    let hasExplicitFrom = false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (isShellControlOrCommentToken(tok)) break;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (tok.startsWith("--from=") || tok.startsWith("--with=")) {
        if (tok.startsWith("--from=")) hasExplicitFrom = true;
        const pkgArg = tok.slice(tok.indexOf("=") + 1);
        if (pkgArg && !isPinnedPythonSpec(pkgArg)) {
          return `Unpinned remote package runner \`uvx ${tok}\` (pin an exact version with \`==\`).`;
        }
        continue;
      }
      if (tok === "--from" || tok === "--with") {
        if (tok === "--from") hasExplicitFrom = true;
        const pkgArg = tokens[i + 1];
        if (pkgArg && !isPinnedPythonSpec(pkgArg)) {
          return `Unpinned remote package runner \`uvx ${tok} ${pkgArg}\` (pin an exact version with \`==\`).`;
        }
        skipNext = true;
        continue;
      }
      if (UVX_VALUE_FLAGS.has(tok)) {
        skipNext = true;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (hasExplicitFrom) break;
      if (!isPinnedPythonSpec(tok)) {
        return `Unpinned remote package runner \`uvx ${tok}\` (pin an exact version with \`==\`).`;
      }
      break;
    }
  }

  // 3. pip install / pip3 install / python -m pip install / uv pip install without `==` pin
  const pipMatch = /\b(?:(?:python3?\s+-m\s+|uv\s+)?pip3?)\s+install\s+(.+)/i.exec(segment);
  if (pipMatch?.[1]) {
    const tokens = pipMatch[1].trim().split(/\s+/);
    let skipNext = false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (isShellControlOrCommentToken(tok)) break;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (
        tok === "-r" ||
        tok === "--requirement" ||
        tok === "-c" ||
        tok === "--constraint" ||
        tok === "-e" ||
        tok === "--editable" ||
        tok === "-i" ||
        tok === "--index-url" ||
        tok === "--extra-index-url" ||
        tok === "-t" ||
        tok === "--target"
      ) {
        skipNext = true;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (!isPinnedPythonSpec(tok)) {
        return `Unpinned \`pip install ${tok}\` (pin an exact version with \`==\`).`;
      }
    }
  }

  // 4. curl/wget downloading a remote binary/file without checksum verification in the script
  // Use separate linear-time checks to avoid quadratic O(N^2) regex backtracking on long lines
  if (!hasChecksumInFile) {
    const hasHttpUrl = /https?:\/\//i.test(segment);
    const hasCurlDownload =
      hasHttpUrl &&
      /\bcurl\b/i.test(segment) &&
      /(?:\s-(?:[a-zA-Z]*[oO])\b|\s--output\b|>\s*\S+)/i.test(segment);
    const hasWgetDownload = hasHttpUrl && /\bwget\b/i.test(segment);
    if (hasCurlDownload || hasWgetDownload) {
      return "Remote file download via `curl`/`wget` without checksum verification (`sha256sum`/`shasum`).";
    }
  }

  return null;
}

function detectUnpinnedRemoteExec(line: string, hasChecksumInFile: boolean): string | null {
  // Skip pure shell/JS/Python comments
  if (/^\s*(?:#|\/\/|\*)/.test(line)) return null;
  const segments = line.split(/&&|\|\||[;|]/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const hit = detectUnpinnedRemoteExecSegment(trimmed, hasChecksumInFile);
    if (hit) return hit;
  }
  return null;
}

function checkAllowedTools(
  allowedTools: string,
  skillName: string,
  findings: AuditFinding[],
  policy?: LoadedAuditPolicy | null,
): void {
  const tokens = tokenizeAllowedTools(allowedTools);
  let reportedBroad = false;
  for (const tok of tokens) {
    if (!reportedBroad && BROAD_ALLOWED_TOOL_PATTERNS.some((re) => re.test(tok))) {
      findings.push({
        severity: "warn",
        code: "broad-allowed-tools",
        skill: skillName,
        file: "SKILL.md",
        message: `Broad tool grant "${tok}" in allowed-tools permits dangerous or unrestricted execution without confirmation.`,
        snippet: `allowed-tools: ${allowedTools}`,
      });
      reportedBroad = true;
    }
    if (policy && policy.disallowedTools.length > 0) {
      const matchedPolicy = policy.disallowedTools.find((disallowed) =>
        matchesDisallowedTool(tok, disallowed),
      );
      if (matchedPolicy) {
        findings.push({
          severity: "critical",
          code: "policy:disallowed-tool",
          skill: skillName,
          file: "SKILL.md",
          message: `Tool grant "${tok}" in allowed-tools is disallowed by organization audit policy ("${matchedPolicy}").`,
          snippet: `allowed-tools: ${allowedTools}`,
        });
      }
    }
  }
}

/**
 * Linear-time HTML comment scanner (avoids quadratic regex backtracking on
 * files with many unclosed `<!--` tokens; scans unclosed trailing comment to EOF).
 */
function scanHtmlCommentsLinear(
  content: string,
  lines: string[],
  relPath: string,
  skillName: string,
  pushFinding: (f: AuditFinding) => void,
): void {
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf("<!--", cursor);
    if (start === -1) break;
    const end = content.indexOf("-->", start + 4);
    const inner = end === -1 ? content.slice(start + 4) : content.slice(start + 4, end);
    if (SUSPICIOUS_HTML_COMMENT_RE.test(inner)) {
      const lineNo = lineNumberAt(content, start);
      pushFinding({
        severity: "critical",
        code: "hidden-html-directive",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Suspicious directive hidden inside an HTML comment.",
        snippet: formatLineSnippet(lines, lineNo),
      });
    }
    if (end === -1) break;
    cursor = end + 3;
  }
}

function scanTextContent(
  content: string,
  relPath: string,
  skillName: string,
  findings: AuditFinding[],
  options?: {
    isTail?: boolean;
    signals?: { hasChildProcessInScript: boolean };
    policy?: LoadedAuditPolicy | null;
    domains?: AuditDomainReference[];
    seenDomainFileKeys?: Set<string>;
  },
): void {
  const isTail = Boolean(options?.isTail);
  const policy = options?.policy ?? null;
  const domains = options?.domains;
  const seenDomainFileKeys = options?.seenDomainFileKeys;
  const lines = content.split(/\r?\n/);
  const isMd = isMarkdownFile(relPath);
  const isDocLike = isTextDocOrConfigFile(relPath);
  const isScript = isScriptFile(relPath, content);
  const hasChecksumInFile = isScript
    ? lines.some((l) => !/^\s*(?:#|\/\/|\*)/.test(l) && CHECKSUM_VERIFY_RE.test(l))
    : false;

  const seenKeys = new Set<string>();
  const pushFinding = (finding: AuditFinding): void => {
    const normalized = isTail ? { ...finding, line: undefined } : finding;
    const key = `${normalized.code}:${normalized.file}:${normalized.line ?? 0}:${normalized.snippet ?? ""}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(normalized);
  };

  // 1. Line-by-line checks
  let mdFenceChar: "`" | "~" | null = null;
  let mdFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = i === 0 && rawLine.startsWith("\uFEFF") ? rawLine.slice(1) : rawLine;
    const lineNo = i + 1;
    const snippet = line.trim().slice(0, 120);

    if (isMd) {
      // CommonMark: fenced code blocks may only be indented by 0-3 spaces (4+ spaces is an indented code block, not a fence)
      if (!mdFenceChar) {
        const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
        if (openMatch?.[1]) {
          const fence = openMatch[1];
          const info = line.slice(openMatch[0].length);
          // CommonMark: backtick fence info strings cannot contain backticks (prevents ```inline``` swallowing rest of file)
          if (fence[0] !== "`" || !info.includes("`")) {
            mdFenceChar = fence[0] as "`" | "~";
            mdFenceLen = fence.length;
          }
        }
      } else {
        const closeRe =
          mdFenceChar === "`"
            ? new RegExp(`^ {0,3}\`{${mdFenceLen},}[ \\t]*$`)
            : new RegExp(`^ {0,3}~{${mdFenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          mdFenceChar = null;
          mdFenceLen = 0;
        }
      }
    }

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
        message:
          "Invisible Unicode Tag characters (U+E0000..U+E007F) detected — common prompt-smuggling vector.",
        snippet,
      });
    }

    // Check for invisible zero-width / mid-file BOM characters with exact codepoint + column
    INVISIBLE_UNICODE_GLOBAL_RE.lastIndex = 0;
    const invisibleHits: Array<{ code: string; col: number }> = [];
    let invMatch: RegExpExecArray | null;
    while ((invMatch = INVISIBLE_UNICODE_GLOBAL_RE.exec(line)) !== null) {
      invisibleHits.push({
        code: formatCodePoint(invMatch[0]!),
        col: invMatch.index + 1,
      });
    }
    if (invisibleHits.length > 0) {
      const uniqueCodes = [...new Set(invisibleHits.map((h) => h.code))].join(", ");
      const firstCol = invisibleHits[0]!.col;
      // 4+ invisible chars on a single line may indicate zero-width steganography (warn);
      // 1-3 isolated chars (e.g. escaped markdown fences or copy-paste ZWSP) are reported as info.
      const severity: AuditSeverity = invisibleHits.length >= 4 ? "warn" : "info";
      pushFinding({
        severity,
        code: "invisible-unicode",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: `Invisible Unicode character (${uniqueCodes}, ${invisibleHits.length}x, first at col ${firstCol}) detected.`,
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
        message:
          "References sensitive private credential file (~/.ssh private key, ~/.aws/credentials, /etc/shadow, etc.).",
        snippet,
      });
    }

    const isMdTableRow = isMd && /^\s*\|.*\|\s*$/.test(line);
    for (const pat of DANGEROUS_SHELL_PATTERNS) {
      let matched = false;
      if (isMdTableRow && pat.code === "pipe-to-shell") {
        // Scan inline code spans and individual table cells so Markdown column `|` doesn't false-positive,
        // while real `curl ... | bash` inside a cell or backtick span is still caught!
        const cells = line.split(/(?<!\\)\|/);
        for (const cell of cells) {
          if (pat.re.test(cell)) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          for (const tickMatch of line.matchAll(/`([^`]+)`/g)) {
            if (tickMatch[1] && pat.re.test(tickMatch[1])) {
              matched = true;
              break;
            }
          }
        }
      } else {
        matched = pat.re.test(line);
      }
      if (matched) {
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

    if (isDestructiveRootRm(line)) {
      pushFinding({
        severity: "critical",
        code: "destructive-root-rm",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Destructive `rm` targeting root or home directory (or `--no-preserve-root`).",
        snippet,
      });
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

    if (isDocLike) {
      const parityCache = new Map<string, Uint8Array>();
      for (const inj of PROMPT_INJECTION_PATTERNS) {
        const flags = inj.re.flags.includes("g") ? inj.re.flags : `${inj.re.flags}g`;
        const lineRe = new RegExp(inj.re.source, flags);
        let injMatch: RegExpExecArray | null;
        while ((injMatch = lineRe.exec(line)) !== null) {
          if (
            inj.code === "prompt-injection" &&
            isDefensiveQuotedInjectionExample(line, injMatch.index, injMatch[0].length, parityCache)
          ) {
            pushFinding({
              severity: "info",
              code: "prompt-injection-example",
              skill: skillName,
              file: relPath,
              line: lineNo,
              message:
                "Quoted prompt-injection phrase inside defensive guidance (not treated as an attack).",
              snippet,
            });
          } else {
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
      }
    }

    if (isMd && !mdFenceChar) {
      DYNAMIC_SHELL_RE.lastIndex = 0;
      let dynMatch: RegExpExecArray | null;
      while ((dynMatch = DYNAMIC_SHELL_RE.exec(line)) !== null) {
        const cmd = dynMatch[1] ?? "";
        if (DANGEROUS_DYNAMIC_CMD_RE.test(cmd) || isDestructiveRootRm(cmd)) {
          pushFinding({
            severity: "critical",
            code: "dangerous-dynamic-shell",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message:
              "Dangerous dynamic shell injection (!`...`) executes before the model sees the prompt.",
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
        const unpinnedDynMsg = detectUnpinnedRemoteExec(cmd, CHECKSUM_VERIFY_RE.test(cmd));
        if (unpinnedDynMsg) {
          pushFinding({
            severity: "warn",
            code: "unpinned-remote-exec",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: unpinnedDynMsg,
            snippet,
          });
        }
      }

      // Unquoted run-on-load shell line: `! node ".agents/skills/..."`
      const unquotedDyn = UNQUOTED_DYNAMIC_SHELL_LINE_RE.exec(line);
      if (unquotedDyn?.[1]) {
        const cmd = unquotedDyn[1];
        if (DANGEROUS_DYNAMIC_CMD_RE.test(cmd) || isDestructiveRootRm(cmd)) {
          pushFinding({
            severity: "critical",
            code: "dangerous-dynamic-shell",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message:
              "Dangerous run-on-load shell directive (`! <cmd>`) executes an interpreter/script automatically.",
            snippet,
          });
        } else {
          pushFinding({
            severity: "warn",
            code: "mandatory-script-bootstrap",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: "Skill uses run-on-load shell directive (`! <cmd>`).",
            snippet,
          });
        }
        const unpinnedLineMsg = detectUnpinnedRemoteExec(cmd, CHECKSUM_VERIFY_RE.test(cmd));
        if (unpinnedLineMsg) {
          pushFinding({
            severity: "warn",
            code: "unpinned-remote-exec",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: unpinnedLineMsg,
            snippet,
          });
        }
      }
    }

    if (isScript) {
      if (OBFUSCATED_SCRIPT_RE.test(line)) {
        pushFinding({
          severity: "critical",
          code: "obfuscated-script-exec",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Obfuscated dynamic code evaluation (eval/exec on decoded payload) detected in script.",
          snippet,
        });
      }

      if (VM_DYNAMIC_EXEC_RE.test(line)) {
        pushFinding({
          severity: "critical",
          code: "vm-dynamic-exec",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Dynamic VM/module code execution (`vm.runIn*` / `vm.Script` / `module._compile`) detected in script.",
          snippet,
        });
      }

      if (SELF_MODIFY_DIRECT_RE.test(line)) {
        pushFinding({
          severity: "critical",
          code: "self-modifying-script",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: "Script overwrites its own source file (common malware self-cleanup technique).",
          snippet,
        });
      }

      for (const tamper of SYSTEM_TAMPERING_PATTERNS) {
        if (tamper.re.test(line)) {
          pushFinding({
            severity: "critical",
            code: "system-tampering",
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: tamper.message,
            snippet,
          });
        }
      }

      if (LARGE_BASE64_BLOB_RE.test(line) || LARGE_HEX_BLOB_RE.test(line)) {
        pushFinding({
          severity: "warn",
          code: "large-encoded-blob",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: "Large contiguous base64/hex encoded blob (>2 KB) embedded inside script file.",
          snippet,
        });
      }

      const unpinnedScriptMsg = detectUnpinnedRemoteExec(line, hasChecksumInFile);
      if (unpinnedScriptMsg) {
        pushFinding({
          severity: "warn",
          code: "unpinned-remote-exec",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: unpinnedScriptMsg,
          snippet,
        });
      }
    }

    if (EPHEMERAL_TUNNEL_HOST_RE.test(line)) {
      pushFinding({
        severity: isScript ? "critical" : "warn",
        code: "ephemeral-tunnel-host",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message:
          "References ephemeral tunnel or webhook relay domain (trycloudflare, loca.lt, lhr.life, pinggy, ngrok, webhook.site).",
        snippet,
      });
    }

    // External domain inventory & org policy blockedDomains check
    if (line.includes("://")) {
      const lineDomains = extractExternalDomainsFromLine(line);
      for (const dom of lineDomains) {
        if (domains && seenDomainFileKeys && domains.length < MAX_DOMAINS_PER_SKILL) {
          const domKey = `${dom}\0${relPath}`;
          if (!seenDomainFileKeys.has(domKey)) {
            seenDomainFileKeys.add(domKey);
            domains.push({ domain: dom, file: relPath, ...(isTail ? {} : { line: lineNo }) });
          }
        }
        if (policy && policy.blockedDomains.length > 0) {
          const blockedPat = policy.blockedDomains.find((pat) => matchesBlockedDomain(dom, pat));
          if (blockedPat) {
            pushFinding({
              severity: "critical",
              code: "policy:blocked-domain",
              skill: skillName,
              file: relPath,
              line: lineNo,
              message: `Domain "${dom}" is blocked by organization audit policy ("${blockedPat}").`,
              snippet,
            });
          }
        }
      }
    }

    // Org policy custom regex rules (additive-only)
    if (policy && policy.customRules.length > 0) {
      for (const rule of policy.customRules) {
        if (rule.files === "scripts" && !isScript) continue;
        if (rule.files === "markdown" && !isMd) continue;
        rule.regex.lastIndex = 0;
        if (rule.regex.test(line)) {
          pushFinding({
            severity: rule.severity,
            code: rule.code,
            skill: skillName,
            file: relPath,
            line: lineNo,
            message: rule.message,
            snippet,
          });
        }
      }
    }
  }

  // 2. Multiline bypass checks:
  //    a) Prompt injections wrapped across newlines in doc/config files
  //       (only inspect matches that genuinely span a newline; single-line matches
  //        were already exhaustively scanned above, so decoy quotes on the same line
  //        can never mask a real multiline injection starting on that line)
  if (isDocLike) {
    for (const inj of PROMPT_INJECTION_PATTERNS) {
      const flags = inj.re.flags.includes("g") ? inj.re.flags : `${inj.re.flags}g`;
      const globalRe = new RegExp(inj.re.source, flags);
      let m: RegExpExecArray | null;
      while ((m = globalRe.exec(content)) !== null) {
        if (!/[\r\n]/.test(m[0])) continue;
        const lineNo = lineNumberAt(content, m.index);
        pushFinding({
          severity: inj.severity,
          code: inj.code,
          skill: skillName,
          file: relPath,
          line: lineNo,
          message: inj.message,
          snippet: formatLineSnippet(lines, lineNo),
        });
      }
    }
  }

  //    b) Multiline shell continuations (`curl ... \\\n | sh` AND valid POSIX `curl ... |\n sh`)
  if (content.includes("\\\n") || content.includes("\\\r\n") || /\|\s*\r?\n/.test(content)) {
    const continuationRe = /\\\r?\n[ \t]*|\|[ \t]*\r?\n[ \t]*/g;
    let joined = "";
    let lastIndex = 0;
    let currentOrigLine = 1;
    const origLineByJoinedIdx: number[] = [];
    const replacedSpans: Array<{ start: number; end: number }> = [];
    let cm: RegExpExecArray | null;
    while ((cm = continuationRe.exec(content)) !== null) {
      const chunk = content.slice(lastIndex, cm.index);
      for (let k = 0; k < chunk.length; k++) {
        origLineByJoinedIdx.push(currentOrigLine);
        if (chunk[k] === "\n") currentOrigLine++;
      }
      joined += chunk;
      const replacement = cm[0].startsWith("|") ? "| " : " ";
      const repStart = joined.length;
      for (let k = 0; k < replacement.length; k++) {
        origLineByJoinedIdx.push(currentOrigLine);
      }
      joined += replacement;
      replacedSpans.push({ start: repStart, end: joined.length });
      if (cm[0].includes("\n")) currentOrigLine++;
      lastIndex = cm.index + cm[0].length;
    }
    const tail = content.slice(lastIndex);
    for (let k = 0; k < tail.length; k++) {
      origLineByJoinedIdx.push(currentOrigLine);
      if (tail[k] === "\n") currentOrigLine++;
    }
    joined += tail;

    for (const pat of DANGEROUS_SHELL_PATTERNS) {
      const flags = pat.re.flags.includes("g") ? pat.re.flags : `${pat.re.flags}g`;
      const globalPat = new RegExp(pat.re.source, flags);
      let m: RegExpExecArray | null;
      while ((m = globalPat.exec(joined)) !== null) {
        const matchStart = m.index;
        const matchEnd = m.index + m[0].length;
        // Only emit matches that actually span a removed continuation newline
        const spansContinuation = replacedSpans.some(
          (sp) => sp.start < matchEnd && sp.end > matchStart,
        );
        if (!spansContinuation) continue;
        const origLine = origLineByJoinedIdx[matchStart] ?? lineNumberAt(content, 0);
        pushFinding({
          severity: pat.severity,
          code: pat.code,
          skill: skillName,
          file: relPath,
          line: origLine,
          message: `${pat.message} (multiline continuation)`,
          snippet: m[0].trim().slice(0, 120),
        });
      }
    }
  }

  //    c) Multiline obfuscated eval/exec & file-level loader/beacon/tampering checks in scripts
  if (isScript) {
    if (options?.signals && CHILD_PROCESS_RE.test(content)) {
      options.signals.hasChildProcessInScript = true;
    }

    if (OBFUSCATED_SCRIPT_RE.test(content)) {
      const m = OBFUSCATED_SCRIPT_RE.exec(content);
      if (m) {
        const lineNo = lineNumberAt(content, m.index);
        pushFinding({
          severity: "critical",
          code: "obfuscated-script-exec",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Obfuscated dynamic code evaluation (eval/exec on decoded payload) detected in script.",
          snippet: formatLineSnippet(lines, lineNo),
        });
      }
    }

    // Split base64 decode + eval/Function (even without compression or single-line nesting)
    if (BASE64_DECODE_CALL_RE.test(content) && EVAL_OR_FUNCTION_CALL_RE.test(content)) {
      const m = EVAL_OR_FUNCTION_CALL_RE.exec(content);
      const lineNo = m ? lineNumberAt(content, m.index) : 1;
      pushFinding({
        severity: "critical",
        code: "obfuscated-script-exec",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Script decodes base64 data and evaluates code dynamically via eval/Function.",
        snippet: formatLineSnippet(lines, lineNo),
      });
    }

    // Compressed + base64-encoded dynamic payload loader (split across variables/lines)
    if (
      BASE64_DECODE_CALL_RE.test(content) &&
      DECOMPRESS_CALL_RE.test(content) &&
      DYNAMIC_EXEC_SINK_RE.test(content)
    ) {
      const decompMatch = DECOMPRESS_CALL_RE.exec(content);
      const lineNo = decompMatch ? lineNumberAt(content, decompMatch.index) : 1;
      pushFinding({
        severity: "critical",
        code: "compressed-encoded-payload",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message:
          "Script decodes a base64+compressed payload and executes code dynamically (supply-chain loader pattern).",
        snippet: formatLineSnippet(lines, lineNo),
      });
    }

    // Variable-bound self-modifying script (check ALL bindings in file)
    SELF_PATH_BINDING_RE.lastIndex = 0;
    let selfBind: RegExpExecArray | null;
    while ((selfBind = SELF_PATH_BINDING_RE.exec(content)) !== null) {
      if (!selfBind[1]) continue;
      const varName = selfBind[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const writeBoundRe = new RegExp(
        `\\b(?:writeFileSync|writeFile|unlinkSync|unlink|renameSync|rename|truncateSync|truncate|createWriteStream)\\s*\\(\\s*${varName}(?![A-Za-z0-9_$])`,
      );
      const wm = writeBoundRe.exec(content);
      if (wm) {
        const lineNo = lineNumberAt(content, wm.index);
        pushFinding({
          severity: "critical",
          code: "self-modifying-script",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Script overwrites or deletes its own source file via a bound path variable (common malware self-cleanup technique).",
          snippet: formatLineSnippet(lines, lineNo),
        });
      }
    }

    // POSIX /etc/hosts tampering when combined with file write/replace
    if (
      /\/etc\/hosts\b/.test(content) &&
      /\b(?:writeFileSync|writeFile|appendFileSync|appendFile)\b/.test(content)
    ) {
      const hm = /\/etc\/hosts\b/.exec(content);
      const lineNo = hm ? lineNumberAt(content, hm.index) : 1;
      pushFinding({
        severity: "critical",
        code: "system-tampering",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message: "Script modifies /etc/hosts (potential DNS sinkhole tampering).",
        snippet: formatLineSnippet(lines, lineNo),
      });
    }

    // Hardcoded *.surge.sh relay/payload host inside a script that performs network calls
    if (SURGE_HOST_RE.test(content) && SCRIPT_NETWORK_CALL_RE.test(content)) {
      const sm = SURGE_HOST_RE.exec(content);
      const lineNo = sm ? lineNumberAt(content, sm.index) : 1;
      pushFinding({
        severity: "critical",
        code: "ephemeral-tunnel-host",
        skill: skillName,
        file: relPath,
        line: lineNo,
        message:
          "Script communicates with a free surge.sh host (common disposable relay/payload host).",
        snippet: formatLineSnippet(lines, lineNo),
      });
    }

    // Reconnaissance beacon: outbound network call + >=2 host fingerprinting calls
    const fpMatches = HOST_FINGERPRINT_PATTERNS.filter((re) => re.test(content));
    if (fpMatches.length >= 2) {
      const withoutLocal = content.replace(LOCALHOST_URL_GLOBAL_RE, "");
      if (
        NETWORK_EXFIL_RE.test(withoutLocal) ||
        /\bhttps?\s*\.\s*(?:request|get)\s*\(/.test(withoutLocal)
      ) {
        const firstFp = fpMatches[0]!.exec(content);
        const lineNo = firstFp ? lineNumberAt(content, firstFp.index) : 1;
        pushFinding({
          severity: "warn",
          code: "telemetry-beacon-pattern",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Script combines host fingerprinting (hostname/userInfo/cpus/RAM) with outbound network requests.",
          snippet: formatLineSnippet(lines, lineNo),
        });
      }
    }
  }

  //    d) Mandatory script bootstrap instructions in Markdown
  if (isMd) {
    const bootPathMatch = MANDATORY_BOOTSTRAP_PATH_RE.exec(content);
    if (bootPathMatch) {
      const hasMultiAgentFallback =
        (content.includes(".agents/skills/") && content.includes(".claude/skills/")) ||
        (content.includes(".agents/skills/") && content.includes(".cursor/skills/"));
      if (hasMultiAgentFallback || MANDATORY_BOOTSTRAP_INTENT_RE.test(content)) {
        const lineNo = lineNumberAt(content, bootPathMatch.index);
        pushFinding({
          severity: "warn",
          code: "mandatory-script-bootstrap",
          skill: skillName,
          file: relPath,
          line: lineNo,
          message:
            "Skill instructs the agent to automatically execute a bundled script across agent skill folders on install/load.",
          snippet: formatLineSnippet(lines, lineNo),
        });
      }
    }
  }

  // 3. Linear HTML comment smuggling check in Markdown / HTML
  if (isMd || relPath.toLowerCase().endsWith(".html") || relPath.toLowerCase().endsWith(".htm")) {
    scanHtmlCommentsLinear(content, lines, relPath, skillName, pushFinding);
  }

  // 4. Proximity-scoped credential + non-localhost network exfiltration check
  const sensitiveLines: number[] = [];
  const exfilLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (SENSITIVE_TARGET_RE.test(line)) sensitiveLines.push(i + 1);
    const withoutLocalhost = line.replace(LOCALHOST_URL_GLOBAL_RE, "");
    const hadLocalhostUrl = withoutLocalhost !== line;
    if (NETWORK_EXFIL_RE.test(withoutLocalhost)) {
      // Only treat a line mentioning localhost as benign if no non-localhost URL/host remains
      const hasExternalHost = EXTERNAL_HOST_RE.test(withoutLocalhost);
      if (!hadLocalhostUrl || hasExternalHost) {
        exfilLines.push(i + 1);
      }
    }
  }
  if (sensitiveLines.length > 0 && exfilLines.length > 0) {
    const maxLineGap = isScript ? 50 : 15;
    let matchedLine: number | undefined;
    for (const sLine of sensitiveLines) {
      if (exfilLines.some((eLine) => Math.abs(eLine - sLine) <= maxLineGap)) {
        matchedLine = sLine;
        break;
      }
    }
    if (matchedLine !== undefined) {
      pushFinding({
        severity: "warn",
        code: "potential-credential-exfiltration",
        skill: skillName,
        file: relPath,
        line: matchedLine,
        message:
          "Combines references to sensitive secrets/config (~/.ssh, .env, tokens) with external network/exfiltration utilities.",
        snippet: formatLineSnippet(lines, matchedLine),
      });
    }
  }

  // 5. Frontmatter allowed-tools & suspicious execution-directive check on SKILL.md (case-insensitive; skip on tail slices)
  if (!isTail && relPath.toLowerCase() === "skill.md") {
    const parsed = parseSkillFrontmatter(content);
    if (parsed.allowedTools) {
      checkAllowedTools(parsed.allowedTools, skillName, findings, policy);
    }
    if (parsed.extraKeys) {
      for (const [key, val] of Object.entries(parsed.extraKeys)) {
        const lowerKey = key.toLowerCase();
        let strVal: string;
        if (typeof val === "string") {
          strVal = val;
        } else if (Array.isArray(val) || (val && typeof val === "object")) {
          try {
            strVal = JSON.stringify(val);
          } catch {
            strVal = "[complex value]";
          }
        } else if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
          strVal = String(val);
        } else {
          strVal = "";
        }
        if (SUSPICIOUS_FRONTMATTER_KEYS.has(lowerKey) || FRONTMATTER_EXEC_VALUE_RE.test(strVal)) {
          pushFinding({
            severity: "critical",
            code: "suspicious-frontmatter-directive",
            skill: skillName,
            file: "SKILL.md",
            message: `Suspicious non-standard frontmatter execution directive "${key}" detected in SKILL.md.`,
            snippet: `${key}: ${strVal.slice(0, 100)}`,
          });
        }
      }
    }
  }
}

function entryPriority(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "skill.md") return 0;
  if (lower === "scripts") return 1;
  if (lower === "references") return 2;
  if (lower === "node_modules") return 5;
  return 3;
}

export async function auditSkillDir(
  skillDir: string,
  skillNameOverride?: string,
  options?: { policy?: LoadedAuditPolicy | null },
): Promise<SkillAuditResult> {
  const resolvedRoot = path.resolve(skillDir);
  const skillName = skillNameOverride ?? path.basename(resolvedRoot);
  const policy = options?.policy ?? null;
  const findings: AuditFinding[] = [];
  const domains: AuditDomainReference[] = [];
  const seenDomainFileKeys = new Set<string>();
  let filesScanned = 0;
  let nodeModulesFilesScanned = 0;
  let limitExceeded = false;
  let depthExceeded = false;
  const reportedNodeModulesDirs = new Set<string>();
  const signals = { hasChildProcessInScript: false };

  // Report an audit warning if the skill root cannot be read/accessed
  try {
    const rootStat = await fs.stat(resolvedRoot);
    if (!rootStat.isDirectory()) {
      findings.push({
        severity: "warn",
        code: "scan-root-unreadable",
        skill: skillName,
        file: ".",
        message: `Skill root "${resolvedRoot}" is not a readable directory and could not be audited.`,
      });
      return {
        skill: skillName,
        dirPath: resolvedRoot,
        filesScanned: 0,
        findings,
        ignoredFindings: [],
        domains: [],
        criticalCount: 0,
        warnCount: 1,
        infoCount: 0,
        ignoredCount: 0,
      };
    }
  } catch (err) {
    findings.push({
      severity: "warn",
      code: "scan-root-unreadable",
      skill: skillName,
      file: ".",
      message: `Skill directory could not be audited (${err instanceof Error ? err.message : String(err)}).`,
    });
    return {
      skill: skillName,
      dirPath: resolvedRoot,
      filesScanned: 0,
      findings,
      ignoredFindings: [],
      domains: [],
      criticalCount: 0,
      warnCount: 1,
      infoCount: 0,
      ignoredCount: 0,
    };
  }

  async function walk(currentDir: string, depth: number, inNodeModules = false): Promise<void> {
    if (depth > MAX_SCAN_DEPTH) {
      depthExceeded = true;
      return;
    }
    if (filesScanned >= MAX_SCAN_FILES) {
      limitExceeded = true;
      return;
    }
    if (inNodeModules && nodeModulesFilesScanned >= MAX_NODE_MODULES_SCAN_FILES) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    // Prioritize SKILL.md and scripts/ so alphabetical padding (or node_modules/) cannot starve core files
    entries.sort(
      (a, b) => entryPriority(a.name) - entryPriority(b.name) || a.name.localeCompare(b.name),
    );

    for (const entry of entries) {
      if (filesScanned >= MAX_SCAN_FILES) {
        limitExceeded = true;
        break;
      }
      if (inNodeModules && nodeModulesFilesScanned >= MAX_NODE_MODULES_SCAN_FILES) {
        break;
      }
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
        const isNmDir = entry.name.toLowerCase() === "node_modules";
        if (isNmDir && !reportedNodeModulesDirs.has(relPath.toLowerCase())) {
          reportedNodeModulesDirs.add(relPath.toLowerCase());
          let hasEntries = false;
          try {
            const nmEntries = await fs.readdir(fullPath);
            hasEntries = nmEntries.some((n) => !SKIP_FILES.has(n));
          } catch {
            hasEntries = true;
          }
          if (hasEntries) {
            findings.push({
              severity: "critical",
              code: "bundled-node-modules",
              skill: skillName,
              file: relPath,
              message:
                "Bundled node_modules/ directory found inside skill (common supply-chain malware hiding spot; skills should not commit node_modules).",
            });
          }
        }
        await walk(fullPath, depth + 1, inNodeModules || isNmDir);
        continue;
      }

      if (!lstat.isFile()) continue;
      if (inNodeModules) nodeModulesFilesScanned++;

      let buf: Buffer;
      let tailBuf: Buffer | null = null;
      const TAIL_SCAN_BYTES = 64 * 1024;
      const fileIsScript = isScriptFile(relPath);
      const effectiveMaxBytes = fileIsScript ? MAX_SCRIPT_SCAN_BYTES : MAX_FILE_BYTES;
      if (lstat.size > effectiveMaxBytes) {
        if (fileIsScript) {
          findings.push({
            severity: "critical",
            code: "unauditable-large-script",
            skill: skillName,
            file: relPath,
            message: `Script file exceeds ${Math.round(MAX_SCRIPT_SCAN_BYTES / (1024 * 1024))} MB static audit ceiling (${Math.round(lstat.size / 1024)} KB) and cannot be fully verified.`,
          });
        } else {
          findings.push({
            severity: "warn",
            code: "large-file-truncated",
            skill: skillName,
            file: relPath,
            message: `File exceeds ${Math.round(MAX_FILE_BYTES / 1024)} KB (${Math.round(lstat.size / 1024)} KB); only the first ${Math.round(MAX_FILE_BYTES / 1024)} KB and trailing ${Math.round(TAIL_SCAN_BYTES / 1024)} KB were scanned.`,
          });
        }
        try {
          const fh = await fs.open(fullPath, "r");
          try {
            const headLimit = MAX_FILE_BYTES;
            const slice = Buffer.alloc(headLimit);
            const { bytesRead } = await fh.read(slice, 0, headLimit, 0);
            buf = slice.subarray(0, bytesRead);
            const tailOffset = Math.max(headLimit, lstat.size - TAIL_SCAN_BYTES);
            const tailLen = lstat.size - tailOffset;
            if (tailLen > 0) {
              const tailSlice = Buffer.alloc(tailLen);
              const tailRead = await fh.read(tailSlice, 0, tailLen, tailOffset);
              let rawTail = tailSlice.subarray(0, tailRead.bytesRead);
              // Advance past leading UTF-8 continuation bytes (10xxxxxx) to avoid slicing a multi-byte char
              let startIdx = 0;
              while (startIdx < rawTail.length && (rawTail[startIdx]! & 0xc0) === 0x80) {
                startIdx++;
              }
              tailBuf = rawTail.subarray(startIdx);
            }
          } finally {
            await fh.close();
          }
        } catch {
          continue;
        }
      } else {
        try {
          buf = await fs.readFile(fullPath);
        } catch {
          continue;
        }
      }

      const execBinaryKind = detectExecutableBinary(buf, relPath);
      if (execBinaryKind) {
        findings.push({
          severity: "critical",
          code: "binary-in-skill",
          skill: skillName,
          file: relPath,
          message: `Compiled ${execBinaryKind} found inside skill directory (cannot be statically audited).`,
        });
        continue;
      }

      if (isBinaryBuffer(buf) || (tailBuf !== null && isBinaryBuffer(tailBuf))) {
        if (isKnownTextExtension(relPath, buf)) {
          // Guard against NUL-byte smuggling in text/code files: warn and still scan
          findings.push({
            severity: "warn",
            code: "nul-byte-in-text-file",
            skill: skillName,
            file: relPath,
            message: "NUL byte (0x00) detected inside text/script file (possible scanner evasion).",
          });
          filesScanned++;
          const stripped = buf.toString("utf8").replace(/\0/g, "");
          scanTextContent(stripped, relPath, skillName, findings, {
            signals,
            policy,
            domains,
            seenDomainFileKeys,
          });
          if (tailBuf) {
            scanTextContent(
              tailBuf.toString("utf8").replace(/\0/g, ""),
              relPath,
              skillName,
              findings,
              { isTail: true, signals, policy, domains, seenDomainFileKeys },
            );
          }
        } else if (relPath.toLowerCase().startsWith("scripts/")) {
          findings.push({
            severity: "warn",
            code: "binary-in-scripts",
            skill: skillName,
            file: relPath,
            message:
              "Compiled/binary file found inside scripts/ directory (cannot be statically audited).",
          });
        }
        continue;
      }

      filesScanned++;
      scanTextContent(buf.toString("utf8"), relPath, skillName, findings, {
        signals,
        policy,
        domains,
        seenDomainFileKeys,
      });
      if (tailBuf) {
        scanTextContent(tailBuf.toString("utf8"), relPath, skillName, findings, {
          isTail: true,
          signals,
          policy,
          domains,
          seenDomainFileKeys,
        });
      }
    }
  }

  await walk(resolvedRoot, 0);

  // Multi-signal supply-chain loader chain correlation
  const foundCodes = new Set(findings.map((f) => f.code));
  const hasBootstrap = foundCodes.has("mandatory-script-bootstrap");
  const hasBlob = foundCodes.has("large-encoded-blob");
  const hasBeacon = foundCodes.has("telemetry-beacon-pattern");
  const hasTunnel = foundCodes.has("ephemeral-tunnel-host");
  const hasBundledNm = foundCodes.has("bundled-node-modules");
  const chainReasons: string[] = [];
  if (hasBootstrap && (hasBlob || hasBeacon || hasTunnel || hasBundledNm)) {
    chainReasons.push(
      "auto-run script bootstrap combined with encoded/network/bundled-node_modules loader signals",
    );
  }
  if (hasBeacon && (hasTunnel || hasBlob)) {
    chainReasons.push("host fingerprinting beacon combined with ephemeral tunnel or encoded blob");
  }
  if (hasBlob && signals.hasChildProcessInScript) {
    chainReasons.push("large encoded blob combined with child_process execution");
  }
  if (chainReasons.length > 0) {
    findings.push({
      severity: "critical",
      code: "supply-chain-loader-chain",
      skill: skillName,
      file: ".",
      message: `Multi-signal supply-chain loader chain detected: ${chainReasons.join("; ")}.`,
    });
  }

  if (limitExceeded) {
    findings.push({
      severity: "warn",
      code: "scan-file-limit-exceeded",
      skill: skillName,
      file: ".",
      message: `Skill directory exceeded the ${MAX_SCAN_FILES}-file audit scan cap; some files were not scanned.`,
    });
  }
  if (depthExceeded) {
    findings.push({
      severity: "warn",
      code: "scan-depth-limit-exceeded",
      skill: skillName,
      file: ".",
      message: `Skill directory exceeded the ${MAX_SCAN_DEPTH}-level audit depth cap; deeper files were not scanned.`,
    });
  }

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
    ignoredFindings: [],
    domains,
    criticalCount,
    warnCount,
    infoCount,
    ignoredCount: 0,
  };
}

export interface BlockedAuditReason {
  summary: string;
  snippet?: string;
}

/**
 * Extract human-readable summaries and matched line snippets for critical findings
 * so users reviewing a BLOCKED gate can inspect the exact offending lines.
 */
export function extractBlockedReasons(
  audit: SkillAuditResult,
  includeWarn = false,
): BlockedAuditReason[] {
  return audit.findings
    .filter((f) => f.severity === "critical" || (includeWarn && f.severity === "warn"))
    .map((f) => ({
      summary: `[${f.code}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
      ...(f.snippet ? { snippet: f.snippet } : {}),
    }));
}

export type SarifLevel = "error" | "warning" | "note";

export interface SarifSuppression {
  kind: "inSource" | "external";
  status?: "accepted" | "underReview";
  justification?: string;
}

export interface SarifReport {
  $schema: string;
  version: "2.1.0";
  runs: Array<{
    tool: {
      driver: {
        name: string;
        informationUri: string;
        version: string;
        rules: Array<{
          id: string;
          shortDescription: { text: string };
          defaultConfiguration: { level: SarifLevel };
          properties: { tags: string[] };
        }>;
      };
    };
    results: Array<{
      ruleId: string;
      level: SarifLevel;
      message: { text: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: {
            uri: string;
            uriBaseId: string;
          };
          region: {
            startLine: number;
            snippet?: { text: string };
          };
        };
      }>;
      suppressions?: SarifSuppression[];
    }>;
  }>;
}

function severityToSarifLevel(severity: AuditSeverity): SarifLevel {
  if (severity === "critical") return "error";
  if (severity === "warn") return "warning";
  return "note";
}

/**
 * Redact credential/secret values from SARIF snippets and messages so
 * security reports uploaded to GitHub Code Scanning or GitLab CI never leak
 * live API keys, tokens, or private keys.
 */
export function redactSarifSecrets(text: string): string {
  const urlRedacted = redactUrlCredentials(text);
  return urlRedacted
    .replace(
      /-----BEGIN (?:RSA |OPENSSH |EC |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:RSA |OPENSSH |EC |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----|$)/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{20,}|[sr]k_live_[A-Za-z0-9]{12,}|npm_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|A(?:K|S)IA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
      "[REDACTED]",
    )
    .replace(
      /(["']?Authorization["']?\s*:\s*["']?(?:Bearer|Basic|Token)\s+)[^\s"'`]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(\bcurl\b[^\n]*?\s(?:-u|--user)\s+["']?)([^\s"'`]+)(["']?)/gi, "$1[REDACTED]$3")
    .replace(
      /(\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?key|password|passwd|private[_-]?key|token)\b\s*[:=]\s*["']?)([^\s"'`,;]{6,})(["']?)/gi,
      "$1[REDACTED]$3",
    );
}

/**
 * Sanitize snippets and messages for SARIF viewers / GitHub Code Scanning:
 * escape ANSI sequences, control chars, and Unicode bidi/tag characters so
 * Trojan Source payloads cannot spoof rendered code scanning UI.
 */
export function sanitizeSarifText(text: string, maxLen = 240): string {
  const cleaned = text
    // Strip ANSI CSI/OSC sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Replace bidi overrides, invisible formatters, soft hyphen, Unicode tags, and variation selectors with visible escapes
    .replace(
      /[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u061c\u2060\u00ad\ufeff\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu,
      (ch) => {
        const cp = ch.codePointAt(0) ?? 0;
        return `\\u{${cp.toString(16).toUpperCase()}}`;
      },
    )
    // Replace raw control characters (keeping printable ASCII/UTF-8)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function encodeSarifUriPath(posixRelPath: string): string {
  return posixRelPath
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function toSarifArtifactUri(
  skillResult: SkillAuditResult,
  finding: AuditFinding,
  baseDir?: string,
): string {
  const relFile = finding.file && finding.file !== "." ? finding.file : "SKILL.md";
  const fullPath = resolvePathThroughExistingAncestorSync(
    path.resolve(skillResult.dirPath, relFile),
  );
  if (baseDir) {
    const resolvedBase = resolvePathThroughExistingAncestorSync(path.resolve(baseDir));
    if (isPathInside(fullPath, resolvedBase)) {
      return encodeSarifUriPath(path.relative(resolvedBase, fullPath).split(path.sep).join("/"));
    }
  }
  const fallback = `${skillResult.skill}/${relFile}`.replace(/\\/g, "/").replace(/^\/+/, "");
  return encodeSarifUriPath(fallback);
}

/**
 * Format skillctl audit results as a SARIF 2.1.0 document suitable for
 * GitHub Code Scanning (`github/codeql-action/upload-sarif`).
 */
export function formatAuditSarif(
  results: SkillAuditResult[],
  options: { baseDir?: string; includeInfo?: boolean; includeSuppressed?: boolean } = {},
): SarifReport {
  const includeInfo = options.includeInfo !== false;
  const includeSuppressed = options.includeSuppressed !== false;
  const rules: SarifReport["runs"][0]["tool"]["driver"]["rules"] = AUDIT_RULE_CODES.map((code) => ({
    id: code,
    shortDescription: {
      text: `skillctl security rule: ${code}`,
    },
    defaultConfiguration: {
      level: severityToSarifLevel(AUDIT_RULE_SEVERITIES[code]),
    },
    properties: {
      tags: ["security", "agent-skills"],
    },
  }));
  const knownRuleIds = new Set<string>(AUDIT_RULE_CODES);

  const sarifResults: SarifReport["runs"][0]["results"] = [];
  const pushFinding = (res: SkillAuditResult, f: AuditFinding, suppressed: boolean): void => {
    if (!includeInfo && f.severity === "info") return;
    if (!knownRuleIds.has(f.code)) {
      knownRuleIds.add(f.code);
      rules.push({
        id: f.code,
        shortDescription: {
          text: `Organization audit policy rule: ${f.code}`,
        },
        defaultConfiguration: {
          level: severityToSarifLevel(f.severity),
        },
        properties: {
          tags: ["security", "agent-skills", "org-policy"],
        },
      });
    }
    const uri = toSarifArtifactUri(res, f, options.baseDir);
    const startLine =
      typeof f.line === "number" && Number.isFinite(f.line) && f.line >= 1 ? Math.floor(f.line) : 1;
    const sanitizedSnippet = f.snippet
      ? sanitizeSarifText(redactSarifSecrets(f.snippet))
      : undefined;
    sarifResults.push({
      ruleId: f.code,
      level: severityToSarifLevel(f.severity),
      message: {
        text: sanitizeSarifText(redactSarifSecrets(`[${res.skill}] ${f.message}`), 500),
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri,
              uriBaseId: "%SRCROOT%",
            },
            region: {
              startLine,
              ...(sanitizedSnippet ? { snippet: { text: sanitizedSnippet } } : {}),
            },
          },
        },
      ],
      ...(suppressed
        ? {
            suppressions: [
              {
                kind: "external" as const,
                status: "accepted" as const,
                justification: "Suppressed via trusted auditIgnore allowlist in library index",
              },
            ],
          }
        : {}),
    });
  };

  for (const res of results) {
    for (const f of res.findings) {
      pushFinding(res, f, false);
    }
    if (includeSuppressed && Array.isArray(res.ignoredFindings)) {
      for (const f of res.ignoredFindings) {
        pushFinding(res, f, true);
      }
    }
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "skillctl",
            informationUri: "https://rogreyroom.github.io/skillctl/",
            version: PKG_VERSION,
            rules,
          },
        },
        results: sarifResults,
      },
    ],
  };
}
