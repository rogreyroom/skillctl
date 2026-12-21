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
        if (
          name &&
          prompt &&
          c.expect_contains === undefined &&
          c.expect_not_contains === undefined
        ) {
          errors.push(
            `"cases[${i}]" ("${name}") must specify at least one expect_contains or expect_not_contains assertion.`,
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
    `# Run live agent cases with: skillctl eval ${skill.name} --agent claude|codex\n` +
    YAML.stringify(doc)
  );
}

function buildMinimalAgentEnv(agent: "claude" | "codex"): NodeJS.ProcessEnv {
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
    ...(agent === "claude"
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
      : [
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
          "OPENAI_BASE_URL",
          "OPENAI_ORG_ID",
          "OPENAI_PROJECT_ID",
          "CODEX_HOME",
        ]),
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
  const bin = agent === "claude" ? "claude" : "codex";
  const resolved = resolveWindowsExecutable(bin);
  const args = [
    ...resolved.prefixArgs,
    ...(agent === "claude"
      ? ["-p", "--output-format", "text", "--", prompt]
      : ["exec", "--", prompt]),
  ];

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
