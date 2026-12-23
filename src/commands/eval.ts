import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  buildStarterEvalsYaml,
  EVAL_AGENTS,
  evaluateTriggersHeuristic,
  findEvalsFile,
  formatEvalJunitXml,
  formatEvalMarkdown,
  isValidEvalAgent,
  loadSkillEvals,
  MAX_EVAL_CONCURRENCY,
  runLiveEvalCases,
  type EvalAgent,
  type EvalAgentRunner,
  type SkillEvalReport,
} from "../evals.js";
import {
  discoverProjectUnmanagedSkills,
  inspectSkillDir,
  listLibrarySkills,
} from "../library.js";
import { pathExists } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export type EvalOutputFormat = "text" | "json" | "junit" | "markdown";

export interface EvalCommandOptions {
  project?: boolean;
  dir?: string;
  agent?: string;
  timeout?: number;
  concurrency?: number;
  format?: EvalOutputFormat | string;
  strict?: boolean;
  ci?: boolean;
  json?: boolean;
  agentRunner?: EvalAgentRunner;
}

export async function runEvalInitCommand(
  skillName?: string,
  options: { overwrite?: boolean; json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const skills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
  );

  let targetName = skillName?.trim();
  if (!targetName) {
    if (options.json || !isInteractiveTty()) {
      console.error(
        pc.red("Specify a skill name: `skillctl eval init <skill>`"),
      );
      process.exitCode = 1;
      return;
    }
    const candidates = options.overwrite
      ? skills
      : skills.filter((s) => !s.hasEvals);
    if (candidates.length === 0) {
      console.log(
        skills.length === 0
          ? pc.yellow("No skills found in library.")
          : pc.green(
              "All library skills already have evals.yaml (pass --overwrite to replace one).",
            ),
      );
      return;
    }
    const chosen = await p.select({
      message: "Select a skill to scaffold evals.yaml:",
      options: candidates.map((s) => ({
        value: s.name,
        label: sanitizeTerminalText(s.name),
        hint: s.hasEvals
          ? "existing evals.yaml (will overwrite)"
          : s.description
            ? sanitizeTerminalText(s.description).slice(0, 55)
            : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targetName = String(chosen);
  }

  const skill = skills.find((s) => s.name === targetName);
  if (!skill) {
    console.error(
      pc.red(`Skill "${sanitizeTerminalText(targetName)}" not found in library.`),
    );
    process.exitCode = 1;
    return;
  }

  const existing = await findEvalsFile(skill.dirPath);
  if (existing && !options.overwrite) {
    console.error(
      pc.red(
        `${existing} already exists (pass --overwrite to replace).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const targetPath = existing ?? path.join(skill.dirPath, "evals.yaml");
  await fs.writeFile(targetPath, buildStarterEvalsYaml(skill), "utf8");

  if (options.json) {
    console.log(JSON.stringify({ created: targetPath, skill: skill.name }, null, 2));
    return;
  }
  console.log(
    `${icons.ok} ${pc.green(`Created starter evals at ${targetPath}`)}`,
  );
  console.log(
    pc.dim(
      `  Validate with \`skillctl eval ${sanitizeTerminalText(skill.name)}\` or run live with \`--agent claude|codex|gemini|opencode\`.`,
    ),
  );
}

export async function runEvalCommand(
  skillNames: string[],
  options: EvalCommandOptions = {},
): Promise<void> {
  let agent: EvalAgent | undefined;
  if (options.agent) {
    const norm = options.agent.trim().toLowerCase();
    if (!isValidEvalAgent(norm)) {
      console.error(
        pc.red(
          `Unsupported --agent "${sanitizeTerminalText(options.agent)}". Supported agents: ${EVAL_AGENTS.join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    agent = norm;
  }

  let outputFormat: EvalOutputFormat = options.json ? "json" : "text";
  if (options.format !== undefined) {
    const normFmt = String(options.format).trim().toLowerCase();
    if (
      normFmt !== "text" &&
      normFmt !== "json" &&
      normFmt !== "junit" &&
      normFmt !== "markdown"
    ) {
      console.error(
        pc.red(
          `Invalid --format "${sanitizeTerminalText(String(options.format))}". Expected: text, json, junit, markdown.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (options.json && normFmt !== "json") {
      console.error(
        pc.red(`Cannot combine --json with --format ${normFmt}.`),
      );
      process.exitCode = 1;
      return;
    }
    outputFormat = normFmt;
  }

  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) ||
      options.concurrency < 1 ||
      options.concurrency > MAX_EVAL_CONCURRENCY)
  ) {
    console.error(
      pc.red(
        `Invalid --concurrency value (${options.concurrency}). Must be an integer between 1 and ${MAX_EVAL_CONCURRENCY}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const concurrency = options.concurrency ?? 1;

  const MAX_TIMEOUT_SECONDS = 3600;
  if (
    options.timeout !== undefined &&
    (!Number.isFinite(options.timeout) ||
      options.timeout <= 0 ||
      options.timeout > MAX_TIMEOUT_SECONDS)
  ) {
    console.error(
      pc.red(
        `Invalid --timeout value (${options.timeout}). Must be a positive number <= ${MAX_TIMEOUT_SECONDS} seconds.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const timeoutMs =
    options.timeout !== undefined ? Math.round(options.timeout * 1000) : 60_000;
  const isStrict = Boolean(options.strict || options.ci);

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const byName = new Map(librarySkills.map((s) => [s.name, s]));

  let candidateSkills = librarySkills;
  if (options.project) {
    if (skillNames.length > 0) {
      console.error(
        pc.red("Cannot combine explicit skill names with --project on `skillctl eval`."),
      );
      process.exitCode = 1;
      return;
    }
    const projectDir = await resolveProjectDir(options.dir);
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const projectMap = new Map<string, (typeof librarySkills)[number]>();

    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      if (!isSafeSkillSegment(name)) continue;
      const diskDir = resolveSafeChildPath(projectAgentsDir, name);
      if (entry.mode === "copy" && (await pathExists(diskDir))) {
        projectMap.set(name, await inspectSkillDir(diskDir));
      } else {
        const libSkill = byName.get(name);
        if (libSkill) projectMap.set(name, libSkill);
      }
    }
    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      if (projectMap.has(name) || !isSafeSkillSegment(name)) continue;
      if (entry.temp) {
        const tempDir = resolveSafeChildPath(projectTempDir, name);
        if (await pathExists(tempDir)) {
          projectMap.set(name, await inspectSkillDir(tempDir));
          continue;
        }
      }
      if (entry.mode === "copy") {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          projectMap.set(name, await inspectSkillDir(diskDir));
          continue;
        }
      }
      const libSkill = byName.get(name);
      if (libSkill) projectMap.set(name, libSkill);
    }
    for (const u of unmanaged) {
      if (!projectMap.has(u.name)) {
        projectMap.set(u.name, u.info);
      }
    }
    candidateSkills = [...projectMap.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  const missing: string[] = [];
  const targets =
    skillNames.length > 0
      ? skillNames
          .map((n) => {
            const s = byName.get(n);
            if (!s) missing.push(n);
            return s;
          })
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
      : candidateSkills.filter((s) => s.hasEvals);

  if (targets.length === 0 && missing.length === 0) {
    if (outputFormat === "json") {
      console.log(
        JSON.stringify(
          { passed: true, evaluated: 0, missing: [], results: [] },
          null,
          2,
        ),
      );
      return;
    }
    if (outputFormat === "junit") {
      console.log(
        formatEvalJunitXml({ results: [], missing: [], strict: isStrict }),
      );
      return;
    }
    if (outputFormat === "markdown") {
      console.log(
        formatEvalMarkdown({
          passed: true,
          agent: agent ?? null,
          strict: isStrict,
          results: [],
          missing: [],
        }),
      );
      return;
    }
    console.log(
      pc.yellow(
        options.project
          ? "No project skills with evals.yaml found."
          : "No skills with evals.yaml found in your library. Create one with `skillctl eval init <skill>`.",
      ),
    );
    return;
  }

  const results: SkillEvalReport[] = [];

  for (const skill of targets) {
    const loaded = await loadSkillEvals(skill.dirPath);
    if (!loaded.filePath) {
      results.push({
        skill: skill.name,
        filePath: null,
        schemaErrors: [
          `No evals.yaml found for "${skill.name}". Run \`skillctl eval init ${skill.name}\`.`,
        ],
        triggerChecks: [],
        caseResults: [],
        passed: false,
      });
      continue;
    }

    const triggerChecks = loaded.evals
      ? evaluateTriggersHeuristic(skill, loaded.evals)
      : [];
    const caseResults =
      loaded.evals && loaded.errors.length === 0 && agent
        ? await runLiveEvalCases(skill, loaded.evals, {
            agent,
            timeoutMs,
            concurrency,
            agentRunner: options.agentRunner,
          })
        : [];

    const triggerFails = triggerChecks.filter((t) => !t.passed).length;
    const caseFails = caseResults.filter((c) => !c.passed).length;
    const passed =
      loaded.errors.length === 0 &&
      caseFails === 0 &&
      (!isStrict || triggerFails === 0);

    results.push({
      skill: skill.name,
      filePath: loaded.filePath,
      schemaErrors: loaded.errors,
      triggerChecks,
      caseResults,
      passed,
    });
  }

  const overallPassed =
    missing.length === 0 && results.every((r) => r.passed);

  if (outputFormat === "junit") {
    console.log(
      formatEvalJunitXml({ results, missing, strict: isStrict }),
    );
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  if (outputFormat === "markdown") {
    console.log(
      formatEvalMarkdown({
        passed: overallPassed,
        agent: agent ?? null,
        strict: isStrict,
        results,
        missing,
      }),
    );
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  if (outputFormat === "json") {
    console.log(
      JSON.stringify(
        {
          passed: overallPassed,
          agent: agent ?? null,
          strict: isStrict,
          evaluated: results.length,
          missing,
          results,
        },
        null,
        2,
      ),
    );
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  console.log(
    sectionHeader(
      "skillctl eval",
      `${results.length} skill(s)${agent ? ` · live agent: ${agent}` : " · static schema + trigger heuristic"}`,
    ),
  );

  if (missing.length > 0) {
    console.log(
      `  ${icons.err} ${pc.red(`Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`)}`,
    );
  }

  for (const r of results) {
    const statusBadge = r.passed ? badge("PASS", "green") : badge("FAIL", "red");
    console.log(`\n  ${statusBadge} ${pc.bold(sanitizeTerminalText(r.skill))}`);
    for (const err of r.schemaErrors) {
      console.log(`    ${icons.err} ${pc.red(sanitizeTerminalText(err))}`);
    }
    if (r.triggerChecks.length > 0) {
      const trigPassed = r.triggerChecks.filter((t) => t.passed).length;
      console.log(
        `    ${pc.dim(`Trigger heuristic: ${trigPassed}/${r.triggerChecks.length} passed`)}`,
      );
      for (const t of r.triggerChecks) {
        if (t.passed) continue;
        const label =
          t.expected === "trigger"
            ? "No description keyword match for should_trigger prompt"
            : `High keyword overlap (${t.matchedKeywords.join(", ")}) on should_not_trigger prompt`;
        console.log(
          `      ${icons.warn} ${pc.yellow(label)}: ${pc.dim(`"${sanitizeTerminalText(t.prompt)}"`)}`,
        );
      }
    }
    for (const c of r.caseResults) {
      const cIcon = c.passed ? icons.ok : icons.err;
      console.log(
        `    ${cIcon} case ${pc.bold(sanitizeTerminalText(c.name))}`,
      );
      for (const fail of c.failures) {
        console.log(`      ${pc.red("•")} ${sanitizeTerminalText(fail)}`);
      }
    }
  }

  console.log("");
  if (!overallPassed) {
    process.exitCode = 1;
  }
}
