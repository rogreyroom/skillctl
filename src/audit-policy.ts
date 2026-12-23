import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import YAML from "yaml";
import type { AuditSeverity } from "./audit.js";
import { validateSafeRegexPattern } from "./evals.js";

export const AUDIT_POLICY_FILENAMES = [".skillctl-audit.yaml", ".skillctl-audit.yml"] as const;
const MAX_POLICY_BYTES = 256 * 1024;
const MAX_BLOCKED_DOMAINS = 500;
const MAX_DISALLOWED_TOOLS = 100;
const MAX_CUSTOM_RULES = 50;
const CUSTOM_RULE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DOMAIN_PATTERN_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const RESERVED_CUSTOM_RULE_IDS = new Set(["blocked-domain", "disallowed-tool"]);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "version",
  "blockedDomains",
  "disallowedTools",
  "customRules",
]);
const ALLOWED_CUSTOM_RULE_KEYS = new Set(["id", "severity", "pattern", "message", "files"]);

const FORBIDDEN_WEAKENING_KEYS = new Set([
  "ignore",
  "auditignore",
  "disable",
  "disablerules",
  "disabledrules",
  "allowrules",
  "allowlist",
  "suppress",
  "overrideseverity",
  "downgrade",
  "skiprules",
]);

export type AuditPolicyFileScope = "all" | "scripts" | "markdown";

export interface AuditPolicyCustomRule {
  id: string;
  code: `policy:${string}`;
  severity: AuditSeverity;
  pattern: string;
  regex: RegExp;
  message: string;
  files: AuditPolicyFileScope;
}

export interface LoadedAuditPolicy {
  filePath: string;
  blockedDomains: string[];
  disallowedTools: string[];
  customRules: AuditPolicyCustomRule[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function normalizeDomainOrIp(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

/**
 * Check whether an extracted hostname (or IPv4/IPv6 literal) matches a blocked-domain entry.
 * Supports exact hostnames (`pastebin.com`), IPv4/IPv6 literals (`2001:db8::1`), and
 * wildcard subdomains (`*.evil.example`, matching both `sub.evil.example` and `evil.example`).
 */
export function matchesBlockedDomain(domain: string, pattern: string): boolean {
  const normDomain = normalizeDomainOrIp(domain);
  const normPattern = normalizeDomainOrIp(pattern);
  if (!normDomain || !normPattern) return false;
  if (normPattern.startsWith("*.")) {
    const suffix = normPattern.slice(2);
    return normDomain === suffix || normDomain.endsWith(`.${suffix}`);
  }
  return normDomain === normPattern;
}

function normalizeToolToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+/g, " ");
}

function splitToolExpr(normalized: string): { base: string; arg: string | null } {
  const openIdx = normalized.indexOf("(");
  if (openIdx === -1 || !normalized.endsWith(")")) {
    return { base: normalized, arg: null };
  }
  return {
    base: normalized.slice(0, openIdx).trim(),
    arg: normalized.slice(openIdx + 1, -1).trim(),
  };
}

/**
 * Check whether a single `allowed-tools` token matches a policy `disallowedTools` entry.
 * Handles exact match, bare tool match (`Bash` blocks `Bash(...)`), broader grants
 * (`*`, `Bash`, `Bash(*)`, `Bash(*:*)` violate narrower `Bash(rm:*)` bans), and
 * `:*)` / ` *)` wildcard prefixes with proper delimiter boundaries.
 */
export function matchesDisallowedTool(toolToken: string, disallowedPattern: string): boolean {
  const tok = normalizeToolToken(toolToken);
  const pat = normalizeToolToken(disallowedPattern);
  if (!tok || !pat) return false;
  if (tok === pat) return true;
  // Unrestricted wildcard grant (`*`) violates any disallowed tool rule
  if (tok === "*") return true;

  const tokParts = splitToolExpr(tok);
  const patParts = splitToolExpr(pat);

  if (tokParts.base !== patParts.base) {
    return false;
  }

  // Policy bans the entire tool (e.g. `Bash` or `WebFetch`): blocks `Bash(...)` too
  if (patParts.arg === null || patParts.arg === "*" || patParts.arg === "*:*") {
    return true;
  }

  // Skill grants the entire tool unrestricted (`Bash`, `Bash(*)`, `Bash(*:*)`):
  // violates any narrower `Bash(<subcommand>)` disallow rule!
  if (tokParts.arg === null || tokParts.arg === "*" || tokParts.arg === "*:*") {
    return true;
  }

  // Wildcard prefix inside parens: `Bash(rm:*)` or `Bash(rm *)`
  if (patParts.arg.endsWith(":*") || patParts.arg.endsWith(" *")) {
    const prefix = patParts.arg.slice(0, -2).trim();
    if (!prefix) return true;
    if (tokParts.arg === prefix) return true;
    if (tokParts.arg.startsWith(prefix)) {
      const boundaryChar = tokParts.arg[prefix.length];
      if (boundaryChar === ":" || boundaryChar === " " || boundaryChar === "\t") {
        return true;
      }
    }
  }

  return false;
}

export async function loadAuditPolicy(filePath: string): Promise<LoadedAuditPolicy> {
  const resolved = path.resolve(filePath);
  const st = await fs.lstat(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to load symlinked audit policy file: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`Audit policy path is not a regular file: ${resolved}`);
  }
  if (st.size > MAX_POLICY_BYTES) {
    throw new Error(
      `Audit policy file exceeds ${Math.round(MAX_POLICY_BYTES / 1024)} KB limit: ${resolved}`,
    );
  }

  const raw = await fs.readFile(resolved, "utf8");
  let parsed: unknown;
  try {
    const doc = YAML.parseDocument(raw, { strict: true, uniqueKeys: true });
    if (doc.errors.length > 0) {
      throw new Error(doc.errors[0]!.message.split("\n")[0]);
    }
    parsed = doc.toJS();
  } catch (err) {
    throw new Error(
      `Invalid YAML in audit policy "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed === null || parsed === undefined) {
    return { filePath: resolved, blockedDomains: [], disallowedTools: [], customRules: [] };
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid audit policy "${resolved}": expected a YAML mapping at root.`);
  }

  // Enforce additive-only invariant & reject unknown top-level keys (prevents silent fail-open on typos)
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_WEAKENING_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `Audit policy "${resolved}" contains forbidden key "${key}". Org audit policies are additive-only and cannot disable or weaken built-in rules.`,
      );
    }
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(
        `Audit policy "${resolved}" contains unknown key "${key}". Allowed keys: ${[...ALLOWED_TOP_LEVEL_KEYS].join(", ")}.`,
      );
    }
  }

  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error(
      `Unsupported audit policy version (${JSON.stringify(parsed.version)}) in "${resolved}" (expected 1).`,
    );
  }

  // blockedDomains
  const blockedDomains: string[] = [];
  if (parsed.blockedDomains !== undefined) {
    if (!Array.isArray(parsed.blockedDomains)) {
      throw new Error(`Invalid audit policy "${resolved}": "blockedDomains" must be an array.`);
    }
    if (parsed.blockedDomains.length > MAX_BLOCKED_DOMAINS) {
      throw new Error(
        `Invalid audit policy "${resolved}": "blockedDomains" exceeds ${MAX_BLOCKED_DOMAINS} entries.`,
      );
    }
    const seen = new Set<string>();
    for (const item of parsed.blockedDomains) {
      if (typeof item !== "string" || !item.trim()) {
        throw new Error(
          `Invalid audit policy "${resolved}": every entry in "blockedDomains" must be a non-empty string.`,
        );
      }
      const norm = normalizeDomainOrIp(item);
      const isValidPattern =
        DOMAIN_PATTERN_RE.test(norm) || (!norm.startsWith("*.") && net.isIPv6(norm));
      if (!isValidPattern) {
        throw new Error(
          `Invalid audit policy "${resolved}": invalid domain pattern "${item}" in "blockedDomains".`,
        );
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        blockedDomains.push(norm);
      }
    }
  }

  // disallowedTools
  const disallowedTools: string[] = [];
  if (parsed.disallowedTools !== undefined) {
    if (!Array.isArray(parsed.disallowedTools)) {
      throw new Error(`Invalid audit policy "${resolved}": "disallowedTools" must be an array.`);
    }
    if (parsed.disallowedTools.length > MAX_DISALLOWED_TOOLS) {
      throw new Error(
        `Invalid audit policy "${resolved}": "disallowedTools" exceeds ${MAX_DISALLOWED_TOOLS} entries.`,
      );
    }
    const seen = new Set<string>();
    for (const item of parsed.disallowedTools) {
      if (typeof item !== "string" || !item.trim() || item.length > 120) {
        throw new Error(
          `Invalid audit policy "${resolved}": every entry in "disallowedTools" must be a non-empty string (<= 120 chars).`,
        );
      }
      const trimmed = item.trim();
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        disallowedTools.push(trimmed);
      }
    }
  }

  // customRules
  const customRules: AuditPolicyCustomRule[] = [];
  if (parsed.customRules !== undefined) {
    if (!Array.isArray(parsed.customRules)) {
      throw new Error(`Invalid audit policy "${resolved}": "customRules" must be an array.`);
    }
    if (parsed.customRules.length > MAX_CUSTOM_RULES) {
      throw new Error(
        `Invalid audit policy "${resolved}": "customRules" exceeds ${MAX_CUSTOM_RULES} entries.`,
      );
    }
    const seenIds = new Set<string>();
    for (let i = 0; i < parsed.customRules.length; i++) {
      const entry = parsed.customRules[i];
      if (!isPlainObject(entry)) {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}] must be a YAML mapping.`,
        );
      }
      for (const rk of Object.keys(entry)) {
        if (!ALLOWED_CUSTOM_RULE_KEYS.has(rk)) {
          throw new Error(
            `Invalid audit policy "${resolved}": customRules[${i}] contains unknown key "${rk}". Allowed keys: ${[...ALLOWED_CUSTOM_RULE_KEYS].join(", ")}.`,
          );
        }
      }
      const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
      if (!id || !CUSTOM_RULE_ID_RE.test(id)) {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}].id must match ${CUSTOM_RULE_ID_RE.source}.`,
        );
      }
      if (RESERVED_CUSTOM_RULE_IDS.has(id)) {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}].id "${id}" is reserved for built-in policy rules.`,
        );
      }
      if (seenIds.has(id)) {
        throw new Error(`Invalid audit policy "${resolved}": duplicate customRules id "${id}".`);
      }
      seenIds.add(id);

      const rawSev =
        entry.severity === undefined
          ? "warn"
          : typeof entry.severity === "string"
            ? entry.severity.trim().toLowerCase()
            : "";
      if (rawSev !== "critical" && rawSev !== "warn" && rawSev !== "info") {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}].severity must be critical, warn, or info.`,
        );
      }

      if (typeof entry.pattern !== "string" || !entry.pattern) {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}].pattern must be a non-empty string.`,
        );
      }
      const regexCheck = validateSafeRegexPattern(entry.pattern);
      if (!regexCheck.valid) {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}] ("${id}") has unsafe/invalid regex: ${regexCheck.error}`,
        );
      }

      const message =
        typeof entry.message === "string" && entry.message.trim()
          ? entry.message.trim().slice(0, 300)
          : `Matched organization audit policy rule "${id}".`;

      const rawFiles =
        entry.files === undefined
          ? "all"
          : typeof entry.files === "string"
            ? entry.files.trim().toLowerCase()
            : "";
      if (rawFiles !== "all" && rawFiles !== "scripts" && rawFiles !== "markdown") {
        throw new Error(
          `Invalid audit policy "${resolved}": customRules[${i}].files must be all, scripts, or markdown.`,
        );
      }

      customRules.push({
        id,
        code: `policy:${id}`,
        severity: rawSev,
        pattern: entry.pattern,
        regex: regexCheck.regex,
        message,
        files: rawFiles,
      });
    }
  }

  return {
    filePath: resolved,
    blockedDomains,
    disallowedTools,
    customRules,
  };
}

/**
 * Search a prioritized list of directories for `.skillctl-audit.yaml` or `.skillctl-audit.yml`.
 * Returns the first policy found, or `null` if none exists.
 */
export async function discoverAuditPolicy(searchDirs: string[]): Promise<LoadedAuditPolicy | null> {
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    for (const filename of AUDIT_POLICY_FILENAMES) {
      const candidate = path.join(resolvedDir, filename);
      try {
        await fs.lstat(candidate);
      } catch {
        continue;
      }
      return await loadAuditPolicy(candidate);
    }
  }
  return null;
}
