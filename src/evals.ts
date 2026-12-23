import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { extractDescriptionKeywords } from "./collisions.js";
import { copySkillDir } from "./linker.js";
import {
  getProjectAgentsSkillsDir,
  getProjectClaudeSkillsDir,
  resolveSafeChildPath,
} from "./paths.js";
import type { SkillInfo } from "./types.js";

const EVAL_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const EVAL_MAX_FILE_BYTES = 512 * 1024;
export const MAX_EVAL_REGEX_LENGTH = 256;
export const MAX_EVAL_CONCURRENCY = 16;

export const EVAL_AGENTS = ["claude", "codex", "gemini", "opencode"] as const;
export type EvalAgent = (typeof EVAL_AGENTS)[number];

export function isValidEvalAgent(val: string): val is EvalAgent {
  return (EVAL_AGENTS as readonly string[]).includes(val);
}

export interface EvalTaskCase {
  name: string;
  prompt: string;
  expect_contains?: string[];
  expect_not_contains?: string[];
  expect_matches?: string[];
  expect_not_matches?: string[];
}

export interface SkillEvals {
  version: number;
  should_trigger: string[];
  should_not_trigger: string[];
  cases: EvalTaskCase[];
}

export interface LoadedSkillEvals {
  filePath: string | null;
  evals: SkillEvals | null;
  errors: string[];
}

export interface TriggerHeuristicCheck {
  prompt: string;
  expected: "trigger" | "no-trigger";
  matchedKeywords: string[];
  passed: boolean;
}

export interface EvalCaseRunResult {
  name: string;
  prompt: string;
  passed: boolean;
  failures: string[];
  outputPreview?: string;
}

export type EvalAgentRunner = (opts: {
  agent: EvalAgent;
  cwd: string;
  prompt: string;
  timeoutMs: number;
}) => Promise<string>;

export interface SkillEvalReport {
  skill: string;
  filePath: string | null;
  schemaErrors: string[];
  triggerChecks: TriggerHeuristicCheck[];
  caseResults: EvalCaseRunResult[];
  passed: boolean;
}

/**
 * Validate a user-supplied regex pattern against ReDoS hazards (length cap,
 * backreferences, nested quantifiers, and quantified alternations) before
 * compiling it for eval assertions.
 */
export function validateSafeRegexPattern(
  pattern: string,
): { valid: true; regex: RegExp } | { valid: false; error: string } {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { valid: false, error: "Regex pattern must be a non-empty string." };
  }
  if (pattern.length > MAX_EVAL_REGEX_LENGTH) {
    return {
      valid: false,
      error: `Regex pattern exceeds ${MAX_EVAL_REGEX_LENGTH} character limit.`,
    };
  }

  // Linear scan tracking character classes, escapes, group nesting, quantifiers, and alternations
  interface GroupFrame {
    hasVariableQuantifier: boolean;
    hasAlternation: boolean;
    branchUnboundedCount: number;
    branchWildcardCount: number;
    consecutiveOverlapUnbounded: number;
    lastUnboundedAtom: string | null;
    branchHasMandatoryAtom: boolean;
    allBranchesHaveMandatoryAtom: boolean;
    isLookaround: boolean;
  }
  const createFrame = (isLookaround = false): GroupFrame => ({
    hasVariableQuantifier: false,
    hasAlternation: false,
    branchUnboundedCount: 0,
    branchWildcardCount: 0,
    consecutiveOverlapUnbounded: 0,
    lastUnboundedAtom: null,
    branchHasMandatoryAtom: false,
    allBranchesHaveMandatoryAtom: true,
    isLookaround,
  });
  const stack: GroupFrame[] = [createFrame()];
  let inCharClass = false;
  let charClassStart = -1;
  let lastAtomToken: string | null = null;
  let lastAtomWasWildcard = false;

  const isWildcardCharClass = (rawClass: string): boolean => {
    const inner = rawClass.slice(1, -1);
    if (inner === "^") return true; // [^] matches everything in JS
    // Complementary pairs that match any character (e.g. [\s\S], [\w\W], [\d\D])
    if (
      (inner.includes("\\s") && inner.includes("\\S")) ||
      (inner.includes("\\w") && inner.includes("\\W")) ||
      (inner.includes("\\d") && inner.includes("\\D"))
    ) {
      return true;
    }
    // Negated newline-only classes behave identically to `.`
    if (/^\^(?:\\[rn])+$/i.test(inner)) {
      return true;
    }
    return false;
  };

  const areAtomsDisjoint = (a: string, b: string): boolean => {
    if (a === b || a === "." || b === "." || a === "<group>" || b === "<group>") {
      return false;
    }
    // Single literal chars that differ are disjoint (case-insensitive because RegExp uses `"im"`)
    if (a.startsWith("lit:") && b.startsWith("lit:")) {
      return a.toLowerCase() !== b.toLowerCase();
    }
    // Known complementary shorthand character classes
    const disjointPairs: ReadonlyArray<[string, string]> = [
      ["\\s", "\\S"],
      ["\\s", "\\w"],
      ["\\s", "\\d"],
      ["\\d", "\\D"],
      ["\\w", "\\W"],
    ];
    for (const [x, y] of disjointPairs) {
      if ((a === x && b === y) || (a === y && b === x)) return true;
    }
    return false;
  };

  const resetAdjacentUnbounded = (frame: GroupFrame) => {
    frame.consecutiveOverlapUnbounded = 0;
    frame.lastUnboundedAtom = null;
  };

  const readQuantifierAt = (
    idx: number,
  ): {
    isQuantifier: boolean;
    repeatsMultiple: boolean;
    unbounded: boolean;
    variable: boolean;
    nullable: boolean;
    excessiveBound: boolean;
    endIdx: number;
  } => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      let endIdx = idx;
      if (pattern[idx + 1] === "?") endIdx++;
      return {
        isQuantifier: true,
        repeatsMultiple: true,
        unbounded: true,
        variable: true,
        nullable: ch === "*",
        excessiveBound: false,
        endIdx,
      };
    }
    if (ch === "?") {
      let endIdx = idx;
      if (pattern[idx + 1] === "?") endIdx++;
      return {
        isQuantifier: true,
        repeatsMultiple: false,
        unbounded: false,
        variable: true,
        nullable: true,
        excessiveBound: false,
        endIdx,
      };
    }
    if (ch === "{") {
      const m = pattern.slice(idx).match(/^\{(\d+)(,(\d*))?\}\??/);
      if (m) {
        const min = Number.parseInt(m[1]!, 10);
        const hasComma = m[2] !== undefined;
        const maxStr = m[3];
        const max =
          !hasComma ? min : maxStr ? Number.parseInt(maxStr, 10) : Infinity;
        const variable = max !== min;
        return {
          isQuantifier: true,
          repeatsMultiple: max === Infinity || max > 1,
          unbounded: max === Infinity || (variable && max > 1),
          variable,
          nullable: min === 0,
          excessiveBound: min > 1000 || (Number.isFinite(max) && max > 1000),
          endIdx: idx + m[0].length - 1,
        };
      }
    }
    return {
      isQuantifier: false,
      repeatsMultiple: false,
      unbounded: false,
      variable: false,
      nullable: false,
      excessiveBound: false,
      endIdx: idx,
    };
  };

  const recordUnboundedQuantifier = (
    frame: GroupFrame,
    atomToken: string,
    isWildcard: boolean,
  ): string | null => {
    frame.branchUnboundedCount++;
    if (isWildcard) {
      frame.branchWildcardCount++;
    }
    if (frame.branchWildcardCount > 2) {
      return "Too many wildcard quantifiers in a single regex branch (ReDoS risk).";
    }
    if (frame.branchUnboundedCount > 12) {
      return "Too many unbounded quantifiers in a single regex branch (ReDoS risk).";
    }
    if (
      frame.lastUnboundedAtom !== null &&
      !areAtomsDisjoint(frame.lastUnboundedAtom, atomToken)
    ) {
      frame.consecutiveOverlapUnbounded++;
    } else {
      frame.consecutiveOverlapUnbounded = 1;
    }
    frame.lastUnboundedAtom = atomToken;
    if (frame.consecutiveOverlapUnbounded >= 3) {
      return "Adjacent overlapping unbounded quantifiers in regex are disallowed (ReDoS risk).";
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const top = stack[stack.length - 1]!;

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inCharClass && next !== undefined) {
        if ((next >= "1" && next <= "9") || next === "k") {
          return {
            valid: false,
            error: "Regex backreferences are not allowed in eval assertions.",
          };
        }
        // Zero-width word boundaries (\b, \B) do not consume input and must not break adjacent runs
        if (next === "b" || next === "B") {
          lastAtomToken = null;
          lastAtomWasWildcard = false;
          i++;
          continue;
        }
        const escToken =
          next === "d" ||
          next === "D" ||
          next === "w" ||
          next === "W" ||
          next === "s" ||
          next === "S"
            ? `\\${next}`
            : `lit:${next}`;
        const nextQ = readQuantifierAt(i + 2);
        if (!nextQ.isQuantifier || (!nextQ.unbounded && !nextQ.nullable)) {
          resetAdjacentUnbounded(top);
          top.branchHasMandatoryAtom = true;
        } else if (!nextQ.nullable) {
          top.branchHasMandatoryAtom = true;
        }
        lastAtomToken = escToken;
        lastAtomWasWildcard = false;
      }
      i++; // skip escaped char
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        const classToken = pattern.slice(charClassStart, i + 1);
        const isWild = isWildcardCharClass(classToken);
        const nextQ = readQuantifierAt(i + 1);
        if (!nextQ.isQuantifier || (!nextQ.unbounded && !nextQ.nullable)) {
          resetAdjacentUnbounded(top);
          top.branchHasMandatoryAtom = true;
        } else if (!nextQ.nullable) {
          top.branchHasMandatoryAtom = true;
        }
        lastAtomToken = isWild ? "." : classToken;
        lastAtomWasWildcard = isWild;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      charClassStart = i;
      lastAtomToken = null;
      lastAtomWasWildcard = false;
      continue;
    }

    if (ch === "(") {
      let isLookaround = false;
      if (pattern[i + 1] === "?") {
        const prefix = pattern.slice(i + 2, i + 4);
        if (
          prefix.startsWith("=") ||
          prefix.startsWith("!") ||
          prefix === "<=" ||
          prefix === "<!"
        ) {
          isLookaround = true;
        }
        // Skip group header tokens (`?:`, `?=`, `?!`, `?<=`, `?<!`, `?<name>`) so `?` is not treated as a quantifier
        if (prefix.startsWith(":") || prefix.startsWith("=") || prefix.startsWith("!")) {
          i += 2;
        } else if (prefix === "<=" || prefix === "<!") {
          i += 3;
        } else if (prefix.startsWith("<")) {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle !== -1) {
            i = closeAngle;
          }
        }
      }
      stack.push(createFrame(isLookaround));
      lastAtomToken = null;
      lastAtomWasWildcard = false;
      continue;
    }

    if (ch === "|") {
      top.hasAlternation = true;
      top.allBranchesHaveMandatoryAtom =
        top.allBranchesHaveMandatoryAtom && top.branchHasMandatoryAtom;
      top.branchHasMandatoryAtom = false;
      top.branchUnboundedCount = 0;
      top.branchWildcardCount = 0;
      resetAdjacentUnbounded(top);
      lastAtomToken = null;
      lastAtomWasWildcard = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        const groupIsNonEmpty =
          !closed.isLookaround &&
          closed.allBranchesHaveMandatoryAtom &&
          closed.branchHasMandatoryAtom;
        const q = readQuantifierAt(i + 1);
        if (q.isQuantifier && q.excessiveBound) {
          return {
            valid: false,
            error: "Regex quantifier bound exceeds limit of 1000 (ReDoS risk).",
          };
        }
        if (q.isQuantifier && q.repeatsMultiple) {
          if (closed.hasVariableQuantifier) {
            return {
              valid: false,
              error:
                "Nested quantifiers in regex are disallowed (ReDoS risk).",
            };
          }
          if (closed.hasAlternation) {
            return {
              valid: false,
              error:
                "Repeated alternation group in regex is disallowed (ReDoS risk).",
            };
          }
        }
        const parent = stack[stack.length - 1]!;
        if (closed.hasVariableQuantifier || (q.isQuantifier && q.variable)) {
          parent.hasVariableQuantifier = true;
        }
        if (closed.hasAlternation) {
          parent.hasAlternation = true;
        }
        if (q.isQuantifier && q.unbounded) {
          const err = recordUnboundedQuantifier(parent, "<group>", false);
          if (err) return { valid: false, error: err };
          if (groupIsNonEmpty && !q.nullable) {
            parent.branchHasMandatoryAtom = true;
          }
        } else if (groupIsNonEmpty && (!q.isQuantifier || !q.nullable)) {
          resetAdjacentUnbounded(parent);
          parent.branchHasMandatoryAtom = true;
        }
        if (q.isQuantifier) {
          i = q.endIdx;
        }
      }
      lastAtomToken = null;
      lastAtomWasWildcard = false;
      continue;
    }

    const q = readQuantifierAt(i);
    if (q.isQuantifier) {
      if (q.excessiveBound) {
        return {
          valid: false,
          error: "Regex quantifier bound exceeds limit of 1000 (ReDoS risk).",
        };
      }
      if (q.variable) {
        top.hasVariableQuantifier = true;
      }
      if (q.unbounded) {
        const err = recordUnboundedQuantifier(
          top,
          lastAtomToken ?? "<atom>",
          lastAtomWasWildcard,
        );
        if (err) return { valid: false, error: err };
      } else if (!q.nullable) {
        resetAdjacentUnbounded(top);
      }
      lastAtomToken = null;
      lastAtomWasWildcard = false;
      i = q.endIdx;
      continue;
    }

    // Anchors (^, $) do not consume input and must not break adjacent overlapping runs
    if (ch !== "^" && ch !== "$") {
      const nextQ = readQuantifierAt(i + 1);
      if (!nextQ.isQuantifier || (!nextQ.unbounded && !nextQ.nullable)) {
        resetAdjacentUnbounded(top);
        top.branchHasMandatoryAtom = true;
      } else if (!nextQ.nullable) {
        top.branchHasMandatoryAtom = true;
      }
      lastAtomToken = ch === "." ? "." : `lit:${ch}`;
      lastAtomWasWildcard = ch === ".";
    } else {
      lastAtomToken = null;
      lastAtomWasWildcard = false;
    }
  }

  try {
    const regex = new RegExp(pattern, "im");
    return { valid: true, regex };
  } catch (err) {
    return {
      valid: false,
      error: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function findEvalsFile(skillDir: string): Promise<string | null> {
  for (const candidate of ["evals.yaml", "evals.yml"]) {
    const full = path.join(skillDir, candidate);
    try {
      const stat = await fs.stat(full);
      if (stat.isFile()) return full;
    } catch {
      // continue
    }
  }
  return null;
}

function validateStringArray(
  val: unknown,
  fieldName: string,
  errors: string[],
): string[] {
  if (val === undefined) return [];
  if (!Array.isArray(val)) {
    errors.push(`"${fieldName}" must be a YAML list of strings.`);
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (typeof item !== "string" || !item.trim()) {
      errors.push(`"${fieldName}[${i}]" must be a non-empty string.`);
    } else {
      out.push(item.trim());
    }
  }
  return out;
}

export async function loadSkillEvals(
  skillDir: string,
): Promise<LoadedSkillEvals> {
  const filePath = await findEvalsFile(skillDir);
  if (!filePath) {
    return { filePath: null, evals: null, errors: [] };
  }

  let raw: string;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > EVAL_MAX_FILE_BYTES) {
      return {
        filePath,
        evals: null,
        errors: [
          `${path.basename(filePath)} exceeds ${Math.round(EVAL_MAX_FILE_BYTES / 1024)} KB size limit.`,
        ],
      };
    }
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    return {
      filePath,
      evals: null,
      errors: [
        `Could not read ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const errors: string[] = [];
  let parsed: unknown;
  try {
    const doc = YAML.parseDocument(raw, { strict: true, uniqueKeys: true });
    if (doc.errors.length > 0) {
      errors.push(
        `Invalid YAML in ${path.basename(filePath)}: ${doc.errors[0]!.message.split("\n")[0]}`,
      );
      return { filePath, evals: null, errors };
    }
    parsed = doc.toJS();
  } catch (err) {
    errors.push(
      `Invalid YAML in ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { filePath, evals: null, errors };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push(`${path.basename(filePath)} must be a YAML mapping.`);
    return { filePath, evals: null, errors };
  }

  const obj = parsed as Record<string, unknown>;
  let version = 1;
  if (obj.version !== undefined) {
    if (
      typeof obj.version !== "number" ||
      !Number.isInteger(obj.version) ||
      obj.version < 1
    ) {
      errors.push(`"version" must be a positive integer.`);
    } else {
      version = obj.version;
    }
  }

  const shouldTrigger = validateStringArray(
    obj.should_trigger,
    "should_trigger",
    errors,
  );
  const shouldNotTrigger = validateStringArray(
    obj.should_not_trigger,
    "should_not_trigger",
    errors,
  );

  // Check overlapping prompts between should_trigger and should_not_trigger
  const triggerNorm = new Set(shouldTrigger.map((s) => s.toLowerCase()));
  for (const neg of shouldNotTrigger) {
    if (triggerNorm.has(neg.toLowerCase())) {
      errors.push(
        `Prompt "${neg.slice(0, 60)}" appears in both should_trigger and should_not_trigger.`,
      );
    }
  }

  const cases: EvalTaskCase[] = [];
  const seenCaseNames = new Set<string>();
  if (obj.cases !== undefined) {
    if (!Array.isArray(obj.cases)) {
      errors.push(`"cases" must be a YAML list of objects.`);
    } else {
      for (let i = 0; i < obj.cases.length; i++) {
        const rawCase = obj.cases[i];
        if (!rawCase || typeof rawCase !== "object" || Array.isArray(rawCase)) {
          errors.push(`"cases[${i}]" must be an object with name and prompt.`);
          continue;
        }
        const c = rawCase as Record<string, unknown>;
        const name = typeof c.name === "string" ? c.name.trim() : "";
        const prompt = typeof c.prompt === "string" ? c.prompt.trim() : "";
        if (!name) errors.push(`"cases[${i}].name" must be a non-empty string.`);
        if (!prompt) errors.push(`"cases[${i}].prompt" must be a non-empty string.`);
        if (name) {
          const lowerName = name.toLowerCase();
          if (seenCaseNames.has(lowerName)) {
            errors.push(`Duplicate eval case name "${name}".`);
          }
          seenCaseNames.add(lowerName);
        }
        const expectContains = validateStringArray(
          c.expect_contains,
          `cases[${i}].expect_contains`,
          errors,
        );
        const expectNotContains = validateStringArray(
          c.expect_not_contains,
          `cases[${i}].expect_not_contains`,
          errors,
        );
        const expectMatches = validateStringArray(
          c.expect_matches,
          `cases[${i}].expect_matches`,
          errors,
        );
        const expectNotMatches = validateStringArray(
          c.expect_not_matches,
          `cases[${i}].expect_not_matches`,
          errors,
        );
        for (let rIdx = 0; rIdx < expectMatches.length; rIdx++) {
          const check = validateSafeRegexPattern(expectMatches[rIdx]!);
          if (!check.valid) {
            errors.push(
              `"cases[${i}].expect_matches[${rIdx}]": ${check.error}`,
            );
          }
        }
        for (let rIdx = 0; rIdx < expectNotMatches.length; rIdx++) {
          const check = validateSafeRegexPattern(expectNotMatches[rIdx]!);
          if (!check.valid) {
            errors.push(
              `"cases[${i}].expect_not_matches[${rIdx}]": ${check.error}`,
            );
          }
        }
        const totalAssertions =
          expectContains.length +
          expectNotContains.length +
          expectMatches.length +
          expectNotMatches.length;
        const hasAssertionFieldError =
          (c.expect_contains !== undefined && !Array.isArray(c.expect_contains)) ||
          (c.expect_not_contains !== undefined && !Array.isArray(c.expect_not_contains)) ||
          (c.expect_matches !== undefined && !Array.isArray(c.expect_matches)) ||
          (c.expect_not_matches !== undefined && !Array.isArray(c.expect_not_matches));
        if (name && prompt && totalAssertions === 0 && !hasAssertionFieldError) {
          errors.push(
            `"cases[${i}]" ("${name}") must specify at least one non-empty assertion (expect_contains, expect_not_contains, expect_matches, or expect_not_matches).`,
          );
        }
        if (name && prompt) {
          cases.push({
            name,
            prompt,
            ...(expectContains.length > 0
              ? { expect_contains: expectContains }
              : {}),
            ...(expectNotContains.length > 0
              ? { expect_not_contains: expectNotContains }
              : {}),
            ...(expectMatches.length > 0
              ? { expect_matches: expectMatches }
              : {}),
            ...(expectNotMatches.length > 0
              ? { expect_not_matches: expectNotMatches }
              : {}),
          });
        }
      }
    }
  }

  if (
    shouldTrigger.length === 0 &&
    shouldNotTrigger.length === 0 &&
    cases.length === 0
  ) {
    errors.push(
      `${path.basename(filePath)} must define at least one should_trigger, should_not_trigger, or cases entry.`,
    );
  }

  return {
    filePath,
    evals:
      errors.length > 0
        ? null
        : {
            version,
            should_trigger: shouldTrigger,
            should_not_trigger: shouldNotTrigger,
            cases,
          },
    errors,
  };
}

const EVAL_STOPWORDS = new Set([
  "to", "of", "in", "on", "at", "by", "or", "as", "is", "it", "be", "an",
  "no", "if", "do", "my", "we", "up", "so", "vs", "ex", "am", "he", "me",
  "the", "and", "for", "with", "use", "run", "get", "set", "new", "all",
]);

function extractEvalKeywords(
  text: string,
  shortAllowList: Set<string>,
): Set<string> {
  const kw = extractDescriptionKeywords(text);
  if (shortAllowList.size > 0) {
    const rawTokens = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/);
    for (const t of rawTokens) {
      if (shortAllowList.has(t)) kw.add(t);
    }
  }
  return kw;
}

export function evaluateTriggersHeuristic(
  skill: Pick<SkillInfo, "name" | "description">,
  evals: SkillEvals,
): TriggerHeuristicCheck[] {
  // Preserve short 2-char domain segments from skill name (e.g. `go`, `ci`, `db`, `ui`), excluding stopwords
  const shortSkillTokens = new Set(
    skill.name
      .toLowerCase()
      .split("-")
      .filter((t) => t.length === 2 && !EVAL_STOPWORDS.has(t)),
  );
  const skillKeywords = extractEvalKeywords(
    `${skill.name.replace(/-/g, " ")} ${skill.description ?? ""}`,
    shortSkillTokens,
  );
  const results: TriggerHeuristicCheck[] = [];

  for (const prompt of evals.should_trigger) {
    const promptKw = extractEvalKeywords(prompt, shortSkillTokens);
    const matched = [...promptKw].filter((k) => skillKeywords.has(k)).sort();
    results.push({
      prompt,
      expected: "trigger",
      matchedKeywords: matched,
      passed: matched.length >= 1,
    });
  }

  for (const prompt of evals.should_not_trigger) {
    const promptKw = extractEvalKeywords(prompt, shortSkillTokens);
    const matched = [...promptKw].filter((k) => skillKeywords.has(k)).sort();
    // Flag negative trigger only when it heavily overlaps (>= 2 domain keywords AND >= 50% of prompt keywords)
    const ratio = promptKw.size > 0 ? matched.length / promptKw.size : 0;
    const falseTriggerRisk = matched.length >= 2 && ratio >= 0.5;
    results.push({
      prompt,
      expected: "no-trigger",
      matchedKeywords: matched,
      passed: !falseTriggerRisk,
    });
  }

  return results;
}

export function buildStarterEvalsYaml(
  skill: Pick<SkillInfo, "name" | "description">,
): string {
  const label = skill.name.replace(/-/g, " ");
  const bestToken =
    skill.name
      .split("-")
      .filter((t) => t.length >= 3 && !EVAL_STOPWORDS.has(t.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0] ?? label;
  const doc = {
    version: 1,
    should_trigger: [
      `Help me with ${label} in this project`,
      `Apply ${skill.name} best practices to the current change`,
    ],
    should_not_trigger: [
      "Summarize the git commit log for last month",
      "Format a standalone JSON config file unrelated to this skill",
    ],
    cases: [
      {
        name: `${skill.name}-basic`,
        prompt: `Explain the key verification step required when using ${label}.`,
        expect_contains: [bestToken],
        expect_not_contains: ["TODO: replace"],
      },
    ],
  };
  return (
    `# Agent Skill evaluation harness for "${skill.name}"\n` +
    `# Validate with: skillctl eval ${skill.name}\n` +
    `# Run live agent cases with: skillctl eval ${skill.name} --agent claude|codex|gemini|opencode\n` +
    YAML.stringify(doc)
  );
}

function buildMinimalAgentEnv(agent: EvalAgent): NodeJS.ProcessEnv {
  const agentKeys: string[] =
    agent === "claude"
      ? [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "CLAUDE_CONFIG_DIR",
          "CLAUDE_CODE_USE_BEDROCK",
          "CLAUDE_CODE_USE_VERTEX",
          "CLAUDE_CODE_USE_FOUNDRY",
          ...(process.env.CLAUDE_CODE_USE_BEDROCK
            ? [
                "AWS_REGION",
                "AWS_DEFAULT_REGION",
                "AWS_PROFILE",
                "AWS_ACCESS_KEY_ID",
                "AWS_SECRET_ACCESS_KEY",
                "AWS_SESSION_TOKEN",
              ]
            : []),
          ...(process.env.CLAUDE_CODE_USE_VERTEX
            ? [
                "CLOUD_ML_REGION",
                "ANTHROPIC_VERTEX_PROJECT_ID",
                "GOOGLE_APPLICATION_CREDENTIALS",
              ]
            : []),
          ...(process.env.CLAUDE_CODE_USE_FOUNDRY
            ? [
                "AZURE_FOUNDRY_RESOURCE",
                "ANTHROPIC_FOUNDRY_RESOURCE",
                "ANTHROPIC_FOUNDRY_BASE_URL",
                "ANTHROPIC_FOUNDRY_API_KEY",
              ]
            : []),
        ]
      : agent === "codex"
        ? [
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_ORG_ID",
            "OPENAI_PROJECT_ID",
            "CODEX_HOME",
          ]
        : agent === "gemini"
          ? [
              "GEMINI_API_KEY",
              "GOOGLE_API_KEY",
              "GOOGLE_CLOUD_PROJECT",
              "GOOGLE_CLOUD_LOCATION",
              "GOOGLE_APPLICATION_CREDENTIALS",
              "GOOGLE_GENAI_USE_VERTEXAI",
            ]
          : [
              "OPENAI_API_KEY",
              "ANTHROPIC_API_KEY",
              "GEMINI_API_KEY",
              "OPENROUTER_API_KEY",
              "OPENCODE_CONFIG",
              "OPENCODE_CONFIG_DIR",
            ];

  const allowKeys = [
    "PATH",
    "Path",
    "HOME",
    "USER",
    "LOGNAME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SystemDrive",
    "ProgramData",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "TMP",
    "TEMP",
    "TMPDIR",
    "TERM",
    "LANG",
    "LC_ALL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    ...agentKeys,
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function resolveWindowsExecutable(bin: string): {
  command: string;
  prefixArgs: string[];
} {
  if (process.platform !== "win32") return { command: bin, prefixArgs: [] };
  const pathEnv = process.env.PATH || process.env.Path || "";
  const rawExts = (process.env.PATHEXT || ".EXE;.CMD;.BAT")
    .split(";")
    .filter(Boolean);
  // Prefer .exe over .cmd/.bat so we spawn natively whenever possible
  const pathext = [
    ...rawExts.filter((e) => e.toLowerCase() === ".exe"),
    ...rawExts.filter((e) => e.toLowerCase() !== ".exe"),
  ];
  let cmdShimFallback: string | null = null;
  const isRegularFile = (p: string): boolean => {
    try {
      return fsSync.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of pathext) {
      const lowerExt = ext.toLowerCase();
      for (const variant of [
        path.join(dir, bin + lowerExt),
        path.join(dir, bin + ext.toUpperCase()),
      ]) {
        if (!isRegularFile(variant)) continue;
        if (lowerExt === ".exe") {
          return { command: variant, prefixArgs: [] };
        }
        if ((lowerExt === ".cmd" || lowerExt === ".bat") && !cmdShimFallback) {
          cmdShimFallback = variant;
        }
      }
    }
  }
  if (cmdShimFallback) {
    // Parse npm's generated .cmd shim to spawn node.exe directly (avoids CVE-2024-27980 EINVAL & shell:true injection)
    try {
      const shim = fsSync.readFileSync(cmdShimFallback, "utf8");
      const m = shim.match(/"%(?:~?dp0)%\\([^"\r\n]+\.(?:m?js|cjs))"/i);
      if (m?.[1]) {
        const scriptPath = path.resolve(path.dirname(cmdShimFallback), m[1]);
        if (isRegularFile(scriptPath)) {
          return { command: process.execPath, prefixArgs: [scriptPath] };
        }
      }
    } catch {
      // fall through
    }
    return { command: cmdShimFallback, prefixArgs: [] };
  }
  return { command: bin, prefixArgs: [] };
}

export const defaultEvalAgentRunner: EvalAgentRunner = async ({
  agent,
  cwd,
  prompt,
  timeoutMs,
}) => {
  const bin = agent;
  const resolved = resolveWindowsExecutable(bin);
  const agentArgs: string[] =
    agent === "claude"
      ? ["-p", "--output-format", "text", "--", prompt]
      : agent === "codex"
        ? ["exec", "--", prompt]
        : agent === "gemini"
          ? ["--output-format", "text", `--prompt=${prompt}`]
          : ["run", "--", prompt];
  const args = [...resolved.prefixArgs, ...agentArgs];

  return await new Promise<string>((resolve, reject) => {
    const useDetached = process.platform !== "win32";
    const child = spawn(resolved.command, args, {
      cwd,
      env: buildMinimalAgentEnv(agent),
      stdio: ["ignore", "pipe", "pipe"],
      detached: useDetached,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killEscalation: NodeJS.Timeout | null = null;

    const terminateChild = (signal: NodeJS.Signals) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform === "win32" && child.pid) {
          execFile(
            "taskkill",
            ["/T", "/F", "/PID", String(child.pid)],
            (err) => {
              if (err && child.exitCode === null && child.signalCode === null) {
                try {
                  child.kill();
                } catch {
                  // already exited
                }
              }
            },
          );
        } else if (useDetached && child.pid) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild("SIGTERM");
      killEscalation = setTimeout(() => {
        terminateChild("SIGKILL");
      }, 2000);
      killEscalation.unref?.();
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= EVAL_MAX_OUTPUT_BYTES) {
        stdoutChunks.push(chunk);
      } else if (!settled) {
        settled = true;
        cleanup();
        terminateChild("SIGKILL");
        reject(new Error(`Agent output exceeded ${EVAL_MAX_OUTPUT_BYTES} bytes.`));
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= EVAL_MAX_OUTPUT_BYTES) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(
          new Error(
            `Agent "${bin}" timed out after ${Math.round(timeoutMs / 1000)}s.`,
          ),
        );
        return;
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(
          new Error(
            `Agent "${bin}" exited with ${code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`}${stderrText ? `: ${stderrText.slice(0, 300)}` : ""}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });
  });
};

async function stageIsolatedEvalWorkspace(
  skill: SkillInfo,
  agent: EvalAgent,
): Promise<string> {
  const tempWork = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-eval-"));
  try {
    // Stage the skill in an isolated workspace for standard (.agents/skills, .claude/skills)
    // plus agent-specific project skill folders (.gemini/skills, .opencode/skills),
    // stripping evals.yaml / evals.yml so the agent under test cannot read its own rubric.
    const destDirs = [
      resolveSafeChildPath(getProjectAgentsSkillsDir(tempWork), skill.name),
      resolveSafeChildPath(getProjectClaudeSkillsDir(tempWork), skill.name),
    ];
    if (agent === "gemini") {
      destDirs.push(
        resolveSafeChildPath(
          path.join(tempWork, ".gemini", "skills"),
          skill.name,
        ),
      );
    } else if (agent === "opencode") {
      destDirs.push(
        resolveSafeChildPath(
          path.join(tempWork, ".opencode", "skills"),
          skill.name,
        ),
      );
    }
    for (const dest of destDirs) {
      await copySkillDir(skill.dirPath, dest);
      for (const evalFile of ["evals.yaml", "evals.yml"]) {
        await fs.rm(path.join(dest, evalFile), { force: true });
      }
    }
    return tempWork;
  } catch (err) {
    await fs.rm(tempWork, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function evaluateCaseOutput(c: EvalTaskCase, output: string): string[] {
  const failures: string[] = [];
  const lowerOut = output.toLowerCase();
  for (const expected of c.expect_contains ?? []) {
    if (!lowerOut.includes(expected.toLowerCase())) {
      failures.push(`Expected output to contain "${expected}".`);
    }
  }
  for (const forbidden of c.expect_not_contains ?? []) {
    if (lowerOut.includes(forbidden.toLowerCase())) {
      failures.push(`Expected output NOT to contain "${forbidden}".`);
    }
  }
  for (const pattern of c.expect_matches ?? []) {
    const check = validateSafeRegexPattern(pattern);
    if (!check.valid) {
      failures.push(`Unsafe/invalid expect_matches pattern "${pattern}": ${check.error}`);
    } else if (!check.regex.test(output)) {
      failures.push(`Expected output to match /${pattern}/im.`);
    }
  }
  for (const pattern of c.expect_not_matches ?? []) {
    const check = validateSafeRegexPattern(pattern);
    if (!check.valid) {
      failures.push(`Unsafe/invalid expect_not_matches pattern "${pattern}": ${check.error}`);
    } else if (check.regex.test(output)) {
      failures.push(`Expected output NOT to match /${pattern}/im.`);
    }
  }
  return failures;
}

export async function runLiveEvalCases(
  skill: SkillInfo,
  evals: SkillEvals,
  options: {
    agent: EvalAgent;
    timeoutMs?: number;
    concurrency?: number;
    agentRunner?: EvalAgentRunner;
  },
): Promise<EvalCaseRunResult[]> {
  if (evals.cases.length === 0) return [];
  const timeoutMs = options.timeoutMs ?? 60_000;
  const rawConcurrency =
    typeof options.concurrency === "number" && Number.isFinite(options.concurrency)
      ? Math.floor(options.concurrency)
      : 1;
  const concurrency = Math.max(
    1,
    Math.min(MAX_EVAL_CONCURRENCY, rawConcurrency, evals.cases.length),
  );
  const runner = options.agentRunner ?? defaultEvalAgentRunner;

  const results = new Array<EvalCaseRunResult>(evals.cases.length);
  let nextIdx = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= evals.cases.length) break;
      const c = evals.cases[idx]!;
      const tempWork = await stageIsolatedEvalWorkspace(skill, options.agent);
      try {
        let output = "";
        try {
          output = await runner({
            agent: options.agent,
            cwd: tempWork,
            prompt: c.prompt,
            timeoutMs,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results[idx] = {
            name: c.name,
            prompt: c.prompt,
            passed: false,
            failures: [`Agent execution failed: ${msg}`],
          };
          continue;
        }
        const failures = evaluateCaseOutput(c, output);
        results[idx] = {
          name: c.name,
          prompt: c.prompt,
          passed: failures.length === 0,
          failures,
          outputPreview: output.trim().slice(0, 200),
        };
      } finally {
        await fs.rm(tempWork, { recursive: true, force: true });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

function escapeXml(raw: string): string {
  return raw
    // Strip illegal XML 1.0 control characters
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeMdCell(raw: string): string {
  return raw
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\|/g, "\\|")
    .trim();
}

function mdCodeSpan(raw: string): string {
  const safe = escapeMdCell(raw);
  const runs = safe.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(maxRun + 1);
  const needsPad = safe.startsWith("`") || safe.endsWith("`");
  return needsPad ? `${fence} ${safe} ${fence}` : `${fence}${safe}${fence}`;
}

export function formatEvalJunitXml(summary: {
  results: SkillEvalReport[];
  missing: string[];
  strict: boolean;
}): string {
  const suites: string[] = [];
  let totalTests = 0;
  let totalFailures = 0;

  if (summary.missing.length > 0) {
    const casesXml = summary.missing.map((m) => {
      totalTests++;
      totalFailures++;
      return `    <testcase classname="skillctl.eval" name="missing:${escapeXml(m)}">\n      <failure message="Skill not found in library">${escapeXml(`Skill "${m}" not found in library.`)}</failure>\n    </testcase>`;
    });
    suites.push(
      `  <testsuite name="missing-skills" tests="${summary.missing.length}" failures="${summary.missing.length}">\n${casesXml.join("\n")}\n  </testsuite>`,
    );
  }

  for (const r of summary.results) {
    const casesXml: string[] = [];
    let suiteTests = 0;
    let suiteFailures = 0;

    if (r.schemaErrors.length > 0) {
      suiteTests++;
      suiteFailures++;
      casesXml.push(
        `    <testcase classname="${escapeXml(r.skill)}" name="schema">\n      <failure message="evals.yaml schema error">${escapeXml(r.schemaErrors.join("\n"))}</failure>\n    </testcase>`,
      );
    } else {
      suiteTests++;
      casesXml.push(
        `    <testcase classname="${escapeXml(r.skill)}" name="schema" />`,
      );
    }

    for (let i = 0; i < r.triggerChecks.length; i++) {
      const t = r.triggerChecks[i]!;
      suiteTests++;
      const caseName = `trigger[${i + 1}]:${t.expected}`;
      if (!t.passed && summary.strict) {
        suiteFailures++;
        const msg =
          t.expected === "trigger"
            ? `Should trigger prompt did not match skill keywords: ${t.prompt}`
            : `Should NOT trigger prompt overlapped (${t.matchedKeywords.join(", ")}): ${t.prompt}`;
        casesXml.push(
          `    <testcase classname="${escapeXml(r.skill)}" name="${escapeXml(caseName)}">\n      <failure message="Trigger heuristic failed">${escapeXml(msg)}</failure>\n    </testcase>`,
        );
      } else {
        casesXml.push(
          `    <testcase classname="${escapeXml(r.skill)}" name="${escapeXml(caseName)}" />`,
        );
      }
    }

    for (const c of r.caseResults) {
      suiteTests++;
      if (!c.passed) {
        suiteFailures++;
        casesXml.push(
          `    <testcase classname="${escapeXml(r.skill)}" name="case:${escapeXml(c.name)}">\n      <failure message="Eval case failed">${escapeXml(c.failures.join("\n"))}</failure>\n    </testcase>`,
        );
      } else {
        casesXml.push(
          `    <testcase classname="${escapeXml(r.skill)}" name="case:${escapeXml(c.name)}" />`,
        );
      }
    }

    totalTests += suiteTests;
    totalFailures += suiteFailures;
    suites.push(
      `  <testsuite name="${escapeXml(r.skill)}" tests="${suiteTests}" failures="${suiteFailures}">\n${casesXml.join("\n")}\n  </testsuite>`,
    );
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="skillctl-eval" tests="${totalTests}" failures="${totalFailures}">`,
    ...suites,
    `</testsuites>`,
  ].join("\n");
}

export function formatEvalMarkdown(summary: {
  passed: boolean;
  agent: EvalAgent | null;
  strict: boolean;
  results: SkillEvalReport[];
  missing: string[];
}): string {
  const lines: string[] = [
    `## skillctl eval ${summary.passed ? "✅ PASS" : "❌ FAIL"}`,
    "",
    `- **Skills evaluated:** ${summary.results.length}`,
    `- **Mode:** ${summary.agent ? `live agent (\`${summary.agent}\`)` : "static schema + trigger heuristic"}${summary.strict ? " (strict)" : ""}`,
    "",
  ];

  if (summary.missing.length > 0) {
    lines.push(
      `> **Missing skills:** ${summary.missing.map((m) => mdCodeSpan(m)).join(", ")}`,
      "",
    );
  }

  if (summary.results.length > 0) {
    lines.push(
      "| Skill | Status | Schema | Triggers | Live Cases |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const r of summary.results) {
      const trigPassed = r.triggerChecks.filter((t) => t.passed).length;
      const trigCol =
        r.triggerChecks.length > 0
          ? `${trigPassed}/${r.triggerChecks.length}`
          : "—";
      const casePassed = r.caseResults.filter((c) => c.passed).length;
      const caseCol =
        r.caseResults.length > 0
          ? `${casePassed}/${r.caseResults.length}`
          : "—";
      const schemaCol =
        r.schemaErrors.length === 0
          ? "ok"
          : `${r.schemaErrors.length} error(s)`;
      lines.push(
        `| ${mdCodeSpan(r.skill)} | ${r.passed ? "PASS" : "FAIL"} | ${schemaCol} | ${trigCol} | ${caseCol} |`,
      );
    }
    lines.push("");

    const failedSkills = summary.results.filter((r) => !r.passed);
    if (failedSkills.length > 0) {
      lines.push("### Failures", "");
      for (const r of failedSkills) {
        lines.push(`#### ${mdCodeSpan(r.skill)}`);
        for (const err of r.schemaErrors) {
          lines.push(`- **Schema:** ${escapeMdCell(err)}`);
        }
        for (const t of r.triggerChecks.filter((x) => !x.passed)) {
          lines.push(
            `- **Trigger (${t.expected}):** ${escapeMdCell(t.prompt)}`,
          );
        }
        for (const c of r.caseResults.filter((x) => !x.passed)) {
          lines.push(
            `- **Case ${mdCodeSpan(c.name)}:** ${escapeMdCell(c.failures.join("; "))}`,
          );
        }
        lines.push("");
      }
    }
  }

  return lines.join("\n").trimEnd();
}
