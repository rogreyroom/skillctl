import { spawn } from "node:child_process";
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

export interface EvalTaskCase {
  name: string;
  prompt: string;
  expect_contains?: string[];
  expect_not_contains?: string[];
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
  agent: "claude" | "codex";
  cwd: string;
  prompt: string;
  timeoutMs: number;
}) => Promise<string>;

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
  const version =
    typeof obj.version === "number" && Number.isInteger(obj.version)
      ? obj.version
      : 1;
  if (
    obj.version !== undefined &&
    (!Number.isInteger(obj.version) || (obj.version as number) < 1)
  ) {
    errors.push(`"version" must be a positive integer.`);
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
    evals: {
      version,
      should_trigger: shouldTrigger,
      should_not_trigger: shouldNotTrigger,
      cases,
    },
    errors,
  };
}

export function evaluateTriggersHeuristic(
  skill: Pick<SkillInfo, "name" | "description">,
  evals: SkillEvals,
): TriggerHeuristicCheck[] {
  const skillKeywords = extractDescriptionKeywords(
    `${skill.name.replace(/-/g, " ")} ${skill.description ?? ""}`,
  );
  const results: TriggerHeuristicCheck[] = [];

  for (const prompt of evals.should_trigger) {
    const promptKw = extractDescriptionKeywords(prompt);
    const matched = [...promptKw].filter((k) => skillKeywords.has(k)).sort();
    results.push({
      prompt,
      expected: "trigger",
      matchedKeywords: matched,
      passed: matched.length >= 1,
    });
  }

  for (const prompt of evals.should_not_trigger) {
    const promptKw = extractDescriptionKeywords(prompt);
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
        expect_contains: [skill.name.split("-")[0] ?? label],
        expect_not_contains: ["TODO: replace"],
      },
    ],
  };
  return (
    `# Agent Skill evaluation harness for "${skill.name}"\n` +
    `# Validate with: skillctl eval ${skill.name}\n` +
    `# Run live agent cases with: skillctl eval ${skill.name} --agent claude|codex\n` +
    YAML.stringify(doc)
  );
}

export const defaultEvalAgentRunner: EvalAgentRunner = async ({
  agent,
  cwd,
  prompt,
  timeoutMs,
}) => {
  const bin = agent === "claude" ? "claude" : "codex";
  const args =
    agent === "claude"
      ? ["-p", "--output-format", "text", "--", prompt]
      : ["exec", "--", prompt];

  return await new Promise<string>((resolve, reject) => {
    const useDetached = process.platform !== "win32";
    const child = spawn(bin, args, {
      cwd,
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
      try {
        if (useDetached && child.pid) {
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

export async function runLiveEvalCases(
  skill: SkillInfo,
  evals: SkillEvals,
  options: {
    agent: "claude" | "codex";
    timeoutMs?: number;
    agentRunner?: EvalAgentRunner;
  },
): Promise<EvalCaseRunResult[]> {
  if (evals.cases.length === 0) return [];
  const timeoutMs = options.timeoutMs ?? 60_000;
  const runner = options.agentRunner ?? defaultEvalAgentRunner;

  const tempWork = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-eval-"));
  try {
    // Stage the skill in an isolated workspace for both .agents/skills and .claude/skills,
    // stripping evals.yaml / evals.yml so the agent under test cannot read its own rubric.
    const agentsDest = resolveSafeChildPath(
      getProjectAgentsSkillsDir(tempWork),
      skill.name,
    );
    const claudeDest = resolveSafeChildPath(
      getProjectClaudeSkillsDir(tempWork),
      skill.name,
    );
    await copySkillDir(skill.dirPath, agentsDest);
    await copySkillDir(skill.dirPath, claudeDest);
    for (const dest of [agentsDest, claudeDest]) {
      for (const evalFile of ["evals.yaml", "evals.yml"]) {
        await fs.rm(path.join(dest, evalFile), { force: true });
      }
    }

    const results: EvalCaseRunResult[] = [];
    for (const c of evals.cases) {
      const failures: string[] = [];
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
        results.push({
          name: c.name,
          prompt: c.prompt,
          passed: false,
          failures: [`Agent execution failed: ${msg}`],
        });
        continue;
      }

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

      results.push({
        name: c.name,
        prompt: c.prompt,
        passed: failures.length === 0,
        failures,
        outputPreview: output.trim().slice(0, 200),
      });
    }
    return results;
  } finally {
    await fs.rm(tempWork, { recursive: true, force: true });
  }
}
